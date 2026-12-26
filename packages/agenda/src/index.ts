import { EventEmitter } from 'events';
import debug from 'debug';

import { ForkOptions } from 'child_process';
import type { JobDefinition } from './types/JobDefinition.js';
import type { AgendaConfig } from './types/AgendaConfig.js';
import type { AgendaBackend } from './types/AgendaBackend.js';
import type {
	NotificationChannel,
	JobNotification,
	JobStateNotification,
	JobStateType
} from './types/NotificationChannel.js';
import type { JobId } from './types/JobParameters.js';
import type { JobRepository } from './types/JobRepository.js';
import type { AgendaStatus } from './types/AgendaStatus.js';
import type { JobsQueryOptions, JobsResult, JobsOverview } from './types/JobQuery.js';
import type { RemoveJobsOptions } from './types/JobRepository.js';
import type { DrainOptions, DrainResult } from './types/DrainOptions.js';
import type { JobLogger, JobLogEntry, JobLogQuery, JobLogQueryResult } from './types/JobLogger.js';
import { Job, JobWithId } from './Job.js';
import { JobPriority, parsePriority } from './utils/priority.js';
import { JobProcessor } from './JobProcessor.js';
import { calculateProcessEvery } from './utils/processEvery.js';
import { getCallerFilePath } from './utils/stack.js';
const log = debug('agenda');

const DefaultOptions = {
	processEvery: 5000,
	defaultConcurrency: 5,
	maxConcurrency: 20,
	defaultLockLimit: 0,
	lockLimit: 0,
	defaultLockLifetime: 10 * 60 * 1000,
	forkHelper: { path: 'dist/childWorker.js' },
	removeOnComplete: false
};

/**
 * Agenda configuration options
 */
export interface AgendaOptions {
	/** Unified backend for storage and optionally notifications */
	backend: AgendaBackend;
	/** Name to identify this agenda instance */
	name?: string;
	/** Default number of concurrent jobs per job type */
	defaultConcurrency?: number;
	/** How often to poll for new jobs (string like '5 seconds' or milliseconds) */
	processEvery?: string | number;
	/** Maximum number of concurrent jobs globally */
	maxConcurrency?: number;
	/** Default max locked jobs per job type */
	defaultLockLimit?: number;
	/** Global max locked jobs */
	lockLimit?: number;
	/** Default lock lifetime in milliseconds */
	defaultLockLifetime?: number;
	/** Automatically remove one-time jobs from database after successful completion */
	removeOnComplete?: boolean;
	/** Fork helper configuration for sandboxed workers */
	forkHelper?: { path: string; options?: ForkOptions };
	/** Whether this is a forked worker instance */
	forkedWorker?: boolean;
	/**
	 * Override notification channel from backend.
	 * Use this to mix storage from one system with notifications from another.
	 * e.g., MongoDB storage + Redis notifications
	 */
	notificationChannel?: NotificationChannel;
	/**
	 * Enable persistent job event logging (stored in the backend's database).
	 *
	 * Disabled by default. When enabled, all job lifecycle events (start, success,
	 * fail, complete, retry, etc.) are persisted and can be queried via
	 * `agenda.getLogs()` or viewed in agendash.
	 *
	 * Options:
	 * - `true` — use the backend's built-in logger, all jobs are logged
	 * - `false` / omitted — no logging (default)
	 * - `JobLogger` — use a custom logger instance, all jobs are logged
	 * - `{ logger?: JobLogger, default?: boolean }` — fine-grained control:
	 *   - `logger`: custom `JobLogger` (omit to use backend's built-in logger)
	 *   - `default`: whether job definitions are logged by default (`true` = all logged,
	 *     `false` = only jobs with `logging: true` in their definition are logged).
	 *     Defaults to `true`.
	 *
	 * Per-job definitions can override the default via `define('job', fn, { logging: false })`.
	 *
	 * @example
	 * ```typescript
	 * // Enable — log all jobs using backend's logger
	 * const agenda = new Agenda({ backend, logging: true });
	 *
	 * // Enable — opt-in per job (logger configured, but off by default)
	 * const agenda = new Agenda({ backend, logging: { default: false } });
	 * agenda.define('important', handler, { logging: true });  // logged
	 * agenda.define('noisy', handler);                         // NOT logged
	 *
	 * // Enable — custom logger (e.g., log to Postgres while using Mongo for storage)
	 * const agenda = new Agenda({ backend, logging: myPostgresJobLogger });
	 *
	 * // Enable — custom logger + opt-in per job
	 * const agenda = new Agenda({
	 *   backend,
	 *   logging: { logger: myPostgresJobLogger, default: false }
	 * });
	 *
	 * // Query logs
	 * const { entries } = await agenda.getLogs({ jobName: 'myJob', limit: 100 });
	 * ```
	 */
	logging?: boolean | JobLogger | { logger?: JobLogger; default?: boolean };
}

/**
 * Details provided when a job is scheduled for retry
 */
export interface RetryDetails {
	/** The retry attempt number (1-based) */
	attempt: number;
	/** Delay in milliseconds before the retry */
	delay: number;
	/** When the retry will be executed */
	nextRunAt: Date;
	/** The error that caused the failure */
	error: Error;
}

/**
 * Event names that Agenda emits
 */
export type AgendaEventName =
	| 'ready'
	| 'error'
	| 'fail'
	| 'success'
	| 'start'
	| 'complete'
	| 'retry'
	| 'retry exhausted'
	| `fail:${string}`
	| `success:${string}`
	| `start:${string}`
	| `complete:${string}`
	| `retry:${string}`
	| `retry exhausted:${string}`;

/**
 * @class
 */
export class Agenda extends EventEmitter {
	readonly attrs: AgendaConfig;

	public readonly forkedWorker?: boolean;

	public readonly forkHelper?: {
		path: string;
		options?: ForkOptions;
	};

	private backend: AgendaBackend;

	db: JobRepository;

	private notificationChannel?: NotificationChannel;

	private stateSubscriptionUnsubscribe?: () => void;

	/**
	 * The persistent job logger for storing job lifecycle events in the database.
	 * Disabled by default. Enable via `logging: true` (uses backend's built-in logger)
	 * or by passing a custom `JobLogger` implementation.
	 */
	public jobLogger?: JobLogger;

	/**
	 * Default logging behavior for job definitions that don't explicitly set `logging`.
	 * When `true` (default when logging is enabled), all jobs are logged.
	 * When `false`, only jobs with `logging: true` in their definition are logged.
	 */
	public loggingDefault: boolean;

	// Lifecycle events
	on(event: 'ready', listener: () => void): this;
	on(event: 'error', listener: (error: Error) => void): this;

	// Job events (generic)
	// Local events: `remote` is undefined, first param is JobWithId
	// Remote events: `remote` is true, first param is JobStateNotification
	on<DATA = unknown | void>(
		event: 'fail',
		listener: (error: Error, job: JobWithId<DATA>, remote?: false) => void
	): this;
	on(
		event: 'fail',
		listener: (error: string, job: JobStateNotification, remote: true) => void
	): this;
	on<DATA = unknown | void>(
		event: 'success',
		listener: (job: JobWithId<DATA>, remote?: false) => void
	): this;
	on(event: 'success', listener: (job: JobStateNotification, remote: true) => void): this;
	on<DATA = unknown | void>(
		event: 'start',
		listener: (job: JobWithId<DATA>, remote?: false) => void
	): this;
	on(event: 'start', listener: (job: JobStateNotification, remote: true) => void): this;
	on<DATA = unknown | void>(
		event: 'complete',
		listener: (job: JobWithId<DATA>, remote?: false) => void
	): this;
	on(event: 'complete', listener: (job: JobStateNotification, remote: true) => void): this;
	on<DATA = unknown | void>(
		event: 'progress',
		listener: (job: JobWithId<DATA>, remote?: false) => void
	): this;
	on(event: 'progress', listener: (job: JobStateNotification, remote: true) => void): this;

	// Retry events (generic)
	on<DATA = unknown | void>(
		event: 'retry',
		listener: (job: JobWithId<DATA>, details: RetryDetails, remote?: false) => void
	): this;
	on(
		event: 'retry',
		listener: (job: JobStateNotification, details: RetryDetails, remote: true) => void
	): this;
	on<DATA = unknown | void>(
		event: 'retry exhausted',
		listener: (error: Error, job: JobWithId<DATA>) => void
	): this;

	// Job-specific events (e.g., 'fail:myJobName')
	// Local events: `remote` is undefined, first param is JobWithId
	// Remote events: `remote` is true, first param is JobStateNotification
	on<DATA = unknown | void>(
		event: `fail:${string}`,
		listener: (error: Error, job: JobWithId<DATA>, remote?: false) => void
	): this;
	on(
		event: `fail:${string}`,
		listener: (error: string, job: JobStateNotification, remote: true) => void
	): this;
	on<DATA = unknown | void>(
		event: `success:${string}`,
		listener: (job: JobWithId<DATA>, remote?: false) => void
	): this;
	on(event: `success:${string}`, listener: (job: JobStateNotification, remote: true) => void): this;
	on<DATA = unknown | void>(
		event: `start:${string}`,
		listener: (job: JobWithId<DATA>, remote?: false) => void
	): this;
	on(event: `start:${string}`, listener: (job: JobStateNotification, remote: true) => void): this;
	on<DATA = unknown | void>(
		event: `complete:${string}`,
		listener: (job: JobWithId<DATA>, remote?: false) => void
	): this;
	on(
		event: `complete:${string}`,
		listener: (job: JobStateNotification, remote: true) => void
	): this;
	on<DATA = unknown | void>(
		event: `progress:${string}`,
		listener: (job: JobWithId<DATA>, remote?: false) => void
	): this;
	on(
		event: `progress:${string}`,
		listener: (job: JobStateNotification, remote: true) => void
	): this;
	on<DATA = unknown | void>(
		event: `retry:${string}`,
		listener: (job: JobWithId<DATA>, details: RetryDetails, remote?: false) => void
	): this;
	on(
		event: `retry:${string}`,
		listener: (job: JobStateNotification, details: RetryDetails, remote: true) => void
	): this;
	on<DATA = unknown | void>(
		event: `retry exhausted:${string}`,
		listener: (error: Error, job: JobWithId<DATA>) => void
	): this;

	// Implementation (eslint-disable needed because overloads provide the public type safety)
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	on(event: string, listener: (...args: any[]) => void): this {
		if (this.forkedWorker && event !== 'ready' && event !== 'error') {
			const warning = new Error(`calling on(${event}) during a forkedWorker has no effect!`);
			log('WARNING: %s %s', warning.message, warning.stack);
			return this;
		}
		return super.on(event, listener);
	}

	readonly definitions: {
		[name: string]: JobDefinition;
	} = {};

	private jobProcessor?: JobProcessor;

	private startPromise?: Promise<void>;

	/** Resolves once the backend is connected; rejects with the error if connecting fails. */
	readonly ready: Promise<void>;

	isActiveJobProcessor(): boolean {
		return !!this.jobProcessor;
	}

	async runForkedJob(jobId: string) {
		const jobData = await this.db.getJobById(jobId);
		if (!jobData) {
			throw new Error('db entry not found');
		}
		const job = new Job(this, jobData);
		await job.runJob();
	}

	async getRunningStats(fullDetails = false): Promise<AgendaStatus> {
		if (!this.jobProcessor) {
			throw new Error('agenda not running!');
		}
		const status = await this.jobProcessor.getStatus(fullDetails);

		// Add backend info (stored in Agenda, not JobProcessor)
		status.backend = {
			name: this.backend.name,
			hasNotificationChannel: this.hasNotificationChannel()
		};

		return status;
	}

	/**
	 * @param config - Agenda configuration with backend
	 * @param cb - Optional callback, called once the backend is connected, or with the error if
	 *   connecting fails
	 */
	constructor(config: AgendaOptions, cb?: (error?: Error) => void) {
		super();

		// Prevent unhandled 'error' events from crashing the process.
		// Users can still attach their own 'error' listener to handle errors.
		this.on('error', () => {});

		this.attrs = {
			name: config.name || '',
			processEvery: calculateProcessEvery(config.processEvery) || DefaultOptions.processEvery,
			defaultConcurrency: config.defaultConcurrency || DefaultOptions.defaultConcurrency,
			maxConcurrency: config.maxConcurrency || DefaultOptions.maxConcurrency,
			defaultLockLimit: config.defaultLockLimit || DefaultOptions.defaultLockLimit,
			lockLimit: config.lockLimit || DefaultOptions.lockLimit,
			defaultLockLifetime: config.defaultLockLifetime || DefaultOptions.defaultLockLifetime,
			removeOnComplete: config.removeOnComplete ?? DefaultOptions.removeOnComplete
		};

		this.forkedWorker = config.forkedWorker;
		this.forkHelper = config.forkHelper;

		// Initialize persistent job logger: disabled by default
		if (config.logging === true) {
			// Use backend's built-in logger, all jobs logged
			this.jobLogger = config.backend.logger;
			this.loggingDefault = true;
		} else if (config.logging && typeof config.logging === 'object' && 'log' in config.logging) {
			// Passed a JobLogger instance directly — all jobs logged
			this.jobLogger = config.logging as JobLogger;
			this.loggingDefault = true;
		} else if (config.logging && typeof config.logging === 'object') {
			// Options object: { logger?, default? }
			const opts = config.logging as { logger?: JobLogger; default?: boolean };
			this.jobLogger = opts.logger ?? config.backend.logger;
			this.loggingDefault = opts.default ?? true;
		} else {
			// Logging disabled (false / omitted)
			this.loggingDefault = true;
		}

		// Store backend and get repository
		this.backend = config.backend;
		this.db = config.backend.repository;

		// Notification channel priority: explicit config > backend's channel
		this.setNotificationChannel(config.notificationChannel ?? config.backend.notificationChannel);

		// Connect the backend. `ready` resolves once it is connected. If connecting fails, `ready`
		// rejects with that error (so do start() and the other calls that wait for it), the
		// callback receives it and an 'error' event is emitted.
		this.ready = this.backend.connect();
		this.ready.then(
			() => this.emit('ready'),
			error => this.emit('error', error)
		);

		if (cb) {
			this.ready.then(
				() => cb(),
				error => cb(error)
			);
		}
	}

	/**
	 * Cancels any jobs matching the passed options, and removes them from the database.
	 * @param options Options for which jobs to cancel
	 */
	async cancel(options: RemoveJobsOptions): Promise<number> {
		log('attempting to cancel all Agenda jobs', options);
		await this.ready;
		try {
			const amountOfRemovedJobs = await this.db.removeJobs(options);
			log('%s jobs cancelled', amountOfRemovedJobs);
			return amountOfRemovedJobs;
		} catch (error) {
			log('error trying to delete jobs from database');
			throw error;
		}
	}

	/**
	 * Disables any jobs matching the passed options, preventing them from being run.
	 * @param options Options for which jobs to disable
	 * @returns Number of jobs disabled
	 */
	async disable(options: RemoveJobsOptions): Promise<number> {
		log('attempting to disable Agenda jobs', options);
		await this.ready;
		try {
			const numDisabled = await this.db.disableJobs(options);
			log('%s jobs disabled', numDisabled);
			return numDisabled;
		} catch (error) {
			log('error trying to disable jobs');
			throw error;
		}
	}

	/**
	 * Enables any jobs matching the passed options, allowing them to be run.
	 * @param options Options for which jobs to enable
	 * @returns Number of jobs enabled
	 */
	async enable(options: RemoveJobsOptions): Promise<number> {
		log('attempting to enable Agenda jobs', options);
		await this.ready;
		try {
			const numEnabled = await this.db.enableJobs(options);
			log('%s jobs enabled', numEnabled);
			return numEnabled;
		} catch (error) {
			log('error trying to enable jobs');
			throw error;
		}
	}

	/**
	 * Set name of queue
	 * @param name
	 */
	name(name: string): Agenda {
		log('Agenda.name(%s)', name);
		this.attrs.name = name;
		return this;
	}

	/**
	 * Set the time how often the job processor checks for new jobs to process
	 * @param time
	 */
	processEvery(time: string | number): Agenda {
		if (this.jobProcessor) {
			throw new Error(
				'job processor is already running, you need to set processEvery before calling start'
			);
		}
		log('Agenda.processEvery(%d)', time);
		this.attrs.processEvery = calculateProcessEvery(time);
		return this;
	}

	/**
	 * Set the concurrency for jobs (globally), type does not matter
	 * @param num
	 */
	maxConcurrency(num: number): Agenda {
		log('Agenda.maxConcurrency(%d)', num);
		this.attrs.maxConcurrency = num;
		return this;
	}

	/**
	 * Set the default concurrency for each job
	 * @param num number of max concurrency
	 */
	defaultConcurrency(num: number): Agenda {
		log('Agenda.defaultConcurrency(%d)', num);
		this.attrs.defaultConcurrency = num;
		return this;
	}

	/**
	 * Set the default amount jobs that are allowed to be locked at one time (GLOBAL)
	 * @param num
	 */
	lockLimit(num: number): Agenda {
		log('Agenda.lockLimit(%d)', num);
		this.attrs.lockLimit = num;
		return this;
	}

	/**
	 * Set default lock limit per job type
	 * @param num
	 */
	defaultLockLimit(num: number): Agenda {
		log('Agenda.defaultLockLimit(%d)', num);
		this.attrs.defaultLockLimit = num;
		return this;
	}

	/**
	 * Set the default lock time (in ms)
	 * Default is 10 * 60 * 1000 ms (10 minutes)
	 * @param ms
	 */
	defaultLockLifetime(ms: number): Agenda {
		log('Agenda.defaultLockLifetime(%d)', ms);
		this.attrs.defaultLockLifetime = ms;
		return this;
	}

	/**
	 * Set a notification channel for real-time job notifications
	 * @param channel - The notification channel implementation
	 */
	notifyVia(channel: NotificationChannel): Agenda {
		if (this.jobProcessor) {
			throw new Error(
				'job processor is already running, you need to set notificationChannel before calling start'
			);
		}
		log('Agenda.notifyVia([NotificationChannel])');
		this.setNotificationChannel(channel);
		return this;
	}

	/**
	 * Forward the channel's 'error' events (handler rejections, connection errors) to
	 * agenda's own 'error' event. Without a listener on the channel, EventEmitter would
	 * throw ERR_UNHANDLED_ERROR; agenda always has a (no-op) 'error' listener.
	 */
	private readonly forwardChannelError = (error: Error): void => {
		this.emit('error', error);
	};

	private setNotificationChannel(channel: NotificationChannel | undefined): void {
		this.notificationChannel?.off('error', this.forwardChannelError);
		this.notificationChannel = channel;
		this.notificationChannel?.on('error', this.forwardChannelError);
	}

	/**
	 * Check if a notification channel is configured
	 */
	hasNotificationChannel(): boolean {
		return !!this.notificationChannel;
	}

	/**
	 * Check if persistent job logging is enabled
	 */
	hasJobLogger(): boolean {
		return !!this.jobLogger;
	}

	/**
	 * Log a job lifecycle event to the persistent job logger (fire-and-forget).
	 * Does nothing if no job logger is configured or if logging is disabled
	 * for the job definition (respects per-definition `logging` and the global `loggingDefault`).
	 * @internal
	 */
	logJobEvent(entry: Omit<JobLogEntry, '_id' | 'timestamp' | 'agendaName'>): void {
		if (!this.jobLogger) return;

		// Per-definition logging overrides the global default.
		// If definition.logging is undefined, fall back to loggingDefault.
		const definition = this.definitions[entry.jobName];
		const enabled = definition?.logging ?? this.loggingDefault;
		if (!enabled) return;

		this.jobLogger
			.log({
				...entry,
				timestamp: new Date(),
				agendaName: this.attrs.name || undefined
			})
			.catch(err => {
				log('failed to write job log entry: %O', err);
			});
	}

	/**
	 * Query persistent job logs.
	 * Returns empty result if no job logger is configured.
	 */
	async getLogs(query?: JobLogQuery): Promise<JobLogQueryResult> {
		if (!this.jobLogger) {
			return { entries: [], total: 0 };
		}
		return this.jobLogger.getLogs(query);
	}

	/**
	 * Clear persistent job logs matching the query.
	 * Returns 0 if no job logger is configured.
	 */
	async clearLogs(query?: JobLogQuery): Promise<number> {
		if (!this.jobLogger) {
			return 0;
		}
		return this.jobLogger.clearLogs(query);
	}

	/**
	 * Publish a job notification to the notification channel
	 * @internal
	 */
	async publishJobNotification(job: Job): Promise<void> {
		if (!this.notificationChannel || this.notificationChannel.state !== 'connected') {
			// Channel not configured or not connected - skip publishing
			return;
		}

		const notification: JobNotification = {
			jobId: job.attrs._id as JobId,
			jobName: job.attrs.name,
			nextRunAt: job.attrs.nextRunAt,
			priority: job.attrs.priority,
			timestamp: new Date(),
			source: this.attrs.name || undefined
		};

		try {
			await this.notificationChannel.publish(notification);
			log('published job notification for [%s:%s]', job.attrs.name, job.attrs._id);
		} catch (error) {
			log('failed to publish job notification for [%s:%s]', job.attrs.name, job.attrs._id, error);
			this.emit('error', error);
		}
	}

	/**
	 * Publish a job state notification to the notification channel.
	 * This enables bi-directional communication so that all subscribers
	 * can receive job lifecycle events (start, success, fail, complete, etc.)
	 * @internal
	 */
	publishJobStateNotification(
		job: Job,
		type: JobStateType,
		extra?: Partial<
			Omit<JobStateNotification, 'type' | 'jobId' | 'jobName' | 'timestamp' | 'source'>
		>
	): void {
		if (
			!this.notificationChannel ||
			this.notificationChannel.state !== 'connected' ||
			!this.notificationChannel.publishState
		) {
			// Channel not configured, not connected, or doesn't support state notifications
			return;
		}

		const notification: JobStateNotification = {
			type,
			jobId: job.attrs._id as JobId,
			jobName: job.attrs.name,
			timestamp: new Date(),
			source: this.attrs.name || undefined,
			...extra
		};

		// fire+forget
		this.notificationChannel
			.publishState(notification)
			.then(() => {
				log(
					'published job state notification [%s] for [%s:%s]',
					type,
					job.attrs.name,
					job.attrs._id
				);
			})
			.catch(error => {
				log(
					'failed to publish job state notification [%s] for [%s:%s]',
					type,
					job.attrs.name,
					job.attrs._id,
					error
				);
				this.emit('error', error);
			});
	}

	/**
	 * Subscribe to state notifications and re-emit them as regular events.
	 * This allows `agenda.on('success:jobName', ...)` to work across processes.
	 * @internal
	 */
	private subscribeToStateNotifications(): () => void {
		if (!this.notificationChannel?.subscribeState) {
			return () => {};
		}

		return this.notificationChannel.subscribeState(notification => {
			// Skip events from our own instance to avoid double-firing
			// (we already emit locally in Job.run())
			// Handle both empty strings and undefined as "same source" when both are falsy
			const notificationSource = notification.source || '';
			const ourSource = this.attrs.name || '';
			if (notificationSource === ourSource) {
				return;
			}

			log(
				'received remote state notification [%s] for [%s:%s]',
				notification.type,
				notification.jobName,
				notification.jobId
			);

			// Use nextTick to ensure local events are processed first
			// This prevents race conditions where remote events arrive before local processing completes
			process.nextTick(() => {
				// Re-emit as regular events with remote=true flag
				// For 'fail' events, the first argument is the error
				if (notification.type === 'fail') {
					this.emit('fail', notification.error, notification, true);
					this.emit(`fail:${notification.jobName}`, notification.error, notification, true);
				} else if (notification.type === 'retry') {
					// For 'retry' events, pass retry details as second argument
					const retryDetails: RetryDetails = {
						attempt: notification.retryAttempt || 1,
						delay: 0, // Not available in notification
						nextRunAt: notification.retryAt || new Date(),
						error: new Error(notification.error || 'Unknown error')
					};
					this.emit('retry', notification, retryDetails, true);
					this.emit(`retry:${notification.jobName}`, notification, retryDetails, true);
				} else {
					this.emit(notification.type, notification, true);
					this.emit(`${notification.type}:${notification.jobName}`, notification, true);
				}
			});
		});
	}

	/**
	 * Query jobs with database-agnostic options.
	 * Returns jobs with computed states and supports filtering by state.
	 *
	 * @param options - Query options (name, state, search, pagination)
	 * @returns Jobs with computed states and total count
	 */
	async queryJobs(options?: JobsQueryOptions): Promise<JobsResult> {
		await this.ready;
		return this.db.queryJobs(options);
	}

	/**
	 * Get overview statistics for jobs grouped by name.
	 * Returns counts of jobs in each state for each job name.
	 *
	 * @returns Array of job overviews with state counts
	 */
	async getJobsOverview(): Promise<JobsOverview[]> {
		await this.ready;
		return this.db.getJobsOverview();
	}

	/**
	 * Removes all orphaned jobs (jobs whose names are not currently defined).
	 * @note: Only use after defining your jobs
	 */
	async purge(): Promise<number> {
		const definedNames = Object.keys(this.definitions);
		log('Agenda.purge(%o)', definedNames);
		return this.cancel({ notNames: definedNames });
	}

	/**
	 * Removes ALL jobs from the database unconditionally.
	 * Use with caution — this cannot be undone.
	 * @returns Number of jobs removed
	 */
	async cancelAll(): Promise<number> {
		log('Agenda.cancelAll()');
		await this.ready;
		try {
			const removed = await this.db.purgeAllJobs();
			log('%s jobs cancelled', removed);
			return removed;
		} catch (error) {
			log('error trying to cancel all jobs from database');
			throw error;
		}
	}

	/**
	 * Setup definition for job
	 * Method is used by consumers of lib to setup their functions
	 * BREAKING CHANGE in v4: options moved from 2nd to 3rd parameter!
	 * @param name
	 * @param processor
	 * @param options
	 */
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	define<DATA = any>(
		name: string,
		processor: (agendaJob: Job<DATA>, done: (error?: Error) => void) => void,
		options?: Partial<
			Pick<JobDefinition, 'lockLimit' | 'lockLifetime' | 'concurrency' | 'backoff' | 'removeOnComplete' | 'logging'>
		> & {
			priority?: JobPriority;
		}
	): void;
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	define<DATA = any>(
		name: string,
		processor: (agendaJob: Job<DATA>) => Promise<void>,
		options?: Partial<
			Pick<JobDefinition, 'lockLimit' | 'lockLifetime' | 'concurrency' | 'backoff' | 'removeOnComplete' | 'logging'>
		> & {
			priority?: JobPriority;
		}
	): void;
	define(
		name: string,
		processor: ((job: Job) => Promise<void>) | ((job: Job, done: (err?: Error) => void) => void),
		options?: Partial<
			Pick<JobDefinition, 'lockLimit' | 'lockLifetime' | 'concurrency' | 'backoff' | 'removeOnComplete' | 'logging'>
		> & {
			priority?: JobPriority;
		}
	): void {
		if (this.definitions[name]) {
			log('overwriting already defined agenda job', name);
		}

		const filePath = getCallerFilePath();

		this.definitions[name] = {
			fn: processor as JobDefinition['fn'],
			filePath,
			concurrency: options?.concurrency || this.attrs.defaultConcurrency,
			lockLimit: options?.lockLimit || this.attrs.defaultLockLimit,
			priority: parsePriority(options?.priority),
			lockLifetime: options?.lockLifetime || this.attrs.defaultLockLifetime,
			backoff: options?.backoff,
			removeOnComplete: options?.removeOnComplete ?? this.attrs.removeOnComplete,
			logging: options?.logging
		};
		log('job [%s] defined with following options: \n%O', name, this.definitions[name]);
	}

	/**
	 * Internal helper method that uses createJob to create jobs for an array of names
	 * @param names - Job names to schedule
	 * @param createJob - Factory function to create each job
	 * @returns Array of created jobs
	 */
	private async createJobs<DATA = unknown>(
		names: string[],
		createJob: (name: string) => Promise<Job<DATA>>
	): Promise<Job<DATA>[]> {
		try {
			const jobs = await Promise.all(names.map(name => createJob(name)));

			log('createJobs() -> all jobs created successfully');

			return jobs;
		} catch (error) {
			log('createJobs() -> error creating one or more of the jobs', error);
			throw error;
		}
	}

	/**
	 * Given a name and some data, create a new job
	 * @param name
	 */
	create(name: string): Job<void>;
	create<DATA = unknown>(name: string, data: DATA): Job<DATA>;
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	create(name: string, data?: unknown): Job<any> {
		log('Agenda.create(%s, [Object])', name);
		const priority = this.definitions[name] ? this.definitions[name].priority : 0;
		return new Job(this, { name, data, type: 'normal', priority });
	}

	/**
	 * Creates a scheduled job with given interval and name/names of the job to run
	 * @param interval
	 * @param names
	 * @param data
	 * @param options
	 */
	async every(
		interval: string | number,
		names: string[],
		data?: undefined,
		options?: {
			timezone?: string;
			skipImmediate?: boolean;
			forkMode?: boolean;
			startDate?: Date | string;
			endDate?: Date | string;
			skipDays?: number[];
		}
	): Promise<Job<void>[]>;
	async every(
		interval: string | number,
		name: string,
		data?: undefined,
		options?: {
			timezone?: string;
			skipImmediate?: boolean;
			forkMode?: boolean;
			startDate?: Date | string;
			endDate?: Date | string;
			skipDays?: number[];
		}
	): Promise<Job<void>>;
	async every<DATA = unknown>(
		interval: string | number,
		names: string[],
		data: DATA,
		options?: {
			timezone?: string;
			skipImmediate?: boolean;
			forkMode?: boolean;
			startDate?: Date | string;
			endDate?: Date | string;
			skipDays?: number[];
		}
	): Promise<Job<DATA>[]>;
	async every<DATA = unknown>(
		interval: string | number,
		name: string,
		data: DATA,
		options?: {
			timezone?: string;
			skipImmediate?: boolean;
			forkMode?: boolean;
			startDate?: Date | string;
			endDate?: Date | string;
			skipDays?: number[];
		}
	): Promise<Job<DATA>>;
	async every(
		interval: string | number,
		names: string | string[],
		data?: unknown,
		options?: {
			timezone?: string;
			skipImmediate?: boolean;
			forkMode?: boolean;
			startDate?: Date | string;
			endDate?: Date | string;
			skipDays?: number[];
		}
	): // eslint-disable-next-line @typescript-eslint/no-explicit-any
	Promise<Job<any> | Job<any>[]> {
		log('Agenda.every(%s, %O, %O)', interval, names, options);

		/** Internal method to setup job that gets run every interval */
		const createJob = async (name: string): Promise<Job> => {
			const job = this.create(name, data);
			job.attrs.type = 'single';

			// Apply date constraints before repeatEvery (so they're used in nextRunAt computation)
			if (options?.startDate) {
				job.startDate(options.startDate);
			}
			if (options?.endDate) {
				job.endDate(options.endDate);
			}
			if (options?.skipDays) {
				job.skipDays(options.skipDays);
			}

			job.repeatEvery(interval, options);
			if (options?.forkMode) {
				job.forkMode(options.forkMode);
			}
			await job.save();

			return job;
		};

		if (typeof names === 'string') {
			return createJob(names);
		}

		log('Agenda.every(%s, %s, %O)', interval, names, options);
		return this.createJobs(names, createJob);
	}

	/**
	 * Schedule a job or jobs at a specific time
	 * @param when
	 * @param names
	 * @param data
	 * @param options
	 */
	async schedule<DATA = void>(
		when: string | Date,
		names: string[],
		data?: undefined,
		options?: {
			startDate?: Date | string;
			endDate?: Date | string;
			skipDays?: number[];
		}
	): Promise<Job<DATA>[]>;
	async schedule<DATA = void>(
		when: string | Date,
		names: string,
		data?: undefined,
		options?: {
			startDate?: Date | string;
			endDate?: Date | string;
			skipDays?: number[];
		}
	): Promise<Job<DATA>>;
	async schedule<DATA = unknown>(
		when: string | Date,
		names: string[],
		data: DATA,
		options?: {
			startDate?: Date | string;
			endDate?: Date | string;
			skipDays?: number[];
		}
	): Promise<Job<DATA>[]>;
	async schedule<DATA = unknown>(
		when: string | Date,
		name: string,
		data: DATA,
		options?: {
			startDate?: Date | string;
			endDate?: Date | string;
			skipDays?: number[];
		}
	): Promise<Job<DATA>>;
	async schedule(
		when: string | Date,
		names: string | string[],
		data?: unknown,
		options?: {
			startDate?: Date | string;
			endDate?: Date | string;
			skipDays?: number[];
		}
	): Promise<Job | Job[]> {
		const createJob = async (name: string) => {
			const job = this.create(name, data);

			// Apply date constraints before scheduling
			if (options?.startDate) {
				job.startDate(options.startDate);
			}
			if (options?.endDate) {
				job.endDate(options.endDate);
			}
			if (options?.skipDays) {
				job.skipDays(options.skipDays);
			}

			await job.schedule(when).save();

			return job;
		};

		if (typeof names === 'string') {
			log('Agenda.schedule(%s, %O, [%O])', when, names);
			return createJob(names);
		}

		log('Agenda.schedule(%s, %O, [%O])', when, names);
		return this.createJobs(names, createJob);
	}

	/**
	 * Create a job for this exact moment
	 * @param name
	 */
	async now<DATA = void>(name: string): Promise<Job<DATA>>;
	async now<DATA = unknown>(name: string, data: DATA): Promise<Job<DATA>>;
	async now<DATA>(name: string, data?: DATA): Promise<Job<DATA | void>> {
		log('Agenda.now(%s, [Object])', name);
		try {
			const job = this.create(name, data);

			job.schedule(new Date());
			await job.save();

			return job as Job<DATA | void>;
		} catch (error) {
			log('error trying to create a job for this exact moment');
			throw error;
		}
	}

	/**
	 * Create a debounced job that combines rapid submissions into a single execution.
	 * Requires a unique key to identify which jobs should be debounced together.
	 *
	 * @param name - Job name
	 * @param data - Job data
	 * @param uniqueKey - Unique constraint to identify jobs (e.g., { 'data.userId': 123 })
	 * @param debounceMs - Debounce delay in milliseconds
	 * @param options - Optional debounce options (maxWait, strategy)
	 *
	 * @example
	 * ```ts
	 * // Debounce search index updates by entity type
	 * await agenda.nowDebounced(
	 *   'updateSearchIndex',
	 *   { entityType: 'products' },
	 *   { 'data.entityType': 'products' },
	 *   2000
	 * );
	 *
	 * // With maxWait to guarantee execution within 30s
	 * await agenda.nowDebounced(
	 *   'syncUser',
	 *   { userId: 123 },
	 *   { 'data.userId': 123 },
	 *   5000,
	 *   { maxWait: 30000 }
	 * );
	 * ```
	 */
	async nowDebounced<DATA = unknown>(
		name: string,
		data: DATA,
		uniqueKey: Record<string, unknown>,
		debounceMs: number,
		options?: { maxWait?: number; strategy?: 'trailing' | 'leading' }
	): Promise<Job<DATA>> {
		log('Agenda.nowDebounced(%s, [Object], %O, %d)', name, uniqueKey, debounceMs);
		try {
			const job = this.create(name, data);

			job.schedule(new Date()).unique(uniqueKey).debounce(debounceMs, options);

			await job.save();

			return job;
		} catch (error) {
			log('error trying to create a debounced job');
			throw error;
		}
	}

	/**
	 * Starts processing jobs using processJobs() methods, storing an interval ID
	 * This method will only resolve if a db has been set up beforehand.
	 */
	async start(): Promise<void> {
		log(
			'Agenda.start called, waiting for agenda to be initialized (db connection)',
			this.attrs.processEvery
		);

		if (this.jobProcessor) {
			log('Agenda.start was already called, ignoring');
			return;
		}

		// Guard against concurrent start() calls: the awaits below (ready, channel
		// connect) yield to the event loop, so two callers could otherwise both pass
		// the jobProcessor guard and create duplicate JobProcessors (leaked intervals,
		// double channel connect). Cache the in-flight promise and reuse it.
		if (this.startPromise) {
			log('Agenda.start already in progress, awaiting existing start');
			return this.startPromise;
		}

		this.startPromise = (async () => {
			await this.ready;

			// Connect notification channel if configured
			if (this.notificationChannel) {
				log('Agenda.start connecting notification channel');
				await this.notificationChannel.connect();

				// Subscribe to state notifications for cross-process event propagation
				this.stateSubscriptionUnsubscribe = this.subscribeToStateNotifications();
			}

			this.jobProcessor = new JobProcessor(
				this,
				this.attrs.maxConcurrency,
				this.attrs.lockLimit,
				this.attrs.processEvery,
				this.notificationChannel
			);
		})();

		try {
			await this.startPromise;
		} finally {
			this.startPromise = undefined;
		}
	}

	/**
	 * Clear the interval that processes the jobs and unlocks all currently locked jobs.
	 * Jobs that are already running are not awaited: their `job.signal` is aborted so their
	 * handlers can wind down, and they keep their database locks until they return. Use drain()
	 * to let running jobs finish.
	 * @param closeConnection - Whether to close the database connection.
	 *   Defaults to backend.ownsConnection (true if backend created the connection,
	 *   false if connection was passed in by user).
	 */
	async stop(closeConnection?: boolean): Promise<void> {
		if (this.startPromise) {
			log('Agenda.stop called while start is in progress, waiting for start');
			// start() reports its own failure to its caller; stop() must still tear down
			await this.startPromise.catch(() => {});
		}

		if (!this.jobProcessor) {
			log('Agenda.stop called, but agenda has never started!');
			return;
		}

		log('Agenda.stop called, clearing interval for processJobs()');

		const lockedJobs = this.jobProcessor.stop();

		// stop() does not wait for running jobs: signal their handlers to wind down. Their
		// database locks stay until they return (or expire); drain() is the graceful variant.
		this.jobProcessor.cancelRunningJobs(new Error('agenda was stopped'));

		log('Agenda._unlockJobs()');
		const jobIds = lockedJobs?.map(job => job.attrs._id) || [];

		if (jobIds.length > 0) {
			log('about to unlock jobs with ids: %O', jobIds);
			await this.db.unlockJobs(jobIds);
		}

		// A lock query that was already in flight can still lock a job after the processor
		// stopped; the fill releases such a job itself, wait for that before returning.
		await this.jobProcessor.waitForPendingQueueFills();

		// Unsubscribe from state notifications
		if (this.stateSubscriptionUnsubscribe) {
			this.stateSubscriptionUnsubscribe();
			this.stateSubscriptionUnsubscribe = undefined;
		}

		// Disconnect notification channel if configured (we always disconnect since we connected it in start)
		if (this.notificationChannel) {
			log('Agenda.stop disconnecting notification channel');
			await this.notificationChannel.disconnect();
		}

		// Determine whether to close backend connection
		const shouldClose = closeConnection ?? this.backend.ownsConnection ?? true;

		// Disconnect the backend
		if (shouldClose) {
			log('Agenda.stop disconnecting backend');
			await this.backend.disconnect();
		}

		this.jobProcessor = undefined;
	}

	/**
	 * Waits for all currently running jobs to finish before stopping.
	 * This allows for a graceful shutdown where jobs complete their work.
	 * Unlike stop(), this method waits for running jobs to complete instead of unlocking them.
	 * Running jobs are not canceled while drain() waits. If the timeout is reached or the signal
	 * aborts first, the jobs still running are canceled (their `job.signal` is aborted).
	 *
	 * @param options - Drain options or timeout in milliseconds
	 *   - `timeout`: Maximum time to wait for jobs to complete
	 *   - `signal`: AbortSignal to cancel the drain operation
	 *   - `closeConnection`: Whether to close the database connection (default: backend.ownsConnection)
	 * @returns DrainResult with completion statistics
	 *
	 * @example
	 * // Wait indefinitely for all jobs to complete
	 * await agenda.drain();
	 *
	 * @example
	 * // Wait up to 30 seconds
	 * const result = await agenda.drain(30000);
	 * if (result.timedOut) console.log(`${result.running} jobs still running`);
	 *
	 * @example
	 * // Use AbortSignal for external control
	 * const controller = new AbortController();
	 * setTimeout(() => controller.abort(), 30000);
	 * await agenda.drain({ signal: controller.signal });
	 */
	async drain(
		options?: number | (DrainOptions & { closeConnection?: boolean })
	): Promise<DrainResult> {
		if (this.startPromise) {
			log('Agenda.drain called while start is in progress, waiting for start');
			await this.startPromise.catch(() => {});
		}

		if (!this.jobProcessor) {
			log('Agenda.drain called, but agenda has never started!');
			return { completed: 0, running: 0, timedOut: false, aborted: false };
		}

		// Normalize options
		const opts =
			typeof options === 'number' ? { timeout: options } : options ?? {};

		log('Agenda.drain called, waiting for jobs to finish');

		// Stop taking new work before waiting: no more fills, and jobs that were prefetched
		// (locked) but never started are not started anymore. Release their locks right away
		// so other workers can claim them while the running jobs finish. Releasing them only
		// after the wait could clear a lock another worker took after ours expired, since
		// unlockJobs() does not check the lock owner. Running jobs keep their locks.
		const unstartedJobs = this.jobProcessor.stop();
		const unstartedIds = unstartedJobs.map(job => job.attrs._id);
		if (unstartedIds.length > 0) {
			log('Agenda.drain unlocking %d jobs that never started', unstartedIds.length);
			await this.db.unlockJobs(unstartedIds);
		}

		const result = await this.jobProcessor.drain(opts);

		// drain() gave up waiting (timeout or abort signal): signal the jobs that are still
		// running to wind down. They are not awaited any further.
		if (result.timedOut || result.aborted) {
			this.jobProcessor.cancelRunningJobs(
				new Error(
					result.timedOut
						? 'agenda.drain() timed out before the job finished'
						: 'agenda.drain() was aborted before the job finished'
				)
			);
		}

		// A lock query that was already in flight can still lock a job after the processor
		// stopped; the fill releases such a job itself, wait for that before disconnecting.
		await this.jobProcessor.waitForPendingQueueFills();

		// Unsubscribe from state notifications
		if (this.stateSubscriptionUnsubscribe) {
			this.stateSubscriptionUnsubscribe();
			this.stateSubscriptionUnsubscribe = undefined;
		}

		// Disconnect notification channel if configured (we always disconnect since we connected it in start)
		if (this.notificationChannel) {
			log('Agenda.drain disconnecting notification channel');
			await this.notificationChannel.disconnect();
		}

		// Determine whether to close backend connection
		const shouldClose = opts.closeConnection ?? this.backend.ownsConnection ?? true;

		// Disconnect the backend
		if (shouldClose) {
			log('Agenda.drain disconnecting backend');
			await this.backend.disconnect();
		}

		this.jobProcessor = undefined;

		return result;
	}
}

export * from './types/AgendaConfig.js';

export * from './types/JobDefinition.js';

export * from './types/JobParameters.js';

export * from './types/DbOptions.js';

export * from './Job.js';

export * from './types/JobQuery.js';

export * from './types/JobRepository.js';

export * from './types/NotificationChannel.js';

export * from './types/AgendaBackend.js';

export * from './types/AgendaStatus.js';

export * from './types/DrainOptions.js';

export * from './notifications/index.js';

export * from './types/JobLogger.js';

export {
	applyAllDateConstraints,
	applyDateRangeConstraints,
	applySkipDays,
	shouldSkipDay,
	isWithinDateRange
} from './utils/dateConstraints.js';

export * from './decorators/index.js';

export {
	backoffStrategies,
	constant,
	linear,
	exponential,
	combine,
	when,
	type BackoffStrategy,
	type BackoffContext,
	type BackoffOptions,
	type ExponentialBackoffOptions,
	type LinearBackoffOptions
} from './utils/backoff.js';
