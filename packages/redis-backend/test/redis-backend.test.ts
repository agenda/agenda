import { expect, describe, it, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';
import Redis from 'ioredis';
import {
	RedisBackend,
	RedisJobRepository,
	RedisNotificationChannel,
	RedisJobLogger
} from '../src/index.js';
import { fullAgendaTestSuite, jobLoggerTestSuite } from '@agendajs/testing';

/**
 * Redis backend tests.
 *
 * The test setup (setup.ts) automatically:
 * 1. Checks for REDIS_TEST_URL environment variable
 * 2. If not set, attempts to start a Docker container
 * 3. Throws an error if no Redis is available (tests will fail)
 */

const TEST_KEY_PREFIX = 'agenda_test:';
const TEST_CHANNEL_NAME = 'agenda_test:notifications';

// Connection string is set by the global setup
const getConnectionString = () => process.env.REDIS_TEST_URL!;

// Store connection string for fork helper
let sharedConnectionString: string;

// Helper to clear all test keys
async function clearTestKeys(redis: Redis): Promise<void> {
	const keys = await redis.keys(`${TEST_KEY_PREFIX}*`);
	if (keys.length > 0) {
		await redis.del(...keys);
	}
}

// ============================================================================
// Shared Redis Connection
// ============================================================================

let sharedRedis: Redis;

beforeAll(async () => {
	sharedConnectionString = getConnectionString();
	sharedRedis = new Redis(sharedConnectionString);
	await clearTestKeys(sharedRedis);
});

afterAll(async () => {
	await clearTestKeys(sharedRedis);
	sharedRedis.disconnect();
});

// ============================================================================
// Full Agenda Test Suite
// ============================================================================

fullAgendaTestSuite({
	name: 'RedisBackend',
	createBackend: async () => {
		const backend = new RedisBackend({
			// Pass the shared redis client so ownsConnection is false
			// This allows stop() to not close the client, so tests can query after stop
			redis: sharedRedis,
			keyPrefix: TEST_KEY_PREFIX,
			channelName: TEST_CHANNEL_NAME
		});
		await backend.connect();
		return backend;
	},
	cleanupBackend: async backend => {
		await backend.disconnect();
	},
	clearJobs: async () => {
		await clearTestKeys(sharedRedis);
	},
	// Fork mode configuration - env is evaluated at test time via getter
	forkHelper: {
		path: './test/helpers/forkHelper.ts',
		options: {
			execArgv: ['--import', 'tsx'],
			get env() {
				return {
					...process.env,
					REDIS_CONNECTION: sharedConnectionString,
					REDIS_KEY_PREFIX: TEST_KEY_PREFIX
				};
			}
		}
	}
});

// ============================================================================
// Redis-Specific Tests
// ============================================================================

describe('RedisBackend', () => {
	let redis: Redis;
	let backend: RedisBackend;

	beforeAll(async () => {
		redis = new Redis(getConnectionString());
		await clearTestKeys(redis);
	});

	afterAll(async () => {
		await clearTestKeys(redis);
		redis.disconnect();
	});

	beforeEach(async () => {
		backend = new RedisBackend({
			connectionString: getConnectionString(),
			keyPrefix: TEST_KEY_PREFIX,
			channelName: TEST_CHANNEL_NAME
		});
		await backend.connect();
	});

	afterEach(async () => {
		await backend.disconnect();
		await clearTestKeys(redis);
	});

	describe('backend interface', () => {
		it('should connect successfully', async () => {
			const ping = await redis.ping();
			expect(ping).toBe('PONG');
		});

		it('should provide repository', () => {
			expect(backend.repository).toBeDefined();
			expect(backend.repository).toBeInstanceOf(RedisJobRepository);
		});

		it('should provide notification channel', () => {
			expect(backend.notificationChannel).toBeDefined();
			expect(backend.notificationChannel).toBeInstanceOf(RedisNotificationChannel);
		});

		it('should report ownsConnection correctly', () => {
			// This backend was created with connectionString, so it owns the connection
			expect(backend.ownsConnection).toBe(true);

			// Create one with existing client
			const backendWithClient = new RedisBackend({
				redis: redis,
				keyPrefix: TEST_KEY_PREFIX
			});
			expect(backendWithClient.ownsConnection).toBe(false);
		});
	});

	describe('existing client support', () => {
		it('should accept an existing Redis client', async () => {
			const existingRedis = new Redis(getConnectionString());

			const backendWithClient = new RedisBackend({
				redis: existingRedis,
				keyPrefix: TEST_KEY_PREFIX + 'client_',
				channelName: TEST_CHANNEL_NAME
			});

			await backendWithClient.connect();
			expect(backendWithClient.repository).toBeDefined();

			// Save and retrieve a job
			const saved = await backendWithClient.repository.saveJob({
				name: 'client-test',
				priority: 0,
				nextRunAt: new Date(),
				type: 'normal',
				data: {}
			});
			expect(saved._id).toBeDefined();

			await backendWithClient.disconnect();

			// Redis client should still be usable after disconnect
			const ping = await existingRedis.ping();
			expect(ping).toBe('PONG');

			// Cleanup
			const keys = await existingRedis.keys(`${TEST_KEY_PREFIX}client_*`);
			if (keys.length > 0) {
				await existingRedis.del(...keys);
			}
			existingRedis.disconnect();
		});
	});

	describe('Redis-specific features', () => {
		it('should use sorted sets for job ordering', async () => {
			const now = Date.now();

			await backend.repository.saveJob({
				name: 'sorted-test',
				priority: 5,
				nextRunAt: new Date(now + 60000),
				type: 'normal',
				data: { order: 'later' }
			});

			await backend.repository.saveJob({
				name: 'sorted-test',
				priority: 10,
				nextRunAt: new Date(now + 30000),
				type: 'normal',
				data: { order: 'sooner' }
			});

			// Check sorted set has entries
			const count = await redis.zcard(`${TEST_KEY_PREFIX}jobs:by_next_run_at`);
			expect(count).toBe(2);
		});

		it('should handle sequential job locking correctly', async () => {
			await Promise.all([
				backend.repository.saveJob({
					name: 'lock-test',
					priority: 0,
					nextRunAt: new Date(Date.now() - 1000),
					type: 'normal',
					data: { id: 1 }
				}),
				backend.repository.saveJob({
					name: 'lock-test',
					priority: 0,
					nextRunAt: new Date(Date.now() - 1000),
					type: 'normal',
					data: { id: 2 }
				})
			]);

			const now = new Date();
			const nextScanAt = new Date(now.getTime() + 5000);
			const lockDeadline = new Date(now.getTime() - 600000);

			// Sequential calls should lock different jobs
			const next1 = await backend.repository.getNextJobToRun('lock-test', nextScanAt, lockDeadline, now);
			const next2 = await backend.repository.getNextJobToRun('lock-test', nextScanAt, lockDeadline, now);

			expect(next1).toBeDefined();
			expect(next2).toBeDefined();
			expect(next1!._id).not.toBe(next2!._id);
		});

		it('should store job data in Redis hashes', async () => {
			const saved = await backend.repository.saveJob({
				name: 'hash-test',
				priority: 5,
				nextRunAt: new Date(),
				type: 'normal',
				data: { key: 'value' }
			});

			const hashData = await redis.hgetall(`${TEST_KEY_PREFIX}job:${saved._id}`);

			expect(hashData.name).toBe('hash-test');
			expect(hashData.priority).toBe('5');
			expect(hashData.data).toBe(JSON.stringify({ key: 'value' }));
		});

		it('should track jobs by name in sets', async () => {
			await backend.repository.saveJob({
				name: 'set-test',
				priority: 0,
				nextRunAt: new Date(),
				type: 'normal',
				data: {}
			});

			const members = await redis.smembers(`${TEST_KEY_PREFIX}jobs:by_name:set-test`);
			expect(members.length).toBe(1);
		});

		it('should preserve startDate, endDate and skipDays when loading jobs from the database', async () => {
			const startDate = new Date('2026-01-01T00:00:00.000Z');
			const endDate = new Date('2026-12-31T23:59:59.000Z');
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
			});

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

		it('should keep a single job unique when it is saved concurrently', async () => {
			// e.g. several workers calling agenda.every('5 minutes', 'report') at startup
			const singleJob = (i: number) => ({
				name: 'single-concurrent',
				priority: 0,
				nextRunAt: new Date(Date.now() + 60000),
				type: 'single' as const,
				repeatInterval: '5 minutes',
				data: { worker: i }
			});
			const others = await Promise.all(
				[1, 2, 3, 4].map(async () => {
					const other = new RedisBackend({
						connectionString: getConnectionString(),
						keyPrefix: TEST_KEY_PREFIX
					});
					await other.connect();
					return other;
				})
			);

			try {
				const saved = await Promise.all(
					[backend, ...others].map((b, i) => b.repository.saveJob(singleJob(i)))
				);

				const members = await redis.smembers(`${TEST_KEY_PREFIX}jobs:by_name:single-concurrent`);
				expect(members).toHaveLength(1);
				expect(await redis.zcard(`${TEST_KEY_PREFIX}jobs:by_next_run_at`)).toBe(1);
				expect(await redis.get(`${TEST_KEY_PREFIX}jobs:single:single-concurrent`)).toBe(members[0]);
				for (const job of saved) {
					expect(job._id?.toString()).toBe(members[0]);
				}
			} finally {
				await Promise.all(others.map(other => other.disconnect()));
			}
		});

		it('should recreate a single job whose stored hash is gone', async () => {
			const first = await backend.repository.saveJob({
				name: 'single-recreate',
				priority: 0,
				nextRunAt: new Date(Date.now() + 60000),
				type: 'single',
				data: {}
			});
			// Pointer left behind without its job hash
			await redis.del(`${TEST_KEY_PREFIX}job:${first._id}`);

			const second = await backend.repository.saveJob({
				name: 'single-recreate',
				priority: 0,
				nextRunAt: new Date(Date.now() + 60000),
				type: 'single',
				data: { again: true }
			});

			expect(second._id?.toString()).not.toBe(first._id?.toString());
			expect(second.data).toEqual({ again: true });
			expect(await redis.get(`${TEST_KEY_PREFIX}jobs:single:single-recreate`)).toBe(
				second._id?.toString()
			);
		});
	});

	describe('data filter containment', () => {
		const baseJob = (data: Record<string, unknown>) => ({
			name: 'data-filter',
			priority: 0,
			nextRunAt: new Date(),
			type: 'normal' as const,
			data
		});

		it('matches Date values in the filter against their stored JSON form', async () => {
			const when = new Date('2026-01-02T03:04:05.000Z');
			await backend.repository.saveJob(baseJob({ when, other: 1 }));

			const { jobs } = await backend.repository.queryJobs({ data: { when } });
			expect(jobs).toHaveLength(1);

			const removed = await backend.repository.removeJobs({ data: { when } });
			expect(removed).toBe(1);
		});

		it('queryJobs must not match a numeric prefix collision', async () => {
			await backend.repository.saveJob(baseJob({ x: 11 }));

			const { jobs } = await backend.repository.queryJobs({ data: { x: 1 } });
			expect(jobs).toHaveLength(0);

			const exact = await backend.repository.queryJobs({ data: { x: 11 } });
			expect(exact.jobs).toHaveLength(1);
		});

		it('queryJobs must not match a string prefix collision', async () => {
			await backend.repository.saveJob(baseJob({ code: 'abcdef' }));

			const { jobs } = await backend.repository.queryJobs({ data: { code: 'abc' } });
			expect(jobs).toHaveLength(0);
		});

		it('queryJobs must match multi-key filters regardless of key order', async () => {
			await backend.repository.saveJob(baseJob({ a: 1, b: 2 }));

			const { jobs } = await backend.repository.queryJobs({ data: { b: 2, a: 1 } });
			expect(jobs).toHaveLength(1);
		});

		it('removeJobs must not delete a job with a prefix-colliding value', async () => {
			await backend.repository.saveJob(baseJob({ otherId: 11 }));

			const removed = await backend.repository.removeJobs({ data: { otherId: 1 } });
			expect(removed).toBe(0);

			const { total } = await backend.repository.queryJobs({ data: { otherId: 11 } });
			expect(total).toBe(1);
		});

		it('removeJobs must delete a job matched by a reordered multi-key filter', async () => {
			await backend.repository.saveJob(baseJob({ a: 1, b: 2 }));

			const removed = await backend.repository.removeJobs({ data: { b: 2, a: 1 } });
			expect(removed).toBe(1);
		});
	});
});

// ============================================================================
// Unit Tests (no database required)
// ============================================================================

describe('RedisBackend unit tests', () => {
	it('should throw if no connection config provided', () => {
		expect(() => new RedisBackend({} as any)).toThrow(
			'RedisBackend requires redis, connectionString, or redisOptions'
		);
	});

	it('should accept connectionString config', () => {
		const backend = new RedisBackend({
			connectionString: 'redis://localhost:6379'
		});
		expect(backend.repository).toBeDefined();
		expect(backend.notificationChannel).toBeDefined();
	});
});

// ============================================================================
// RedisJobLogger Tests (shared test suite)
// ============================================================================

const TEST_LOG_PREFIX = 'agenda_test_log:';

jobLoggerTestSuite({
	name: 'RedisJobLogger',
	createLogger: async () => {
		const logger = new RedisJobLogger({ redis: sharedRedis, keyPrefix: TEST_LOG_PREFIX });
		return logger;
	},
	cleanupLogger: async (logger) => {
		await logger.clearLogs();
	}
});

describe('RedisJobLogger getLogs filtering', () => {
	let logger: RedisJobLogger;

	beforeEach(async () => {
		logger = new RedisJobLogger({ redis: sharedRedis, keyPrefix: TEST_LOG_PREFIX });
		await logger.clearLogs();
	});

	afterEach(async () => {
		await logger.clearLogs();
	});

	it('applies jobName as an AND filter when jobId is also supplied', async () => {
		await logger.log({
			timestamp: new Date(),
			level: 'info',
			event: 'start',
			jobId: 'shared-id',
			jobName: 'jobA',
			message: 'a'
		});
		await logger.log({
			timestamp: new Date(),
			level: 'info',
			event: 'start',
			jobId: 'shared-id',
			jobName: 'jobB',
			message: 'b'
		});

		const { entries } = await logger.getLogs({ jobId: 'shared-id', jobName: 'jobA' });
		expect(entries).toHaveLength(1);
		expect(entries[0].jobName).toBe('jobA');
	});
});
