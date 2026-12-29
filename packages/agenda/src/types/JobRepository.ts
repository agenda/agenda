import type { JobParameters, JobId } from './JobParameters.js';
import type { JobsQueryOptions, JobsResult, JobsOverview } from './JobQuery.js';

/**
 * Options passed to repository methods that modify jobs
 */
export interface JobRepositoryOptions {
	/** Name to set as lastModifiedBy on the job */
	lastModifiedBy?: string;
}

/**
 * Options for saveJobState
 */
export interface SaveJobStateOptions extends JobRepositoryOptions {
	/**
	 * Makes the write conditional on the lock (compare-and-set): the state is only written if the
	 * stored lockedAt still equals this value, i.e. this worker still holds the lock. The job
	 * processor passes it for every write it makes while holding a lock (job start, touch(),
	 * job end), so a worker whose lock expired and was taken over by another worker cannot
	 * overwrite that worker's lock or state.
	 *
	 * The comparison is at millisecond precision (lockedAt values are JavaScript dates).
	 */
	expectedLockedAt?: Date;
	/**
	 * Guards the nextRunAt write: nextRunAt is only overwritten if the stored value still
	 * equals this (including null). The job processor passes the nextRunAt it wrote when the
	 * run started, so a save() made while the job was running (for example a debounced or
	 * unique save scheduling another run) is not overwritten by touch() or the end write.
	 * The other state fields are still written either way.
	 *
	 * The comparison is at millisecond precision (nextRunAt values are JavaScript dates).
	 * Backends that predate this option ignore it and overwrite nextRunAt as before.
	 */
	expectedNextRunAt?: Date | null;
}

/**
 * Options for removing jobs (database-agnostic)
 */
export interface RemoveJobsOptions {
	/** Remove job by ID */
	id?: JobId | string;
	/** Remove jobs by IDs */
	ids?: (JobId | string)[];
	/** Remove jobs by name */
	name?: string;
	/** Remove jobs by names (include) */
	names?: string[];
	/** Remove jobs NOT matching these names (exclude) */
	notNames?: string[];
	/** Remove jobs matching data */
	data?: unknown;
}

/**
 * Database-agnostic job repository interface.
 * Implementations can be created for MongoDB, PostgreSQL, etc.
 */
export interface JobRepository {
	/**
	 * Connect to the database
	 */
	connect(): Promise<void>;

	/**
	 * Query jobs with filtering, pagination, and state computation
	 */
	queryJobs(options?: JobsQueryOptions): Promise<JobsResult>;

	/**
	 * Get overview statistics for all job types
	 */
	getJobsOverview(): Promise<JobsOverview[]>;

	/**
	 * Get all distinct job names
	 */
	getDistinctJobNames(): Promise<string[]>;

	/**
	 * Get a single job by ID
	 */
	getJobById(id: string): Promise<JobParameters | null>;

	/**
	 * Get count of jobs ready to run (nextRunAt < now)
	 */
	getQueueSize(): Promise<number>;

	/**
	 * Remove jobs matching the given options
	 * @returns Number of jobs removed
	 */
	removeJobs(options: RemoveJobsOptions): Promise<number>;

	/**
	 * Save a job (insert or update)
	 */
	saveJob<DATA = unknown>(
		job: JobParameters<DATA>,
		options: JobRepositoryOptions | undefined
	): Promise<JobParameters<DATA>>;

	/**
	 * Update job state fields (lockedAt, lastRunAt, progress, etc.)
	 *
	 * With `options.expectedLockedAt`, the write is a compare-and-set on the lock: it returns
	 * `false` and writes nothing if the stored lockedAt differs (another worker re-locked the job,
	 * the job was unlocked) or the job no longer exists, and `true` if the state was written.
	 * Without it, the write is unconditional and an error is thrown if the job does not exist.
	 *
	 * Backends that predate `expectedLockedAt` ignore it and resolve to `undefined`; agenda then
	 * falls back to an unconditional write, which cannot detect a lock taken over by another worker.
	 */
	saveJobState(
		job: JobParameters,
		options: SaveJobStateOptions | undefined
	): Promise<void | boolean>;

	/**
	 * Attempt to lock a job for processing
	 * @returns The locked job data, or undefined if lock failed
	 */
	lockJob(
		job: JobParameters,
		options: JobRepositoryOptions | undefined
	): Promise<JobParameters | undefined>;

	/**
	 * Unlock a single job, unless it is running (nextRunAt is null).
	 * If `job.lockedAt` is set, the job is only unlocked while its lock is still that one, so a
	 * lock another worker took in the meantime stays.
	 */
	unlockJob(job: JobParameters): Promise<void>;

	/**
	 * Unlock multiple jobs by ID
	 */
	unlockJobs(jobIds: (JobId | string)[]): Promise<void>;

	/**
	 * Find and lock the next job to run for a given job type
	 */
	getNextJobToRun(
		jobName: string,
		nextScanAt: Date,
		lockDeadline: Date,
		now: Date | undefined,
		options: JobRepositoryOptions | undefined
	): Promise<JobParameters | undefined>;

	/**
	 * Disable jobs matching the given options
	 * @returns Number of jobs disabled
	 */
	disableJobs(options: RemoveJobsOptions): Promise<number>;

	/**
	 * Enable jobs matching the given options
	 * @returns Number of jobs enabled
	 */
	enableJobs(options: RemoveJobsOptions): Promise<number>;

	/**
	 * Remove ALL jobs from the database unconditionally.
	 * @returns Number of jobs removed
	 */
	purgeAllJobs(): Promise<number>;
}
