import debug from 'debug';
import { Redis } from 'ioredis';
import { createHash, randomUUID } from 'crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { toJobId, computeJobState } from 'agenda';
import type {
	JobRepository,
	JobRepositoryOptions,
	SaveJobStateOptions,
	RemoveJobsOptions,
	JobParameters,
	JobId,
	JobsQueryOptions,
	JobsResult,
	JobsOverview,
	JobWithState,
	JobsSort,
	SortDirection
} from 'agenda';
import type { RedisBackendConfig, RedisJobData } from './types.js';

const log = debug('agenda:redis:repository');

/** How long a unique-save lock is held at most, if its owner dies before releasing it */
const UNIQUE_LOCK_TTL_MS = 30_000;
/** How long a save waits for another save of the same unique job before giving up */
const UNIQUE_LOCK_WAIT_MS = 30_000;
/** Deletes the lock only if it is still held by the given token */
const RELEASE_LOCK_SCRIPT = `
if redis.call('get', KEYS[1]) == ARGV[1] then
	return redis.call('del', KEYS[1])
end
return 0
`;

/**
 * Recursively check whether `stored` contains every key/value of `filter`.
 *
 * Mirrors the containment semantics of the Mongo (dot-notation) and Postgres
 * (jsonb `@>`) backends: plain objects are matched key-by-key (allowing extra
 * keys in `stored`), and leaf values must be strictly equal. This avoids the
 * false positives/negatives of the previous JSON-substring approach (e.g.
 * `{ x: 1 }` no longer matches stored `{ x: 11 }`, and `{ b: 2, a: 1 }` matches
 * stored `{ a: 1, b: 2 }` regardless of key order).
 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function matchesContainment(stored: unknown, filter: unknown): boolean {
	if (isPlainObject(filter)) {
		if (!isPlainObject(stored)) return false;
		for (const key of Object.keys(filter)) {
			if (!matchesContainment(stored[key], filter[key])) return false;
		}
		return true;
	}
	if (Array.isArray(filter)) {
		if (!Array.isArray(stored) || stored.length !== filter.length) return false;
		return filter.every((value, index) => matchesContainment(stored[index], value));
	}
	return stored === filter;
}

/**
 * Stored job data is JSON, so normalize the filter the same way before matching
 * (Date -> ISO string, ObjectId -> hex string, undefined keys dropped), like the
 * previous substring match and Postgres' `@>` with a JSON-serialized filter did.
 */
function matchesDataFilter(stored: unknown, filter: unknown): boolean {
	return matchesContainment(stored, JSON.parse(JSON.stringify(filter)));
}

/**
 * Redis implementation of JobRepository
 *
 * Data structure:
 * - `{prefix}job:{id}` - Hash containing job data
 * - `{prefix}jobs:all` - Set of all job IDs
 * - `{prefix}jobs:by_name:{name}` - Set of job IDs by name
 * - `{prefix}jobs:by_next_run_at` - Sorted set of job IDs by nextRunAt timestamp
 * - `{prefix}jobs:single:{name}` - String storing ID of single-type job for a name
 */
export class RedisJobRepository implements JobRepository {
	private redis: Redis;
	private ownClient: boolean;
	private keyPrefix: string;
	private sort: { nextRunAt?: SortDirection; priority?: SortDirection };

	constructor(private config: RedisBackendConfig) {
		this.keyPrefix = config.keyPrefix || 'agenda:';
		this.sort = config.sort || { nextRunAt: 'asc', priority: 'desc' };

		// Use existing client or create a new one
		if (config.redis) {
			this.redis = config.redis;
			this.ownClient = false;
		} else if (config.connectionString) {
			this.redis = new Redis(config.connectionString);
			this.ownClient = true;
		} else if (config.redisOptions) {
			this.redis = new Redis(config.redisOptions);
			this.ownClient = true;
		} else {
			throw new Error('RedisBackend requires redis, connectionString, or redisOptions');
		}
	}

	/**
	 * Get the underlying Redis client (for use by notification channel)
	 */
	getRedis(): Redis {
		return this.redis;
	}

	/**
	 * Generate Redis key with prefix
	 */
	private key(suffix: string): string {
		return `${this.keyPrefix}${suffix}`;
	}

	async connect(): Promise<void> {
		log('connecting to Redis');

		// Test connection
		await this.redis.ping();
		log('connection successful');
	}

	async disconnect(): Promise<void> {
		log('disconnecting from Redis');
		// Only close the client if we created it
		if (this.ownClient) {
			this.redis.disconnect();
		}
	}

	/**
	 * Convert Redis hash data to JobParameters
	 */
	private hashToJob<DATA = unknown>(data: Record<string, string>): JobParameters<DATA> {
		return {
			_id: toJobId(data.id) as JobId,
			name: data.name,
			priority: parseInt(data.priority, 10),
			nextRunAt: data.nextRunAt && data.nextRunAt !== 'null' ? new Date(data.nextRunAt) : null,
			type: data.type as 'normal' | 'single',
			lockedAt:
				data.lockedAtMs && data.lockedAtMs !== 'null'
					? new Date(parseInt(data.lockedAtMs, 10))
					: undefined,
			lastFinishedAt:
				data.lastFinishedAt && data.lastFinishedAt !== 'null'
					? new Date(data.lastFinishedAt)
					: undefined,
			failedAt:
				data.failedAt && data.failedAt !== 'null' ? new Date(data.failedAt) : undefined,
			failCount:
				data.failCount && data.failCount !== 'null'
					? parseInt(data.failCount, 10)
					: undefined,
			failReason:
				data.failReason && data.failReason !== 'null' ? data.failReason : undefined,
			repeatTimezone:
				data.repeatTimezone && data.repeatTimezone !== 'null'
					? data.repeatTimezone
					: undefined,
			lastRunAt:
				data.lastRunAt && data.lastRunAt !== 'null' ? new Date(data.lastRunAt) : undefined,
			repeatInterval:
				data.repeatInterval && data.repeatInterval !== 'null'
					? data.repeatInterval
					: undefined,
			data: JSON.parse(data.data || '{}') as DATA,
			repeatAt: data.repeatAt && data.repeatAt !== 'null' ? data.repeatAt : undefined,
			disabled: data.disabled === 'true',
			progress:
				data.progress && data.progress !== 'null' ? parseFloat(data.progress) : undefined,
			fork: data.fork === 'true',
			lastModifiedBy:
				data.lastModifiedBy && data.lastModifiedBy !== 'null'
					? data.lastModifiedBy
					: undefined,
			debounceStartedAt:
				data.debounceStartedAt && data.debounceStartedAt !== 'null'
					? new Date(data.debounceStartedAt)
					: undefined,
			startDate:
				data.startDate && data.startDate !== 'null' ? new Date(data.startDate) : undefined,
			endDate: data.endDate && data.endDate !== 'null' ? new Date(data.endDate) : undefined,
			skipDays:
				data.skipDays && data.skipDays !== 'null'
					? (JSON.parse(data.skipDays) as number[])
					: undefined
		};
	}

	/**
	 * Convert JobParameters to Redis hash data
	 */
	private jobToHash<DATA = unknown>(
		job: JobParameters<DATA>,
		id: string,
		lastModifiedBy: string | undefined
	): RedisJobData {
		const now = new Date().toISOString();
		return {
			id,
			name: job.name,
			priority: String(job.priority ?? 0),
			nextRunAt: job.nextRunAt?.toISOString() || 'null',
			type: job.type || 'normal',
			lockedAtMs: job.lockedAt ? String(job.lockedAt.getTime()) : 'null',
			lastFinishedAt: job.lastFinishedAt?.toISOString() || 'null',
			failedAt: job.failedAt?.toISOString() || 'null',
			failCount: job.failCount !== undefined ? String(job.failCount) : 'null',
			failReason: job.failReason ?? 'null',
			repeatTimezone: job.repeatTimezone ?? 'null',
			lastRunAt: job.lastRunAt?.toISOString() || 'null',
			repeatInterval: job.repeatInterval !== undefined ? String(job.repeatInterval) : 'null',
			data: JSON.stringify(job.data ?? {}),
			repeatAt: job.repeatAt ?? 'null',
			disabled: String(job.disabled ?? false),
			progress: job.progress !== undefined ? String(job.progress) : 'null',
			fork: String(job.fork ?? false),
			lastModifiedBy: lastModifiedBy ?? 'null',
			debounceStartedAt: job.debounceStartedAt?.toISOString() || 'null',
			startDate: job.startDate?.toISOString() || 'null',
			endDate: job.endDate?.toISOString() || 'null',
			skipDays: job.skipDays ? JSON.stringify(job.skipDays) : 'null',
			createdAt: now,
			updatedAt: now
		};
	}

	/**
	 * Get score for sorted set based on nextRunAt and priority
	 * Score format: timestamp.priority (e.g., 1234567890.005 for priority 5)
	 */
	private getJobScore(nextRunAt: Date | null, priority: number): number {
		if (!nextRunAt) {
			return Number.MAX_SAFE_INTEGER; // Jobs without nextRunAt go to the end
		}
		// Combine timestamp with priority as decimal part.
		// Map the signed priority into a fractional tiebreak in (0, 1) so that a
		// higher priority yields a strictly smaller part (comes first when sorting
		// ascending) while keeping adjacent priorities distinct. Agenda's named
		// priorities are negative (lowest=-20, low=-10, normal=0, high=10, highest=20),
		// so clamping to [0, 99] (the previous behaviour) collapsed every
		// non-positive priority to the same tiebreak and broke ordering.
		const clampedPriority = Math.min(Math.max(priority, -1000), 1000);
		const priorityPart = (1000 - clampedPriority) / 2001;
		return nextRunAt.getTime() + priorityPart;
	}

	async getJobById(id: string): Promise<JobParameters | null> {
		const data = await this.redis.hgetall(this.key(`job:${id}`));

		if (!data || Object.keys(data).length === 0) {
			return null;
		}

		return this.hashToJob(data);
	}

	async queryJobs(options: JobsQueryOptions = {}): Promise<JobsResult> {
		const {
			name,
			names,
			state,
			id,
			ids,
			search,
			data,
			includeDisabled = true,
			sort,
			skip = 0,
			limit = 0
		} = options;
		const now = new Date();

		// Get all job IDs to filter
		let jobIds: string[];

		if (id) {
			jobIds = [id];
		} else if (ids && ids.length > 0) {
			jobIds = ids.map((i: string | JobId) => i.toString());
		} else if (name) {
			jobIds = await this.redis.smembers(this.key(`jobs:by_name:${name}`));
		} else if (names && names.length > 0) {
			const sets = names.map((n: string) => this.key(`jobs:by_name:${n}`));
			jobIds = await this.redis.sunion(...sets);
		} else {
			jobIds = await this.redis.smembers(this.key('jobs:all'));
		}

		// Fetch all jobs
		const jobs: JobWithState[] = [];
		for (const jobId of jobIds) {
			const jobData = await this.redis.hgetall(this.key(`job:${jobId}`));
			if (!jobData || Object.keys(jobData).length === 0) continue;

			const job = this.hashToJob(jobData);

			// Apply filters
			if (!includeDisabled && job.disabled) continue;
			if (search && !job.name.toLowerCase().includes(search.toLowerCase())) continue;
			if (data !== undefined) {
				if (!matchesDataFilter(job.data, data)) continue;
			}

			const jobState = computeJobState(job, now);
			// Special handling for 'paused' state which is based on disabled field
			if (state) {
				if (state === 'paused') {
					if (job.disabled !== true) continue;
				} else if (jobState !== state) {
					continue;
				}
			}

			jobs.push({
				...job,
				_id: job._id as JobId,
				state: jobState
			});
		}

		// Sort jobs
		this.sortJobs(jobs, sort);

		// Apply pagination
		const total = jobs.length;
		let result = jobs;
		if (limit > 0) {
			result = jobs.slice(skip, skip + limit);
		} else if (skip > 0) {
			result = jobs.slice(skip);
		}

		return { jobs: result, total };
	}

	private sortJobs(jobs: JobWithState[], sort?: JobsSort): void {
		jobs.sort((a, b) => {
			const cmp = this.compareJobs(a, b, sort);
			if (cmp !== 0) return cmp;
			// Unique tiebreaker: jobs are loaded from sets, whose order is not stable, so without
			// it skip/limit pages can repeat and skip jobs that have equal sort values.
			const aId = String(a._id);
			const bId = String(b._id);
			return aId < bId ? -1 : aId > bId ? 1 : 0;
		});
	}

	private compareJobs(a: JobWithState, b: JobWithState, sort?: JobsSort): number {
		if (sort) {
			if (sort.nextRunAt !== undefined) {
				const aTime = a.nextRunAt?.getTime() ?? Number.MAX_SAFE_INTEGER;
				const bTime = b.nextRunAt?.getTime() ?? Number.MAX_SAFE_INTEGER;
				const cmp = sort.nextRunAt === 'asc' ? aTime - bTime : bTime - aTime;
				if (cmp !== 0) return cmp;
			}
			if (sort.priority !== undefined) {
				const cmp = sort.priority === 'asc' ? a.priority - b.priority : b.priority - a.priority;
				if (cmp !== 0) return cmp;
			}
			if (sort.lastRunAt !== undefined) {
				const aTime = a.lastRunAt?.getTime() ?? 0;
				const bTime = b.lastRunAt?.getTime() ?? 0;
				const cmp = sort.lastRunAt === 'asc' ? aTime - bTime : bTime - aTime;
				if (cmp !== 0) return cmp;
			}
			if (sort.lastFinishedAt !== undefined) {
				const aTime = a.lastFinishedAt?.getTime() ?? 0;
				const bTime = b.lastFinishedAt?.getTime() ?? 0;
				const cmp = sort.lastFinishedAt === 'asc' ? aTime - bTime : bTime - aTime;
				if (cmp !== 0) return cmp;
			}
			if (sort.name !== undefined) {
				const cmp = a.name.localeCompare(b.name);
				return sort.name === 'asc' ? cmp : -cmp;
			}
		}
		// Default sort: nextRunAt DESC, lastRunAt DESC
		const aNextRun = a.nextRunAt?.getTime() ?? 0;
		const bNextRun = b.nextRunAt?.getTime() ?? 0;
		if (aNextRun !== bNextRun) return bNextRun - aNextRun;
		const aLastRun = a.lastRunAt?.getTime() ?? 0;
		const bLastRun = b.lastRunAt?.getTime() ?? 0;
		return bLastRun - aLastRun;
	}

	async getJobsOverview(): Promise<JobsOverview[]> {
		const now = new Date();
		const names = await this.getDistinctJobNames();

		const overviews = await Promise.all(
			names.map(async (name: string) => {
				const jobIds = await this.redis.smembers(this.key(`jobs:by_name:${name}`));

				const overview: JobsOverview = {
					name,
					total: jobIds.length,
					running: 0,
					scheduled: 0,
					queued: 0,
					completed: 0,
					failed: 0,
					repeating: 0,
					paused: 0
				};

				for (const jobId of jobIds) {
					const jobData = await this.redis.hgetall(this.key(`job:${jobId}`));
					if (!jobData || Object.keys(jobData).length === 0) continue;

					const job = this.hashToJob(jobData);
					if (job.disabled === true) {
						overview.paused++;
					} else {
						const state = computeJobState(job, now);
						overview[state as keyof typeof overview]++;
					}
				}

				return overview;
			})
		);

		return overviews;
	}

	async getDistinctJobNames(): Promise<string[]> {
		const pattern = this.key('jobs:by_name:*');
		const keys = await this.redis.keys(pattern);
		const prefix = this.key('jobs:by_name:');
		return keys.map((k: string) => k.slice(prefix.length)).sort();
	}

	async getQueueSize(): Promise<number> {
		const now = Date.now();
		// Get jobs with nextRunAt < now using the sorted set
		const jobIds = await this.redis.zrangebyscore(
			this.key('jobs:by_next_run_at'),
			0,
			now
		);
		return jobIds.length;
	}

	async removeJobs(options: RemoveJobsOptions): Promise<number> {
		let jobIds: string[] = [];

		if (options.id) {
			jobIds = [options.id.toString()];
		} else if (options.ids && options.ids.length > 0) {
			jobIds = options.ids.map((id: JobId | string) => id.toString());
		} else if (options.name) {
			jobIds = await this.redis.smembers(this.key(`jobs:by_name:${options.name}`));
		} else if (options.names && options.names.length > 0) {
			const sets = options.names.map((n: string) => this.key(`jobs:by_name:${n}`));
			jobIds = await this.redis.sunion(...sets);
		} else if (options.notNames && options.notNames.length > 0) {
			const allIds = await this.redis.smembers(this.key('jobs:all'));
			const excludeSets = options.notNames.map((n: string) => this.key(`jobs:by_name:${n}`));
			const excludeIds = new Set(await this.redis.sunion(...excludeSets));
			jobIds = allIds.filter((id: string) => !excludeIds.has(id));
		} else if (options.data !== undefined) {
			// No name/id filter — scan all jobs for data match
			jobIds = await this.filterJobIdsByData(
				await this.redis.smembers(this.key('jobs:all')),
				options.data
			);
		} else {
			// No criteria - don't delete anything
			return 0;
		}

		// Apply data filter as a secondary filter when combined with name/id filters
		if (options.data !== undefined && (options.name || options.names || options.notNames || options.id || options.ids)) {
			jobIds = await this.filterJobIdsByData(jobIds, options.data);
		}

		if (jobIds.length === 0) {
			return 0;
		}

		let removed = 0;
		for (const jobId of jobIds) {
			const jobData = await this.redis.hgetall(this.key(`job:${jobId}`));
			if (!jobData || Object.keys(jobData).length === 0) continue;

			const job = this.hashToJob(jobData);
			await this.deleteJob(jobId, job.name, job.type);
			removed++;
		}

		return removed;
	}

	/**
	 * Filter job IDs by matching against their stored data field.
	 * Uses recursive value containment (matching Mongo/Postgres semantics)
	 * rather than a JSON-substring match, which avoids false positives such as
	 * `{ id: 1 }` matching stored `{ id: 11 }`.
	 */
	private async filterJobIdsByData(jobIds: string[], dataFilter: unknown): Promise<string[]> {
		const matching: string[] = [];
		for (const jobId of jobIds) {
			const jobData = await this.redis.hget(this.key(`job:${jobId}`), 'data');
			if (jobData === null || jobData === undefined) continue;
			let stored: unknown;
			try {
				stored = JSON.parse(jobData || '{}');
			} catch {
				continue;
			}
			if (matchesDataFilter(stored, dataFilter)) {
				matching.push(jobId);
			}
		}
		return matching;
	}

	/**
	 * Get job IDs matching the given options
	 */
	private async getJobIdsFromOptions(options: RemoveJobsOptions): Promise<string[]> {
		let jobIds: string[] = [];

		if (options.id) {
			jobIds = [options.id.toString()];
		} else if (options.ids && options.ids.length > 0) {
			jobIds = options.ids.map((id: JobId | string) => id.toString());
		} else if (options.name) {
			jobIds = await this.redis.smembers(this.key(`jobs:by_name:${options.name}`));
		} else if (options.names && options.names.length > 0) {
			const sets = options.names.map((n: string) => this.key(`jobs:by_name:${n}`));
			jobIds = await this.redis.sunion(...sets);
		} else if (options.notNames && options.notNames.length > 0) {
			const allIds = await this.redis.smembers(this.key('jobs:all'));
			const excludeSets = options.notNames.map((n: string) => this.key(`jobs:by_name:${n}`));
			const excludeIds = new Set(await this.redis.sunion(...excludeSets));
			jobIds = allIds.filter((id: string) => !excludeIds.has(id));
		} else if (options.data !== undefined) {
			// No name/id filter — scan all jobs for data match
			return this.filterJobIdsByData(
				await this.redis.smembers(this.key('jobs:all')),
				options.data
			);
		} else {
			return [];
		}

		// Apply data filter as a secondary filter when combined with name/id filters
		if (options.data !== undefined) {
			jobIds = await this.filterJobIdsByData(jobIds, options.data);
		}

		return jobIds;
	}

	async disableJobs(options: RemoveJobsOptions): Promise<number> {
		const jobIds = await this.getJobIdsFromOptions(options);
		if (jobIds.length === 0) {
			return 0;
		}

		let modified = 0;
		const now = new Date().toISOString();
		for (const jobId of jobIds) {
			const exists = await this.redis.exists(this.key(`job:${jobId}`));
			if (!exists) continue;

			await this.redis.hset(this.key(`job:${jobId}`), 'disabled', 'true', 'updatedAt', now);
			modified++;
		}

		return modified;
	}

	async enableJobs(options: RemoveJobsOptions): Promise<number> {
		const jobIds = await this.getJobIdsFromOptions(options);
		if (jobIds.length === 0) {
			return 0;
		}

		let modified = 0;
		const now = new Date().toISOString();
		for (const jobId of jobIds) {
			const exists = await this.redis.exists(this.key(`job:${jobId}`));
			if (!exists) continue;

			await this.redis.hset(this.key(`job:${jobId}`), 'disabled', 'false', 'updatedAt', now);
			modified++;
		}

		return modified;
	}

	async purgeAllJobs(): Promise<number> {
		const allIds = await this.redis.smembers(this.key('jobs:all'));
		if (allIds.length === 0) {
			return 0;
		}

		let removed = 0;
		for (const jobId of allIds) {
			const jobData = await this.redis.hgetall(this.key(`job:${jobId}`));
			if (!jobData || Object.keys(jobData).length === 0) continue;

			const job = this.hashToJob(jobData);
			await this.deleteJob(jobId, job.name, job.type);
			removed++;
		}

		return removed;
	}

	private async deleteJob(id: string, name: string, type: string): Promise<void> {
		const pipeline = this.redis.pipeline();

		// Delete the job hash
		pipeline.del(this.key(`job:${id}`));

		// Remove from indexes
		pipeline.srem(this.key('jobs:all'), id);
		pipeline.srem(this.key(`jobs:by_name:${name}`), id);
		pipeline.zrem(this.key('jobs:by_next_run_at'), id);

		// Remove single job reference if applicable
		if (type === 'single') {
			pipeline.del(this.key(`jobs:single:${name}`));
		}

		await pipeline.exec();
	}

	async unlockJob(job: JobParameters): Promise<void> {
		if (!job._id) return;

		// Only unlock jobs which are not currently processed (nextRunAt is not null), and only
		// the lock the caller holds, not one another worker took since
		await this.redis.eval(
			RedisJobRepository.UNLOCK_JOB_SCRIPT,
			1,
			this.key(`job:${job._id.toString()}`),
			job.lockedAt ? String(new Date(job.lockedAt).getTime()) : ''
		);
	}

	private static readonly UNLOCK_JOB_SCRIPT = `
		local nextRunAt = redis.call('HGET', KEYS[1], 'nextRunAt')
		if not nextRunAt or nextRunAt == 'null' then
			return 0
		end
		if ARGV[1] ~= '' then
			local stored = redis.call('HGET', KEYS[1], 'lockedAtMs')
			if not stored or stored == 'null' or tonumber(stored) ~= tonumber(ARGV[1]) then
				return 0
			end
		end
		redis.call('HSET', KEYS[1], 'lockedAtMs', 'null')
		return 1
	`;

	async unlockJobs(jobIds: (JobId | string)[]): Promise<void> {
		if (jobIds.length === 0) return;

		for (const jobId of jobIds) {
			const id = jobId.toString();
			await this.redis.hset(this.key(`job:${id}`), 'lockedAtMs', 'null');
		}
	}

	async lockJob(
		job: JobParameters,
		options: JobRepositoryOptions | undefined
	): Promise<JobParameters | undefined> {
		if (!job._id) return undefined;

		const jobId = job._id.toString();
		const now = new Date();

		// Use WATCH/MULTI/EXEC for atomic check-and-set
		await this.redis.watch(this.key(`job:${jobId}`));

		try {
			const jobData = await this.redis.hgetall(this.key(`job:${jobId}`));
			if (!jobData || Object.keys(jobData).length === 0) {
				await this.redis.unwatch();
				return undefined;
			}

			// Check conditions
			if (jobData.lockedAtMs && jobData.lockedAtMs !== 'null') {
				await this.redis.unwatch();
				return undefined;
			}
			if (jobData.disabled === 'true') {
				await this.redis.unwatch();
				return undefined;
			}
			if (jobData.name !== job.name) {
				await this.redis.unwatch();
				return undefined;
			}
			if (job.nextRunAt) {
				const storedNextRunAt = jobData.nextRunAt !== 'null' ? new Date(jobData.nextRunAt) : null;
				if (!storedNextRunAt || storedNextRunAt.getTime() !== job.nextRunAt.getTime()) {
					await this.redis.unwatch();
					return undefined;
				}
			}

			// Lock the job atomically
			const result = await this.redis
				.multi()
				.hset(this.key(`job:${jobId}`), 'lockedAtMs', String(now.getTime()))
				.hset(this.key(`job:${jobId}`), 'lastModifiedBy', options?.lastModifiedBy ?? 'null')
				.hset(this.key(`job:${jobId}`), 'updatedAt', now.toISOString())
				.exec();

			if (!result) {
				// Transaction was aborted (key was modified)
				return undefined;
			}

			// Return the updated job
			const updatedData = await this.redis.hgetall(this.key(`job:${jobId}`));
			return this.hashToJob(updatedData);
		} catch {
			await this.redis.unwatch();
			return undefined;
		}
	}

	/**
	 * Lua script for atomic find-and-lock operation.
	 * This ensures that only one worker can lock a job, even under concurrent access.
	 *
	 * Arguments:
	 * KEYS[1] = jobs:by_name:{jobName} set
	 * KEYS[2] = jobs:by_next_run_at sorted set
	 * KEYS[3] = job:{id} hash prefix (without the id)
	 * ARGV[1] = nextScanAt timestamp (ms)
	 * ARGV[2] = lockDeadline timestamp (ms)
	 * ARGV[3] = lockTime ISO string
	 * ARGV[4] = lastModifiedBy
	 * ARGV[5] = sort direction ('asc' or 'desc')
	 *
	 * Returns: job ID if locked, nil if no job available
	 */
	private static readonly FIND_AND_LOCK_SCRIPT = `
		local jobIds = redis.call('SMEMBERS', KEYS[1])
		if #jobIds == 0 then
			return nil
		end

		local nextScanAt = tonumber(ARGV[1])
		local lockDeadline = tonumber(ARGV[2])
		local lockTime = ARGV[3]
		local lastModifiedBy = ARGV[4]
		local sortDir = ARGV[5]
		local keyPrefix = KEYS[3]

		-- Get scores and sort candidates
		local candidates = {}
		for _, jobId in ipairs(jobIds) do
			local score = redis.call('ZSCORE', KEYS[2], jobId)
			if score then
				table.insert(candidates, {id = jobId, score = tonumber(score)})
			end
		end

		-- Sort by score
		if sortDir == 'asc' then
			table.sort(candidates, function(a, b) return a.score < b.score end)
		else
			table.sort(candidates, function(a, b) return a.score > b.score end)
		end

		-- Try to lock each candidate
		for _, candidate in ipairs(candidates) do
			local jobKey = keyPrefix .. candidate.id
			local jobData = redis.call('HGETALL', jobKey)

			if #jobData > 0 then
				-- Convert array to table
				local data = {}
				for i = 1, #jobData, 2 do
					data[jobData[i]] = jobData[i + 1]
				end

				-- Check if disabled
				if data.disabled ~= 'true' then
					local lockedAtMs = data.lockedAtMs
					local nextRunAt = data.nextRunAt

					-- Check if job is ready to run
					local isUnlockedAndReady = false
					local isStale = false

					if not lockedAtMs or lockedAtMs == 'null' then
						-- Job is unlocked
						if nextRunAt and nextRunAt ~= 'null' then
							-- We compare scores since they're based on nextRunAt
							if candidate.score <= nextScanAt then
								isUnlockedAndReady = true
							end
						end
					else
						-- Job is locked - check if stale
						local lockedAtTime = tonumber(lockedAtMs)
						if lockedAtTime and lockedAtTime <= lockDeadline then
							isStale = true
						end
					end

					if isUnlockedAndReady or isStale then
						-- Lock the job atomically
						local lockTimeMs = redis.call('TIME')
						local lockTimestamp = (lockTimeMs[1] * 1000) + math.floor(lockTimeMs[2] / 1000)
						redis.call('HSET', jobKey, 'lockedAtMs', tostring(lockTimestamp), 'lastModifiedBy', lastModifiedBy, 'updatedAt', lockTime)
						return candidate.id
					end
				end
			end
		end

		return nil
	`;

	async getNextJobToRun(
		jobName: string,
		nextScanAt: Date,
		lockDeadline: Date,
		now: Date | undefined,
		options: JobRepositoryOptions | undefined
	): Promise<JobParameters | undefined> {
		const lockTime = now ?? new Date();

		// Use Lua script for atomic find-and-lock
		const result = await this.redis.eval(
			RedisJobRepository.FIND_AND_LOCK_SCRIPT,
			3, // number of keys
			this.key(`jobs:by_name:${jobName}`),
			this.key('jobs:by_next_run_at'),
			this.key('job:'),
			nextScanAt.getTime().toString(),
			lockDeadline.getTime().toString(),
			lockTime.toISOString(),
			options?.lastModifiedBy ?? 'null',
			this.sort.nextRunAt || 'asc'
		) as string | null;

		if (!result) {
			return undefined;
		}

		// Fetch the locked job
		const jobData = await this.redis.hgetall(this.key(`job:${result}`));
		if (!jobData || Object.keys(jobData).length === 0) {
			return undefined;
		}

		return this.hashToJob(jobData);
	}

	/**
	 * Lua script that writes job state fields, optionally only if the job's lock is still
	 * the expected one, and optionally preserving a nextRunAt that changed since the run
	 * started (a save() during the run rescheduled the job).
	 *
	 * KEYS[1] = job:{id} hash
	 * KEYS[2] = jobs:by_next_run_at sorted set
	 * ARGV[1] = expected lockedAt (epoch ms), or '' for no lock check
	 * ARGV[2] = expected nextRunAt (ISO string or 'null'), or '' to always overwrite it
	 * ARGV[3] = job id (sorted set member)
	 * ARGV[4] = priority tiebreak added to the nextRunAt epoch ms score
	 * ARGV[5..] = hash field/value pairs to write
	 * Returns {1, effectiveNextRunAt} if written, {0, ''} if the job does not exist or
	 * its lockedAt differs from ARGV[1].
	 */
	private static readonly SAVE_JOB_STATE_SCRIPT = `
		if redis.call('EXISTS', KEYS[1]) == 0 then
			return {0, ''}
		end
		if ARGV[1] ~= '' then
			local stored = redis.call('HGET', KEYS[1], 'lockedAtMs')
			if not stored or stored == 'null' or tonumber(stored) ~= tonumber(ARGV[1]) then
				return {0, ''}
			end
		end
		local storedNextRunAt = redis.call('HGET', KEYS[1], 'nextRunAt') or 'null'
		local preserveNextRunAt = ARGV[2] ~= '' and storedNextRunAt ~= ARGV[2]
		local fields = {}
		local effectiveNextRunAt = storedNextRunAt
		for i = 5, #ARGV, 2 do
			if ARGV[i] == 'nextRunAt' then
				if not preserveNextRunAt then
					effectiveNextRunAt = ARGV[i + 1]
					fields[#fields + 1] = ARGV[i]
					fields[#fields + 1] = ARGV[i + 1]
				end
			else
				fields[#fields + 1] = ARGV[i]
				fields[#fields + 1] = ARGV[i + 1]
			end
		end
		redis.call('HSET', KEYS[1], unpack(fields))
		-- Update the sorted set score in the same script: a separate ZADD after
		-- this script returns can overwrite a reschedule another connection made
		-- in between, leaving the hash and the score disagreeing.
		local score = 9007199254740991
		if effectiveNextRunAt ~= 'null' then
			local year, month, day, hour, minute, second, millisecond = string.match(
				effectiveNextRunAt,
				'^(%d+)-(%d+)-(%d+)T(%d+):(%d+):(%d+)%.(%d+)Z$'
			)
			if year then
				year, month, day = tonumber(year), tonumber(month), tonumber(day)
				local y = month <= 2 and year - 1 or year
				local era = math.floor(y / 400)
				local yoe = y - era * 400
				local mp = month > 2 and month - 3 or month + 9
				local doy = math.floor((153 * mp + 2) / 5) + day - 1
				local doe = yoe * 365 + math.floor(yoe / 4) - math.floor(yoe / 100) + doy
				local days = era * 146097 + doe - 719468
				local epochMs = (((days * 24 + tonumber(hour)) * 60 + tonumber(minute)) * 60
					+ tonumber(second)) * 1000 + tonumber(millisecond)
				score = epochMs + tonumber(ARGV[4])
			end
		end
		redis.call('ZADD', KEYS[2], score, ARGV[3])
		return {1, effectiveNextRunAt}
	`;

	async saveJobState(
		job: JobParameters,
		options: SaveJobStateOptions | undefined
	): Promise<boolean> {
		if (!job._id) {
			throw new Error('Cannot save job state without job ID');
		}

		const jobId = job._id.toString();
		const now = new Date().toISOString();
		const jobKey = this.key(`job:${jobId}`);

		// Update state fields
		const updates: Record<string, string> = {
			lockedAtMs: job.lockedAt ? String(job.lockedAt.getTime()) : 'null',
			nextRunAt: job.nextRunAt?.toISOString() || 'null',
			lastRunAt: job.lastRunAt?.toISOString() || 'null',
			progress: job.progress !== undefined ? String(job.progress) : 'null',
			failReason: job.failReason ?? 'null',
			failCount: job.failCount !== undefined ? String(job.failCount) : 'null',
			failedAt: job.failedAt?.toISOString() || 'null',
			lastFinishedAt: job.lastFinishedAt?.toISOString() || 'null',
			fork: String(job.fork ?? false),
			lastModifiedBy: options?.lastModifiedBy ?? 'null',
			updatedAt: now
		};

		// One script for every write, conditional or not, so the hash fields and
		// the by_next_run_at score always change atomically together.
		const clampedPriority = Math.min(Math.max(job.priority, -1000), 1000);
		const priorityPart = (1000 - clampedPriority) / 2001;
		const [written] = (await this.redis.eval(
			RedisJobRepository.SAVE_JOB_STATE_SCRIPT,
			2,
			jobKey,
			this.key('jobs:by_next_run_at'),
			options?.expectedLockedAt
				? String(options.expectedLockedAt.getTime())
				: '',
			options?.expectedNextRunAt !== undefined
				? options.expectedNextRunAt?.toISOString() || 'null'
				: '',
			jobId,
			String(priorityPart),
			...Object.entries(updates).flat()
		)) as [number, string];
		if (written !== 1) {
			if (options?.expectedLockedAt) {
				return false;
			}
			throw new Error(
				`job ${job._id} (name: ${job.name}) cannot be updated in the database, maybe it does not exist anymore?`
			);
		}
		return true;
	}

	/**
	 * Lua script that creates a 'single' job unless one already exists.
	 *
	 * KEYS[1] = jobs:single:{name}
	 * KEYS[2] = job:{id} hash prefix (without the id)
	 * KEYS[3] = jobs:all set
	 * KEYS[4] = jobs:by_name:{name} set
	 * KEYS[5] = jobs:by_next_run_at sorted set
	 * ARGV[1] = id for the new job
	 * ARGV[2] = score for jobs:by_next_run_at
	 * ARGV[3..] = job hash field/value pairs
	 *
	 * Returns the id of the existing single job, or ARGV[1] if it was created.
	 */
	private static readonly CREATE_SINGLE_JOB_SCRIPT = `
		local existingId = redis.call('GET', KEYS[1])
		if existingId and redis.call('EXISTS', KEYS[2] .. existingId) == 1 then
			return existingId
		end

		local newId = ARGV[1]
		local fields = {}
		for i = 3, #ARGV do
			fields[#fields + 1] = ARGV[i]
		end
		redis.call('HSET', KEYS[2] .. newId, unpack(fields))
		redis.call('SADD', KEYS[3], newId)
		redis.call('SADD', KEYS[4], newId)
		redis.call('SET', KEYS[1], newId)
		redis.call('ZADD', KEYS[5], ARGV[2], newId)
		return newId
	`;

	/**
	 * Update an existing 'single' job with new scheduling/config values.
	 * Returns undefined if the job no longer exists.
	 */
	private async updateSingleJob<DATA = unknown>(
		jobId: string,
		props: Omit<JobParameters<DATA>, '_id' | 'unique' | 'uniqueOpts'>,
		options: JobRepositoryOptions | undefined
	): Promise<JobParameters<DATA> | undefined> {
		const existingData = await this.redis.hgetall(this.key(`job:${jobId}`));
		if (!existingData || Object.keys(existingData).length === 0) {
			return undefined;
		}

		const now = new Date();
		const shouldProtectNextRunAt = props.nextRunAt && props.nextRunAt <= now;

		const updates: Record<string, string> = {
			priority: String(props.priority ?? 0),
			repeatTimezone: props.repeatTimezone ?? 'null',
			repeatInterval: props.repeatInterval !== undefined ? String(props.repeatInterval) : 'null',
			data: JSON.stringify(props.data ?? {}),
			repeatAt: props.repeatAt ?? 'null',
			disabled: String(props.disabled ?? false),
			lastModifiedBy: options?.lastModifiedBy ?? 'null',
			startDate: props.startDate?.toISOString() || 'null',
			endDate: props.endDate?.toISOString() || 'null',
			skipDays: props.skipDays ? JSON.stringify(props.skipDays) : 'null',
			updatedAt: now.toISOString()
		};

		// Only update nextRunAt if not protecting it
		if (!shouldProtectNextRunAt || existingData.nextRunAt === 'null') {
			updates.nextRunAt = props.nextRunAt?.toISOString() || 'null';
		}

		await this.redis.hset(this.key(`job:${jobId}`), updates);

		// Update sorted set
		const nextRunAt = updates.nextRunAt !== undefined ? updates.nextRunAt : existingData.nextRunAt;
		const nextRunAtDate = nextRunAt !== 'null' ? new Date(nextRunAt) : null;
		const score = this.getJobScore(nextRunAtDate, props.priority ?? 0);
		await this.redis.zadd(this.key('jobs:by_next_run_at'), score, jobId);

		const updatedData = await this.redis.hgetall(this.key(`job:${jobId}`));
		return this.hashToJob<DATA>(updatedData);
	}

	async saveJob<DATA = unknown>(
		job: JobParameters<DATA>,
		options: JobRepositoryOptions | undefined
	): Promise<JobParameters<DATA>> {
		log('attempting to save a job');

		const { _id, unique, uniqueOpts, ...props } = job;

		// If the job already has an ID, update it
		if (_id) {
			log('job already has _id, updating');
			const jobId = _id.toString();

			const existingData = await this.redis.hgetall(this.key(`job:${jobId}`));
			if (!existingData || Object.keys(existingData).length === 0) {
				log('job %s was not found for update, returning original data', _id);
				return job;
			}

			// Verify name matches
			if (existingData.name !== props.name) {
				log('job %s name mismatch, returning original data', _id);
				return job;
			}

			// Update the job - only update scheduling/config fields, not execution state fields
			// Execution state (lockedAt, lastRunAt, lastFinishedAt, failedAt, failCount, failReason, progress)
			// should only be updated via saveJobState
			const now = new Date().toISOString();
			const updates: Record<string, string> = {
				priority: String(props.priority ?? 0),
				nextRunAt: props.nextRunAt?.toISOString() || 'null',
				type: props.type || 'normal',
				repeatTimezone: props.repeatTimezone ?? 'null',
				repeatInterval: props.repeatInterval !== undefined ? String(props.repeatInterval) : 'null',
				data: JSON.stringify(props.data ?? {}),
				repeatAt: props.repeatAt ?? 'null',
				disabled: String(props.disabled ?? false),
				fork: String(props.fork ?? false),
				lastModifiedBy: options?.lastModifiedBy ?? 'null',
				startDate: props.startDate?.toISOString() || 'null',
				endDate: props.endDate?.toISOString() || 'null',
				skipDays: props.skipDays ? JSON.stringify(props.skipDays) : 'null',
				updatedAt: now
			};

			// Only update fail-related fields if they were explicitly set (for job.fail().save() pattern)
			if (props.failReason !== undefined) {
				updates.failReason = props.failReason ?? 'null';
			}
			if (props.failedAt !== undefined) {
				updates.failedAt = props.failedAt?.toISOString() || 'null';
			}
			if (props.failCount !== undefined) {
				updates.failCount = String(props.failCount);
			}

			await this.redis.hset(this.key(`job:${jobId}`), updates);

			// Update sorted set
			const score = this.getJobScore(props.nextRunAt ?? null, props.priority ?? 0);
			await this.redis.zadd(this.key('jobs:by_next_run_at'), score, jobId);

			const updatedData = await this.redis.hgetall(this.key(`job:${jobId}`));
			return this.hashToJob<DATA>(updatedData);
		}

		// Handle 'single' type jobs - upsert by name
		if (props.type === 'single') {
			log('job with type of "single" found');

			const existingId = await this.redis.get(this.key(`jobs:single:${props.name}`));
			if (existingId) {
				const updated = await this.updateSingleJob<DATA>(existingId, props, options);
				if (updated) {
					return updated;
				}
			}

			// Create new single job. Another scheduler may be saving the same single job
			// right now, so check-and-create runs as one script: if a live single job
			// already exists, the script returns its id and we update that one instead.
			const newId = randomUUID();
			const hashData = this.jobToHash(props as JobParameters<DATA>, newId, options?.lastModifiedBy);
			const score = this.getJobScore(props.nextRunAt ?? null, props.priority ?? 0);

			const savedId = (await this.redis.eval(
				RedisJobRepository.CREATE_SINGLE_JOB_SCRIPT,
				5,
				this.key(`jobs:single:${props.name}`),
				this.key('job:'),
				this.key('jobs:all'),
				this.key(`jobs:by_name:${props.name}`),
				this.key('jobs:by_next_run_at'),
				newId,
				String(score),
				...Object.entries(hashData as unknown as Record<string, string>).flat()
			)) as string;

			if (savedId !== newId) {
				log('single job %s was created concurrently, updating it', savedId);
				const updated = await this.updateSingleJob<DATA>(savedId, props, options);
				if (updated) {
					return updated;
				}
			}

			const savedData = await this.redis.hgetall(this.key(`job:${savedId}`));
			return this.hashToJob<DATA>(savedData);
		}

		// Handle unique constraint
		if (unique) {
			// Saves with the same unique values take a short lock, so finding the matching job and
			// writing it are not interleaved with another save of the same job (duplicate inserts,
			// debounce state computed from a stale read).
			return this.withUniqueLock(props.name, unique, async () => {
				log('calling upsert with unique constraint');

				const debounce = uniqueOpts?.debounce;
				const now = new Date();
				const nowIso = now.toISOString();

				// Build query to find existing job
				const allIds = await this.redis.smembers(this.key(`jobs:by_name:${props.name}`));

				for (const jobId of allIds) {
					const jobData = await this.redis.hgetall(this.key(`job:${jobId}`));
					if (!jobData || Object.keys(jobData).length === 0) continue;

					let matches = true;
					for (const [key, value] of Object.entries(unique)) {
						if (key.startsWith('data.')) {
							const dataPath = key.substring(5);
							const data = JSON.parse(jobData.data || '{}');
							if (data[dataPath] !== value) {
								matches = false;
								break;
							}
						} else {
							const fieldMap: Record<string, string> = {
								nextRunAt: 'nextRunAt',
								priority: 'priority',
								type: 'type'
							};
							const field = fieldMap[key] || key;
							if (jobData[field] !== String(value)) {
								matches = false;
								break;
							}
						}
					}

					if (matches) {
						if (uniqueOpts?.insertOnly && !debounce) {
							return this.hashToJob<DATA>(jobData);
						}

						// Determine nextRunAt and debounceStartedAt for update
						let nextRunAt: string = props.nextRunAt?.toISOString() || 'null';
						let debounceStartedAt: string = 'null';

						if (debounce) {
							log('handling debounce with delay: %dms, strategy: %s', debounce.delay, debounce.strategy || 'trailing');

							const existingDebounceStartedAt = jobData.debounceStartedAt && jobData.debounceStartedAt !== 'null'
								? new Date(jobData.debounceStartedAt)
								: now;
							const timeSinceStart = now.getTime() - existingDebounceStartedAt.getTime();

							if (debounce.strategy === 'leading') {
								// Leading: while still within the debounce window, ignore the call
								// (keep the original nextRunAt). Once the window has elapsed, start a
								// fresh leading edge so the job fires again.
								if (timeSinceStart >= debounce.delay) {
									log('leading debounce: window elapsed, starting fresh leading edge');
									nextRunAt = nowIso;
									debounceStartedAt = now.toISOString();
								} else {
									log('leading debounce: within window, keeping original nextRunAt, updating data only');
									nextRunAt = jobData.nextRunAt || 'null';
									debounceStartedAt = existingDebounceStartedAt.toISOString();
								}
							} else {
								// Trailing (default): push nextRunAt forward
								if (debounce.maxWait && timeSinceStart >= debounce.maxWait) {
									log('maxWait exceeded (%dms >= %dms), forcing immediate execution', timeSinceStart, debounce.maxWait);
									nextRunAt = nowIso;
									debounceStartedAt = 'null'; // Reset for next cycle
								} else {
									// Schedule for delay ms from now, but never past the maxWait deadline
									// so the job still runs within maxWait if saves stop.
									const newNextRunAt = new Date(now.getTime() + debounce.delay);
									if (debounce.maxWait) {
										const deadline = existingDebounceStartedAt.getTime() + debounce.maxWait;
										if (newNextRunAt.getTime() > deadline) {
											newNextRunAt.setTime(deadline);
										}
									}
									nextRunAt = newNextRunAt.toISOString();
									debounceStartedAt = existingDebounceStartedAt.toISOString();
									log('trailing debounce: rescheduling to %s', nextRunAt);
								}
							}
						}

						// Update existing job
						const updates: Record<string, string> = {
							priority: String(props.priority ?? 0),
							nextRunAt,
							type: props.type || 'normal',
							repeatTimezone: props.repeatTimezone ?? 'null',
							repeatInterval: props.repeatInterval !== undefined ? String(props.repeatInterval) : 'null',
							data: JSON.stringify(props.data ?? {}),
							repeatAt: props.repeatAt ?? 'null',
							disabled: String(props.disabled ?? false),
							lastModifiedBy: options?.lastModifiedBy ?? 'null',
							debounceStartedAt,
							startDate: props.startDate?.toISOString() || 'null',
							endDate: props.endDate?.toISOString() || 'null',
							skipDays: props.skipDays ? JSON.stringify(props.skipDays) : 'null',
							updatedAt: nowIso
						};

						await this.redis.hset(this.key(`job:${jobId}`), updates);

						const parsedNextRunAt = nextRunAt !== 'null' ? new Date(nextRunAt) : null;
						const score = this.getJobScore(parsedNextRunAt, props.priority ?? 0);
						await this.redis.zadd(this.key('jobs:by_next_run_at'), score, jobId);

						const updatedData = await this.redis.hgetall(this.key(`job:${jobId}`));
						return this.hashToJob<DATA>(updatedData);
					}
				}

				// No existing record - insert new job with debounce handling
				if (debounce) {
					let nextRunAt: Date | null = props.nextRunAt || null;
					const debounceStartedAt: Date = now;

					if (debounce.strategy === 'leading') {
						// Leading: execute immediately (keep nextRunAt as-is)
						log('leading debounce: new job, executing immediately');
					} else {
						// Trailing: schedule after delay, but never past the maxWait deadline
						nextRunAt = new Date(now.getTime() + (debounce.maxWait ? Math.min(debounce.delay, debounce.maxWait) : debounce.delay));
						log('trailing debounce: new job, scheduling for %s', nextRunAt.toISOString());
					}

					const newId = randomUUID();
					const jobWithDebounce = {
						...props,
						nextRunAt,
						debounceStartedAt
					} as JobParameters<DATA>;
					const hashData = this.jobToHash(jobWithDebounce, newId, options?.lastModifiedBy);

					await this.redis.hset(this.key(`job:${newId}`), hashData as unknown as Record<string, string>);
					await this.redis.sadd(this.key('jobs:all'), newId);
					await this.redis.sadd(this.key(`jobs:by_name:${props.name}`), newId);

					const score = this.getJobScore(nextRunAt, props.priority ?? 0);
					await this.redis.zadd(this.key('jobs:by_next_run_at'), score, newId);

					const savedData = await this.redis.hgetall(this.key(`job:${newId}`));
					return this.hashToJob<DATA>(savedData);
				}

				return this.insertJob<DATA>(props, options);
			});
		}

		return this.insertJob<DATA>(props, options);
	}

	private async insertJob<DATA = unknown>(
		props: Omit<JobParameters<DATA>, '_id' | 'unique' | 'uniqueOpts'>,
		options: JobRepositoryOptions | undefined
	): Promise<JobParameters<DATA>> {
		// Insert new job
		log('inserting new job');
		const newId = randomUUID();
		const hashData = this.jobToHash(props as JobParameters<DATA>, newId, options?.lastModifiedBy);

		await this.redis.hset(this.key(`job:${newId}`), hashData as unknown as Record<string, string>);
		await this.redis.sadd(this.key('jobs:all'), newId);
		await this.redis.sadd(this.key(`jobs:by_name:${props.name}`), newId);

		const score = this.getJobScore(props.nextRunAt ?? null, props.priority ?? 0);
		await this.redis.zadd(this.key('jobs:by_next_run_at'), score, newId);

		const savedData = await this.redis.hgetall(this.key(`job:${newId}`));
		return this.hashToJob<DATA>(savedData);
	}

	/**
	 * Run `fn` while holding a lock on the job name and unique values (`SET NX PX`). A lock left
	 * behind by a crashed process expires after UNIQUE_LOCK_TTL_MS.
	 */
	private async withUniqueLock<T>(
		name: string,
		unique: Record<string, unknown>,
		fn: () => Promise<T>
	): Promise<T> {
		const entries = Object.keys(unique)
			.sort()
			.map(key => [key, unique[key]]);
		const hash = createHash('sha256').update(JSON.stringify([name, entries])).digest('hex');
		const lockKey = this.key(`lock:unique:${hash}`);
		const token = randomUUID();
		const waitUntil = Date.now() + UNIQUE_LOCK_WAIT_MS;

		for (let delay = 5; ; delay = Math.min(delay * 2, 100)) {
			if (await this.redis.set(lockKey, token, 'PX', UNIQUE_LOCK_TTL_MS, 'NX')) {
				break;
			}
			if (Date.now() > waitUntil) {
				throw new Error(`timed out waiting for another save of unique job "${name}"`);
			}
			await sleep(delay);
		}

		try {
			return await fn();
		} finally {
			await this.redis.eval(RELEASE_LOCK_SCRIPT, 1, lockKey, token).catch(error => {
				log('failed to release unique lock for %s', name, error);
			});
		}
	}
}
