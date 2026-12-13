import debug from 'debug';
import packageJson from '../package.json' with { type: 'json' };
import type { AgendaJobStatus, AgendaStatus } from './types/AgendaStatus.js';
import type { JobDefinition } from './types/JobDefinition.js';
import type { Agenda, JobWithId } from './index.js';
import type { JobParameters } from './types/JobParameters.js';
import type { NotificationChannel, JobNotification } from './types/NotificationChannel.js';
import type { DrainOptions, DrainResult } from './types/DrainOptions.js';
import { Job, JobLockLostError } from './Job.js';
import { JobProcessingQueue } from './JobProcessingQueue.js';
const cancellableDelay = (ms: number) => {
	let timer: ReturnType<typeof setTimeout>;
	let resolveDelay: () => void;
	const promise = new Promise<void>(resolve => {
		resolveDelay = resolve;
		timer = setTimeout(resolve, ms);
	});

	return {
		promise,
		cancel: () => {
			clearTimeout(timer);
			resolveDelay();
		}
	};
};

const log = debug('agenda:jobProcessor');

const agendaVersion = packageJson.version;

const MAX_SAFE_32BIT_INTEGER = 2 ** 31; // Math.pow(2,31);

/**
 * @class
 * Process methods for jobs
 */
export class JobProcessor {
	private jobStatus: {
		[name: string]: { running: number; locked: number } | undefined;
	} = {};

	private localQueueProcessing = 0;

	async getStatus(fullDetails = false): Promise<AgendaStatus> {
		const jobStatus = Object.keys(this.jobStatus).reduce<AgendaJobStatus>((obj, key) => {
			const status = this.jobStatus[key];
			obj[key] = {
				running: status?.running ?? 0,
				locked: status?.locked ?? 0,
				config: this.agenda.definitions[key]
			};
			return obj;
		}, {} as AgendaJobStatus);

		return {
			version: agendaVersion,
			queueName: this.agenda.attrs.name,
			totalQueueSizeDB: await this.agenda.db.getQueueSize(),
			config: {
				totalLockLimit: this.totalLockLimit,
				maxConcurrency: this.maxConcurrency,
				processEvery: this.processEvery
			},
			backend: {
				// Placeholder - will be overwritten by Agenda.getRunningStats()
				name: 'unknown',
				hasNotificationChannel: false
			},
			internal: {
				localQueueProcessing: this.localQueueProcessing
			},
			jobStatus,
			queuedJobs: !fullDetails
				? this.jobQueue.length
				: this.jobQueue.getQueue().map(job => ({
						...job.toJson(),
						canceled: job.getCanceledMessage()
					})),
			runningJobs: !fullDetails
				? this.runningJobs.length
				: this.runningJobs.map(job => ({
						...job.toJson(),
						canceled: job.getCanceledMessage()
					})),
			lockedJobs: !fullDetails
				? this.lockedJobs.length
				: this.lockedJobs.map(job => ({
						...job.toJson(),
						canceled: job.getCanceledMessage()
					}))
		};
	}

	private nextScanAt = new Date();

	private jobQueue!: JobProcessingQueue;

	private runningJobs: JobWithId[] = [];

	private lockedJobs: JobWithId[] = [];

	/**
	 * In-flight jobQueueFilling() calls. A fill's lock query can still be running at the
	 * database when stop() is called; stop() waits for these so a job such a query locks
	 * after the processor stopped is released again before stop() resolves.
	 */
	private pendingQueueFills = new Set<Promise<void>>();

	private isJobQueueFilling = new Map<string, boolean>();

	private isRunning = true;

	private processInterval?: ReturnType<typeof setInterval>;

	/**
	 * Timers armed for jobs whose nextRunAt is in the near future. Tracked so
	 * stop()/drain() can clear them - an uncleared timer keeps the event loop
	 * alive and can re-arm itself for recurring jobs, preventing process exit
	 * (see #1786).
	 */
	private nextRunTimers = new Set<ReturnType<typeof setTimeout>>();

	private notificationChannel?: NotificationChannel;

	private notificationUnsubscribe?: () => void;

	constructor(
		private agenda: Agenda,
		private maxConcurrency: number,
		private totalLockLimit: number,
		private processEvery: number,
		notificationChannel?: NotificationChannel
	) {
		this.notificationChannel = notificationChannel;
		this.jobQueue = new JobProcessingQueue(this.agenda);
		log('creating interval to call processJobs every [%dms]', processEvery);
		this.processInterval = setInterval(() => this.process(), processEvery);
		this.process();

		// Subscribe to job notifications for real-time processing
		if (this.notificationChannel) {
			log('subscribing to notification channel');
			this.notificationUnsubscribe = this.notificationChannel.subscribe(
				this.handleNotification.bind(this)
			);
		}
	}

	/**
	 * Clear all armed near-future job timers so nothing keeps the event loop
	 * alive (or restarts processing) after the processor is stopped/drained.
	 */
	private clearNextRunTimers(): void {
		for (const timer of this.nextRunTimers) {
			clearTimeout(timer);
		}
		this.nextRunTimers.clear();
	}

	stop(): JobWithId[] {
		log.extend('stop')('stop job processor', this.isRunning);
		this.isRunning = false;

		if (this.processInterval) {
			clearInterval(this.processInterval);
			this.processInterval = undefined;
		}

		this.clearNextRunTimers();

		// Unsubscribe from notifications
		if (this.notificationUnsubscribe) {
			log.extend('stop')('unsubscribing from notification channel');
			this.notificationUnsubscribe();
			this.notificationUnsubscribe = undefined;
		}

		const runningJobIds = new Set(this.runningJobs.map(job => job.attrs._id.toString()));

		// Only unlock jobs that are held locally but have not started running.
		// Running jobs keep their database locks until they complete or the lock expires.
		return this.lockedJobs.filter(job => !runningJobIds.has(job.attrs._id.toString()));
	}

	/**
	 * Cancels all running jobs: aborts their `job.signal` with the given reason and makes their
	 * touch() throw. The jobs keep their running slots until their handlers return.
	 */
	cancelRunningJobs(reason: Error): void {
		for (const job of this.runningJobs) {
			log.extend('cancelRunningJobs')('[%s:%s] canceling running job', job.attrs.name, job.attrs._id);
			job.cancel(reason);
		}
	}

	/**
	 * Waits for all currently running jobs to finish, then stops the processor.
	 * Unlike stop(), this method does not immediately return - it waits for graceful completion.
	 * @param options - Optional timeout or AbortSignal, or timeout number directly
	 * @returns Promise that resolves with drain result when complete, timed out, or aborted
	 */
	async drain(options?: number | DrainOptions): Promise<DrainResult> {
		log.extend('drain')('drain called, clearing interval for processJobs()');

		// Normalize options
		const opts: DrainOptions =
			typeof options === 'number' ? { timeout: options } : options ?? {};

		// Stop accepting new jobs and stop starting queued ones; running jobs are unaffected
		this.isRunning = false;
		if (this.processInterval) {
			clearInterval(this.processInterval);
			this.processInterval = undefined;
		}

		this.clearNextRunTimers();

		// Unsubscribe from notifications to stop receiving new job notifications
		if (this.notificationUnsubscribe) {
			log.extend('drain')('unsubscribing from notification channel');
			this.notificationUnsubscribe();
			this.notificationUnsubscribe = undefined;
		}

		const initialRunning = this.runningJobs.length;

		// If no jobs are running, resolve immediately
		if (initialRunning === 0) {
			log.extend('drain')('no running jobs, resolving immediately');
			return { completed: 0, running: 0, timedOut: false, aborted: false };
		}

		// Check if already aborted
		if (opts.signal?.aborted) {
			log.extend('drain')('signal already aborted, resolving immediately');
			return { completed: 0, running: initialRunning, timedOut: false, aborted: true };
		}

		log.extend('drain')('waiting for %d running jobs to finish', initialRunning);

		// Wait for all running jobs to complete (or timeout/abort)
		return new Promise<DrainResult>(resolve => {
			let completed = 0;
			let timeoutId: ReturnType<typeof setTimeout> | undefined;

			const cleanup = () => {
				this.agenda.off('complete', completeListener);
				if (timeoutId) {
					clearTimeout(timeoutId);
				}
				if (opts.signal) {
					opts.signal.removeEventListener('abort', abortListener);
				}
			};

			const finish = (result: DrainResult) => {
				cleanup();
				resolve(result);
			};

			const checkComplete = () => {
				if (this.runningJobs.length === 0) {
					log.extend('drain')('all jobs completed, resolving');
					finish({ completed, running: 0, timedOut: false, aborted: false });
				}
			};

			// Listen for 'complete' events from the agenda
			const completeListener = () => {
				completed++;
				// Running jobs are removed after the event is emitted,
				// so we check on next tick
				setImmediate(checkComplete);
			};

			// Handle timeout
			if (opts.timeout !== undefined) {
				timeoutId = setTimeout(() => {
					const running = this.runningJobs.length;
					log.extend('drain')('timeout reached, %d jobs still running', running);
					finish({ completed, running, timedOut: true, aborted: false });
				}, opts.timeout);
			}

			// Handle abort signal
			const abortListener = () => {
				const running = this.runningJobs.length;
				log.extend('drain')('abort signal received, %d jobs still running', running);
				finish({ completed, running, timedOut: false, aborted: true });
			};

			if (opts.signal) {
				opts.signal.addEventListener('abort', abortListener);
			}

			this.agenda.on('complete', completeListener);

			// Also check immediately in case jobs finished between our check and listener setup
			checkComplete();
		});
	}

	/**
	 * Handle incoming job notification - triggers immediate processing
	 */
	private async handleNotification(notification: JobNotification): Promise<void> {
		if (!this.isRunning) {
			log.extend('handleNotification')('JobProcessor not running, ignoring notification');
			return;
		}

		// Only process notifications for jobs we have definitions for
		if (!this.agenda.definitions[notification.jobName]) {
			log.extend('handleNotification')(
				'no definition for job [%s], ignoring notification',
				notification.jobName
			);
			return;
		}

		// Check if the job should run soon (within the next scan interval)
		if (notification.nextRunAt && notification.nextRunAt > this.nextScanAt) {
			log.extend('handleNotification')(
				'job [%s:%s] nextRunAt is after nextScanAt, will be picked up by regular scan',
				notification.jobName,
				notification.jobId
			);
			return;
		}

		log.extend('handleNotification')(
			'received notification for job [%s:%s], triggering immediate queue fill',
			notification.jobName,
			notification.jobId
		);

		// Fill the queue for this job type and process
		await this.jobQueueFilling(notification.jobName);
		this.jobProcessing();
	}

	// processJobs
	async process(): Promise<void> {
		// Make sure an interval has actually been set
		// Prevents race condition with 'Agenda.stop' and already scheduled run
		if (!this.isRunning) {
			log.extend('process')('JobProcessor got stopped already, returning');
			return;
		}

		log.extend('process')('starting to process jobs');

		// Go through each jobName set in 'Agenda.process' and fill the queue with the next jobs
		await Promise.all(
			Object.keys(this.agenda.definitions).map(async jobName => {
				log.extend('process')('queuing up job to process: [%s]', jobName);
				await this.jobQueueFilling(jobName);
			})
		);
		this.jobProcessing();
	}

	/**
	 * Returns true if a job of the specified name can be locked.
	 * Considers maximum locked jobs at any time if self._lockLimit is > 0
	 * Considers maximum locked jobs of the specified name at any time if jobDefinition.lockLimit is > 0
	 * @param {String} name name of job to check if we should lock or not
	 * @returns {boolean} whether or not you should lock job
	 */
	shouldLock(name: string): boolean {
		const jobDefinition = this.agenda.definitions[name];
		let shouldLock = true;
		// global lock limit
		if (this.totalLockLimit && this.lockedJobs.length >= this.totalLockLimit) {
			shouldLock = false;
		}

		// job specific lock limit
		const status = this.jobStatus[name];
		if (jobDefinition.lockLimit && status && status.locked >= jobDefinition.lockLimit) {
			shouldLock = false;
		}

		log.extend('shouldLock')(
			'job [%s] lock status: shouldLock = %s',
			name,
			shouldLock,
			`${status?.locked} >= ${jobDefinition?.lockLimit}`,
			`${this.lockedJobs.length} >= ${this.totalLockLimit}`
		);
		return shouldLock;
	}

	/**
	 * Internal method that adds a job to be processed to the local queue
	 * @param job - Job to enqueue
	 */
	private enqueueJob(job: Job): void {
		this.jobQueue.insert(job);
	}

	private async findAndLockNextJob(
		jobName: string,
		definition: JobDefinition
	): Promise<JobWithId | undefined> {
		const lockDeadline = new Date(Date.now().valueOf() - definition.lockLifetime);
		log.extend('findAndLockNextJob')(
			`looking for lockable jobs for ${jobName} (lock dead line = ${lockDeadline})`
		);

		// Find ONE and ONLY ONE job and set the 'lockedAt' time so that job begins to be processed
		const result = await this.agenda.db.getNextJobToRun(
			jobName,
			this.nextScanAt,
			lockDeadline,
			undefined,
			{ lastModifiedBy: this.agenda.attrs.name || undefined }
		);

		if (result) {
			log.extend('findAndLockNextJob')(
				'found a job available to lock, creating a new job on Agenda with id [%s]',
				result._id
			);
			return new Job(this.agenda, result, true) as JobWithId;
		}

		return undefined;
	}

	/**
	 * Internal method used to fill a queue with jobs that can be run
	 * @param {String} name fill a queue with specific job name
	 * @returns {undefined}
	 */
	private jobQueueFilling(name: string): Promise<void> {
		const fill = this.fillQueue(name).finally(() => {
			this.pendingQueueFills.delete(fill);
		});
		this.pendingQueueFills.add(fill);
		return fill;
	}

	/**
	 * Wait until no queue fill is in flight anymore (used by Agenda.stop()).
	 */
	async waitForPendingQueueFills(): Promise<void> {
		while (this.pendingQueueFills.size > 0) {
			await Promise.allSettled([...this.pendingQueueFills]);
		}
	}

	private async fillQueue(name: string): Promise<void> {
		if (!this.isRunning) {
			log.extend('jobQueueFilling')('JobProcessor stopped, not filling queue for [%s]', name);
			return;
		}

		this.isJobQueueFilling.set(name, true);

		try {
			// Don't lock because of a limit we have set (lockLimit, etc)
			if (!this.shouldLock(name)) {
				log.extend('jobQueueFilling')('lock limit reached in queue filling for [%s]', name);
				return;
			}

			// Set the date of the next time we are going to run _processEvery function
			const now = new Date();
			this.nextScanAt = new Date(now.valueOf() + this.processEvery);

			// For this job name, find the next job to run and lock it!
			const job = await this.findAndLockNextJob(name, this.agenda.definitions[name]);

			// Still have the job?
			// 1. Add it to lock list
			// 2. Add count of locked jobs
			// 3. Queue the job to actually be run now that it is locked
			// 4. Recursively run this same method we are in to check for more available jobs of same type!
			if (job) {
				if (job.attrs.name !== name) {
					throw new Error(
						`got different job name: ${job.attrs.name} (actual) !== ${name} (expected)`
					);
				}

				// The processor may have been stopped while the lock query was in flight.
				// stop() has already collected (and is unlocking) the jobs it knew about,
				// so release this one ourselves instead of leaking its lock.
				if (!this.isRunning) {
					log.extend('jobQueueFilling')(
						'JobProcessor stopped while locking [%s:%s], releasing lock',
						name,
						job.attrs._id
					);
					await this.agenda.db.unlockJob(job.attrs);
					return;
				}

				// Before en-queing job make sure we haven't exceed our lock limits
				if (!this.shouldLock(name)) {
					log.extend('jobQueueFilling')(
						'lock limit reached before job was returned. Releasing lock on [%s]',
						name
					);
					await this.agenda.db.unlockJob(job.attrs);
					return;
				}

				log.extend('jobQueueFilling')(
					'[%s:%s] job locked while filling queue',
					name,
					job.attrs._id
				);
				this.agenda.logJobEvent({
					level: 'debug',
					event: 'locked',
					jobId: job.attrs._id?.toString(),
					jobName: name,
					message: 'job locked'
				});
				this.updateStatus(name, 'locked', +1);
				this.lockedJobs.push(job);

				this.enqueueJob(job);
				await this.jobQueueFilling(name);
			} else {
				log.extend('jobQueueFilling')('Cannot lock job [%s]', name);
			}
		} catch (error) {
			log.extend('jobQueueFilling')('[%s] job lock failed while filling queue', name, error);
			this.agenda.emit('error', error);
		} finally {
			this.isJobQueueFilling.delete(name);
		}
	}

	/**
	 * Internal method that processes any jobs in the local queue (array)
	 * handledJobs keeps list of already processed jobs
	 * @returns {undefined}
	 */
	private async jobProcessing(handledJobs: JobParameters['_id'][] = []) {
		// Once stopped (stop()/drain()), queued jobs are not touched anymore: their locks were
		// handed back to Agenda.stop()/drain() for release. A running job that completes
		// during a drain must not start one of them.
		if (!this.isRunning) {
			return;
		}

		// Ensure we have jobs
		if (this.jobQueue.length === 0) {
			return;
		}

		this.localQueueProcessing += 1;

		try {
			const now = new Date();

			// Check if there is any job that is not blocked by concurrency
			const job = this.jobQueue.returnNextConcurrencyFreeJob(this.jobStatus, handledJobs);

			if (!job) {
				log.extend('jobProcessing')('[%s:%s] there is no job to process');
				return;
			}

			this.jobQueue.remove(job);

			let isExpired: boolean;
			try {
				isExpired = await job.isExpired();
			} catch (error) {
				// Checking lock expiration failed (for example, a transient backend error or a
				// job removed from the database before starting). Drop local lock tracking so we
				// do not leak a lock slot, and report the error via 'error' instead of leaving
				// an unhandled promise rejection (jobProcessing is invoked fire-and-forget).
				log.extend('jobProcessing')(
					'[%s:%s] failed to check lock expiration, dropping job',
					job.attrs.name,
					job.attrs._id,
					error
				);
				const lockedJobIndex = this.lockedJobs.indexOf(job);
				if (lockedJobIndex !== -1) {
					this.lockedJobs.splice(lockedJobIndex, 1);
					this.updateStatus(job.attrs.name, 'locked', -1);
				}
				if (this.isRunning) {
					this.agenda.emit('error', error instanceof Error ? error : new Error(String(error)));
				}
				handledJobs.push(job.attrs._id);
				if (this.isRunning && this.localQueueProcessing < this.maxConcurrency) {
					setImmediate(() => this.jobProcessing(handledJobs));
				}
				return;
			}

			// stop()/drain() may have run while isExpired() awaited the database.
			if (!this.isRunning) {
				return;
			}

			if (!isExpired) {
				// check if job has expired (and therefore probably got picked up again by another queue in the meantime)
				// before it even has started to run

				log.extend('jobProcessing')(
					'[%s:%s] there is a job to process (priority = %d)',
					job.attrs.name,
					job.attrs._id,
					job.attrs.priority,
					job.gotTimerToExecute
				);

				// If the 'nextRunAt' time is older than the current time, run the job
				// Otherwise, setTimeout that gets called at the time of 'nextRunAt'
				if (!job.attrs.nextRunAt || job.attrs.nextRunAt <= now) {
					log.extend('jobProcessing')(
						'[%s:%s] nextRunAt is in the past, run the job immediately',
						job.attrs.name,
						job.attrs._id
					);
					this.runOrRetry(job);
				} else {
					const runIn = job.attrs.nextRunAt.getTime() - now.getTime();
					if (runIn > this.processEvery) {
						// this job is not in the near future, remove it (it will be picked up later)
						log.extend('runOrRetry')(
							'[%s:%s] job is too far away, freeing it up',
							job.attrs.name,
							job.attrs._id
						);
						let lockedJobIndex = this.lockedJobs.indexOf(job);
						if (lockedJobIndex === -1) {
							// lookup by id
							lockedJobIndex = this.lockedJobs.findIndex(
								j => j.attrs._id?.toString() === job.attrs._id?.toString()
							);
						}
						if (lockedJobIndex === -1) {
							throw new Error(`cannot find job ${job.attrs._id} in locked jobs queue?`);
						}

						this.lockedJobs.splice(lockedJobIndex, 1);
						this.updateStatus(job.attrs.name, 'locked', -1);
						// Release the database lock as well. Otherwise a job that was
						// locked via the expired-lock recovery path while its nextRunAt
						// is still in the future gets re-locked on every scan and never
						// reaches its run time.
						this.agenda.db.unlockJob(job.attrs).catch(error => {
							log.extend('runOrRetry')(
								'[%s:%s] failed to release lock on a job that is too far away',
								job.attrs.name,
								job.attrs._id,
								error
							);
							this.agenda.emit('error', error instanceof Error ? error : new Error(String(error)));
						});
					} else {
						log.extend('jobProcessing')(
							'[%s:%s] nextRunAt is in the future, calling setTimeout(%d)',
							job.attrs.name,
							job.attrs._id,
							runIn
						);
						// re add to queue (puts it at the right position in the queue)
						this.jobQueue.insert(job);
						// ensure every job gets a timer to run at the near future time (but also ensure this time is set only once)
						// Only arm while the processor is active (processInterval is cleared
						// by stop()/drain()), so completing jobs cannot re-arm timers during
						// teardown.
						if (!job.gotTimerToExecute && this.processInterval) {
							job.gotTimerToExecute = true;
							const timer = setTimeout(
								() => {
									this.nextRunTimers.delete(timer);
									this.jobProcessing();
								},
								runIn > MAX_SAFE_32BIT_INTEGER ? MAX_SAFE_32BIT_INTEGER : runIn
							); // check if runIn is higher than unsined 32 bit int, if so, use this time to recheck,
							// because setTimeout will run in an overflow otherwise and reprocesses immediately
							// Track the timer so stop()/drain() can clear it, and unref it so
							// an armed timer alone never blocks process exit (#1786).
							timer.unref?.();
							this.nextRunTimers.add(timer);
						}
					}
				}
			} else {
				// The lock expired while the job waited in the local queue, so it is not ours anymore
				// (the expired-lock recovery re-locks it). Forget it locally as well, otherwise it keeps
				// counting against lockLimit and the job type is never locked again by this worker.
				log.extend('jobProcessing')(
					'[%s:%s] lock expired while waiting in the local queue, dropping it',
					job.attrs.name,
					job.attrs._id
				);
				const lockedJobIndex = this.lockedJobs.indexOf(job);
				if (lockedJobIndex !== -1) {
					this.lockedJobs.splice(lockedJobIndex, 1);
					this.updateStatus(job.attrs.name, 'locked', -1);
				}
			}

			handledJobs.push(job.attrs._id);

			if (job && this.localQueueProcessing < this.maxConcurrency) {
				// additionally run again and check if there are more jobs that we can process right now (as long concurrency not reached)
				setImmediate(() => this.jobProcessing(handledJobs));
			}
		} finally {
			this.localQueueProcessing -= 1;
		}
	}

	/**
	 * Internal method that tries to run a job and if it fails, retries again!
	 * @returns {boolean} processed a job or not
	 */
	private async runOrRetry(job: JobWithId): Promise<void> {
		if (!this.isRunning) {
			// const a = new Error();
			// console.log('STACK', a.stack);
			log.extend('runOrRetry')(
				'JobProcessor got stopped already while calling runOrRetry, returning!'
			);
			return;
		}

		const jobDefinition = this.agenda.definitions[job.attrs.name];
		const status = this.jobStatus[job.attrs.name];

		if (
			(!jobDefinition.concurrency || !status || status.running < jobDefinition.concurrency) &&
			this.runningJobs.length < this.maxConcurrency
		) {
			// Add to local "running" queue
			this.runningJobs.push(job);
			this.updateStatus(job.attrs.name, 'running', 1);

			let jobIsRunning = true;
			let cancelWatchdogDelay: (() => void) | undefined;
			let runPromise: Promise<void> | undefined;
			try {
				log.extend('runOrRetry')('[%s:%s] processing job', job.attrs.name, job.attrs._id);

				// check if the job is still alive
				const checkIfJobIsStillAlive = async () => {
					// check every "this.agenda.definitions[job.attrs.name].lockLifetime / 2"" (or at mininum every processEvery)
					const timeout = Math.max(
						this.processEvery / 2,
						this.agenda.definitions[job.attrs.name].lockLifetime / 2
					);
					do {
						const watchdogDelay = cancellableDelay(timeout);
						cancelWatchdogDelay = watchdogDelay.cancel;
						await watchdogDelay.promise;
						cancelWatchdogDelay = undefined;
						// when job is not running anymore, just finish
						if (!jobIsRunning) {
							log.extend('runOrRetry')(
								'[%s:%s] checkIfJobIsStillAlive detected job is not running anymore. stopping check.',
								job.attrs.name,
								job.attrs._id
							);
							return;
						}

						if (await job.isExpired()) {
							log.extend('runOrRetry')(
								'[%s:%s] checkIfJobIsStillAlive detected an expired job, killing it.',
								job.attrs.name,
								job.attrs._id
							);
							this.agenda.logJobEvent({
								level: 'warn',
								event: 'expired',
								jobId: job.attrs._id?.toString(),
								jobName: job.attrs.name,
								message: `job expired (lock lifetime exceeded)`
							});

							throw new Error(
								`execution of '${job.attrs.name}' canceled, execution took more than ${
									this.agenda.definitions[job.attrs.name].lockLifetime
								}ms. Call touch() for long running jobs to keep them alive.`
							);
						}

						if (!job.attrs.lockedAt) {
							log.extend('runOrRetry')(
								'[%s:%s] checkIfJobIsStillAlive detected a job without a lockedAt value, killing it.',
								job.attrs.name,
								job.attrs._id
							);

							throw new Error(
								`execution of '${job.attrs.name}' canceled, no lockedAt date found. Ensure to call touch() for long running jobs to keep them alive.`
							);
						}
					} while (jobIsRunning);
				};
				// CALL THE ACTUAL METHOD TO PROCESS THE JOB!!!
				runPromise = job.run();
				await Promise.race([runPromise, checkIfJobIsStillAlive()]);

				log.extend('runOrRetry')(
					'[%s:%s] processing job successfull',
					job.attrs.name,
					job.attrs._id
				);

				// Job isn't in running jobs so throw an error
				if (!this.runningJobs.includes(job)) {
					log.extend('runOrRetry')(
						'[%s] callback was called, job must have been marked as complete already',
						job.attrs._id
					);
					throw new Error(
						`callback already called - job ${job.attrs.name} already marked complete`
					);
				}
			} catch (error) {
				if (error instanceof JobLockLostError) {
					// Job.run() found at start that the lock is not ours anymore: it expired while the
					// job waited in the local queue and another worker re-locked the job (that worker
					// runs it), or the job was unlocked or removed. Not a failure of the job: skip it.
					log.extend('runOrRetry')(
						'[%s:%s] lock no longer held at start, skipping',
						job.attrs.name,
						job.attrs._id
					);
					this.agenda.logJobEvent({
						level: 'warn',
						event: 'expired',
						jobId: job.attrs._id?.toString(),
						jobName: job.attrs.name,
						message: 'lock no longer held when the job was about to start; skipped'
					});
				} else {
					job.cancel(error instanceof Error ? error : undefined);
					log.extend('runOrRetry')(
						'[%s:%s] processing job failed',
						job.attrs.name,
						job.attrs._id,
						error
					);
					this.agenda.logJobEvent({
						level: 'error',
						event: 'fail',
						jobId: job.attrs._id?.toString(),
						jobName: job.attrs.name,
						message: `job processing error: ${error instanceof Error ? error.message : String(error)}`,
						error: error instanceof Error ? error.message : String(error)
					});
					this.agenda.emit('error', error instanceof Error ? error : new Error(String(error)));

					// The watchdog gave up on the job (its lock expired), but an in-process handler
					// cannot be stopped by force: job.cancel() aborted job.signal and makes touch()
					// throw, and the handler is expected to wind down. Until job.run() settles the
					// handler is still running here, so it keeps its running/locked slot: freeing it
					// now would let this worker exceed its concurrency limits. A handler that ignores
					// the signal and never returns keeps its slot until the process restarts.
					if (runPromise) {
						log.extend('runOrRetry')(
							'[%s:%s] waiting for the canceled job to settle',
							job.attrs.name,
							job.attrs._id
						);
						await runPromise.catch(() => undefined);
					}
				}
			} finally {
				jobIsRunning = false;
				cancelWatchdogDelay?.();

				// Remove the job from the running queue
				let runningJobIndex = this.runningJobs.indexOf(job);
				if (runningJobIndex === -1) {
					// lookup by id
					runningJobIndex = this.runningJobs.findIndex(
						j => j.attrs._id?.toString() === job.attrs._id?.toString()
					);
				}
				if (runningJobIndex === -1) {
					// eslint-disable-next-line no-unsafe-finally
					throw new Error(`cannot find job ${job.attrs._id} in running jobs queue?`);
				}
				this.runningJobs.splice(runningJobIndex, 1);
				this.updateStatus(job.attrs.name, 'running', -1);

				// Remove the job from the locked queue
				let lockedJobIndex = this.lockedJobs.indexOf(job);
				if (lockedJobIndex === -1) {
					// lookup by id
					lockedJobIndex = this.lockedJobs.findIndex(
						j => j.attrs._id?.toString() === job.attrs._id?.toString()
					);
				}
				if (lockedJobIndex === -1) {
					// eslint-disable-next-line no-unsafe-finally
					throw new Error(`cannot find job ${job.attrs._id} in locked jobs queue?`);
				}
				this.lockedJobs.splice(lockedJobIndex, 1);
				this.updateStatus(job.attrs.name, 'locked', -1);
			}

			// Re-process jobs now that one has finished
			setImmediate(() => this.jobProcessing());
			return;
		}

		// Run the job later
		log.extend('runOrRetry')(
			'[%s:%s] concurrency preventing immediate run, pushing job to top of queue',
			job.attrs.name,
			job.attrs._id
		);
		this.enqueueJob(job);
	}

	private updateStatus(name: string, key: 'locked' | 'running', number: -1 | 1) {
		if (!this.jobStatus[name]) {
			this.jobStatus[name] = {
				locked: 0,
				running: 0
			};
		}

		this.jobStatus[name]![key] += number;
	}
}
