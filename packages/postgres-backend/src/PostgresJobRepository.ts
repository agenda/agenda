import debug from 'debug';
import { Pool, PoolClient } from 'pg';
import {
	toJobId,
	computeJobState
} from 'agenda';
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
import type { PostgresBackendConfig, PostgresJobRow } from './types.js';
import {
	getCreateTableSQL,
	getCreateIndexesSQL,
	getMigrationSQL,
	getUpdateTimestampTriggerSQL
} from './schema.js';

const log = debug('agenda:postgres:repository');

/**
 * Escape LIKE/ILIKE wildcards (and the escape character itself) to treat a string as literal text
 */
function escapeLikePattern(str: string): string {
	return str.replace(/[\\%_]/g, '\\$&');
}

/**
 * A unique value as it is stored in the JSON data, e.g. a date as an ISO string.
 */
function toStoredValue(value: unknown): unknown {
	return JSON.parse(JSON.stringify(value ?? null));
}

/**
 * Key for the advisory lock that serializes saves of jobs with the same name and unique values.
 * Values are compared the way the unique query compares them (primitive data values as text).
 */
function uniqueLockKey(tableName: string, name: string, unique: Record<string, unknown>): string {
	const entries = Object.keys(unique)
		.sort()
		.map(key => {
			if (!key.startsWith('data.')) return [key, unique[key]];
			const value = toStoredValue(unique[key]);
			return [key, typeof value === 'object' ? value : String(value)];
		});
	return JSON.stringify([tableName, name, entries]);
}

/**
 * Columns that may be referenced directly (i.e. not via a `data.` JSON path) in a
 * `unique` constraint. SQL identifiers cannot be passed as bound parameters, so a
 * caller-supplied key is validated against this allowlist before it is ever placed
 * into a query string. This prevents SQL injection via the keys of the `unique`
 * object (the values are always parameterized).
 */
const UNIQUE_QUERYABLE_COLUMNS = new Set<string>([
	'id',
	'name',
	'priority',
	'next_run_at',
	'type',
	'locked_at',
	'last_finished_at',
	'failed_at',
	'fail_count',
	'fail_reason',
	'repeat_timezone',
	'last_run_at',
	'repeat_interval',
	'data',
	'repeat_at',
	'disabled',
	'progress',
	'fork',
	'last_modified_by',
	'debounce_started_at',
	'start_date',
	'end_date',
	'skip_days',
	'created_at',
	'updated_at'
]);

/**
 * PostgreSQL implementation of JobRepository
 */
export class PostgresJobRepository implements JobRepository {
	private pool!: Pool;
	private ownPool: boolean;
	private tableName: string;
	private ensureSchema: boolean;
	private sort: { nextRunAt?: SortDirection; priority?: SortDirection };
	private disconnected: boolean = false;

	constructor(private config: PostgresBackendConfig) {
		this.tableName = config.tableName || 'agenda_jobs';
		this.ensureSchema = config.ensureSchema ?? true;
		this.sort = config.sort || { nextRunAt: 'asc', priority: 'desc' };

		// Use existing pool or create a new one
		if (config.pool) {
			// Use existing pool (won't be closed on disconnect)
			this.pool = config.pool;
			this.ownPool = false;
		} else if (config.connectionString || config.poolConfig) {
			this.ownPool = true;
			this.createPool();
		} else {
			throw new Error('PostgresBackend requires pool, connectionString, or poolConfig');
		}
	}

	private createPool(): void {
		if (this.config.connectionString) {
			this.pool = new Pool({ connectionString: this.config.connectionString });
		} else if (this.config.poolConfig) {
			this.pool = new Pool(this.config.poolConfig);
		}
		this.disconnected = false;
	}

	/**
	 * Get the underlying pool (for use by notification channel)
	 */
	getPool(): Pool {
		return this.pool;
	}

	async connect(): Promise<void> {
		log('connecting to PostgreSQL');

		// Recreate pool if it was disconnected
		if (this.disconnected && this.ownPool) {
			log('recreating pool after disconnect');
			this.createPool();
		}

		// Test connection
		const client = await this.pool.connect();
		try {
			await client.query('SELECT 1');
			log('connection successful');

			if (this.ensureSchema) {
				await this.createSchema(client);
			}
		} finally {
			client.release();
		}
	}

	private async createSchema(client: PoolClient): Promise<void> {
		log('ensuring schema exists');

		// Create table
		await client.query(getCreateTableSQL(this.tableName));
		log('table created or already exists');

		// Apply migrations for columns added after the initial schema
		for (const sql of getMigrationSQL(this.tableName)) {
			await client.query(sql);
		}
		log('migrations applied');

		// Create indexes
		for (const sql of getCreateIndexesSQL(this.tableName)) {
			await client.query(sql);
		}
		log('indexes created or already exist');

		// Create update trigger
		await client.query(getUpdateTimestampTriggerSQL(this.tableName));
		log('update trigger created');
	}

	async disconnect(): Promise<void> {
		log('disconnecting from PostgreSQL');
		if (this.ownPool && this.pool && !this.disconnected) {
			log('closing owned pool');
			await this.pool.end();
			this.disconnected = true;
		}
	}

	/**
	 * Force close the pool - should only be called on application shutdown
	 * or when you're sure the backend won't be reused
	 */
	async close(): Promise<void> {
		log('closing PostgreSQL pool');
		if (this.ownPool && !this.disconnected) {
			await this.pool.end();
			this.disconnected = true;
		}
	}

	/**
	 * Convert PostgreSQL row to JobParameters
	 */
	private rowToJob<DATA = unknown>(row: PostgresJobRow): JobParameters<DATA> {
		return {
			_id: toJobId(row.id) as JobId,
			name: row.name,
			priority: row.priority,
			nextRunAt: row.next_run_at,
			type: row.type,
			lockedAt: row.locked_at ?? undefined,
			lastFinishedAt: row.last_finished_at ?? undefined,
			failedAt: row.failed_at ?? undefined,
			failCount: row.fail_count ?? undefined,
			failReason: row.fail_reason ?? undefined,
			repeatTimezone: row.repeat_timezone ?? undefined,
			lastRunAt: row.last_run_at ?? undefined,
			repeatInterval: row.repeat_interval ?? undefined,
			data: row.data as DATA,
			repeatAt: row.repeat_at ?? undefined,
			disabled: row.disabled,
			progress: row.progress ?? undefined,
			fork: row.fork ?? undefined,
			lastModifiedBy: row.last_modified_by ?? undefined,
			debounceStartedAt: row.debounce_started_at ?? undefined,
			startDate: row.start_date ?? undefined,
			endDate: row.end_date ?? undefined,
			skipDays: row.skip_days ?? undefined
		};
	}

	/**
	 * Convert SortDirection to SQL ASC/DESC
	 */
	private toSqlDirection(dir: SortDirection): 'ASC' | 'DESC' {
		return dir === 'asc' ? 'ASC' : 'DESC';
	}

	/**
	 * Convert sort options to PostgreSQL ORDER BY clause
	 */
	private toOrderByClause(sort?: JobsSort): string {
		// id comes last as a unique tiebreaker: PostgreSQL does not guarantee an order for rows
		// with equal sort values, so without it LIMIT/OFFSET pages can repeat and skip jobs.
		if (!sort) {
			return 'next_run_at DESC NULLS LAST, last_run_at DESC NULLS LAST, id ASC';
		}

		const parts: string[] = [];

		if (sort.nextRunAt !== undefined) {
			parts.push(`next_run_at ${this.toSqlDirection(sort.nextRunAt)} NULLS LAST`);
		}
		if (sort.lastRunAt !== undefined) {
			parts.push(`last_run_at ${this.toSqlDirection(sort.lastRunAt)} NULLS LAST`);
		}
		if (sort.lastFinishedAt !== undefined) {
			parts.push(`last_finished_at ${this.toSqlDirection(sort.lastFinishedAt)} NULLS LAST`);
		}
		if (sort.priority !== undefined) {
			parts.push(`priority ${this.toSqlDirection(sort.priority)}`);
		}
		if (sort.name !== undefined) {
			parts.push(`name ${this.toSqlDirection(sort.name)}`);
		}

		if (parts.length === 0) {
			return 'next_run_at DESC NULLS LAST, last_run_at DESC NULLS LAST, id ASC';
		}
		parts.push('id ASC');
		return parts.join(', ');
	}

	async getJobById(id: string): Promise<JobParameters | null> {
		const result = await this.pool.query<PostgresJobRow>(
			`SELECT * FROM "${this.tableName}" WHERE id = $1`,
			[id]
		);

		if (result.rows.length === 0) {
			return null;
		}

		return this.rowToJob(result.rows[0]);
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

		// Build query
		const conditions: string[] = [];
		const params: unknown[] = [];
		let paramIndex = 1;

		if (name) {
			conditions.push(`name = $${paramIndex++}`);
			params.push(name);
		} else if (names && names.length > 0) {
			conditions.push(`name = ANY($${paramIndex++})`);
			params.push(names);
		}

		if (id) {
			conditions.push(`id = $${paramIndex++}`);
			params.push(id);
		} else if (ids && ids.length > 0) {
			conditions.push(`id = ANY($${paramIndex++}::uuid[])`);
			params.push(ids);
		}

		if (search) {
			conditions.push(`name ILIKE $${paramIndex++}`);
			params.push(`%${escapeLikePattern(search)}%`);
		}

		if (data !== undefined) {
			conditions.push(`data @> $${paramIndex++}::jsonb`);
			params.push(JSON.stringify(data));
		}

		if (!includeDisabled) {
			conditions.push('disabled = FALSE');
		}

		const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
		const orderByClause = this.toOrderByClause(sort);

		const query = `
			SELECT * FROM "${this.tableName}"
			${whereClause}
			ORDER BY ${orderByClause}
		`;

		const result = await this.pool.query<PostgresJobRow>(query, params);

		// Compute states and filter by state if specified
		let jobsWithState: JobWithState[] = result.rows
			.map(row => {
				const job = this.rowToJob(row);
				return {
					...job,
					_id: job._id as JobId,
					state: computeJobState(job, now)
				};
			})
			.filter(job => {
				if (!state) return true;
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

	async getJobsOverview(): Promise<JobsOverview[]> {
		const now = new Date();
		const names = await this.getDistinctJobNames();

		const overviews = await Promise.all(
			names.map(async name => {
				const result = await this.pool.query<PostgresJobRow>(
					`SELECT * FROM "${this.tableName}" WHERE name = $1`,
					[name]
				);

				const overview: JobsOverview = {
					name,
					total: result.rows.length,
					running: 0,
					scheduled: 0,
					queued: 0,
					completed: 0,
					failed: 0,
					repeating: 0,
					paused: 0
				};

				for (const row of result.rows) {
					const job = this.rowToJob(row);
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
		const result = await this.pool.query<{ name: string }>(
			`SELECT DISTINCT name FROM "${this.tableName}" ORDER BY name`
		);
		return result.rows.map(row => row.name);
	}

	async getQueueSize(): Promise<number> {
		const result = await this.pool.query<{ count: string }>(
			`SELECT COUNT(*) as count FROM "${this.tableName}" WHERE next_run_at < NOW()`,
		);
		return parseInt(result.rows[0].count, 10);
	}

	async removeJobs(options: RemoveJobsOptions): Promise<number> {
		const conditions: string[] = [];
		const params: unknown[] = [];
		let paramIndex = 1;

		if (options.id) {
			conditions.push(`id = $${paramIndex++}`);
			params.push(options.id.toString());
		} else if (options.ids && options.ids.length > 0) {
			conditions.push(`id = ANY($${paramIndex++}::uuid[])`);
			params.push(options.ids.map(id => id.toString()));
		}

		if (options.name) {
			conditions.push(`name = $${paramIndex++}`);
			params.push(options.name);
		} else if (options.names && options.names.length > 0) {
			conditions.push(`name = ANY($${paramIndex++})`);
			params.push(options.names);
		} else if (options.notNames && options.notNames.length > 0) {
			conditions.push(`name != ALL($${paramIndex++})`);
			params.push(options.notNames);
		}

		if (options.data !== undefined) {
			conditions.push(`data @> $${paramIndex++}::jsonb`);
			params.push(JSON.stringify(options.data));
		}

		// If no criteria provided, don't delete anything
		if (conditions.length === 0) {
			return 0;
		}

		const result = await this.pool.query(
			`DELETE FROM "${this.tableName}" WHERE ${conditions.join(' AND ')}`,
			params
		);

		return result.rowCount || 0;
	}

	/**
	 * Build PostgreSQL filter conditions from RemoveJobsOptions
	 */
	private buildFilterFromOptions(options: RemoveJobsOptions): { conditions: string[]; params: unknown[] } | null {
		const conditions: string[] = [];
		const params: unknown[] = [];
		let paramIndex = 1;

		if (options.id) {
			conditions.push(`id = $${paramIndex++}`);
			params.push(options.id.toString());
		} else if (options.ids && options.ids.length > 0) {
			conditions.push(`id = ANY($${paramIndex++}::uuid[])`);
			params.push(options.ids.map(id => id.toString()));
		}

		if (options.name) {
			conditions.push(`name = $${paramIndex++}`);
			params.push(options.name);
		} else if (options.names && options.names.length > 0) {
			conditions.push(`name = ANY($${paramIndex++})`);
			params.push(options.names);
		} else if (options.notNames && options.notNames.length > 0) {
			conditions.push(`name != ALL($${paramIndex++})`);
			params.push(options.notNames);
		}

		if (options.data !== undefined) {
			conditions.push(`data @> $${paramIndex++}::jsonb`);
			params.push(JSON.stringify(options.data));
		}

		// If no criteria provided, return null
		if (conditions.length === 0) {
			return null;
		}

		return { conditions, params };
	}

	async disableJobs(options: RemoveJobsOptions): Promise<number> {
		const filter = this.buildFilterFromOptions(options);
		if (!filter) {
			return 0;
		}

		const result = await this.pool.query(
			`UPDATE "${this.tableName}" SET disabled = TRUE WHERE ${filter.conditions.join(' AND ')}`,
			filter.params
		);

		return result.rowCount || 0;
	}

	async enableJobs(options: RemoveJobsOptions): Promise<number> {
		const filter = this.buildFilterFromOptions(options);
		if (!filter) {
			return 0;
		}

		const result = await this.pool.query(
			`UPDATE "${this.tableName}" SET disabled = FALSE WHERE ${filter.conditions.join(' AND ')}`,
			filter.params
		);

		return result.rowCount || 0;
	}

	async purgeAllJobs(): Promise<number> {
		const result = await this.pool.query(`DELETE FROM "${this.tableName}"`);
		return result.rowCount || 0;
	}

	async unlockJob(job: JobParameters): Promise<void> {
		if (!job._id) return;

		// Only unlock jobs which are not currently processed (nextRunAt is not null), and only
		// the lock the caller holds, not one another worker took since. lockJob() sets locked_at
		// with NOW() (microseconds); job.lockedAt is truncated to milliseconds by the pg driver.
		await this.pool.query(
			`UPDATE "${this.tableName}"
			 SET locked_at = NULL
			 WHERE id = $1 AND next_run_at IS NOT NULL${
					job.lockedAt ? ` AND date_trunc('milliseconds', locked_at) = $2::timestamptz` : ''
				}`,
			[job._id.toString(), ...(job.lockedAt ? [job.lockedAt] : [])]
		);
	}

	async unlockJobs(jobIds: (JobId | string)[]): Promise<void> {
		if (jobIds.length === 0) return;

		const ids = jobIds.map(id => id.toString());
		await this.pool.query(
			`UPDATE "${this.tableName}"
			 SET locked_at = NULL
			 WHERE id = ANY($1::uuid[])`,
			[ids]
		);
	}

	async lockJob(
		job: JobParameters,
		options: JobRepositoryOptions | undefined
	): Promise<JobParameters | undefined> {
		if (!job._id) return undefined;

		const orderBy = `next_run_at ${this.toSqlDirection(this.sort.nextRunAt || 'asc')} NULLS LAST, priority ${this.toSqlDirection(this.sort.priority || 'desc')}`;

		// Atomic lock using UPDATE ... RETURNING
		const result = await this.pool.query<PostgresJobRow>(
			`UPDATE "${this.tableName}"
			 SET locked_at = NOW(), last_modified_by = $4
			 WHERE id = (
				 SELECT id FROM "${this.tableName}"
				 WHERE id = $1
				   AND name = $2
				   AND locked_at IS NULL
				   AND next_run_at = $3
				   AND disabled = FALSE
				 ORDER BY ${orderBy}
				 LIMIT 1
				 FOR UPDATE SKIP LOCKED
			 )
			 RETURNING *`,
			[job._id.toString(), job.name, job.nextRunAt, options?.lastModifiedBy || null]
		);

		if (result.rows.length === 0) {
			return undefined;
		}

		return this.rowToJob(result.rows[0]);
	}

	async getNextJobToRun(
		jobName: string,
		nextScanAt: Date,
		lockDeadline: Date,
		now: Date | undefined,
		options: JobRepositoryOptions | undefined
	): Promise<JobParameters | undefined> {
		const lockTime = now ?? new Date();
		const orderBy = `next_run_at ${this.toSqlDirection(this.sort.nextRunAt || 'asc')} NULLS LAST, priority ${this.toSqlDirection(this.sort.priority || 'desc')}`;

		// Find and lock job atomically using UPDATE ... RETURNING with subquery
		const result = await this.pool.query<PostgresJobRow>(
			`UPDATE "${this.tableName}"
			 SET locked_at = $1, last_modified_by = $5
			 WHERE id = (
				 SELECT id FROM "${this.tableName}"
				 WHERE name = $2
				   AND disabled = FALSE
				   AND (
					   (locked_at IS NULL AND next_run_at <= $3)
					   OR locked_at <= $4
				   )
				 ORDER BY ${orderBy}
				 LIMIT 1
				 FOR UPDATE SKIP LOCKED
			 )
			 RETURNING *`,
			[lockTime, jobName, nextScanAt, lockDeadline, options?.lastModifiedBy || null]
		);

		if (result.rows.length === 0) {
			return undefined;
		}

		return this.rowToJob(result.rows[0]);
	}

	async saveJobState(
		job: JobParameters,
		options: SaveJobStateOptions | undefined
	): Promise<boolean> {
		if (!job._id) {
			throw new Error('Cannot save job state without job ID');
		}

		const result = await this.pool.query(
			`UPDATE "${this.tableName}"
			 SET locked_at = $2,
				 next_run_at = $3,
				 last_run_at = $4,
				 progress = $5,
				 fail_reason = $6,
				 fail_count = $7,
				 failed_at = $8,
				 last_finished_at = $9,
				 last_modified_by = $11
			 WHERE id = $1 AND name = $10${
					options?.expectedLockedAt
						? // compare-and-set: only write while the lock is still the one this worker holds.
							// lockJob() sets locked_at with NOW() (microseconds), while the lockedAt agenda
							// holds is a JavaScript date (milliseconds, truncated by the pg driver).
							` AND date_trunc('milliseconds', locked_at) = $12::timestamptz`
						: ''
				}`,
			[
				job._id.toString(),
				job.lockedAt || null,
				job.nextRunAt || null,
				job.lastRunAt || null,
				job.progress ?? null,
				job.failReason ?? null,
				job.failCount ?? null,
				job.failedAt || null,
				job.lastFinishedAt || null,
				job.name,
				options?.lastModifiedBy || null,
				...(options?.expectedLockedAt ? [options.expectedLockedAt] : [])
			]
		);

		if (options?.expectedLockedAt) {
			return result.rowCount === 1;
		}

		if (result.rowCount !== 1) {
			throw new Error(
				`job ${job._id} (name: ${job.name}) cannot be updated in the database, maybe it does not exist anymore?`
			);
		}
		return true;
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
			// Columns to SET, in parameter order ($2 onwards; $1 is the id in
			// the WHERE clause, and $2 doubles as the name in the WHERE clause).
			// The fail columns are processor-managed: Job.save() strips them
			// via toJson(true), so they must only be overwritten when the
			// caller actually provided them. Writing them unconditionally
			// with `?? null` wiped failure state the processor had recorded
			// on every save() - the postgres sibling of mongo #1811, where
			// the fix was to only $set the keys the caller passed in (the
			// redis backend likewise only writes fail fields when explicitly
			// set). A caller that passes an explicit null still clears them.
			const setColumns: [string, unknown][] = [
				['name', props.name],
				['priority', props.priority],
				['next_run_at', props.nextRunAt || null],
				['type', props.type],
				['repeat_timezone', props.repeatTimezone || null],
				['repeat_interval', props.repeatInterval || null],
				['data', JSON.stringify(props.data)],
				['repeat_at', props.repeatAt || null],
				['disabled', props.disabled || false],
				['fork', props.fork || false],
				['last_modified_by', options?.lastModifiedBy || null],
				['start_date', props.startDate || null],
				['end_date', props.endDate || null],
				['skip_days', props.skipDays ? JSON.stringify(props.skipDays) : null]
			];
			if ('failReason' in props) {
				setColumns.push(['fail_reason', props.failReason ?? null]);
			}
			if ('failCount' in props) {
				setColumns.push(['fail_count', props.failCount ?? null]);
			}
			if ('failedAt' in props) {
				setColumns.push(['failed_at', props.failedAt || null]);
			}
			const setSql = setColumns
				.map(([column], index) => `${column} = $${index + 2}`)
				.join(',\n\t\t\t\t\t ');
			const result = await this.pool.query<PostgresJobRow>(
				`UPDATE "${this.tableName}"
				 SET ${setSql}
				 WHERE id = $1 AND name = $2
				 RETURNING *`,
				[_id.toString(), ...setColumns.map(([, value]) => value)]
			);

			if (result.rows.length === 0) {
				// Job was removed, return original data unchanged
				log('job %s was not found for update, returning original data', _id);
				return job;
			}

			return this.rowToJob<DATA>(result.rows[0]);
		}

		// Handle 'single' type jobs - upsert by name
		if (props.type === 'single') {
			log('job with type of "single" found');

			const now = new Date();
			const shouldProtectNextRunAt = props.nextRunAt && props.nextRunAt <= now;

			// Use ON CONFLICT to upsert
			const result = await this.pool.query<PostgresJobRow>(
				`INSERT INTO "${this.tableName}" (
					name, priority, next_run_at, type, repeat_timezone,
					repeat_interval, data, repeat_at, disabled, fork, last_modified_by,
					start_date, end_date, skip_days,
					fail_reason, fail_count, failed_at
				 ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
				 ON CONFLICT (name) WHERE type = 'single'
				 DO UPDATE SET
					priority = EXCLUDED.priority,
					next_run_at = ${shouldProtectNextRunAt
						? `COALESCE("${this.tableName}".next_run_at, EXCLUDED.next_run_at)`
						: 'EXCLUDED.next_run_at'},
					repeat_timezone = EXCLUDED.repeat_timezone,
					repeat_interval = EXCLUDED.repeat_interval,
					data = EXCLUDED.data,
					repeat_at = EXCLUDED.repeat_at,
					disabled = EXCLUDED.disabled,
					fork = EXCLUDED.fork,
					last_modified_by = EXCLUDED.last_modified_by,
					start_date = EXCLUDED.start_date,
					end_date = EXCLUDED.end_date,
					skip_days = EXCLUDED.skip_days
				 RETURNING *`,
				[
					props.name,
					props.priority,
					props.nextRunAt || null,
					props.type,
					props.repeatTimezone || null,
					props.repeatInterval || null,
					JSON.stringify(props.data),
					props.repeatAt || null,
					props.disabled || false,
					props.fork || false,
					options?.lastModifiedBy || null,
					props.startDate || null,
					props.endDate || null,
					props.skipDays ? JSON.stringify(props.skipDays) : null,
					props.failReason ?? null,
					props.failCount ?? null,
					props.failedAt || null
				]
			);

			return this.rowToJob<DATA>(result.rows[0]);
		}

		// Handle unique constraint
		if (unique) {
			return this.saveUniqueJob(props, unique, uniqueOpts, options);
		}

		return this.insertJob(this.pool, props, options);
	}

	/**
	 * Save a job that has a `unique()` constraint: update the job matching the unique query, or
	 * insert one if none exists. The read and the write run in one transaction that holds an
	 * advisory lock on the job name and unique values, so concurrent saves with the same unique
	 * values run one after another: they neither insert duplicates nor compute debounce state
	 * from a stale read.
	 */
	private async saveUniqueJob<DATA = unknown>(
		props: Omit<JobParameters<DATA>, '_id' | 'unique' | 'uniqueOpts'>,
		unique: NonNullable<JobParameters<DATA>['unique']>,
		uniqueOpts: JobParameters<DATA>['uniqueOpts'],
		options: JobRepositoryOptions | undefined
	): Promise<JobParameters<DATA>> {
		const client = await this.pool.connect();
		let releaseError: Error | undefined;
		try {
			await client.query('BEGIN');
			// Two 32-bit halves of a hash, so unrelated unique keys rarely share a lock. A shared
			// lock would only serialize those saves, never break them.
			await client.query(
				'SELECT pg_advisory_xact_lock(hashtext($1), hashtext(reverse($1)))',
				[uniqueLockKey(this.tableName, props.name, unique)]
			);
			const saved = await this.upsertUniqueJob(client, props, unique, uniqueOpts, options);
			await client.query('COMMIT');
			return saved;
		} catch (error) {
			await client.query('ROLLBACK').catch((rollbackError: Error) => {
				// The connection is unusable: drop it instead of returning it to the pool.
				releaseError = rollbackError;
			});
			throw error;
		} finally {
			client.release(releaseError);
		}
	}

	private async upsertUniqueJob<DATA = unknown>(
		db: PoolClient,
		props: Omit<JobParameters<DATA>, '_id' | 'unique' | 'uniqueOpts'>,
		unique: NonNullable<JobParameters<DATA>['unique']>,
		uniqueOpts: JobParameters<DATA>['uniqueOpts'],
		options: JobRepositoryOptions | undefined
	): Promise<JobParameters<DATA>> {
		log('calling upsert with unique constraint');

		const debounce = uniqueOpts?.debounce;
		const now = new Date();

		// Build conditions from unique object
		const conditions: string[] = ['name = $1'];
		const params: unknown[] = [props.name];
		let paramIndex = 2;

		for (const [key, value] of Object.entries(unique)) {
			if (key.startsWith('data.')) {
				// Handle data sub-paths like 'data.userId' or 'data.user.id'. The JSON path is
				// a value, so it is bound as a parameter rather than interpolated into the SQL.
				const storedValue = toStoredValue(value);
				params.push(key.substring(5).split('.'));
				if (storedValue === null) {
					conditions.push(`data #>> $${paramIndex++}::text[] IS NULL`);
				} else if (typeof storedValue === 'object') {
					conditions.push(`data #> $${paramIndex++}::text[] = $${paramIndex++}::jsonb`);
					params.push(JSON.stringify(storedValue));
				} else {
					conditions.push(`data #>> $${paramIndex++}::text[] = $${paramIndex++}`);
					params.push(String(storedValue));
				}
			} else {
				// Direct column (snake_case conversion). The column name is an SQL
				// identifier and cannot be parameterized, so it is validated against a
				// fixed allowlist to prevent SQL injection via the unique key.
				const columnName = key.replace(/([A-Z])/g, '_$1').toLowerCase();
				if (!UNIQUE_QUERYABLE_COLUMNS.has(columnName)) {
					throw new Error(`Invalid unique constraint field: "${key}"`);
				}
				conditions.push(`"${columnName}" = $${paramIndex++}`);
				params.push(value);
			}
		}

		// Check if record exists
		const existingResult = await db.query<PostgresJobRow>(
			`SELECT * FROM "${this.tableName}" WHERE ${conditions.join(' AND ')} LIMIT 1`,
			params
		);

		if (existingResult.rows.length > 0) {
			const existingRow = existingResult.rows[0];

			// Record exists - handle debounce or insertOnly
			if (uniqueOpts?.insertOnly && !debounce) {
				// Return existing record without update
				return this.rowToJob<DATA>(existingRow);
			}

			// Determine nextRunAt and debounceStartedAt for update
			let nextRunAt: Date | null = props.nextRunAt || null;
			let debounceStartedAt: Date | null = null;

			if (debounce) {
				log('handling debounce with delay: %dms, strategy: %s', debounce.delay, debounce.strategy || 'trailing');

				const existingDebounceStartedAt = existingRow.debounce_started_at ?? now;
				const timeSinceStart = now.getTime() - existingDebounceStartedAt.getTime();

				if (debounce.strategy === 'leading') {
					// Leading: while still within the debounce window, ignore the call
					// (keep the original nextRunAt). Once the window has elapsed, start a
					// fresh leading edge so the job fires again.
					if (timeSinceStart >= debounce.delay) {
						log('leading debounce: window elapsed, starting fresh leading edge');
						nextRunAt = now;
						debounceStartedAt = now;
					} else {
						log('leading debounce: within window, keeping original nextRunAt, updating data only');
						nextRunAt = existingRow.next_run_at;
						debounceStartedAt = existingDebounceStartedAt;
					}
				} else {
					// Trailing (default): push nextRunAt forward
					if (debounce.maxWait && timeSinceStart >= debounce.maxWait) {
						log('maxWait exceeded (%dms >= %dms), forcing immediate execution', timeSinceStart, debounce.maxWait);
						nextRunAt = now;
						debounceStartedAt = null; // Reset for next cycle
					} else {
						// Schedule for delay ms from now, but never past the maxWait deadline
						// so the job still runs within maxWait if saves stop.
						nextRunAt = new Date(now.getTime() + debounce.delay);
						if (debounce.maxWait) {
							const deadline = existingDebounceStartedAt.getTime() + debounce.maxWait;
							if (nextRunAt.getTime() > deadline) {
								nextRunAt = new Date(deadline);
							}
						}
						debounceStartedAt = existingDebounceStartedAt;
						log('trailing debounce: rescheduling to %s', nextRunAt.toISOString());
					}
				}
			}

			// Update only the record found above. Other rows can match the unique
			// query, such as completed jobs that are still in the table.
			const updateResult = await db.query<PostgresJobRow>(
				`UPDATE "${this.tableName}"
				 SET priority = $1,
					 next_run_at = $2,
					 type = $3,
					 repeat_timezone = $4,
					 repeat_interval = $5,
					 data = $6,
					 repeat_at = $7,
					 disabled = $8,
					 fork = $9,
					 last_modified_by = $10,
					 debounce_started_at = $11,
					 start_date = $12,
					 end_date = $13,
					 skip_days = $14
				 WHERE id = $15
				 RETURNING *`,
				[
					props.priority,
					nextRunAt,
					props.type,
					props.repeatTimezone || null,
					props.repeatInterval || null,
					JSON.stringify(props.data),
					props.repeatAt || null,
					props.disabled || false,
					props.fork || false,
					options?.lastModifiedBy || null,
					debounceStartedAt,
					props.startDate || null,
					props.endDate || null,
					props.skipDays ? JSON.stringify(props.skipDays) : null,
					existingRow.id
				]
			);

			return this.rowToJob<DATA>(updateResult.rows[0]);
		}

		// No existing record - insert new job with debounce handling
		if (debounce) {
			let nextRunAt: Date | null = props.nextRunAt || null;
			const debounceStartedAt: Date | null = now;

			if (debounce.strategy === 'leading') {
				// Leading: execute immediately (keep nextRunAt as-is)
				log('leading debounce: new job, executing immediately');
			} else {
				// Trailing: schedule after delay, but never past the maxWait deadline
				nextRunAt = new Date(now.getTime() + (debounce.maxWait ? Math.min(debounce.delay, debounce.maxWait) : debounce.delay));
				log('trailing debounce: new job, scheduling for %s', nextRunAt.toISOString());
			}

			const result = await db.query<PostgresJobRow>(
				`INSERT INTO "${this.tableName}" (
					name, priority, next_run_at, type, repeat_timezone,
					repeat_interval, data, repeat_at, disabled, fork, last_modified_by, debounce_started_at,
					start_date, end_date, skip_days,
					fail_reason, fail_count, failed_at
				 ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
				 RETURNING *`,
				[
					props.name,
					props.priority,
					nextRunAt,
					props.type,
					props.repeatTimezone || null,
					props.repeatInterval || null,
					JSON.stringify(props.data),
					props.repeatAt || null,
					props.disabled || false,
					props.fork || false,
					options?.lastModifiedBy || null,
					debounceStartedAt,
					props.startDate || null,
					props.endDate || null,
					props.skipDays ? JSON.stringify(props.skipDays) : null,
					props.failReason ?? null,
					props.failCount ?? null,
					props.failedAt || null
				]
			);

			return this.rowToJob<DATA>(result.rows[0]);
		}

		// No existing record and no debounce: insert a new job
		return this.insertJob(db, props, options);
	}

	private async insertJob<DATA = unknown>(
		db: Pool | PoolClient,
		props: Omit<JobParameters<DATA>, '_id' | 'unique' | 'uniqueOpts'>,
		options: JobRepositoryOptions | undefined
	): Promise<JobParameters<DATA>> {
		// Insert new job
		log('inserting new job');
		const result = await db.query<PostgresJobRow>(
			`INSERT INTO "${this.tableName}" (
				name, priority, next_run_at, type, repeat_timezone,
				repeat_interval, data, repeat_at, disabled, fork, last_modified_by,
				start_date, end_date, skip_days,
				fail_reason, fail_count, failed_at
			 ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
			 RETURNING *`,
			[
				props.name,
				props.priority,
				props.nextRunAt || null,
				props.type,
				props.repeatTimezone || null,
				props.repeatInterval || null,
				JSON.stringify(props.data),
				props.repeatAt || null,
				props.disabled || false,
				props.fork || false,
				options?.lastModifiedBy || null,
				props.startDate || null,
				props.endDate || null,
				props.skipDays ? JSON.stringify(props.skipDays) : null,
				props.failReason ?? null,
				props.failCount ?? null,
				props.failedAt || null
			]
		);

		return this.rowToJob<DATA>(result.rows[0]);
	}
}
