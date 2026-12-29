/**
 * Shared test suite for JobRepository implementations
 *
 * This file exports test suite factories that can be used to test any
 * JobRepository implementation (MongoDB, PostgreSQL, etc.)
 *
 * Usage:
 * ```typescript
 * import { repositoryTestSuite } from '@agendajs/testing';
 *
 * repositoryTestSuite({
 *   name: 'PostgresJobRepository',
 *   createRepository: async () => {
 *     const repo = new PostgresJobRepository(config);
 *     await repo.connect();
 *     return repo;
 *   },
 *   cleanupRepository: async (repo) => {
 *     await repo.disconnect();
 *   }
 * });
 * ```
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { JobRepository, JobParameters, JobsSort } from 'agenda';

export interface RepositoryTestConfig {
	/** Name for the test suite */
	name: string;
	/** Factory to create a fresh repository instance */
	createRepository: () => Promise<JobRepository>;
	/** Cleanup function called after each test */
	cleanupRepository: (repo: JobRepository) => Promise<void>;
	/** Optional: clear all jobs between tests (if not provided, uses removeJobs) */
	clearJobs?: (repo: JobRepository) => Promise<void>;
	/** Skip specific tests if not supported by the backend */
	skip?: {
		uniqueConstraints?: boolean;
		jsonbQueries?: boolean;
	};
}

/**
 * Creates a test suite for JobRepository implementations
 */
export function repositoryTestSuite(config: RepositoryTestConfig): void {
	describe(`${config.name} - JobRepository`, () => {
		let repo: JobRepository;

		const clearJobs = async () => {
			if (config.clearJobs) {
				await config.clearJobs(repo);
			} else {
				// Default: remove all jobs by querying for all names
				const names = await repo.getDistinctJobNames();
				if (names.length > 0) {
					await repo.removeJobs({ names });
				}
			}
		};

		beforeEach(async () => {
			repo = await config.createRepository();
			await clearJobs();
		});

		afterEach(async () => {
			await clearJobs();
			await config.cleanupRepository(repo);
		});

		describe('saveJob', () => {
			it('should save a new job and assign an ID', async () => {
				const job: JobParameters = {
					name: 'test-job',
					priority: 10,
					nextRunAt: new Date(),
					type: 'normal',
					data: { foo: 'bar' }
				};

				const saved = await repo.saveJob(job, undefined);

				expect(saved._id).toBeDefined();
				expect(saved.name).toBe('test-job');
				expect(saved.priority).toBe(10);
				expect(saved.type).toBe('normal');
				expect(saved.data).toEqual({ foo: 'bar' });
			});

			it('should update an existing job', async () => {
				const job: JobParameters = {
					name: 'update-test',
					priority: 5,
					nextRunAt: new Date(),
					type: 'normal',
					data: { version: 1 }
				};

				const saved = await repo.saveJob(job, undefined);
				const updated = await repo.saveJob({
					...saved,
					priority: 20,
					data: { version: 2 }
				}, undefined);

				expect(updated._id).toBe(saved._id);
				expect(updated.priority).toBe(20);
				expect(updated.data).toEqual({ version: 2 });
			});

			it('should handle single type jobs (upsert by name)', async () => {
				const job1: JobParameters = {
					name: 'single-job',
					priority: 5,
					nextRunAt: new Date(Date.now() + 60000),
					type: 'single',
					data: { run: 1 }
				};

				const saved1 = await repo.saveJob(job1, undefined);

				const job2: JobParameters = {
					name: 'single-job',
					priority: 10,
					nextRunAt: new Date(Date.now() + 120000),
					type: 'single',
					data: { run: 2 }
				};

				const saved2 = await repo.saveJob(job2, undefined);

				expect(saved2._id).toBe(saved1._id);
				expect(saved2.priority).toBe(10);
				expect(saved2.data).toEqual({ run: 2 });

				const result = await repo.queryJobs({ name: 'single-job' });
				expect(result.total).toBe(1);
			});

			it('should preserve disabled flag', async () => {
				const job: JobParameters = {
					name: 'disabled-job',
					priority: 0,
					nextRunAt: new Date(),
					type: 'normal',
					data: {},
					disabled: true
				};

				const saved = await repo.saveJob(job, undefined);
				expect(saved.disabled).toBe(true);

				const retrieved = await repo.getJobById(saved._id!.toString());
				expect(retrieved?.disabled).toBe(true);
			});
		});

		describe('getJobById', () => {
			it('should return job by ID', async () => {
				const saved = await repo.saveJob({
					name: 'get-by-id-test',
					priority: 5,
					nextRunAt: new Date(),
					type: 'normal',
					data: { key: 'value' }
				}, undefined);

				const retrieved = await repo.getJobById(saved._id!.toString());

				expect(retrieved).not.toBeNull();
				expect(retrieved!._id).toBe(saved._id);
				expect(retrieved!.name).toBe('get-by-id-test');
				expect(retrieved!.data).toEqual({ key: 'value' });
			});

			it('should return null for non-existent ID', async () => {
				const job = await repo.saveJob({
					name: 'temp-job',
					priority: 0,
					nextRunAt: new Date(),
					type: 'normal',
					data: {}
				}, undefined);

				await repo.removeJobs({ id: job._id! });

				const result = await repo.getJobById(job._id!.toString());
				expect(result).toBeNull();
			});
		});

		describe('queryJobs', () => {
			beforeEach(async () => {
				await repo.saveJob({
					name: 'job-a',
					priority: 10,
					nextRunAt: new Date(Date.now() + 60000),
					type: 'normal',
					data: { type: 'alpha', count: 1 }
				}, undefined);
				await repo.saveJob({
					name: 'job-b',
					priority: 5,
					nextRunAt: new Date(Date.now() + 120000),
					type: 'normal',
					data: { type: 'beta', count: 2 }
				}, undefined);
				await repo.saveJob({
					name: 'job-a',
					priority: 15,
					nextRunAt: new Date(Date.now() + 180000),
					type: 'normal',
					data: { type: 'alpha', count: 3 }
				}, undefined);
			});

			it('should query all jobs', async () => {
				const result = await repo.queryJobs();
				expect(result.total).toBe(3);
				expect(result.jobs.length).toBe(3);
			});

			it('should query jobs by name', async () => {
				const result = await repo.queryJobs({ name: 'job-a' });
				expect(result.total).toBe(2);
				result.jobs.forEach(job => {
					expect(job.name).toBe('job-a');
				});
			});

			it('should query jobs by multiple names', async () => {
				const result = await repo.queryJobs({ names: ['job-a', 'job-b'] });
				expect(result.total).toBe(3);
			});

			it('should query jobs by search pattern', async () => {
				const result = await repo.queryJobs({ search: 'job' });
				expect(result.total).toBe(3);
			});

			it('should combine name and search filters', async () => {
				const matching = await repo.queryJobs({ name: 'job-a', search: 'job' });
				expect(matching.total).toBe(2);
				expect(matching.jobs.map(job => job.name)).toEqual(['job-a', 'job-a']);

				const disjoint = await repo.queryJobs({ name: 'job-a', search: 'job-b' });
				expect(disjoint.total).toBe(0);
				expect(disjoint.jobs).toEqual([]);
			});

			it('should combine names and search filters', async () => {
				await repo.saveJob({
					name: 'job-c',
					priority: 0,
					nextRunAt: new Date(Date.now() + 60000),
					type: 'normal',
					data: {}
				}, undefined);

				const matching = await repo.queryJobs({ names: ['job-a', 'job-b'], search: 'job' });
				expect(matching.total).toBe(3);
				expect(matching.jobs.map(job => job.name).sort()).toEqual(['job-a', 'job-a', 'job-b']);

				const narrowed = await repo.queryJobs({ names: ['job-a', 'job-b'], search: '-B' });
				expect(narrowed.total).toBe(1);
				expect(narrowed.jobs[0].name).toBe('job-b');
			});

			it('should treat wildcard and escape characters in search as literal text', async () => {
				for (const name of ['sync_users', 'sync-users', '100%-done', 'back\\slash']) {
					await repo.saveJob({
						name,
						priority: 0,
						nextRunAt: new Date(Date.now() + 60000),
						type: 'normal',
						data: {}
					}, undefined);
				}

				const search = async (text: string) =>
					(await repo.queryJobs({ search: text })).jobs.map(job => job.name);

				expect(await search('_')).toEqual(['sync_users']);
				expect(await search('%')).toEqual(['100%-done']);
				expect(await search('\\')).toEqual(['back\\slash']);
				expect(await search('.*')).toEqual([]);
			});

			it('should support pagination with skip and limit', async () => {
				const result = await repo.queryJobs({ skip: 1, limit: 1 });
				expect(result.jobs.length).toBe(1);
				expect(result.total).toBe(3);
			});

			it('should filter disabled jobs when includeDisabled is false', async () => {
				await repo.saveJob({
					name: 'disabled-job',
					priority: 0,
					nextRunAt: new Date(),
					type: 'normal',
					data: {},
					disabled: true
				}, undefined);

				const withDisabled = await repo.queryJobs({ includeDisabled: true });
				const withoutDisabled = await repo.queryJobs({ includeDisabled: false });

				expect(withDisabled.total).toBe(4);
				expect(withoutDisabled.total).toBe(3);
			});

			it('should support partial matching on job data', async () => {
				await repo.saveJob({
					name: 'data-partial-test',
					priority: 0,
					nextRunAt: new Date(Date.now() + 60000),
					type: 'normal',
					data: { searchField: 'searchValue', anotherField: 'anotherValue' }
				}, undefined);

				const result = await repo.queryJobs({ data: { searchField: 'searchValue' } });
				expect(result.total).toBe(1);
				expect(result.jobs[0].name).toBe('data-partial-test');
				expect(result.jobs[0].data).toEqual({ searchField: 'searchValue', anotherField: 'anotherValue' });
			});
		});

		describe('queryJobs pagination with equal sort values', () => {
			// Jobs often share sort values: every instance of a job type has the same name, and all
			// finished one-time jobs have nextRunAt null. Paging must still return every job exactly
			// once, which needs a unique tiebreaker after the requested sort.
			const count = 30;
			const pageSize = 7;

			beforeEach(async () => {
				const ranAt = new Date(Date.now() - 86400000);
				for (let i = 0; i < count; i++) {
					await repo.saveJob(
						{
							name: 'paging-ties',
							priority: 0,
							nextRunAt: null,
							lastRunAt: i % 2 ? ranAt : undefined,
							type: 'normal',
							data: { i }
						} as never,
						undefined
					);
				}
			});

			const sorts: Array<[string, JobsSort | undefined]> = [
				['default sort', undefined],
				['nextRunAt desc', { nextRunAt: 'desc' }],
				['lastRunAt desc', { lastRunAt: 'desc' }],
				['lastFinishedAt asc', { lastFinishedAt: 'asc' }],
				['name asc', { name: 'asc' }]
			];

			for (const [label, sort] of sorts) {
				it(`should return every job exactly once (${label})`, async () => {
					const ids: string[] = [];
					for (let skip = 0; skip < count; skip += pageSize) {
						const { jobs, total } = await repo.queryJobs({ sort, skip, limit: pageSize });
						expect(total).toBe(count);
						ids.push(...jobs.map(job => job._id!.toString()));
					}

					expect(ids).toHaveLength(count);
					expect(new Set(ids).size).toBe(count);
				});
			}
		});

		describe('removeJobs', () => {
			it('should remove jobs by name', async () => {
				await repo.saveJob({
					name: 'remove-test',
					priority: 0,
					nextRunAt: new Date(),
					type: 'normal',
					data: {}
				}, undefined);
				await repo.saveJob({
					name: 'remove-test',
					priority: 0,
					nextRunAt: new Date(),
					type: 'normal',
					data: {}
				}, undefined);
				await repo.saveJob({
					name: 'keep-test',
					priority: 0,
					nextRunAt: new Date(),
					type: 'normal',
					data: {}
				}, undefined);

				const removed = await repo.removeJobs({ name: 'remove-test' });
				expect(removed).toBe(2);

				const remaining = await repo.queryJobs();
				expect(remaining.total).toBe(1);
				expect(remaining.jobs[0].name).toBe('keep-test');
			});

			it('should remove jobs by ID', async () => {
				const saved = await repo.saveJob({
					name: 'remove-by-id',
					priority: 0,
					nextRunAt: new Date(),
					type: 'normal',
					data: {}
				}, undefined);

				const removed = await repo.removeJobs({ id: saved._id! });
				expect(removed).toBe(1);

				const retrieved = await repo.getJobById(saved._id!.toString());
				expect(retrieved).toBeNull();
			});

			it('should remove jobs by multiple IDs', async () => {
				const job1 = await repo.saveJob({
					name: 'multi-remove-1',
					priority: 0,
					nextRunAt: new Date(),
					type: 'normal',
					data: {}
				}, undefined);
				const job2 = await repo.saveJob({
					name: 'multi-remove-2',
					priority: 0,
					nextRunAt: new Date(),
					type: 'normal',
					data: {}
				}, undefined);
				await repo.saveJob({
					name: 'keep',
					priority: 0,
					nextRunAt: new Date(),
					type: 'normal',
					data: {}
				}, undefined);

				const removed = await repo.removeJobs({ ids: [job1._id!, job2._id!] });
				expect(removed).toBe(2);

				const remaining = await repo.queryJobs();
				expect(remaining.total).toBe(1);
			});

			it('should return 0 when no jobs match', async () => {
				const removed = await repo.removeJobs({ name: 'non-existent' });
				expect(removed).toBe(0);
			});
		});

		describe('getDistinctJobNames', () => {
			it('should return unique job names', async () => {
				await repo.saveJob({
					name: 'name-a',
					priority: 0,
					nextRunAt: new Date(),
					type: 'normal',
					data: {}
				}, undefined);
				await repo.saveJob({
					name: 'name-b',
					priority: 0,
					nextRunAt: new Date(),
					type: 'normal',
					data: {}
				}, undefined);
				await repo.saveJob({
					name: 'name-a',
					priority: 0,
					nextRunAt: new Date(),
					type: 'normal',
					data: {}
				}, undefined);

				const names = await repo.getDistinctJobNames();
				expect(names).toContain('name-a');
				expect(names).toContain('name-b');
				expect(names.length).toBe(2);
			});

			it('should return empty array when no jobs exist', async () => {
				const names = await repo.getDistinctJobNames();
				expect(names).toEqual([]);
			});
		});

		describe('getQueueSize', () => {
			it('should count jobs ready to run', async () => {
				// Jobs in the past (should be counted)
				await repo.saveJob({
					name: 'past-job-1',
					priority: 0,
					nextRunAt: new Date(Date.now() - 60000),
					type: 'normal',
					data: {}
				}, undefined);
				await repo.saveJob({
					name: 'past-job-2',
					priority: 0,
					nextRunAt: new Date(Date.now() - 30000),
					type: 'normal',
					data: {}
				}, undefined);
				// Job in the future (should not be counted)
				await repo.saveJob({
					name: 'future-job',
					priority: 0,
					nextRunAt: new Date(Date.now() + 60000),
					type: 'normal',
					data: {}
				}, undefined);

				const queueSize = await repo.getQueueSize();
				expect(queueSize).toBe(2);
			});

			it('should return 0 when no jobs are ready', async () => {
				await repo.saveJob({
					name: 'future-job',
					priority: 0,
					nextRunAt: new Date(Date.now() + 60000),
					type: 'normal',
					data: {}
				}, undefined);

				const queueSize = await repo.getQueueSize();
				expect(queueSize).toBe(0);
			});
		});

		describe('locking', () => {
			it('should lock a job', async () => {
				const saved = await repo.saveJob({
					name: 'lock-test',
					priority: 0,
					nextRunAt: new Date(Date.now() - 1000),
					type: 'normal',
					data: {}
				}, undefined);

				const locked = await repo.lockJob(saved, undefined);

				expect(locked).toBeDefined();
				expect(locked!.lockedAt).toBeDefined();
				expect(locked!._id).toBe(saved._id);
			});

			it('should not lock an already locked job', async () => {
				const saved = await repo.saveJob({
					name: 'double-lock-test',
					priority: 0,
					nextRunAt: new Date(Date.now() - 1000),
					type: 'normal',
					data: {}
				}, undefined);

				const locked1 = await repo.lockJob(saved, undefined);
				expect(locked1).toBeDefined();

				// Try to lock again with original (unlocked) job params
				const locked2 = await repo.lockJob(saved, undefined);
				expect(locked2).toBeUndefined();
			});

			it('should unlock a job', async () => {
				const saved = await repo.saveJob({
					name: 'unlock-test',
					priority: 0,
					nextRunAt: new Date(Date.now() - 1000),
					type: 'normal',
					data: {}
				}, undefined);

				const locked = await repo.lockJob(saved, undefined);
				expect(locked!.lockedAt).toBeDefined();

				await repo.unlockJob(locked!);

				const retrieved = await repo.getJobById(saved._id!.toString());
				// Accept both null and undefined as "not locked"
				expect(retrieved!.lockedAt == null).toBe(true);
			});

			it('should not unlock a job another worker re-locked', async () => {
				await repo.saveJob({
					name: 'unlock-relocked',
					priority: 0,
					nextRunAt: new Date(Date.now() - 1000),
					type: 'normal',
					data: {}
				}, undefined);
				const lock = (lockDeadline: Date) =>
					repo.getNextJobToRun('unlock-relocked', new Date(Date.now() + 1000), lockDeadline, new Date(), undefined);

				// worker A locks the job
				const lockedByA = await lock(new Date(Date.now() - 60000));
				await new Promise(resolve => setTimeout(resolve, 10));
				// worker B's expired-lock recovery re-locks it (B's deadline is past A's lock,
				// as with a short lockLifetime or clock skew between hosts)
				const lockedByB = await lock(new Date(Date.now() + 60000));
				expect(lockedByB).toBeDefined();

				// A releasing the lock it held must leave B's lock alone
				await repo.unlockJob(lockedByA!);

				const retrieved = await repo.getJobById(lockedByA!._id!.toString());
				expect(retrieved!.lockedAt).toEqual(lockedByB!.lockedAt);
			});

			it('should unlock a job unconditionally when no lockedAt is given', async () => {
				const saved = await repo.saveJob({
					name: 'unlock-unconditional',
					priority: 0,
					nextRunAt: new Date(Date.now() - 1000),
					type: 'normal',
					data: {}
				}, undefined);
				const locked = await repo.lockJob(saved, undefined);

				await repo.unlockJob({ ...locked!, lockedAt: undefined });

				const retrieved = await repo.getJobById(saved._id!.toString());
				expect(retrieved!.lockedAt == null).toBe(true);
			});

			it('should unlock multiple jobs', async () => {
				const job1 = await repo.saveJob({
					name: 'multi-unlock-1',
					priority: 0,
					nextRunAt: new Date(Date.now() - 1000),
					type: 'normal',
					data: {}
				}, undefined);
				const job2 = await repo.saveJob({
					name: 'multi-unlock-2',
					priority: 0,
					nextRunAt: new Date(Date.now() - 1000),
					type: 'normal',
					data: {}
				}, undefined);

				await repo.lockJob(job1, undefined);
				await repo.lockJob(job2, undefined);

				await repo.unlockJobs([job1._id!, job2._id!]);

				const retrieved1 = await repo.getJobById(job1._id!.toString());
				const retrieved2 = await repo.getJobById(job2._id!.toString());

				// Accept both null and undefined as "not locked"
				expect(retrieved1!.lockedAt == null).toBe(true);
				expect(retrieved2!.lockedAt == null).toBe(true);
			});
		});

		describe('getNextJobToRun', () => {
			it('should get the next job to run', async () => {
				await repo.saveJob({
					name: 'runner-test',
					priority: 5,
					nextRunAt: new Date(Date.now() - 60000),
					type: 'normal',
					data: { order: 'first' }
				}, undefined);

				const now = new Date();
				const nextScanAt = new Date(now.getTime() + 5000);
				const lockDeadline = new Date(now.getTime() - 600000);

				const next = await repo.getNextJobToRun('runner-test', nextScanAt, lockDeadline, now, undefined);

				expect(next).toBeDefined();
				expect(next!.name).toBe('runner-test');
				expect(next!.lockedAt).toBeDefined();
			});

			it('should respect priority ordering', async () => {
				// Use the same nextRunAt time so priority is the deciding factor
				const sameTime = new Date(Date.now() - 60000);

				await repo.saveJob({
					name: 'priority-test',
					priority: 5,
					nextRunAt: sameTime,
					type: 'normal',
					data: { priority: 'low' }
				}, undefined);
				await repo.saveJob({
					name: 'priority-test',
					priority: 10,
					nextRunAt: sameTime,
					type: 'normal',
					data: { priority: 'high' }
				}, undefined);

				const now = new Date();
				const nextScanAt = new Date(now.getTime() + 5000);
				const lockDeadline = new Date(now.getTime() - 600000);

				const next = await repo.getNextJobToRun('priority-test', nextScanAt, lockDeadline, now, undefined);

				expect(next).toBeDefined();
				expect(next!.priority).toBe(10);
				expect(next!.data).toEqual({ priority: 'high' });
			});

			it('should respect priority ordering for negative priorities', async () => {
				// Agenda's named priorities are negative (low=-10, lowest=-20).
				// With equal nextRunAt, higher priority must run first:
				// normal(0) before low(-10) before lowest(-20).
				const sameTime = new Date(Date.now() - 60000);

				await repo.saveJob({
					name: 'neg-priority-test',
					priority: -20,
					nextRunAt: sameTime,
					type: 'normal',
					data: { priority: 'lowest' }
				}, undefined);
				await repo.saveJob({
					name: 'neg-priority-test',
					priority: -10,
					nextRunAt: sameTime,
					type: 'normal',
					data: { priority: 'low' }
				}, undefined);
				await repo.saveJob({
					name: 'neg-priority-test',
					priority: 0,
					nextRunAt: sameTime,
					type: 'normal',
					data: { priority: 'normal' }
				}, undefined);

				const now = new Date();
				const nextScanAt = new Date(now.getTime() + 5000);
				const lockDeadline = new Date(now.getTime() - 600000);

				const first = await repo.getNextJobToRun('neg-priority-test', nextScanAt, lockDeadline, now, undefined);
				expect(first).toBeDefined();
				expect(first!.priority).toBe(0);
				expect(first!.data).toEqual({ priority: 'normal' });

				const second = await repo.getNextJobToRun('neg-priority-test', nextScanAt, lockDeadline, now, undefined);
				expect(second).toBeDefined();
				expect(second!.priority).toBe(-10);
				expect(second!.data).toEqual({ priority: 'low' });

				const third = await repo.getNextJobToRun('neg-priority-test', nextScanAt, lockDeadline, now, undefined);
				expect(third).toBeDefined();
				expect(third!.priority).toBe(-20);
				expect(third!.data).toEqual({ priority: 'lowest' });
			});

			it('should not return disabled jobs', async () => {
				await repo.saveJob({
					name: 'disabled-test',
					priority: 0,
					nextRunAt: new Date(Date.now() - 60000),
					type: 'normal',
					data: {},
					disabled: true
				}, undefined);

				const now = new Date();
				const nextScanAt = new Date(now.getTime() + 5000);
				const lockDeadline = new Date(now.getTime() - 600000);

				const next = await repo.getNextJobToRun('disabled-test', nextScanAt, lockDeadline, now, undefined);

				expect(next).toBeUndefined();
			});

			it('should return undefined when no jobs are ready', async () => {
				await repo.saveJob({
					name: 'future-test',
					priority: 0,
					nextRunAt: new Date(Date.now() + 60000),
					type: 'normal',
					data: {}
				}, undefined);

				const now = new Date();
				const nextScanAt = new Date(now.getTime() + 5000);
				const lockDeadline = new Date(now.getTime() - 600000);

				const next = await repo.getNextJobToRun('future-test', nextScanAt, lockDeadline, now, undefined);

				expect(next).toBeUndefined();
			});
		});

		describe('saveJobState', () => {
			it('should update job state fields', async () => {
				const saved = await repo.saveJob({
					name: 'state-test',
					priority: 0,
					nextRunAt: new Date(),
					type: 'normal',
					data: {}
				}, undefined);

				const now = new Date();
				await repo.saveJobState({
					...saved,
					lastRunAt: now,
					lastFinishedAt: now,
					progress: 50,
					failCount: 1,
					failReason: 'Test error',
					failedAt: now
				}, undefined);

				const retrieved = await repo.getJobById(saved._id!.toString());

				expect(retrieved!.lastRunAt).toBeDefined();
				expect(retrieved!.lastFinishedAt).toBeDefined();
				expect(retrieved!.progress).toBe(50);
				expect(retrieved!.failCount).toBe(1);
				expect(retrieved!.failReason).toBe('Test error');
				expect(retrieved!.failedAt).toBeDefined();
			});

			it('should clear lockedAt when job completes', async () => {
				const saved = await repo.saveJob({
					name: 'complete-test',
					priority: 0,
					nextRunAt: new Date(Date.now() - 1000),
					type: 'normal',
					data: {}
				}, undefined);

				const locked = await repo.lockJob(saved, undefined);
				expect(locked!.lockedAt).toBeDefined();

				await repo.saveJobState({
					...locked!,
					lockedAt: undefined,
					lastFinishedAt: new Date()
				}, undefined);

				const retrieved = await repo.getJobById(saved._id!.toString());
				// Accept both null and undefined as "not locked"
				expect(retrieved!.lockedAt == null).toBe(true);
			});
		});

		describe('saveJobState with expectedLockedAt (compare-and-set on the lock)', () => {
			const saveDue = (name: string) =>
				repo.saveJob(
					{ name, priority: 0, nextRunAt: new Date(Date.now() - 1000), type: 'normal', data: {} },
					undefined
				);

			const lockViaGetNextJobToRun = (name: string, lockDeadline: Date) =>
				repo.getNextJobToRun(name, new Date(Date.now() + 1000), lockDeadline, new Date(), undefined);

			it('should write while holding a lock taken with lockJob', async () => {
				const saved = await saveDue('cas-lockjob');
				const locked = await repo.lockJob(saved, undefined);
				const renewed = new Date(Date.now() + 5000);

				const result = await repo.saveJobState(
					{ ...locked!, lockedAt: renewed, progress: 10 },
					{ expectedLockedAt: locked!.lockedAt! }
				);

				expect(result).toBe(true);
				const retrieved = await repo.getJobById(saved._id!.toString());
				expect(retrieved!.lockedAt!.getTime()).toBe(renewed.getTime());
				expect(retrieved!.progress).toBe(10);
			});

			it('should write while holding a lock taken with getNextJobToRun', async () => {
				await saveDue('cas-next');
				const locked = await lockViaGetNextJobToRun('cas-next', new Date(Date.now() - 60000));
				const renewed = new Date(Date.now() + 5000);

				const result = await repo.saveJobState(
					{ ...locked!, lockedAt: renewed },
					{ expectedLockedAt: locked!.lockedAt! }
				);

				expect(result).toBe(true);
				const retrieved = await repo.getJobById(locked!._id!.toString());
				expect(retrieved!.lockedAt!.getTime()).toBe(renewed.getTime());
			});

			it('should release the lock it holds', async () => {
				const saved = await saveDue('cas-release');
				const locked = await repo.lockJob(saved, undefined);

				const result = await repo.saveJobState(
					{ ...locked!, lockedAt: undefined, lastFinishedAt: new Date() },
					{ expectedLockedAt: locked!.lockedAt! }
				);

				expect(result).toBe(true);
				const retrieved = await repo.getJobById(saved._id!.toString());
				expect(retrieved!.lockedAt == null).toBe(true);
				expect(retrieved!.lastFinishedAt).toBeDefined();
			});

			it('should write nothing once another worker re-locked the job', async () => {
				await saveDue('cas-stolen');
				// worker A locks the job
				const lockedByA = await lockViaGetNextJobToRun('cas-stolen', new Date(Date.now() - 60000));
				await new Promise(resolve => setTimeout(resolve, 10));
				// worker B's expired-lock recovery re-locks it (B's deadline is past A's lock,
				// as with a short lockLifetime or clock skew between hosts)
				const lockedByB = await lockViaGetNextJobToRun('cas-stolen', new Date(Date.now() + 60000));
				expect(lockedByB).toBeDefined();

				// A's start write, A's touch() and A's end write must all leave B's lock alone
				for (const lockedAt of [new Date(), undefined]) {
					const result = await repo.saveJobState(
						{ ...lockedByA!, lockedAt, progress: 99, lastFinishedAt: new Date() },
						{ expectedLockedAt: lockedByA!.lockedAt! }
					);
					expect(result).toBe(false);
				}

				const retrieved = await repo.getJobById(lockedByA!._id!.toString());
				expect(retrieved!.lockedAt!.getTime()).toBe(lockedByB!.lockedAt!.getTime());
				expect(retrieved!.progress ?? undefined).toBeUndefined();
				expect(retrieved!.lastFinishedAt ?? undefined).toBeUndefined();
			});

			it('should not lock a job that was unlocked', async () => {
				const saved = await saveDue('cas-unlocked');
				const locked = await repo.lockJob(saved, undefined);
				await repo.unlockJob(locked!);

				const result = await repo.saveJobState(
					{ ...locked!, lockedAt: new Date() },
					{ expectedLockedAt: locked!.lockedAt! }
				);

				expect(result).toBe(false);
				const retrieved = await repo.getJobById(saved._id!.toString());
				expect(retrieved!.lockedAt == null).toBe(true);
			});

			it('should return false instead of throwing for a removed job', async () => {
				const saved = await saveDue('cas-removed');
				const locked = await repo.lockJob(saved, undefined);
				await repo.removeJobs({ id: saved._id! });

				const result = await repo.saveJobState(
					{ ...locked!, lockedAt: new Date() },
					{ expectedLockedAt: locked!.lockedAt! }
				);

				expect(result).toBe(false);
				expect(await repo.getJobById(saved._id!.toString())).toBeNull();
			});
		});

		describe('saveJobState with expectedNextRunAt (preserve a save made during a run)', () => {
			const saveDue = (name: string) =>
				repo.saveJob(
					{ name, priority: 0, nextRunAt: new Date(Date.now() - 1000), type: 'normal', data: {} },
					undefined
				);

			it('should keep a nextRunAt set after the run started', async () => {
				const saved = await saveDue('cas-nextrun-preserve');
				const locked = await repo.lockJob(saved, undefined);
				const renewed = new Date(Date.now() + 5000);

				// The start write of a one-time job stores nextRunAt null.
				await repo.saveJobState(
					{ ...locked!, lockedAt: renewed, nextRunAt: null },
					{ expectedLockedAt: locked!.lockedAt!, expectedNextRunAt: locked!.nextRunAt }
				);

				// A save() during the run reschedules the job.
				const rescheduled = new Date(Date.now() + 60000);
				await repo.saveJob(
					{
						_id: saved._id,
						name: saved.name,
						priority: saved.priority,
						type: saved.type,
						data: saved.data,
						nextRunAt: rescheduled
					},
					undefined
				);

				// The end write must not overwrite the rescheduled nextRunAt, but the
				// other state fields still land.
				const finishedAt = new Date();
				const result = await repo.saveJobState(
					{ ...locked!, lockedAt: undefined, nextRunAt: null, lastFinishedAt: finishedAt },
					{ expectedLockedAt: renewed, expectedNextRunAt: null }
				);

				expect(result).toBe(true);
				const retrieved = await repo.getJobById(saved._id!.toString());
				expect(retrieved!.nextRunAt!.getTime()).toBe(rescheduled.getTime());
				expect(retrieved!.lockedAt == null).toBe(true);
				expect(retrieved!.lastFinishedAt!.getTime()).toBe(finishedAt.getTime());

				// A scan at the rescheduled time must find the job: the stored
				// nextRunAt and the backend's due index must agree.
				const next = await repo.getNextJobToRun(
					saved.name,
					new Date(rescheduled.getTime() + 5000),
					new Date(rescheduled.getTime() - 600000),
					new Date(rescheduled.getTime() + 1000),
					undefined
				);
				expect(next?._id?.toString()).toBe(saved._id!.toString());
			});

			it('should keep the rescheduled priority ordering on the end write', async () => {
				const saved = await saveDue('cas-nextrun-priority');
				const locked = await repo.lockJob(saved, undefined);
				const renewed = new Date(Date.now() + 5000);

				await repo.saveJobState(
					{ ...locked!, lockedAt: renewed, nextRunAt: null },
					{ expectedLockedAt: locked!.lockedAt!, expectedNextRunAt: locked!.nextRunAt }
				);

				// A save() during the run reschedules the job and raises its
				// priority; another job is due at the same time in between.
				const rescheduled = new Date(Date.now() + 60000);
				await repo.saveJob(
					{
						_id: saved._id,
						name: saved.name,
						priority: 20,
						type: saved.type,
						data: saved.data,
						nextRunAt: rescheduled
					},
					undefined
				);
				await repo.saveJob(
					{ name: saved.name, priority: 10, nextRunAt: rescheduled, type: 'normal', data: {} },
					undefined
				);

				// The end write still carries the old priority 0. Preserving the
				// rescheduled nextRunAt must not rewrite its ordering with that
				// stale priority, so the priority 20 job still comes first.
				const result = await repo.saveJobState(
					{ ...locked!, lockedAt: undefined, nextRunAt: null },
					{ expectedLockedAt: renewed, expectedNextRunAt: null }
				);
				expect(result).toBe(true);

				const next = await repo.getNextJobToRun(
					saved.name,
					new Date(rescheduled.getTime() + 5000),
					new Date(rescheduled.getTime() - 600000),
					new Date(rescheduled.getTime() + 1000),
					undefined
				);
				expect(next?._id?.toString()).toBe(saved._id!.toString());
			});

			it('should write nextRunAt while it still equals the expected value', async () => {
				const saved = await saveDue('cas-nextrun-write');
				const locked = await repo.lockJob(saved, undefined);
				const renewed = new Date(Date.now() + 5000);

				await repo.saveJobState(
					{ ...locked!, lockedAt: renewed, nextRunAt: null },
					{ expectedLockedAt: locked!.lockedAt!, expectedNextRunAt: locked!.nextRunAt }
				);

				// No save during the run: a retry scheduled by the end write lands.
				const retryAt = new Date(Date.now() + 30000);
				const result = await repo.saveJobState(
					{ ...locked!, lockedAt: undefined, nextRunAt: retryAt },
					{ expectedLockedAt: renewed, expectedNextRunAt: null }
				);

				expect(result).toBe(true);
				const retrieved = await repo.getJobById(saved._id!.toString());
				expect(retrieved!.nextRunAt!.getTime()).toBe(retryAt.getTime());
			});
		});

		describe.skipIf(config.skip?.uniqueConstraints)('saveJob with unique() under concurrency', () => {
			// Concurrent saves with the same unique values must not interleave their "find the
			// matching job" and "insert or update it" steps: that inserted duplicates.
			const CONCURRENT_SAVES = 20;

			const uniqueJob = (
				name: string,
				userId: number,
				uniqueOpts?: JobParameters['uniqueOpts']
			): JobParameters => ({
				name,
				priority: 0,
				nextRunAt: new Date(),
				type: 'normal',
				data: { userId },
				unique: { 'data.userId': userId },
				uniqueOpts
			});

			const saveConcurrently = (job: () => JobParameters) =>
				Promise.all(
					Array.from({ length: CONCURRENT_SAVES }, () => repo.saveJob(job(), undefined))
				);

			it('should keep a single job when saves with the same unique values run concurrently', async () => {
				const saved = await saveConcurrently(() => uniqueJob('unique-concurrent', 1));

				const { total } = await repo.queryJobs({ name: 'unique-concurrent' });
				expect(total).toBe(1);
				const ids = new Set(saved.map(job => job._id!.toString()));
				expect(ids.size).toBe(1);
			});

			it('should keep a single job for concurrent insertOnly saves', async () => {
				await saveConcurrently(() =>
					uniqueJob('unique-insert-only-concurrent', 1, { insertOnly: true })
				);

				const { total } = await repo.queryJobs({ name: 'unique-insert-only-concurrent' });
				expect(total).toBe(1);
			});

			it('should keep a single job for concurrent trailing debounce saves', async () => {
				const before = Date.now();
				await saveConcurrently(() =>
					uniqueJob('unique-debounce-concurrent', 1, {
						debounce: { delay: 60_000, maxWait: 120_000 }
					})
				);

				const { jobs, total } = await repo.queryJobs({ name: 'unique-debounce-concurrent' });
				expect(total).toBe(1);
				// Every save after the first saw the existing job and kept the debounce window
				// it started, so the job runs within maxWait of the first save.
				expect(jobs[0].nextRunAt!.getTime()).toBeGreaterThanOrEqual(before + 60_000 - 1000);
				expect(jobs[0].nextRunAt!.getTime()).toBeLessThanOrEqual(Date.now() + 120_000);
			});

			it('should keep a single job for concurrent leading debounce saves', async () => {
				await saveConcurrently(() =>
					uniqueJob('unique-leading-concurrent', 1, {
						debounce: { delay: 60_000, strategy: 'leading' }
					})
				);

				const { total } = await repo.queryJobs({ name: 'unique-leading-concurrent' });
				expect(total).toBe(1);
			});

			it('should create one job per unique value when different values are saved concurrently', async () => {
				await Promise.all(
					Array.from({ length: CONCURRENT_SAVES }, (_, i) =>
						repo.saveJob(uniqueJob('unique-per-value', i % 5), undefined)
					)
				);

				const { jobs, total } = await repo.queryJobs({ name: 'unique-per-value' });
				expect(total).toBe(5);
				const userIds = jobs.map(job => (job.data as { userId: number }).userId).sort();
				expect(userIds).toEqual([0, 1, 2, 3, 4]);
			});
		});

		describe('getJobsOverview', () => {
			it('should return overview of all job types', async () => {
				await repo.saveJob({
					name: 'overview-job',
					priority: 0,
					nextRunAt: new Date(Date.now() + 60000), // scheduled
					type: 'normal',
					data: {}
				}, undefined);
				await repo.saveJob({
					name: 'overview-job',
					priority: 0,
					nextRunAt: null, // completed (no next run)
					type: 'normal',
					data: {},
					lastFinishedAt: new Date()
				}, undefined);
				await repo.saveJob({
					name: 'other-job',
					priority: 0,
					nextRunAt: new Date(Date.now() + 60000),
					type: 'normal',
					data: {}
				}, undefined);

				const overview = await repo.getJobsOverview();

				expect(overview.length).toBeGreaterThanOrEqual(2);

				const overviewJob = overview.find(o => o.name === 'overview-job');
				expect(overviewJob).toBeDefined();
				expect(overviewJob!.total).toBe(2);
			});

			it('should not double-count disabled (paused) jobs', async () => {
				await repo.saveJob({
					name: 'paused-overview-job',
					priority: 0,
					nextRunAt: new Date(Date.now() + 60000), // future run, but disabled
					type: 'normal',
					data: {},
					disabled: true
				}, undefined);

				const overview = await repo.getJobsOverview();
				const job = overview.find(o => o.name === 'paused-overview-job');
				expect(job).toBeDefined();

				// A disabled job must be counted only as paused, never also as scheduled.
				expect(job!.paused).toBe(1);
				expect(job!.scheduled).toBe(0);

				// Per-state buckets must sum to exactly total (no double-counting).
				const sum =
					job!.running +
					job!.scheduled +
					job!.queued +
					job!.completed +
					job!.failed +
					job!.repeating +
					job!.paused;
				expect(sum).toBe(job!.total);
			});
		});
	});
}
