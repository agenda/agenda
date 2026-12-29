import assert from 'node:assert';
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import debug from 'debug';
import {
	Collection,
	Db,
	Filter,
	FindOneAndUpdateOptions,
	MongoClient,
	MongoClientOptions,
	ObjectId,
	Sort,
	UpdateFilter,
	WithId
} from 'mongodb';
import type {
	JobParameters,
	JobId,
	JobsQueryOptions,
	JobsResult,
	JobsOverview,
	JobWithState,
	JobsSort,
	JobRepository,
	JobRepositoryOptions,
	SaveJobStateOptions,
	RemoveJobsOptions,
	SortDirection
} from 'agenda';
import { toJobId, computeJobState } from 'agenda';
import type { MongoJobRepositoryConfig, OptionalKeysToNullable } from './types.js';
import { hasMongoProtocol } from './hasMongoProtocol.js';

const log = debug('agenda:mongo:repository');

/**
 * Escape special regex characters in a string to treat it as literal text
 */
function escapeRegex(str: string): string {
	return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Check if a value is a plain object (not an array, date, or other non-plain type)
 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (value === null || typeof value !== 'object') {
		return false;
	}

	const prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

/**
 * MongoDB query operators that evaluate arbitrary server-side code or expressions.
 * They have no legitimate use in a uniqueness key and turn a caller-controlled
 * `unique` object into a NoSQL-injection vector (server-side JS execution, denial
 * of service, blind matching), so they are rejected before the query is built.
 */
const BANNED_UNIQUE_OPERATORS = new Set(['$where', '$function', '$accumulator', '$expr']);

/**
 * Recursively reject dangerous operators in a caller-supplied `unique` query.
 * Ordinary field equality and comparison operators are left untouched, preserving
 * the documented `unique()` query-filter contract.
 */
export function assertSafeUniqueQuery(value: unknown): void {
	if (Array.isArray(value)) {
		for (const item of value) {
			assertSafeUniqueQuery(item);
		}
		return;
	}
	if (!isPlainObject(value)) {
		return;
	}
	for (const [key, child] of Object.entries(value)) {
		if (BANNED_UNIQUE_OPERATORS.has(key)) {
			throw new Error(`Unsafe operator "${key}" is not allowed in a unique() constraint`);
		}
		assertSafeUniqueQuery(child);
	}
}

/**
 * Flatten a data filter object into MongoDB dot-notation keys.
 * This enables partial matching on the data subdocument.
 *
 * Example:
 *   { searchField: "value", nested: { key: "v" } }
 * becomes:
 *   { "data.searchField": "value", "data.nested.key": "v" }
 */
function flattenDataFilter(data: Record<string, unknown>, prefix = 'data'): Record<string, unknown> {
	const result: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(data)) {
		const fullKey = `${prefix}.${key}`;
		if (isPlainObject(value)) {
			Object.assign(result, flattenDataFilter(value, fullKey));
		} else {
			result[fullKey] = value;
		}
	}
	return result;
}

/**
 * Convert Agenda sort directions ('asc' / 'desc') to MongoDB index directions (1 / -1).
 * createIndex() treats string values as index types (e.g. 'text', '2dsphere'),
 * so passing 'asc' / 'desc' straight through fails with "Unknown index plugin".
 */
function mapSortOptions(sort: MongoJobRepositoryConfig['sort']): Record<string, 1 | -1> {
	const result: Record<string, 1 | -1> = {};
	for (const [key, direction] of Object.entries(sort ?? {})) {
		result[key] = direction === 'desc' ? -1 : 1;
	}
	return result;
}

function computeJobObj<DATA = unknown>(job: WithId<MongoJobDocument>): JobParameters<DATA> & { _id: JobId } {
	return {
		_id: toJobId(job._id!.toHexString()),
		name: job.name,
		priority: job.priority,
		nextRunAt: job.nextRunAt,
		type: job.type,
		data: job.data as DATA,
		lockedAt: job.lockedAt ?? undefined,
		lastFinishedAt: job.lastFinishedAt ?? undefined,
		failedAt: job.failedAt ?? undefined,
		failCount: job.failCount ?? undefined,
		failReason: job.failReason ?? undefined,
		repeatTimezone: job.repeatTimezone ?? undefined,
		lastRunAt: job.lastRunAt ?? undefined,
		repeatInterval: job.repeatInterval ?? undefined,
		repeatAt: job.repeatAt ?? undefined,
		disabled: job.disabled ?? undefined,
		progress: job.progress ?? undefined,
		unique: job.unique ?? undefined,
		uniqueOpts: job.uniqueOpts ?? undefined,
		lastModifiedBy: job.lastModifiedBy ?? undefined,
		fork: job.fork ?? undefined,
		debounceStartedAt: job.debounceStartedAt ?? undefined,
		startDate: job.startDate ?? undefined,
		endDate: job.endDate ?? undefined,
		skipDays: job.skipDays ?? undefined
	};
}

/**
 * Internal MongoDB document type with ObjectId for _id
 * This is what's actually stored in MongoDB, separate from the public JobParameters interface
 */
type MongoJobDocument = Omit<OptionalKeysToNullable<JobParameters>, '_id'> & { _id?: ObjectId };

/**
 * Optional job fields that are stored as explicit `null` when absent, so that behaviour
 * does not depend on the driver's `ignoreUndefined` flag.
 */
const NULLABLE_JOB_FIELDS = [
	'lockedAt',
	'lastFinishedAt',
	'failedAt',
	'failCount',
	'failReason',
	'repeatTimezone',
	'lastRunAt',
	'repeatInterval',
	'repeatAt',
	'disabled',
	'progress',
	'debounceStartedAt',
	'fork',
	'startDate',
	'endDate',
	'skipDays'
] as const;

/**
 * Null defaults for every nullable field not present in `fields`. Used in `$setOnInsert`
 * (and on insert) so new documents get explicit nulls, while updates to existing documents
 * leave fields the caller did not provide untouched (e.g. lockedAt / lastRunAt, which
 * Job.save() deliberately omits).
 */
function nullDefaultsFor(fields: object): Partial<MongoJobDocument> {
	const defaults: Record<string, null> = {};
	for (const key of NULLABLE_JOB_FIELDS) {
		if (!(key in fields)) {
			defaults[key] = null;
		}
	}
	return defaults as Partial<MongoJobDocument>;
}

/**
 * Upsert update: `$set` the provided fields, and only fill null defaults on insert.
 */
function upsertUpdate(
	fields: Partial<MongoJobDocument>,
	extraOnInsert: Partial<MongoJobDocument> = {}
): UpdateFilter<MongoJobDocument> {
	const $setOnInsert = { ...nullDefaultsFor(fields), ...extraOnInsert };
	return Object.keys($setOnInsert).length > 0 ? { $set: fields, $setOnInsert } : { $set: fields };
}

/** How long a unique-save lock is held at most, if its owner dies before releasing it */
const UNIQUE_LOCK_TTL_MS = 30_000;
/** How long a save waits for another save of the same unique job before giving up */
const UNIQUE_LOCK_WAIT_MS = 30_000;

interface UniqueLockDocument {
	_id: string;
	owner: ObjectId;
	expiresAt: Date;
}

function isDuplicateKeyError(error: unknown): boolean {
	return (error as { code?: number } | null)?.code === 11000;
}

/**
 * @class
 * MongoDB implementation of JobRepository
 */
export class MongoJobRepository implements JobRepository {
	collection!: Collection<MongoJobDocument>;
	private mongoClient?: MongoClient;
	private _db?: Db;
	private queueSizeIndex?: Promise<void>;
	private ownsConnection: boolean = false;

	constructor(private connectOptions: MongoJobRepositoryConfig) {
		this.connectOptions.sort = this.connectOptions.sort || { nextRunAt: 'asc', priority: 'desc' };
		// Track if we own the connection (i.e., we created it from a connection string)
		this.ownsConnection = !('mongo' in connectOptions);
	}

	private async createConnection(): Promise<Db> {
		const { connectOptions } = this;
		if ('mongo' in connectOptions) {
			log('using passed in mongo connection');
			return connectOptions.mongo;
		}

		if ('db' in connectOptions && connectOptions.db) {
			log('using database config', connectOptions);
			return this.database(connectOptions.db.address, connectOptions.db.options);
		}

		throw new Error('invalid db config, or db config not found');
	}

	async getJobById(id: string): Promise<JobParameters | null> {
		const doc = await this.collection.findOne({ _id: new ObjectId(id) });
		if (!doc) return null;
		// Convert MongoDB ObjectId to JobId
		return computeJobObj(doc);
	}

	/**
	 * Convert a SortDirection value to MongoDB's numeric sort direction
	 */
	private toMongoSortDirection(dir: SortDirection): 1 | -1 {
		return dir === 'asc' ? 1 : -1;
	}

	/**
	 * Convert generic sort options to MongoDB sort
	 */
	private toMongoSort(sort?: JobsSort): Sort {
		// _id comes last as a unique tiebreaker: MongoDB does not guarantee an order for
		// documents with equal sort values, so without it skip/limit pages can repeat and skip
		// jobs (e.g. all jobs with nextRunAt: null when sorting by nextRunAt).
		if (!sort) {
			return { nextRunAt: -1, lastRunAt: -1, _id: 1 };
		}
		const mongoSort: Record<string, 1 | -1> = {};
		if (sort.nextRunAt !== undefined)
			mongoSort.nextRunAt = this.toMongoSortDirection(sort.nextRunAt);
		if (sort.lastRunAt !== undefined)
			mongoSort.lastRunAt = this.toMongoSortDirection(sort.lastRunAt);
		if (sort.lastFinishedAt !== undefined)
			mongoSort.lastFinishedAt = this.toMongoSortDirection(sort.lastFinishedAt);
		if (sort.priority !== undefined) mongoSort.priority = this.toMongoSortDirection(sort.priority);
		if (sort.name !== undefined) mongoSort.name = this.toMongoSortDirection(sort.name);
		if (sort.data !== undefined) mongoSort.data = this.toMongoSortDirection(sort.data);
		if (Object.keys(mongoSort).length === 0) {
			return { nextRunAt: -1, lastRunAt: -1, _id: 1 };
		}
		mongoSort._id = 1;
		return mongoSort;
	}

	/**
	 * Query jobs with database-agnostic options.
	 * Handles state computation and filtering internally.
	 */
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

		// Build MongoDB query from options
		const query: Filter<MongoJobDocument> = {};

		// Validate name is a string to prevent query operator injection
		if (name && typeof name === 'string') {
			query.name = name;
		} else if (names && Array.isArray(names) && names.length > 0) {
			// Filter to only valid strings
			const validNames = names.filter((n): n is string => typeof n === 'string');
			if (validNames.length > 0) {
				query.name = { $in: validNames };
			}
		}

		if (id && typeof id === 'string') {
			try {
				query._id = new ObjectId(id);
			} catch {
				return { jobs: [], total: 0 };
			}
		} else if (ids && Array.isArray(ids) && ids.length > 0) {
			try {
				const validIds = ids.filter((i): i is string => typeof i === 'string');
				if (validIds.length > 0) {
					query._id = { $in: validIds.map(i => new ObjectId(i)) };
				}
			} catch {
				return { jobs: [], total: 0 };
			}
		}

		// Validate search is a string and escape regex metacharacters
		if (search && typeof search === 'string' && search.length > 0) {
			// Use $and so the search does not overwrite the name/names filter on the same field
			query.$and = [{ name: { $regex: escapeRegex(search), $options: 'i' } }];
		}

		if (data !== undefined) {
			if (data !== null && typeof data === 'object' && !Array.isArray(data)) {
				Object.assign(query, flattenDataFilter(data as Record<string, unknown>));
			} else {
				query.data = data as JobParameters['data'];
			}
		}

		if (!includeDisabled) {
			query.disabled = { $ne: true };
		}

		const mongoSort = this.toMongoSort(sort);

		// When there is no state filter, the state is computed purely from the
		// stored fields and cannot exclude documents, so pagination can be pushed
		// to the database. This avoids materializing the entire matching
		// collection into memory (which can OOM on large collections).
		if (!state) {
			let cursor = this.collection.find(query).sort(mongoSort);
			if (skip > 0) {
				cursor = cursor.skip(skip);
			}
			if (limit > 0) {
				cursor = cursor.limit(limit);
			}

			const [pageJobs, total] = await Promise.all([
				cursor.toArray(),
				this.collection.countDocuments(query)
			]);

			const jobs: JobWithState[] = pageJobs.map(job => {
				const jobOb = computeJobObj(job);
				return {
					...jobOb,
					state: computeJobState(jobOb, now)
				};
			});

			return { jobs, total };
		}

		// A state filter is computed in application code, so the full result set
		// must be fetched, filtered, then paginated.
		const allJobs = await this.collection.find(query).sort(mongoSort).toArray();

		// Special handling for 'paused' state which is based on disabled field
		let jobsWithState: JobWithState[] = allJobs
			.map(job => {
				const jobOb = computeJobObj(job);
				return {
					...jobOb,
					state: computeJobState(jobOb, now)
				};
			})
			.filter(job => {
				if (state === 'paused') return job.disabled === true;
				return job.state === state;
			});

		// Apply pagination after state filtering
		const total = jobsWithState.length;
		if (limit > 0) {
			jobsWithState = jobsWithState.slice(skip, skip + limit);
		} else if (skip > 0) {
			jobsWithState = jobsWithState.slice(skip);
		}

		return { jobs: jobsWithState, total };
	}

	/**
	 * Get overview statistics for jobs grouped by name.
	 * Returns counts of jobs in each state for each job name.
	 */
	async getJobsOverview(): Promise<JobsOverview[]> {
		const now = new Date();
		const names = await this.getDistinctJobNames();

		const overviews = await Promise.all(
			names.map(async name => {
				const jobs = await this.collection.find({ name }).toArray();
				const overview: JobsOverview = {
					name,
					total: jobs.length,
					running: 0,
					scheduled: 0,
					queued: 0,
					completed: 0,
					failed: 0,
					repeating: 0,
					paused: 0
				};

				for (const job of jobs) {
					if (job.disabled === true) {
						overview.paused++;
					} else {
						const state = computeJobState(job as unknown as JobParameters, now);
						overview[state]++;
					}
				}

				return overview;
			})
		);

		return overviews;
	}

	/**
	 * Get all distinct job names
	 */
	async getDistinctJobNames(): Promise<string[]> {
		// Uses $group instead of the distinct command, which is not part of
		// the MongoDB Stable API and fails with apiStrict: true
		const results = await this.collection
			.aggregate<{ _id: string }>([{ $group: { _id: '$name' } }])
			.toArray();
		return results.map(result => result._id);
	}

	private async ensureQueueSizeIndex(): Promise<void> {
		// The lock index starts with name. A date-only count needs nextRunAt first.
		// Reuse a suitable index regardless of its name (e.g. the Agendash index).
		const indexes = await this.collection.indexes();
		const hasIndex = indexes.some(({ key, hidden, partialFilterExpression }) => {
			const keys = Object.entries(key);
			// Special index types (e.g. 2dsphere) are not suitable for a date-only count.
			return !hidden && !partialFilterExpression && keys[0]?.[0] === 'nextRunAt' &&
				keys.every(([field, direction]) =>
					(direction === 1 || direction === -1) && field !== '$**' && !field.endsWith('.$**')
				);
		});
		if (!hasIndex) {
			await this.collection.createIndex({ nextRunAt: 1 }, { name: 'getQueueSizeIndex' });
		}
	}

	async getQueueSize(): Promise<number> {
		// Only build the index for users of running stats, once per connection.
		if (this.connectOptions.ensureIndex ?? true) {
			this.queueSizeIndex ??= this.ensureQueueSizeIndex().catch(error => {
				// Index management is optional; keep stats available and retry on reconnect.
				log('queue size index creation failed', error);
			});
			await this.queueSizeIndex;
		}
		return this.collection.countDocuments({ nextRunAt: { $lt: new Date() } });
	}

	async removeJobs(options: RemoveJobsOptions): Promise<number> {
		const query: Filter<MongoJobDocument> = {};

		if (options.id) {
			const idStr = String(options.id);
			try {
				query._id = new ObjectId(idStr);
			} catch {
				return 0;
			}
		} else if (options.ids && Array.isArray(options.ids) && options.ids.length > 0) {
			try {
				query._id = { $in: options.ids.map(id => new ObjectId(String(id))) };
			} catch {
				return 0;
			}
		}

		// Validate name is a string to prevent query operator injection
		if (options.name && typeof options.name === 'string') {
			query.name = options.name;
		} else if (options.names && Array.isArray(options.names) && options.names.length > 0) {
			const validNames = options.names.filter((n): n is string => typeof n === 'string');
			if (validNames.length > 0) {
				query.name = { $in: validNames };
			}
		} else if (options.notNames && Array.isArray(options.notNames) && options.notNames.length > 0) {
			const validNotNames = options.notNames.filter((n): n is string => typeof n === 'string');
			if (validNotNames.length > 0) {
				query.name = { $nin: validNotNames };
			}
		}

		if (options.data !== undefined) {
			if (options.data !== null && typeof options.data === 'object' && !Array.isArray(options.data)) {
				Object.assign(query, flattenDataFilter(options.data as Record<string, unknown>));
			} else {
				query.data = options.data as JobParameters['data'];
			}
		}

		// If no criteria provided, don't delete anything
		if (Object.keys(query).length === 0) {
			log('removeJobs: skipping deleteMany without query', query);
			return 0;
		}

		const result = await this.collection.deleteMany(query);
		return result.deletedCount;
	}

	/**
	 * Build a MongoDB filter from RemoveJobsOptions
	 */
	private buildFilterFromOptions(options: RemoveJobsOptions): Filter<MongoJobDocument> | null {
		const query: Filter<MongoJobDocument> = {};

		if (options.id) {
			const idStr = String(options.id);
			try {
				query._id = new ObjectId(idStr);
			} catch {
				return null;
			}
		} else if (options.ids && Array.isArray(options.ids) && options.ids.length > 0) {
			try {
				query._id = { $in: options.ids.map(id => new ObjectId(String(id))) };
			} catch {
				return null;
			}
		}

		// Validate name is a string to prevent query operator injection
		if (options.name && typeof options.name === 'string') {
			query.name = options.name;
		} else if (options.names && Array.isArray(options.names) && options.names.length > 0) {
			const validNames = options.names.filter((n): n is string => typeof n === 'string');
			if (validNames.length > 0) {
				query.name = { $in: validNames };
			}
		} else if (options.notNames && Array.isArray(options.notNames) && options.notNames.length > 0) {
			const validNotNames = options.notNames.filter((n): n is string => typeof n === 'string');
			if (validNotNames.length > 0) {
				query.name = { $nin: validNotNames };
			}
		}

		if (options.data !== undefined) {
			if (options.data !== null && typeof options.data === 'object' && !Array.isArray(options.data)) {
				Object.assign(query, flattenDataFilter(options.data as Record<string, unknown>));
			} else {
				query.data = options.data as JobParameters['data'];
			}
		}

		// If no criteria provided, return null to indicate no operation
		if (Object.keys(query).length === 0) {
			return null;
		}

		return query;
	}

	async disableJobs(options: RemoveJobsOptions): Promise<number> {
		const query = this.buildFilterFromOptions(options);
		if (!query) {
			return 0;
		}

		const result = await this.collection.updateMany(query, { $set: { disabled: true } });
		return result.modifiedCount;
	}

	async enableJobs(options: RemoveJobsOptions): Promise<number> {
		const query = this.buildFilterFromOptions(options);
		if (!query) {
			return 0;
		}

		const result = await this.collection.updateMany(query, { $set: { disabled: false } });
		return result.modifiedCount;
	}

	async purgeAllJobs(): Promise<number> {
		const result = await this.collection.deleteMany({});
		return result.deletedCount;
	}

	async unlockJob(job: JobParameters): Promise<void> {
		if (!job._id) return;
		// only unlock jobs which are not currently processed (nextRunAt is not null)
		const filter: Filter<MongoJobDocument> = {
			_id: new ObjectId(job._id.toString()),
			nextRunAt: { $ne: null }
		};
		if (job.lockedAt) {
			// only release the lock the caller holds, not one another worker took since
			filter.lockedAt = new Date(job.lockedAt);
		}
		await this.collection.updateOne(filter, { $unset: { lockedAt: true } });
	}

	/**
	 * Internal method to unlock jobs so that they can be re-run
	 */
	async unlockJobs(jobIds: (JobId | string)[]): Promise<void> {
		if (jobIds.length === 0) return;
		const objectIds = jobIds.map(id => new ObjectId(id.toString()));
		// Unlock jobs by ID regardless of nextRunAt status.
		// When a one-time job starts running, nextRunAt becomes null,
		// but we still want to unlock it when stop() is called.
		await this.collection.updateMany({ _id: { $in: objectIds } }, { $unset: { lockedAt: true } });
	}

	async lockJob(
		job: JobParameters,
		options: JobRepositoryOptions | undefined
	): Promise<JobParameters | undefined> {
		if (!job._id) return undefined;

		// Query to run against collection to see if we need to lock it
		const criteria: Filter<MongoJobDocument> = {
			_id: new ObjectId(job._id.toString()),
			name: job.name,
			lockedAt: null as unknown as Date,
			nextRunAt: job.nextRunAt,
			disabled: { $ne: true }
		};

		// Update / options for the MongoDB query
		const update: UpdateFilter<MongoJobDocument> = {
			$set: {
				lockedAt: new Date(),
				lastModifiedBy: options?.lastModifiedBy ?? null
			}
		};
		const findOptions: FindOneAndUpdateOptions = {
			returnDocument: 'after',
			sort: this.connectOptions.sort
		};

		// Lock the job in MongoDB!
		const result = await this.collection.findOneAndUpdate(criteria, update, findOptions);

		if (!result) return undefined;

		// Convert MongoDB ObjectId to JobId
		return computeJobObj(result);
	}

	async getNextJobToRun(
		jobName: string,
		nextScanAt: Date,
		lockDeadline: Date,
		now: Date | undefined,
		options: JobRepositoryOptions | undefined
	): Promise<JobParameters | undefined> {
		const lockTime = now ?? new Date();

		/**
		 * Query used to find job to run
		 */
		const JOB_PROCESS_WHERE_QUERY: Filter<MongoJobDocument> = {
			name: jobName,
			disabled: { $ne: true },
			$or: [
				{
					lockedAt: { $eq: null as unknown as Date },
					nextRunAt: { $lte: nextScanAt }
				},
				{
					lockedAt: { $lte: lockDeadline }
				}
			]
		};

		/**
		 * Query used to set a job as locked
		 */
		const JOB_PROCESS_SET_QUERY: UpdateFilter<MongoJobDocument> = {
			$set: {
				lockedAt: lockTime,
				lastModifiedBy: options?.lastModifiedBy ?? null
			}
		};

		/**
		 * Query used to affect what gets returned
		 */
		const JOB_RETURN_QUERY: FindOneAndUpdateOptions = {
			returnDocument: 'after',
			sort: this.connectOptions.sort
		};

		// Find ONE and ONLY ONE job and set the 'lockedAt' time so that job begins to be processed
		const result = await this.collection.findOneAndUpdate(
			JOB_PROCESS_WHERE_QUERY,
			JOB_PROCESS_SET_QUERY,
			JOB_RETURN_QUERY
		);

		if (!result) return undefined;

		// Convert MongoDB ObjectId to JobId
		return computeJobObj(result);
	}

	/**
	 * Get the underlying MongoDB Db instance (for use by job logger).
	 */
	getDb(): Db {
		if (!this._db) {
			throw new Error('Not connected');
		}
		return this._db;
	}

	async connect(): Promise<void> {
		const db = await this.createConnection();
		this._db = db;
		log('successful connection to MongoDB', db.options);

		const collection = this.connectOptions.db?.collection || 'agendaJobs';

		this.collection = db.collection(collection);
		this.queueSizeIndex = undefined;
		if (log.enabled) {
			log(
				`connected with collection: ${collection}, collection size: ${
					typeof this.collection.estimatedDocumentCount === 'function'
						? await this.collection.estimatedDocumentCount()
						: '?'
				}`
			);
		}

		if (this.connectOptions.ensureIndex ?? true) {
			log('attempting index creation');
			try {
				const result = await this.collection.createIndex(
					{
						name: 1,
						...mapSortOptions(this.connectOptions.sort),
						priority: -1,
						lockedAt: 1,
						nextRunAt: 1,
						disabled: 1
					},
					{ name: 'findAndLockNextJobIndex' }
				);
				log('index succesfully created', result);
			} catch (error) {
				log('db index creation failed', error);
				throw error;
			}
		}
	}

	private async database(url: string, options?: MongoClientOptions) {
		let connectionString = url;

		if (!hasMongoProtocol(connectionString)) {
			connectionString = `mongodb://${connectionString}`;
		}

		this.mongoClient = await MongoClient.connect(connectionString, {
			...options
		});

		return this.mongoClient.db();
	}

	async disconnect(): Promise<void> {
		if (this.ownsConnection && this.mongoClient) {
			log('closing owned MongoDB connection');
			await this.mongoClient.close();
			this.mongoClient = undefined;
		}
	}

	async saveJobState(
		job: JobParameters,
		options: SaveJobStateOptions | undefined
	): Promise<boolean> {
		if (!job._id) {
			throw new Error('Cannot save job state without job ID');
		}
		const id = new ObjectId(job._id.toString());
		const $set = {
			lockedAt: job.lockedAt ? new Date(job.lockedAt) : null,
			nextRunAt: job.nextRunAt ? new Date(job.nextRunAt) : null,
			lastRunAt: job.lastRunAt ? new Date(job.lastRunAt) : null,
			progress: job.progress ?? null,
			failReason: job.failReason ?? null,
			failCount: job.failCount ?? null,
			failedAt: job.failedAt ? new Date(job.failedAt) : null,
			lastFinishedAt: job.lastFinishedAt ? new Date(job.lastFinishedAt) : null,
			lastModifiedBy: options?.lastModifiedBy ?? null
		};

		log('[job %s] save job state: \n%O', job._id, $set);

		const filter: Filter<MongoJobDocument> = { _id: id, name: job.name };
		if (options?.expectedLockedAt) {
			// compare-and-set: only write while the lock is still the one this worker holds
			filter.lockedAt = new Date(options.expectedLockedAt);
		}

		const result = await this.collection.updateOne(filter, {
			$set
		});

		if (options?.expectedLockedAt) {
			return result.matchedCount === 1;
		}

		if (!result.acknowledged || result.matchedCount !== 1) {
			throw new Error(
				`job ${job._id} (name: ${job.name}) cannot be updated in the database, maybe it does not exist anymore?`
			);
		}
		return true;
	}

	/**
	 * Run `fn` while holding a lock on the job name and unique values. The lock is a document in
	 * the `<collection>_uniqueLocks` collection (its `_id` is unique, so only one save can insert
	 * it). A lock left behind by a crashed process expires after UNIQUE_LOCK_TTL_MS.
	 */
	private async withUniqueLock<T>(
		name: string,
		unique: Record<string, unknown>,
		fn: () => Promise<T>
	): Promise<T> {
		const locks = this.collection.db.collection<UniqueLockDocument>(
			`${this.collection.collectionName}_uniqueLocks`
		);
		const entries = Object.keys(unique)
			.sort()
			.map(key => [key, unique[key]]);
		const _id = createHash('sha256').update(JSON.stringify([name, entries])).digest('hex');
		const owner = new ObjectId();
		const waitUntil = Date.now() + UNIQUE_LOCK_WAIT_MS;

		for (let delay = 5; ; delay = Math.min(delay * 2, 100)) {
			try {
				await locks.insertOne({ _id, owner, expiresAt: new Date(Date.now() + UNIQUE_LOCK_TTL_MS) });
				break;
			} catch (error) {
				if (!isDuplicateKeyError(error)) {
					throw error;
				}
				// Held by another save. Clear it if its owner died without releasing it.
				await locks.deleteOne({ _id, expiresAt: { $lte: new Date() } });
				if (Date.now() > waitUntil) {
					throw new Error(`timed out waiting for another save of unique job "${name}"`);
				}
				await sleep(delay);
			}
		}

		try {
			return await fn();
		} finally {
			await locks.deleteOne({ _id, owner }).catch(error => {
				log('failed to release unique lock for %s', name, error);
			});
		}
	}

	/**
	 * Save a job to the database (insert or update)
	 * @param job Job parameters to save
	 * @returns The saved job parameters with ID
	 */
	async saveJob<DATA = unknown>(
		job: JobParameters<DATA>,
		options: JobRepositoryOptions | undefined
	): Promise<JobParameters<DATA>> {
		try {
			log('attempting to save a job');

			// Extract the ID and unique fields (not persisted directly)
			const { _id, unique, uniqueOpts, ...props } = job;

			// Fields to $set: only the keys the caller provided (explicit undefined -> null, so
			// callers can still clear a field), plus lastModifiedBy. Missing nullable fields are
			// only defaulted to null on insert (see nullDefaultsFor), so updating an existing
			// job never wipes lockedAt, lastRunAt, failCount etc. that the caller left out (#1810).
			const propsWithModifier = {
				...props,
				lastModifiedBy: options?.lastModifiedBy ?? null
			} as Partial<MongoJobDocument>;
			for (const key of NULLABLE_JOB_FIELDS) {
				if (key in props) {
					(propsWithModifier as Record<string, unknown>)[key] = props[key] ?? null;
				}
			}

			log('[job %s] set job props: \n%O', _id, propsWithModifier);

			// Grab current time and set default query options for MongoDB
			const now = new Date();
			const protect: Partial<MongoJobDocument> = {};
			log('current time stored as %s', now.toISOString());

			// If the job already had an ID, then update the properties of the job
			if (_id) {
				log('job already has _id, calling findOneAndUpdate() using _id as query');
				const result = await this.collection.findOneAndUpdate(
					{ _id: new ObjectId(_id.toString()), name: props.name },
					{ $set: propsWithModifier },
					{ returnDocument: 'after' }
				);
				if (!result) {
					// Job was removed, return original data unchanged
					log('job %s was not found for update, returning original data', _id);
					return job;
				}
				return computeJobObj<DATA>(result);
			}

			if (props.type === 'single') {
				// Job type set to 'single' so...
				log('job with type of "single" found');

				// If the nextRunAt time is older than the current time, "protect" that property
				if (props.nextRunAt && props.nextRunAt <= now) {
					log('job has a scheduled nextRunAt time, protecting that field from upsert');
					protect.nextRunAt = props.nextRunAt;
					delete (propsWithModifier as Partial<MongoJobDocument>).nextRunAt;
				}

				// Protected fields and null defaults are only applied on insert ($setOnInsert)
				const update = upsertUpdate(propsWithModifier, protect);

				// Try an upsert - ensures only one job of this name exists
				log(`calling findOneAndUpdate(${props.name}) with job name and type of "single" as query`);
				const result = await this.collection.findOneAndUpdate(
					{
						name: props.name,
						type: 'single'
					},
					update,
					{
						upsert: true,
						returnDocument: 'after'
					}
				);
				log(`findOneAndUpdate(${props.name}) with type "single" completed`);
				assert(result, 'findOneAndUpdate with upsert should always return a document');
				return computeJobObj(result);
			}

			if (unique) {
				// Saves with the same unique values take a short lock, so the read and write below
				// are not interleaved with another save of the same job (duplicate inserts, debounce
				// state computed from a stale read).
				return await this.withUniqueLock(props.name, unique, async () => {
					// Reject server-side-eval operators before the query is built (NoSQL injection).
					assertSafeUniqueQuery(unique);

					// Upsert based on the 'unique' query object
					const query: Filter<MongoJobDocument> = { ...unique } as Filter<MongoJobDocument>;
					query.name = props.name;

					const debounce = uniqueOpts?.debounce;


					// Handle debounce logic
					if (debounce) {
						log('handling debounce with delay: %dms, strategy: %s', debounce.delay, debounce.strategy || 'trailing');

						// First, check if a matching job already exists
						const existingJob = await this.collection.findOne(query);

						if (existingJob) {
							// Job exists - apply debounce logic
							const debounceStartedAt = existingJob.debounceStartedAt ?? now;
							const timeSinceStart = now.getTime() - debounceStartedAt.getTime();

							if (debounce.strategy === 'leading') {
								// Leading: while still within the debounce window, ignore the call
								// (keep the original nextRunAt, just update data). Once the window
								// has elapsed, start a fresh leading edge so the job fires again.
								const windowElapsed = timeSinceStart >= debounce.delay;
								const leadingNextRunAt = windowElapsed ? now : existingJob.nextRunAt;
								const leadingStartedAt = windowElapsed ? now : debounceStartedAt;
								log(
									windowElapsed
										? 'leading debounce: window elapsed, starting fresh leading edge'
										: 'leading debounce: within window, keeping original nextRunAt, updating data only'
								);
								const leadingUpdate: UpdateFilter<MongoJobDocument> = {
									$set: {
										...propsWithModifier,
										nextRunAt: leadingNextRunAt,
										debounceStartedAt: leadingStartedAt
									}
								};
								const result = await this.collection.findOneAndUpdate({ _id: existingJob._id }, leadingUpdate, {
									returnDocument: 'after'
								});
								assert(result, 'findOneAndUpdate should return a document');
								return computeJobObj(result);
							}

							// Trailing (default): push nextRunAt forward
							let newNextRunAt: Date;

							// Check maxWait - force execution if exceeded
							if (debounce.maxWait && timeSinceStart >= debounce.maxWait) {
								log('maxWait exceeded (%dms >= %dms), forcing immediate execution', timeSinceStart, debounce.maxWait);
								newNextRunAt = now;
								// Reset debounceStartedAt for the next cycle
								(propsWithModifier as Partial<MongoJobDocument>).debounceStartedAt = null;
							} else {
								// Normal debounce: schedule for delay ms from now, but never past the
								// maxWait deadline so the job still runs within maxWait if saves stop.
								newNextRunAt = new Date(now.getTime() + debounce.delay);
								if (debounce.maxWait) {
									const deadline = debounceStartedAt.getTime() + debounce.maxWait;
									if (newNextRunAt.getTime() > deadline) {
										newNextRunAt = new Date(deadline);
									}
								}
								(propsWithModifier as Partial<MongoJobDocument>).debounceStartedAt = debounceStartedAt;
								log('trailing debounce: rescheduling to %s', newNextRunAt.toISOString());
							}

							(propsWithModifier as Partial<MongoJobDocument>).nextRunAt = newNextRunAt;

							const result = await this.collection.findOneAndUpdate({ _id: existingJob._id }, { $set: propsWithModifier }, {
								returnDocument: 'after'
							});
							assert(result, 'findOneAndUpdate should return a document');
							return computeJobObj(result);
						}

						// No existing job - this is a new job
						if (debounce.strategy === 'leading') {
							// Leading: execute immediately (keep nextRunAt as-is)
							log('leading debounce: new job, executing immediately');
							(propsWithModifier as Partial<MongoJobDocument>).debounceStartedAt = now;
						} else {
							// Trailing: schedule after delay, but never past the maxWait deadline
							const newNextRunAt = new Date(now.getTime() + (debounce.maxWait ? Math.min(debounce.delay, debounce.maxWait) : debounce.delay));
							(propsWithModifier as Partial<MongoJobDocument>).nextRunAt = newNextRunAt;
							(propsWithModifier as Partial<MongoJobDocument>).debounceStartedAt = now;
							log('trailing debounce: new job, scheduling for %s', newNextRunAt.toISOString());
						}
					}

					const update: UpdateFilter<MongoJobDocument> =
						uniqueOpts?.insertOnly && !debounce
							? { $setOnInsert: { ...nullDefaultsFor(propsWithModifier), ...propsWithModifier } }
							: upsertUpdate(propsWithModifier);

					log('calling findOneAndUpdate() with unique object as query: \n%O', query);
					const result = await this.collection.findOneAndUpdate(query, update, {
						upsert: true,
						returnDocument: 'after'
					});
					assert(result, 'findOneAndUpdate with upsert should always return a document');
					return computeJobObj(result);
				});
			}

			// Insert new job
			log(
				'using default behavior, inserting new job via insertOne() with props that were set: \n%O',
				propsWithModifier
			);
			const newJob = { ...nullDefaultsFor(propsWithModifier), ...propsWithModifier } as MongoJobDocument;
			const result = await this.collection.insertOne(newJob);
			return computeJobObj({
				...newJob,
				_id: result.insertedId
			});
		} catch (error) {
			log('saveJob() received an error, job was not updated/created');
			throw error;
		}
	}
}
