import { expect, describe, it, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';
import { Pool } from 'pg';
import {
	PostgresBackend,
	PostgresJobRepository,
	PostgresNotificationChannel,
	PostgresJobLogger,
	getDropTableSQL
} from '../src/index.js';
import { fullAgendaTestSuite, jobLoggerTestSuite } from '@agendajs/testing';

/**
 * PostgreSQL backend tests.
 *
 * The test setup (setup.ts) automatically:
 * 1. Checks for POSTGRES_TEST_URL environment variable
 * 2. If not set, attempts to start a Docker container
 * 3. Throws an error if no PostgreSQL is available (tests will fail)
 */

const TEST_TABLE_NAME = 'agenda_jobs_test';
const TEST_CHANNEL_NAME = 'agenda_jobs_test';

// Connection string is set by the global setup
const getConnectionString = () => process.env.POSTGRES_TEST_URL!;

// Store connection string for fork helper
let sharedConnectionString: string;

// ============================================================================
// Shared Database Connection
// ============================================================================

let sharedPool: Pool;

beforeAll(async () => {
	sharedConnectionString = getConnectionString();
	sharedPool = new Pool({ connectionString: sharedConnectionString });
	await sharedPool.query(getDropTableSQL(TEST_TABLE_NAME));
});

afterAll(async () => {
	await sharedPool.query(getDropTableSQL(TEST_TABLE_NAME));
	await sharedPool.end();
});

// ============================================================================
// Full Agenda Test Suite
// ============================================================================

fullAgendaTestSuite({
	name: 'PostgresBackend',
	createBackend: async () => {
		const backend = new PostgresBackend({
			// Pass the shared pool so ownsConnection is false
			// This allows stop() to not close the pool, so tests can query after stop
			pool: sharedPool,
			tableName: TEST_TABLE_NAME,
			channelName: TEST_CHANNEL_NAME
		});
		await backend.connect();
		return backend;
	},
	cleanupBackend: async backend => {
		await backend.disconnect();
	},
	clearJobs: async () => {
		await sharedPool.query(`DELETE FROM "${TEST_TABLE_NAME}"`);
	},
	// Fork mode configuration - env is evaluated at test time via getter
	forkHelper: {
		path: './test/helpers/forkHelper.ts',
		options: {
			execArgv: ['--import', 'tsx'],
			get env() {
				return {
					...process.env,
					DB_CONNECTION: sharedConnectionString,
					DB_TABLE: TEST_TABLE_NAME
				};
			}
		}
	}
});

// ============================================================================
// PostgreSQL-Specific Tests
// ============================================================================

describe('PostgresBackend', () => {
	let pool: Pool;
	let backend: PostgresBackend;

	beforeAll(async () => {
		pool = new Pool({ connectionString: getConnectionString() });
		await pool.query(getDropTableSQL(TEST_TABLE_NAME));
	});

	afterAll(async () => {
		await pool.query(getDropTableSQL(TEST_TABLE_NAME));
		await pool.end();
	});

	beforeEach(async () => {
		backend = new PostgresBackend({
			connectionString: getConnectionString(),
			tableName: TEST_TABLE_NAME,
			channelName: TEST_CHANNEL_NAME
		});
		await backend.connect();
	});

	afterEach(async () => {
		await backend.disconnect();
		const cleanPool = new Pool({ connectionString: getConnectionString() });
		await cleanPool.query(`DELETE FROM "${TEST_TABLE_NAME}"`);
		await cleanPool.end();
	});

	describe('backend interface', () => {
		it('should connect and create schema', async () => {
			const result = await pool.query(
				`SELECT EXISTS (
					SELECT FROM information_schema.tables
					WHERE table_name = $1
				)`,
				[TEST_TABLE_NAME]
			);
			expect(result.rows[0].exists).toBe(true);
		});

		it('should provide repository', () => {
			expect(backend.repository).toBeDefined();
			expect(backend.repository).toBeInstanceOf(PostgresJobRepository);
		});

		it('should provide notification channel', () => {
			expect(backend.notificationChannel).toBeDefined();
			expect(backend.notificationChannel).toBeInstanceOf(PostgresNotificationChannel);
		});
	});

	describe('existing pool support', () => {
		it('should accept an existing pool', async () => {
			const existingPool = new Pool({ connectionString: getConnectionString() });

			const backendWithPool = new PostgresBackend({
				pool: existingPool,
				tableName: TEST_TABLE_NAME + '_pool',
				channelName: TEST_CHANNEL_NAME
			});

			await backendWithPool.connect();
			expect(backendWithPool.repository).toBeDefined();

			// Save and retrieve a job
			const saved = await backendWithPool.repository.saveJob({
				name: 'pool-test',
				priority: 0,
				nextRunAt: new Date(),
				type: 'normal',
				data: {}
			}, undefined);
			expect(saved._id).toBeDefined();

			await backendWithPool.disconnect();

			// Pool should still be usable after disconnect
			const result = await existingPool.query('SELECT 1');
			expect(result.rows[0]).toBeDefined();

			// Cleanup
			await existingPool.query(getDropTableSQL(TEST_TABLE_NAME + '_pool'));
			await existingPool.end();
		});
	});

	describe('failure fields on fresh insert', () => {
		const failedAt = new Date('2025-01-01T00:00:00.000Z');

		it('persists fail fields on a normal insert', async () => {
			const saved = await backend.repository.saveJob({
				name: 'fail-normal',
				priority: 0,
				nextRunAt: new Date(),
				type: 'normal',
				data: {},
				failReason: 'boom',
				failCount: 3,
				failedAt
			}, undefined);

			const fetched = await backend.repository.getJobById(saved._id!);
			expect(fetched).not.toBeNull();
			expect(fetched!.failReason).toBe('boom');
			expect(fetched!.failCount).toBe(3);
			expect(fetched!.failedAt?.getTime()).toBe(failedAt.getTime());
		});

		it('persists fail fields on a single-type insert', async () => {
			const saved = await backend.repository.saveJob({
				name: 'fail-single',
				priority: 0,
				nextRunAt: new Date(),
				type: 'single',
				data: {},
				failReason: 'single-boom',
				failCount: 2,
				failedAt
			}, undefined);

			const fetched = await backend.repository.getJobById(saved._id!);
			expect(fetched).not.toBeNull();
			expect(fetched!.failReason).toBe('single-boom');
			expect(fetched!.failCount).toBe(2);
			expect(fetched!.failedAt?.getTime()).toBe(failedAt.getTime());
		});

		it('persists fail fields on a unique (debounce) insert', async () => {
			const saved = await backend.repository.saveJob({
				name: 'fail-unique',
				priority: 0,
				nextRunAt: new Date(),
				type: 'normal',
				data: { entity: 'a' },
				unique: { 'data.entity': 'a' },
				uniqueOpts: { debounce: { delay: 1000 } },
				failReason: 'unique-boom',
				failCount: 1,
				failedAt
			}, undefined);

			const fetched = await backend.repository.getJobById(saved._id!);
			expect(fetched).not.toBeNull();
			expect(fetched!.failReason).toBe('unique-boom');
			expect(fetched!.failCount).toBe(1);
			expect(fetched!.failedAt?.getTime()).toBe(failedAt.getTime());
		});
	});

	describe('saveJob with a unique query', () => {
		const saveNormalJob = (accountId: string, note: string, nextRunAt: Date) =>
			backend.repository.saveJob(
				{
					name: 'unique-update',
					priority: 0,
					nextRunAt,
					type: 'normal',
					data: { accountId, note }
				},
				undefined
			);

		it('updates only one row when several rows match', async () => {
			const originalRunAt = new Date('2020-01-01T00:00:00.000Z');
			const first = await saveNormalJob('a', 'first', originalRunAt);
			const second = await saveNormalJob('a', 'second', originalRunAt);

			const newRunAt = new Date('2030-01-01T00:00:00.000Z');
			const saved = await backend.repository.saveJob(
				{
					name: 'unique-update',
					priority: 0,
					nextRunAt: newRunAt,
					type: 'normal',
					data: { accountId: 'a', note: 'updated' },
					unique: { 'data.accountId': 'a' }
				},
				undefined
			);

			const jobs = await Promise.all([
				backend.repository.getJobById(first._id!),
				backend.repository.getJobById(second._id!)
			]);
			const noteOf = (job: (typeof jobs)[number]) => (job!.data as { note: string }).note;
			const updated = jobs.filter(job => noteOf(job) === 'updated');
			const untouched = jobs.filter(job => noteOf(job) !== 'updated');

			expect(updated).toHaveLength(1);
			expect(updated[0]!._id).toBe(saved._id);
			expect(updated[0]!.nextRunAt?.getTime()).toBe(newRunAt.getTime());
			expect(untouched).toHaveLength(1);
			expect(untouched[0]!.nextRunAt?.getTime()).toBe(originalRunAt.getTime());
		});

		it('does not update a row with a different unique value', async () => {
			const originalRunAt = new Date('2020-01-01T00:00:00.000Z');
			const other = await saveNormalJob('b', 'other', originalRunAt);
			await saveNormalJob('a', 'first', originalRunAt);

			await backend.repository.saveJob(
				{
					name: 'unique-update',
					priority: 0,
					nextRunAt: new Date('2030-01-01T00:00:00.000Z'),
					type: 'normal',
					data: { accountId: 'a', note: 'updated' },
					unique: { 'data.accountId': 'a' }
				},
				undefined
			);

			const fetched = await backend.repository.getJobById(other._id!);
			expect((fetched!.data as { note: string }).note).toBe('other');
			expect(fetched!.nextRunAt?.getTime()).toBe(originalRunAt.getTime());
		});
	});

	describe('PostgreSQL-specific features', () => {
		it('should support JSONB queries for job data', async () => {
			await backend.repository.saveJob({
				name: 'jsonb-test',
				priority: 0,
				nextRunAt: new Date(),
				type: 'normal',
				data: { nested: { key: 'value' }, array: [1, 2, 3] }
			}, undefined);

			const result = await backend.repository.queryJobs({
				data: { nested: { key: 'value' } }
			});

			expect(result.total).toBe(1);
			expect(result.jobs[0].data).toEqual({ nested: { key: 'value' }, array: [1, 2, 3] });
		});

		it('should handle concurrent job locking with SKIP LOCKED', async () => {
			await Promise.all([
				backend.repository.saveJob({
					name: 'concurrent-test',
					priority: 0,
					nextRunAt: new Date(Date.now() - 1000),
					type: 'normal',
					data: { id: 1 }
				}, undefined),
				backend.repository.saveJob({
					name: 'concurrent-test',
					priority: 0,
					nextRunAt: new Date(Date.now() - 1000),
					type: 'normal',
					data: { id: 2 }
				}, undefined)
			]);

			const now = new Date();
			const nextScanAt = new Date(now.getTime() + 5000);
			const lockDeadline = new Date(now.getTime() - 600000);

			const [next1, next2] = await Promise.all([
				backend.repository.getNextJobToRun('concurrent-test', nextScanAt, lockDeadline, now, undefined),
				backend.repository.getNextJobToRun('concurrent-test', nextScanAt, lockDeadline, now, undefined)
			]);

			expect(next1).toBeDefined();
			expect(next2).toBeDefined();
			expect(next1!._id).not.toBe(next2!._id);
		});

		it('should use indexes for efficient queries', async () => {
			const result = await pool.query(
				`SELECT indexname FROM pg_indexes WHERE tablename = $1`,
				[TEST_TABLE_NAME]
			);

			const indexNames = result.rows.map(r => r.indexname);
			expect(indexNames.some(n => n.includes('find_and_lock'))).toBe(true);
			expect(indexNames.some(n => n.includes('single_job'))).toBe(true);
		});

		it('should preserve startDate, endDate and skipDays when loading jobs from the database', async () => {
			const startDate = new Date('2026-01-01T00:00:00Z');
			const endDate = new Date('2026-12-31T23:59:59Z');
			const skipDays = [0, 6];

			const saved = await backend.repository.saveJob({
				name: 'date-constraint-test',
				priority: 0,
				nextRunAt: new Date(Date.now() - 1000),
				type: 'normal',
				repeatInterval: '1 day',
				startDate,
				endDate,
				skipDays,
				data: {}
			}, undefined);

			expect(saved.startDate).toEqual(startDate);
			expect(saved.endDate).toEqual(endDate);
			expect(saved.skipDays).toEqual(skipDays);

			// Read back through every load path — the constraints must survive
			const byId = await backend.repository.getJobById(saved._id!.toString());
			expect(byId?.startDate).toEqual(startDate);
			expect(byId?.endDate).toEqual(endDate);
			expect(byId?.skipDays).toEqual(skipDays);

			const { jobs } = await backend.repository.queryJobs({ name: 'date-constraint-test' });
			expect(jobs).toHaveLength(1);
			expect(jobs[0].startDate).toEqual(startDate);
			expect(jobs[0].endDate).toEqual(endDate);
			expect(jobs[0].skipDays).toEqual(skipDays);

			const now = new Date();
			const next = await backend.repository.getNextJobToRun(
				'date-constraint-test',
				new Date(now.getTime() + 5000),
				new Date(now.getTime() - 600000),
				now,
				undefined
			);
			expect(next?.startDate).toEqual(startDate);
			expect(next?.endDate).toEqual(endDate);
			expect(next?.skipDays).toEqual(skipDays);
		});

		it('should add date constraint columns to pre-existing tables via migration', async () => {
			// Simulate an existing installation created before the columns existed
			await pool.query(`ALTER TABLE "${TEST_TABLE_NAME}" DROP COLUMN IF EXISTS start_date`);
			await pool.query(`ALTER TABLE "${TEST_TABLE_NAME}" DROP COLUMN IF EXISTS end_date`);
			await pool.query(`ALTER TABLE "${TEST_TABLE_NAME}" DROP COLUMN IF EXISTS skip_days`);

			// Reconnect - initializeSchema should add the missing columns
			const migratedBackend = new PostgresBackend({
				connectionString: getConnectionString(),
				tableName: TEST_TABLE_NAME,
				channelName: TEST_CHANNEL_NAME
			});
			await migratedBackend.connect();

			const result = await pool.query(
				`SELECT column_name FROM information_schema.columns WHERE table_name = $1`,
				[TEST_TABLE_NAME]
			);
			const columns = result.rows.map(r => r.column_name);
			expect(columns).toContain('start_date');
			expect(columns).toContain('end_date');
			expect(columns).toContain('skip_days');

			await migratedBackend.disconnect();
		});
	});
});

// ============================================================================
// Unit Tests (no database required)
// ============================================================================

describe('PostgresBackend unit tests', () => {
	it('should throw if no connection config provided', () => {
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		expect(() => new PostgresBackend({} as any)).toThrow(
			'PostgresBackend requires pool, connectionString, or poolConfig'
		);
	});

	it('should accept connectionString config', () => {
		const backend = new PostgresBackend({
			connectionString: 'postgresql://localhost/test'
		});
		expect(backend.repository).toBeDefined();
		expect(backend.notificationChannel).toBeDefined();
	});
});

// ============================================================================
// PostgresJobLogger Tests (shared test suite)
// ============================================================================

const TEST_LOG_TABLE = 'agenda_logs_test';

jobLoggerTestSuite({
	name: 'PostgresJobLogger',
	createLogger: async () => {
		const logger = new PostgresJobLogger({ pool: sharedPool, tableName: TEST_LOG_TABLE });
		await logger.setPool(sharedPool);
		return logger;
	},
	cleanupLogger: async (logger) => {
		await logger.clearLogs();
	}
});

describe('standalone PostgresJobLogger', () => {
	const tableName = 'agenda_logs_first_use_test';
	let logger: PostgresJobLogger;

	beforeEach(async () => {
		// Have a second connection ready to query while the first creates the table.
		await Promise.all([sharedPool.query(getDropTableSQL(tableName)), sharedPool.query('SELECT 1')]);
		logger = new PostgresJobLogger({ pool: sharedPool, tableName });
	});

	afterEach(async () => {
		await sharedPool.query(getDropTableSQL(tableName));
	});

	const entry = {
		timestamp: new Date(),
		jobName: 'send',
		level: 'info',
		event: 'start',
		message: 'Started'
	} as const;

	it('uses the filter passed to each read and clear when the query object is reused', async () => {
		await logger.log(entry);
		await logger.log({ ...entry, jobName: 'keep' });

		const query = { jobName: 'send' };
		const read = logger.getLogs(query);
		query.jobName = 'keep';
		expect((await read).entries.map(log => log.jobName)).toEqual(['send']);

		query.jobName = 'send';
		const clear = logger.clearLogs(query);
		query.jobName = 'keep';
		await clear;
		expect((await logger.getLogs()).entries.map(log => log.jobName)).toEqual(['keep']);
	});

	it('stores concurrent first log entries', async () => {
		const results = await Promise.allSettled([logger.log(entry), logger.log(entry)]);
		expect(results.map(result => result.status)).toEqual(['fulfilled', 'fulfilled']);
		expect((await logger.getLogs()).total).toBe(2);
	});

	it('waits for pending setup before reading or clearing logs', async () => {
		const results = await Promise.allSettled([
			logger.setPool(sharedPool),
			logger.getLogs(),
			logger.clearLogs()
		]);
		expect(results[0].status).toBe('fulfilled');
		expect(results[1]).toEqual({ status: 'fulfilled', value: { entries: [], total: 0 } });
		expect(results[2]).toEqual({ status: 'fulfilled', value: 0 });
	});

	it('retries setup after a failed index creation', async () => {
		await sharedPool.query(`CREATE TABLE "${tableName}" (id UUID)`);
		await expect(logger.log(entry)).rejects.toMatchObject({ code: '42703' });
		await sharedPool.query(getDropTableSQL(tableName));

		await logger.log(entry);
		expect((await logger.getLogs()).total).toBe(1);
	});
});
