import date from 'date.js';
import debug from 'debug';
import { ChildProcess, fork } from 'child_process';
import type { Agenda } from './index.js';
import type { DefinitionProcessor } from './types/JobDefinition.js';
import { JobParameters, datefields, TJobDatefield, JobId, DebounceOptions } from './types/JobParameters.js';
import { JobPriority, parsePriority } from './utils/priority.js';
import { computeFromInterval, computeFromRepeatAt } from './utils/nextRunAt.js';
import { applyAllDateConstraints } from './utils/dateConstraints.js';
import type { BackoffContext } from './utils/backoff.js';

const log = debug('agenda:job');

/**
 * Thrown when a write that requires this worker to hold the job's lock finds that it no longer
 * does: the lock expired and another worker re-locked the job, or the job was unlocked or removed.
 * The job must not keep running on this worker then.
 */
export class JobLockLostError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'JobLockLostError';
	}
}

/**
 * @class
 */
export class Job<DATA = unknown | void> {
	readonly attrs: JobParameters<DATA>;

	/** this flag is set, if a job got canceled (e.g. due to a timeout or other exception).
	 * touch() checks it and throws when the job got canceled; handlers can observe the
	 * cancellation through `job.signal`.
	 */
	private canceled?: Error | true;

	/** Set by the end write of run(): the lock is released, touch() must not take it again. */
	private runEnded = false;

	/**
	 * The nextRunAt the start write of the current run stored. touch() and the end write pass
	 * it as expectedNextRunAt, so a save() during the run that rescheduled the job (debounced
	 * or unique) keeps its nextRunAt instead of being overwritten with the start value.
	 * Undefined outside a run, where writes stay unconditional.
	 */
	private nextRunAtAtRunStart?: Date | null;

	getCanceledMessage() {
		return typeof this.canceled === 'object'
			? this.canceled?.message || this.canceled
			: this.canceled;
	}

	private forkedChild?: ChildProcess;

	/**
	 * Writes that move this job's lock (start, touch(), end) run one after another, so that each
	 * compare-and-set expects the lockedAt the previous one wrote, even when touch() is called
	 * without awaiting it.
	 */
	private lockWrites: Promise<unknown> = Promise.resolve();

	private serializeLockWrite<T>(write: () => Promise<T>): Promise<T> {
		const result = this.lockWrites.then(write);
		this.lockWrites = result.catch(() => undefined);
		return result;
	}

	private abortController?: AbortController;

	/**
	 * Aborted when this job run is canceled: when its lock expires while it runs (lock lifetime
	 * exceeded without a touch()), when agenda.stop() is called, or when agenda.drain() times out
	 * or is aborted. The abort reason is the cancel error.
	 *
	 * Agenda cannot stop an in-process handler by force. A long running handler should pass the
	 * signal to APIs that accept one (fetch, timers/promises, stream pipelines, ...) or check
	 * `signal.aborted` / call `signal.throwIfAborted()` between steps, and stop its work: once the
	 * lock is gone another worker may already run the same job.
	 */
	get signal(): AbortSignal {
		this.abortController ??= new AbortController();
		return this.abortController.signal;
	}

	cancel(error?: Error) {
		this.canceled = error || true;
		this.abortController ??= new AbortController();
		if (!this.abortController.signal.aborted) {
			this.abortController.abort(
				error ?? new Error(`job ${this.attrs.name} (${this.attrs._id}) got canceled`)
			);
		}
		if (this.forkedChild) {
			try {
				this.forkedChild.send('cancel');
				log('canceled child', this.attrs.name, this.attrs._id);
			} catch {
				log('cannot send cancel to child');
			}
		}
	}

	/** internal variable to ensure a job does not set unlimited numbers of setTimeouts if the job is not processed
	 * immediately */
	gotTimerToExecute!: boolean;

	/**
	 * creates a new job object
	 * @param agenda
	 * @param args
	 * @param byJobProcessor
	 */
	constructor(
		agenda: Agenda,
		args: Partial<JobParameters<void>> & {
			name: string;
			type: 'normal' | 'single';
		},
		byJobProcessor?: boolean
	);
	constructor(
		agenda: Agenda,
		args: Partial<JobParameters<DATA>> & {
			name: string;
			type: 'normal' | 'single';
			data: DATA;
		},
		byJobProcessor?: boolean
	);
	constructor(
		readonly agenda: Agenda,
		args: Partial<JobParameters<DATA>> & {
			name: string;
			type: 'normal' | 'single';
			data: DATA;
		},
		private readonly byJobProcessor = false
	) {
		this.attrs = {
			...args,
			// Set defaults if undefined
			nextRunAt: args.nextRunAt === undefined ? new Date() : args.nextRunAt,
			priority: parsePriority(args.priority),
			type: args.type
		} as JobParameters<DATA>;
	}

	/**
	 * Fields managed by the job processor that should not be saved by user code.
	 * These are excluded in save() to prevent race conditions between user code and the processor.
	 */
	private static readonly PROCESSOR_MANAGED_FIELDS = new Set([
		'lockedAt',
		'lastRunAt',
		'lastFinishedAt',
		'failedAt',
		'failCount',
		'failReason',
		'progress'
	]);

	/**
	 * Given a job, turn it into an JobParameters object
	 * @param excludeProcessorFields - If true, excludes fields managed by the job processor
	 */
	toJson(excludeProcessorFields = false): JobParameters {
		const result = {} as JobParameters;
		const attrs = this.attrs as unknown as Record<string, unknown>;

		for (const key of Object.keys(attrs)) {
			if (Object.hasOwnProperty.call(attrs, key)) {
				// Skip processor-managed fields if requested
				if (excludeProcessorFields && Job.PROCESSOR_MANAGED_FIELDS.has(key)) {
					continue;
				}
				(result as unknown as Record<string, unknown>)[key] =
					datefields.includes(key as TJobDatefield) && attrs[key]
						? new Date(attrs[key] as string | number | Date)
						: attrs[key];
			}
		}

		return result;
	}

	/**
	 * Sets a job to repeat every X amount of time
	 * @param interval
	 * @param options
	 */
	repeatEvery(
		interval: string | number,
		options: { timezone?: string; skipImmediate?: boolean } = {}
	): this {
		this.attrs.repeatInterval = interval;
		this.attrs.repeatTimezone = options.timezone;
		if (options.skipImmediate) {
			// Set the lastRunAt time to the nextRunAt so that the new nextRunAt will be computed in reference to the current value.
			this.attrs.lastRunAt = this.attrs.nextRunAt || new Date();
			this.computeNextRunAt();
			this.attrs.lastRunAt = undefined;
		} else {
			this.computeNextRunAt();
		}

		return this;
	}

	/**
	 * Sets a job to repeat at a specific time
	 * @param time
	 */
	repeatAt(time: string): this {
		this.attrs.repeatAt = time;
		return this;
	}

	/**
	 * Sets the start date for the job.
	 * The job will not run before this date.
	 * @param date - The start date (Date object or string parseable by Date constructor)
	 */
	startDate(dateInput: Date | string): this {
		const d = new Date(dateInput);
		if (Number.isNaN(d.getTime())) {
			throw new Error(`Invalid start date: ${dateInput}`);
		}
		this.attrs.startDate = d;
		return this;
	}

	/**
	 * Sets the end date for the job.
	 * The job will not run after this date (nextRunAt will be set to null).
	 * @param date - The end date (Date object or string parseable by Date constructor)
	 */
	endDate(dateInput: Date | string): this {
		const d = new Date(dateInput);
		if (Number.isNaN(d.getTime())) {
			throw new Error(`Invalid end date: ${dateInput}`);
		}
		this.attrs.endDate = d;
		return this;
	}

	/**
	 * Sets the days of the week to skip.
	 * The job will not run on these days.
	 * @param days - Array of days to skip (0 = Sunday, 1 = Monday, ..., 6 = Saturday)
	 */
	skipDays(days: number[]): this {
		// Validate days
		for (const day of days) {
			if (day < 0 || day > 6 || !Number.isInteger(day)) {
				throw new Error(`Invalid skip day: ${day}. Must be an integer 0-6 (0=Sunday, 6=Saturday)`);
			}
		}
		this.attrs.skipDays = [...new Set(days)]; // Remove duplicates
		return this;
	}

	/**
	 * if set, a job is forked via node child process and runs in a seperate/own
	 * thread
	 * @param enableForkMode
	 */
	forkMode(enableForkMode: boolean): this {
		this.attrs.fork = enableForkMode;
		return this;
	}

	/**
	 * Prevents the job from running
	 */
	disable(): this {
		this.attrs.disabled = true;
		return this;
	}

	/**
	 * Allows job to run
	 */
	enable(): this {
		this.attrs.disabled = false;
		return this;
	}

	/**
	 * Data to ensure is unique for job to be created
	 * @param unique
	 * @param opts
	 */
	unique(
		unique: Required<JobParameters<DATA>>['unique'],
		opts?: JobParameters['uniqueOpts']
	): this {
		this.attrs.unique = unique;
		// Don't clobber previously-set uniqueOpts (e.g. a debounce config applied via
		// .debounce()) when unique() is called without explicit opts.
		this.attrs.uniqueOpts = opts ?? this.attrs.uniqueOpts;
		return this;
	}

	/**
	 * Configure debounce behavior for this job.
	 * Debouncing delays job execution and resets the timer on subsequent saves,
	 * ensuring the job only runs once after a quiet period.
	 *
	 * IMPORTANT: Requires a unique constraint to be set via `.unique()`.
	 * The unique constraint identifies which jobs should be debounced together.
	 *
	 * @param delay - Debounce window in milliseconds
	 * @param options - Optional configuration (maxWait, strategy)
	 *
	 * @example
	 * ```ts
	 * // Basic trailing debounce - execute 2s after last save
	 * await agenda.create('updateIndex', { entityId: 123 })
	 *   .unique({ 'data.entityId': 123 })
	 *   .debounce(2000)
	 *   .save();
	 *
	 * // With maxWait - guarantee execution within 30s
	 * await agenda.create('syncUser', { userId: 456 })
	 *   .unique({ 'data.userId': 456 })
	 *   .debounce(5000, { maxWait: 30000 })
	 *   .save();
	 *
	 * // Leading strategy - execute immediately, ignore subsequent calls
	 * await agenda.create('notify', { channel: '#alerts' })
	 *   .unique({ 'data.channel': '#alerts' })
	 *   .debounce(60000, { strategy: 'leading' })
	 *   .save();
	 * ```
	 */
	debounce(
		delay: number,
		options?: { maxWait?: number; strategy?: 'trailing' | 'leading' }
	): this {
		const debounceOpts: DebounceOptions = {
			delay,
			maxWait: options?.maxWait,
			strategy: options?.strategy ?? 'trailing'
		};

		this.attrs.uniqueOpts = {
			...this.attrs.uniqueOpts,
			debounce: debounceOpts
		};

		return this;
	}

	/**
	 * Schedules a job to run at specified time.
	 * Date constraints (startDate, endDate, skipDays) are applied if set.
	 * @param time
	 */
	schedule(time: string | Date): this {
		const d = new Date(time);

		let nextRunAt: Date | null = Number.isNaN(d.getTime()) ? date(time as string) : d;

		// Apply date constraints if any are set
		if (this.attrs.startDate || this.attrs.endDate || this.attrs.skipDays) {
			nextRunAt = applyAllDateConstraints(nextRunAt, {
				startDate: this.attrs.startDate,
				endDate: this.attrs.endDate,
				skipDays: this.attrs.skipDays,
				timezone: this.attrs.repeatTimezone
			});
		}

		this.attrs.nextRunAt = nextRunAt;

		return this;
	}

	/**
	 * Sets priority of the job
	 * @param priority priority of when job should be queued
	 */
	priority(priority: JobPriority): this {
		this.attrs.priority = parsePriority(priority);
		return this;
	}

	/**
	 * Fails the job with a reason (error) specified
	 *
	 * @param reason
	 */
	fail(reason: Error | string): this {
		this.attrs.failReason = reason instanceof Error ? reason.message : reason;
		this.attrs.failCount = (this.attrs.failCount || 0) + 1;
		const now = new Date();
		this.attrs.failedAt = now;
		this.attrs.lastFinishedAt = now;
		log(
			'[%s:%s] fail() called [%d] times so far',
			this.attrs.name,
			this.attrs._id,
			this.attrs.failCount
		);
		return this;
	}

	private async fetchStatus(): Promise<void> {
		const result = await this.agenda.db.queryJobs({ id: this.attrs._id?.toString() });
		if (!result.jobs || result.jobs.length === 0) {
			// @todo: should we just return false instead? a finished job could have been removed from database,
			// and then this would throw...
			throw new Error(`job with id ${this.attrs._id} not found in database`);
		}

		this.attrs.lastRunAt = result.jobs[0].lastRunAt;
		this.attrs.lockedAt = result.jobs[0].lockedAt;
		this.attrs.lastFinishedAt = result.jobs[0].lastFinishedAt;
	}

	/**
	 * A job is running if:
	 * (lastRunAt exists AND lastFinishedAt does not exist)
	 * OR
	 * (lastRunAt exists AND lastFinishedAt exists but the lastRunAt is newer [in time] than lastFinishedAt)
	 * @returns Whether or not job is running at the moment (true for running)
	 */
	async isRunning(): Promise<boolean> {
		if (!this.byJobProcessor || this.attrs.fork) {
			// we have no job definition, therfore we are not the job processor, but a client call
			// so we get the real state from database
			await this.fetchStatus();
		}

		if (!this.attrs.lastRunAt) {
			return false;
		}

		if (!this.attrs.lastFinishedAt) {
			return true;
		}

		if (
			this.attrs.lockedAt &&
			this.attrs.lastRunAt.getTime() > this.attrs.lastFinishedAt.getTime()
		) {
			return true;
		}

		return false;
	}

	/**
	 * Saves a job to database
	 */
	async save(): Promise<Job> {
		if (this.agenda.forkedWorker) {
			const warning = new Error('calling save() on a Job during a forkedWorker has no effect!');
			log('WARNING: %s %s', warning.message, warning.stack);
			return this as Job;
		}
		// ensure db connection is ready
		await this.agenda.ready;

		// save() is only called by user code (the job processor uses saveJobState() directly),
		// so we always exclude processor-managed fields to prevent race conditions
		const result = await this.agenda.db.saveJob(this.toJson(true), {
			lastModifiedBy: this.agenda.attrs.name || undefined
		});
		// Update attrs from result
		this.attrs._id = result._id;
		this.attrs.nextRunAt = result.nextRunAt;
		this.attrs.debounceStartedAt = result.debounceStartedAt;

		// Publish notification for real-time processing if channel is configured
		if (this.agenda.hasNotificationChannel()) {
			await this.agenda.publishJobNotification(this);
		}

		return this as Job;
	}

	/**
	 * Remove the job from database
	 */
	remove(): Promise<number> {
		return this.agenda.cancel({ id: this.attrs._id });
	}

	async isDead(): Promise<boolean> {
		return this.isExpired();
	}

	async isExpired(): Promise<boolean> {
		if (!this.byJobProcessor || this.attrs.fork) {
			// we have no job definition, therfore we are not the job processor, but a client call
			// so we get the real state from database
			await this.fetchStatus();
		}

		const definition = this.agenda.definitions[this.attrs.name];

		// In a distributed setup the job's handler may not be registered in this
		// process (e.g. an API/scheduler process), so `definition` can be undefined.
		// Fall back to the agenda-wide default lock lifetime instead of dereferencing.
		const lockLifetime = definition?.lockLifetime ?? this.agenda.attrs.defaultLockLifetime;

		const lockDeadline = new Date(Date.now() - lockLifetime);

		// This means a job has "expired", as in it has not been "touched" within the lockoutTime
		// Remove from local lock
		if (this.attrs.lockedAt && this.attrs.lockedAt < lockDeadline) {
			return true;
		}
		return false;
	}

	/**
	 * Updates "lockedAt" time so the job does not get picked up again
	 * @param progress 0 to 100
	 * @throws JobLockLostError if the lock is no longer this worker's, including after the run ended
	 */
	async touch(progress?: number): Promise<void> {
		if (this.canceled) {
			throw new Error(`job ${this.attrs.name} got canceled already: ${this.canceled}!`);
		}

		await this.serializeLockWrite(async () => {
			// The run released the lock: writing lockedAt now would lock the job again.
			if (this.runEnded) {
				throw new JobLockLostError(
					`job ${this.attrs.name} (${this.attrs._id}) has finished, its lock was released`
				);
			}
			// The lock we hold. A touch on a job that is not locked (e.g. one loaded with
			// agenda.queryJobs) stays an unconditional write.
			const heldLockedAt = this.attrs.lockedAt;
			const previousProgress = this.attrs.progress;
			this.attrs.lockedAt = new Date();
			// Only update progress when a value is supplied; bare touch() (keep-alive)
			// must not wipe a previously reported progress value.
			if (progress !== undefined) {
				this.attrs.progress = progress;
			}

			let saved: void | boolean;
			try {
				saved = await this.agenda.db.saveJobState(this.attrs, {
					lastModifiedBy: this.agenda.attrs.name || undefined,
					expectedLockedAt: heldLockedAt,
					expectedNextRunAt: this.nextRunAtAtRunStart
				});
			} catch (error) {
				// A failed write usually did not land: keep expecting the lock the database still has,
				// so the next touch() and the end write can still match it.
				this.attrs.lockedAt = heldLockedAt;
				if (progress !== undefined) {
					this.attrs.progress = previousProgress;
				}
				throw error;
			}
			if (saved === false) {
				this.attrs.lockedAt = heldLockedAt;
				if (progress !== undefined) {
					this.attrs.progress = previousProgress;
				}
				throw new JobLockLostError(
					`job ${this.attrs.name} (${this.attrs._id}) lost its lock: it was re-locked by another worker, unlocked or removed`
				);
			}
		});

		// Emit progress events locally and publish notification if progress was provided
		if (progress !== undefined) {
			this.agenda.emit('progress', this);
			this.agenda.emit(`progress:${this.attrs.name}`, this);
			this.agenda.publishJobStateNotification(this, 'progress', {
				progress
			});
		}
	}

	private computeNextRunAt() {
		try {
			if (this.attrs.repeatInterval) {
				const nextRunAt = computeFromInterval(this.attrs);
				this.attrs.nextRunAt = nextRunAt;
				if (nextRunAt) {
					log(
						'[%s:%s] nextRunAt set to [%s]',
						this.attrs.name,
						this.attrs._id,
						nextRunAt.toISOString()
					);
				} else {
					log(
						'[%s:%s] nextRunAt set to null (date constraints)',
						this.attrs.name,
						this.attrs._id
					);
				}
			} else if (this.attrs.repeatAt) {
				const nextRunAt = computeFromRepeatAt(this.attrs);
				this.attrs.nextRunAt = nextRunAt;

				if (nextRunAt) {
					log(
						'[%s:%s] nextRunAt set to [%s]',
						this.attrs.name,
						this.attrs._id,
						nextRunAt.toISOString()
					);
				} else {
					log(
						'[%s:%s] nextRunAt set to null (date constraints)',
						this.attrs.name,
						this.attrs._id
					);
				}
			} else {
				this.attrs.nextRunAt = null;
			}
		} catch (error) {
			this.attrs.nextRunAt = null;
			this.fail(error as Error);
		}

		return this;
	}

	/**
	 * Handle automatic retry with backoff strategy
	 * @param error - The error that caused the failure
	 */
	private async handleRetry(error: Error): Promise<void> {
		const definition = this.agenda.definitions[this.attrs.name];

		// No backoff strategy configured - skip auto-retry
		if (!definition?.backoff) {
			return;
		}

		const context: BackoffContext = {
			attempt: this.attrs.failCount || 1,
			error,
			jobName: this.attrs.name,
			jobData: this.attrs.data
		};

		const retryDelay = definition.backoff(context);

		if (retryDelay === null) {
			// No more retries - emit exhausted event
			log(
				'[%s:%s] retry attempts exhausted after %d failures',
				this.attrs.name,
				this.attrs._id,
				this.attrs.failCount
			);
			this.agenda.logJobEvent({
				level: 'warn',
				event: 'retry:exhausted',
				jobId: this.attrs._id?.toString(),
				jobName: this.attrs.name,
				message: `retry exhausted after ${this.attrs.failCount} failures: ${error.message}`,
				error: error.message,
				failCount: this.attrs.failCount
			});
			this.agenda.emit('retry exhausted', error, this);
			this.agenda.emit(`retry exhausted:${this.attrs.name}`, error, this);
			return;
		}

		// Schedule retry
		const nextRunAt = new Date(Date.now() + retryDelay);
		this.attrs.nextRunAt = nextRunAt;

		log(
			'[%s:%s] scheduling retry #%d in %dms (at %s)',
			this.attrs.name,
			this.attrs._id,
			this.attrs.failCount,
			retryDelay,
			nextRunAt.toISOString()
		);
		this.agenda.logJobEvent({
			level: 'info',
			event: 'retry',
			jobId: this.attrs._id?.toString(),
			jobName: this.attrs.name,
			message: `retry #${this.attrs.failCount} scheduled in ${retryDelay}ms`,
			retryDelay,
			retryAttempt: this.attrs.failCount ?? undefined,
			error: error.message
		});

		this.agenda.emit('retry', this, {
			attempt: this.attrs.failCount!,
			delay: retryDelay,
			nextRunAt,
			error
		});
		this.agenda.emit(`retry:${this.attrs.name}`, this, {
			attempt: this.attrs.failCount!,
			delay: retryDelay,
			nextRunAt,
			error
		});

		// Publish retry state notification for cross-process event propagation (fire-and-forget)
		this.agenda.publishJobStateNotification(this, 'retry', {
			retryAt: nextRunAt,
			retryAttempt: this.attrs.failCount,
			error: error.message
		});
	}

	async run(): Promise<void> {
		this.attrs.lastRunAt = new Date();
		log(
			'[%s:%s] setting lastRunAt to: %s',
			this.attrs.name,
			this.attrs._id,
			this.attrs.lastRunAt.toISOString()
		);
		this.computeNextRunAt();
		this.nextRunAtAtRunStart = this.attrs.nextRunAt ?? null;
		await this.serializeLockWrite(async () => {
			// The job may have waited in the local queue for a large part of its lock lifetime.
			// Refresh the lock with the start write, so the lock lifetime counts from the start of the
			// run, but only if the lock is still ours: if it expired and another worker re-locked
			// the job, that worker runs it and we must not.
			this.runEnded = false;
			const lockedAtBeforeStart = this.attrs.lockedAt;
			if (lockedAtBeforeStart) {
				this.attrs.lockedAt = new Date();
			}
			let saved: void | boolean;
			try {
				saved = await this.agenda.db.saveJobState(this.attrs, {
					lastModifiedBy: this.agenda.attrs.name || undefined,
					expectedLockedAt: lockedAtBeforeStart
				});
			} catch (error) {
				this.attrs.lockedAt = lockedAtBeforeStart;
				throw error;
			}
			if (saved === false) {
				this.attrs.lockedAt = lockedAtBeforeStart;
				throw new JobLockLostError(
					`job ${this.attrs.name} (${this.attrs._id}) was not started: its lock was re-locked by another worker, unlocked or removed`
				);
			}
		});

		let succeeded = false;
		try {
			this.agenda.emit('start', this);
			this.agenda.emit(`start:${this.attrs.name}`, this);
			log('[%s:%s] starting job', this.attrs.name, this.attrs._id);
			this.agenda.logJobEvent({
				level: 'info',
				event: 'start',
				jobId: this.attrs._id?.toString(),
				jobName: this.attrs.name,
				message: `job started`
			});

			// Publish start state notification for cross-process event propagation (fire-and-forget)
			this.agenda.publishJobStateNotification(this, 'start', {
				lastRunAt: this.attrs.lastRunAt
			});

			if (this.attrs.fork) {
				if (!this.agenda.forkHelper) {
					throw new Error('no forkHelper specified, you need to set a path to a helper script');
				}
				const { forkHelper } = this.agenda;

				await new Promise<void>((resolve, reject) => {
					this.forkedChild = fork(
						forkHelper.path,
						[
							this.attrs.name,
							this.attrs._id!.toString(),
							this.agenda.definitions[this.attrs.name].filePath || ''
						],
						forkHelper.options
					);

					let childError: unknown;
					this.forkedChild.on('close', code => {
						if (code) {
							log(
								'fork parameters: %O name=%s id=%s filePath=%s',
								forkHelper,
								this.attrs.name,
								this.attrs._id,
								this.agenda.definitions[this.attrs.name].filePath
							);
							const error = new Error(`child process exited with code: ${code}`);
							log('fork child error: %s %O', error.message, childError || this.canceled);
							reject(childError || this.canceled || error);
						} else {
							resolve();
						}
					});
					this.forkedChild.on('message', message => {
						// console.log(`Message from child.js: ${message}`, JSON.stringify(message));
						if (typeof message === 'string') {
							try {
								childError = JSON.parse(message);
							} catch {
								childError = message;
							}
						} else {
							childError = message;
						}
					});
				});
			} else {
				await this.runJob();
			}

			this.attrs.lastFinishedAt = new Date();

			// Reset the failure counter on success so a later failure starts a
			// fresh retry/backoff sequence instead of inheriting the old count.
			// This matters for recurring jobs that recover between runs.
			// All consumers coerce falsy failCount (attempt: failCount || 1), so
			// a persisted 0 behaves identically to an absent value.
			if (this.attrs.failCount) {
				this.attrs.failCount = 0;
			}

			this.agenda.emit('success', this);
			this.agenda.emit(`success:${this.attrs.name}`, this);
			log('[%s:%s] has succeeded', this.attrs.name, this.attrs._id);
			const successDuration = this.attrs.lastFinishedAt!.getTime() - (this.attrs.lastRunAt?.getTime() || 0);
			this.agenda.logJobEvent({
				level: 'info',
				event: 'success',
				jobId: this.attrs._id?.toString(),
				jobName: this.attrs.name,
				message: `job succeeded`,
				duration: successDuration
			});
			succeeded = true;

			// Publish success state notification for cross-process event propagation (fire-and-forget)
			this.agenda.publishJobStateNotification(this, 'success', {
				lastRunAt: this.attrs.lastRunAt,
				lastFinishedAt: this.attrs.lastFinishedAt,
				duration: this.attrs.lastFinishedAt.getTime() - (this.attrs.lastRunAt?.getTime() || 0)
			});
		} catch (error) {
			log('[%s:%s] unknown error occurred', this.attrs.name, this.attrs._id);

			this.fail(error as Error);

			this.agenda.emit('fail', error, this);
			this.agenda.emit(`fail:${this.attrs.name}`, error, this);
			log('[%s:%s] has failed [%s]', this.attrs.name, this.attrs._id, (error as Error).message);
			this.agenda.logJobEvent({
				level: 'error',
				event: 'fail',
				jobId: this.attrs._id?.toString(),
				jobName: this.attrs.name,
				message: `job failed: ${(error as Error).message}`,
				error: (error as Error).message,
				failCount: this.attrs.failCount
			});

			// Publish fail state notification for cross-process event propagation (fire-and-forget)
			this.agenda.publishJobStateNotification(this, 'fail', {
				error: (error as Error).message,
				failCount: this.attrs.failCount
			});

			// Handle automatic retry with backoff strategy
			await this.handleRetry(error as Error);
		} finally {
			this.forkedChild = undefined;
			try {
				const saved = await this.serializeLockWrite(async () => {
					// Release the lock with the end write, but only if we still hold it. If the lock
					// expired during the run and another worker re-locked the job, the job's state
					// belongs to that worker now: clearing lockedAt would release its lock.
					// A forked child can touch() the job in its own process, which this process does
					// not see, so for forked jobs the write stays unconditional.
					const heldLockedAt = this.attrs.fork ? undefined : this.attrs.lockedAt;
					this.attrs.lockedAt = undefined;
					this.runEnded = true;
					return this.agenda.db.saveJobState(this.attrs, {
						lastModifiedBy: this.agenda.attrs.name || undefined,
						expectedLockedAt: heldLockedAt,
						expectedNextRunAt: this.nextRunAtAtRunStart
					});
				});
				if (saved === false) {
					log(
						'[%s:%s] lock was lost during the run (re-locked by another worker, unlocked or removed), state not saved',
						this.attrs.name,
						this.attrs._id
					);
				} else {
					log('[%s:%s] was saved successfully to database', this.attrs.name, this.attrs._id);
				}
			} catch (err) {
				// in case this fails, we ignore it
				// this can e.g. happen if the job gets removed during the execution
				log('[%s:%s] was not saved to database', this.attrs.name, this.attrs._id, err);
			}

			this.agenda.emit('complete', this);
			this.agenda.emit(`complete:${this.attrs.name}`, this);
			log(
				'[%s:%s] job finished at [%s] and was unlocked',
				this.attrs.name,
				this.attrs._id,
				this.attrs.lastFinishedAt
			);

			const completeDuration = this.attrs.lastFinishedAt && this.attrs.lastRunAt
				? this.attrs.lastFinishedAt.getTime() - this.attrs.lastRunAt.getTime()
				: undefined;
			this.agenda.logJobEvent({
				level: 'info',
				event: 'complete',
				jobId: this.attrs._id?.toString(),
				jobName: this.attrs.name,
				message: `job complete`,
				duration: completeDuration
			});

			// Publish complete state notification for cross-process event propagation (fire-and-forget)
			const duration = this.attrs.lastFinishedAt && this.attrs.lastRunAt
				? this.attrs.lastFinishedAt.getTime() - this.attrs.lastRunAt.getTime()
				: undefined;
			this.agenda.publishJobStateNotification(this, 'complete', {
				lastRunAt: this.attrs.lastRunAt,
				lastFinishedAt: this.attrs.lastFinishedAt,
				duration
			});


			// Auto-remove completed one-time jobs
			if (succeeded && !this.attrs.nextRunAt) {
				const definition = this.agenda.definitions[this.attrs.name];
				const shouldRemove = definition?.removeOnComplete ?? this.agenda.attrs.removeOnComplete;
				if (shouldRemove) {
					try {
						if (this.attrs._id) {
							// A save() during the run may have scheduled another run, which the
							// end write preserved in the database without updating this.attrs.
							// Do not remove a job that is due to run again. If this read fails,
							// skip cleanup entirely rather than fall back to the stale
							// in-memory nextRunAt and delete the rescheduled job.
							const stored = await this.agenda.db.getJobById(this.attrs._id.toString());
							if (stored?.nextRunAt) {
								this.attrs.nextRunAt = stored.nextRunAt;
							}
						}
						if (!this.attrs.nextRunAt) {
							await this.remove();
							log('[%s:%s] auto-removed completed one-time job', this.attrs.name, this.attrs._id);
						}
					} catch (err) {
						log('[%s:%s] failed to auto-remove job', this.attrs.name, this.attrs._id, err);
					}
				}
			}
		}
	}

	async runJob() {
		const definition = this.agenda.definitions[this.attrs.name];

		if (!definition) {
			log('[%s:%s] has no definition, can not run', this.attrs.name, this.attrs._id);
			throw new Error('Undefined job');
		}

		if (definition.fn.length === 2) {
			log('[%s:%s] process function being called', this.attrs.name, this.attrs._id);
			await new Promise<void>((resolve, reject) => {
				try {
					const result = definition.fn(this as Job, error => {
						if (error) {
							reject(error);
							return;
						}
						resolve();
					});

					if (this.isPromise(result)) {
						result.catch((error: Error) => reject(error));
					}
				} catch (error) {
					reject(error);
				}
			});
		} else {
			log('[%s:%s] process function being called', this.attrs.name, this.attrs._id);
			await (definition.fn as DefinitionProcessor<DATA, void>)(this);
		}
	}

	private isPromise(value: unknown): value is Promise<void> {
		return !!(value && typeof (value as Promise<void>).then === 'function');
	}
}

export type JobWithId = Job & { attrs: JobParameters & { _id: JobId } };
