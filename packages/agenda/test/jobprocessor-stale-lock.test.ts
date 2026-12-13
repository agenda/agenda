import { fork, type ChildProcess } from 'child_process';
import { EventEmitter } from 'events';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { Agenda, Job, JobLockLostError } from '../src/index.js';
import type { AgendaBackend } from '../src/index.js';
import type {
	JobRepository,
	RemoveJobsOptions,
	SaveJobStateOptions
} from '../src/types/JobRepository.js';
import { toJobId, type JobParameters } from '../src/types/JobParameters.js';

vi.mock('child_process', () => ({ fork: vi.fn() }));

const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/**
 * Minimal in-memory repository that mirrors the locking semantics the backends
 * implement: getNextJobToRun returns a job that is either free and due, or whose
 * lock has expired (regardless of nextRunAt). This is enough to exercise the
 * processor's lock handling without a database.
 */
class InMemoryRepository implements JobRepository {
	private store = new Map<string, JobParameters>();

	private nextId = 1;

	/** false: behave like a backend that predates SaveJobStateOptions.expectedLockedAt */
	conditionalSave = true;

	/** optional latency for saveJobState, to let concurrent writes land out of order */
	saveJobStateDelay?: () => number;

	async connect(): Promise<void> {}

	async queryJobs(options?: { id?: unknown; name?: string }) {
		let jobs = [...this.store.values()];
		if (options?.id) {
			jobs = jobs.filter(j => j._id?.toString() === options.id?.toString());
		}
		if (options?.name) {
			jobs = jobs.filter(j => j.name === options.name);
		}
		return { jobs: jobs.map(j => ({ ...j })), total: jobs.length } as never;
	}

	async getJobsOverview() {
		return [];
	}

	async getDistinctJobNames() {
		return [...new Set([...this.store.values()].map(j => j.name))];
	}

	async getJobById(id: string) {
		const job = this.store.get(id);
		return job ? { ...job } : null;
	}

	async getQueueSize() {
		const now = new Date();
		return [...this.store.values()].filter(j => j.nextRunAt && j.nextRunAt <= now).length;
	}

	async removeJobs(options: RemoveJobsOptions) {
		let removed = 0;
		for (const [key, job] of [...this.store.entries()]) {
			const matchesId = options.id !== undefined && job._id?.toString() === options.id.toString();
			const matchesName = options.name !== undefined && job.name === options.name;
			if (matchesId || matchesName) {
				this.store.delete(key);
				removed += 1;
			}
		}
		return removed;
	}

	async saveJob<DATA = unknown>(job: JobParameters<DATA>): Promise<JobParameters<DATA>> {
		const copy = { ...job } as JobParameters<DATA>;
		if (!copy._id) {
			copy._id = String(this.nextId++) as never;
		}
		this.store.set(copy._id.toString(), copy as never);
		return { ...copy };
	}

	async saveJobState(job: JobParameters, options?: SaveJobStateOptions) {
		if (this.saveJobStateDelay) {
			await delay(this.saveJobStateDelay());
		}
		const conditional = this.conditionalSave && options?.expectedLockedAt !== undefined;
		if (!job._id) {
			return conditional ? false : undefined;
		}
		const existing = this.store.get(job._id.toString());
		if (!existing) {
			return conditional ? false : undefined;
		}
		if (conditional && existing.lockedAt?.getTime() !== options!.expectedLockedAt!.getTime()) {
			return false;
		}
		existing.lockedAt = job.lockedAt;
		existing.lastRunAt = job.lastRunAt;
		existing.lastFinishedAt = job.lastFinishedAt;
		existing.nextRunAt = job.nextRunAt;
		existing.progress = job.progress;
		existing.failCount = job.failCount;
		return conditional ? true : undefined;
	}

	async lockJob(job: JobParameters) {
		if (!job._id) {
			return undefined;
		}
		const existing = this.store.get(job._id.toString());
		if (!existing || existing.lockedAt != null || existing.disabled) {
			return undefined;
		}
		existing.lockedAt = new Date();
		return { ...existing };
	}

	async unlockJob(job: JobParameters) {
		if (!job._id) {
			return;
		}
		const existing = this.store.get(job._id.toString());
		if (
			existing?.nextRunAt &&
			(!job.lockedAt || existing.lockedAt?.getTime() === job.lockedAt.getTime())
		) {
			existing.lockedAt = undefined;
		}
	}

	async unlockJobs(ids: unknown[]) {
		for (const id of ids) {
			const existing = this.store.get(String(id));
			if (existing) {
				existing.lockedAt = undefined;
			}
		}
	}

	async getNextJobToRun(name: string, nextScanAt: Date, lockDeadline: Date, now?: Date) {
		const lockedAt = now ?? new Date();
		const candidates = [...this.store.values()].filter(j => {
			if (j.name !== name || j.disabled) {
				return false;
			}
			const freeAndDue = j.lockedAt == null && j.nextRunAt != null && j.nextRunAt <= nextScanAt;
			const lockExpired = j.lockedAt != null && j.lockedAt <= lockDeadline;
			return freeAndDue || lockExpired;
		});
		if (!candidates.length) {
			return undefined;
		}
		candidates.sort((a, b) => {
			const an = a.nextRunAt ? a.nextRunAt.getTime() : Infinity;
			const bn = b.nextRunAt ? b.nextRunAt.getTime() : Infinity;
			return an !== bn ? an - bn : (b.priority || 0) - (a.priority || 0);
		});
		const chosen = this.store.get(candidates[0]._id!.toString())!;
		chosen.lockedAt = lockedAt;
		return { ...chosen };
	}

	async disableJobs() {
		return 0;
	}

	async enableJobs() {
		return 0;
	}

	async purgeAllJobs() {
		const size = this.store.size;
		this.store.clear();
		return size;
	}

	// test helpers
	seed(job: JobParameters): void {
		this.store.set(job._id!.toString(), job);
	}

	stored(id: string): JobParameters | undefined {
		return this.store.get(id);
	}
}

class InMemoryBackend implements AgendaBackend {
	readonly name = 'InMemory';

	readonly repository = new InMemoryRepository();

	readonly ownsConnection = false;

	async connect(): Promise<void> {}

	async disconnect(): Promise<void> {}
}

describe('JobProcessor stale lock on a future-dated job', () => {
	it('runs a job that was locked while its nextRunAt is still in the future', async () => {
		const backend = new InMemoryBackend();
		const repo = backend.repository;
		const agenda = new Agenda({ backend, processEvery: 100, maxConcurrency: 10, defaultConcurrency: 10 });
		agenda.on('error', () => {});

		let ranAt = 0;
		agenda.define(
			'recurring',
			async () => {
				ranAt = Date.now();
			},
			{ lockLifetime: 10000 }
		);
		await agenda.start();

		// A recurring job left locked by a crashed worker: nextRunAt is in the
		// future, but lockedAt is old enough to be considered expired.
		const start = Date.now();
		const dueIn = 800;
		repo.seed({
			_id: '900',
			name: 'recurring',
			priority: 0,
			type: 'normal',
			nextRunAt: new Date(start + dueIn),
			lockedAt: new Date(start - 100000)
		} as never);

		await delay(3000);
		await agenda.stop();

		expect(ranAt).toBeGreaterThan(0);
		expect(ranAt - (start + dueIn)).toBeLessThan(1000);
	}, 20000);
});

describe('JobProcessor lock ownership', () => {
	const setup = () => {
		const backend = new InMemoryBackend();
		const agenda = new Agenda({ backend, processEvery: 100, maxConcurrency: 10, defaultConcurrency: 10 });
		const errors: Error[] = [];
		const fails: string[] = [];
		agenda.on('error', error => errors.push(error));
		agenda.on('fail', (error: Error) => fails.push(error.message));
		return { agenda, repo: backend.repository, errors, fails };
	};

	const seedDue = (repo: InMemoryRepository, id: string, name: string) =>
		repo.seed({
			_id: id,
			name,
			priority: 0,
			type: 'normal',
			nextRunAt: new Date(Date.now() - 1000)
		} as never);

	for (const conditionalSave of [true, false]) {
		it(`does not run a job twice when it waited in the local queue for most of its lockLifetime (${
			conditionalSave ? 'conditional save' : 'backend without conditional save'
		})`, async () => {
			const { agenda, repo } = setup();
			repo.conditionalSave = conditionalSave;

			const starts: string[] = [];
			agenda.define(
				'slow',
				async job => {
					starts.push(job.attrs._id!.toString());
					await delay(800);
				},
				{ lockLifetime: 1000, concurrency: 1 }
			);

			// Both jobs are locked at once; the second waits ~800 ms in the local queue. Without a
			// lock refresh at start, its lock expires ~200 ms into its run, and the expired-lock
			// recovery locks and runs it a second time.
			seedDue(repo, '1', 'slow');
			seedDue(repo, '2', 'slow');
			await agenda.start();
			await delay(3000);
			await agenda.stop();

			expect(starts.sort()).toEqual(['1', '2']);
			expect(repo.stored('2')!.lockedAt).toBeUndefined();
		}, 20000);
	}

	it('skips the run when another worker re-locked the job before it started', async () => {
		const { agenda, repo, errors, fails } = setup();

		let runs = 0;
		agenda.define('task', async () => {
			runs += 1;
		});

		// Worker B's expired-lock recovery lands between our isExpired() check and the start
		// write: the stored lock changes, so the conditional start write must fail.
		const takenOverLock = new Date(Date.now() + 60000);
		const realSave = repo.saveJobState.bind(repo);
		let tookOver = false;
		repo.saveJobState = async (job, options) => {
			if (!tookOver && options?.expectedLockedAt) {
				tookOver = true;
				repo.stored(job._id!.toString())!.lockedAt = takenOverLock;
			}
			return realSave(job, options);
		};

		seedDue(repo, '7', 'task');
		await agenda.start();
		await delay(500);
		await agenda.stop();

		expect(runs).toBe(0);
		expect(repo.stored('7')!.lockedAt!.getTime()).toBe(takenOverLock.getTime());
		expect(repo.stored('7')!.lastRunAt).toBeUndefined();
		// skipping is not a failure of the job
		expect(errors).toEqual([]);
		expect(fails).toEqual([]);
	}, 20000);

	it('leaves the lock of a worker that took the job over during the run alone', async () => {
		const { agenda, repo } = setup();

		const takenOverLock = new Date(Date.now() + 60000);
		let touchError: unknown;
		agenda.define('task', async job => {
			// another worker re-locks the job while it runs here
			repo.stored(job.attrs._id!.toString())!.lockedAt = takenOverLock;
			try {
				await job.touch(50);
			} catch (error) {
				touchError = error;
			}
		});

		seedDue(repo, '8', 'task');
		await agenda.start();
		await delay(500);
		await agenda.stop();

		// touch() must not take the lock back ...
		expect(touchError).toBeInstanceOf(JobLockLostError);
		// ... and the end of the run must not release (or overwrite) the other worker's lock
		const stored = repo.stored('8')!;
		expect(stored.lockedAt!.getTime()).toBe(takenOverLock.getTime());
		expect(stored.progress).toBeUndefined();
		expect(stored.lastFinishedAt).toBeUndefined();
	}, 20000);

	it('does not report a lost lock for touch() calls that are not awaited', async () => {
		const { agenda, repo, errors } = setup();
		// each write is faster than the one before, so unserialized writes land out of order
		let writes = 0;
		repo.saveJobStateDelay = () => Math.max(0, 70 - 10 * writes++);

		const touchErrors: unknown[] = [];
		agenda.define('task', async job => {
			const touches = [10, 20, 30, 40, 50].map(progress =>
				job.touch(progress).catch(error => touchErrors.push(error))
			);
			await Promise.all(touches);
		});

		seedDue(repo, '9', 'task');
		await agenda.start();
		await delay(1000);
		await agenda.stop();

		expect(touchErrors).toEqual([]);
		expect(errors).toEqual([]);
		const stored = repo.stored('9')!;
		expect(stored.progress).toBe(50);
		expect(stored.lastFinishedAt).toBeInstanceOf(Date);
		// the end of the run released the lock
		expect(stored.lockedAt).toBeUndefined();
	}, 20000);

	it('keeps its lock when a touch() write fails', async () => {
		const { agenda, repo, errors } = setup();

		// the first touch() write fails before it reaches the database (e.g. a network error)
		const realSave = repo.saveJobState.bind(repo);
		let failed = false;
		repo.saveJobState = async (job, options) => {
			if (!failed && job.progress === 10) {
				failed = true;
				throw new Error('network error');
			}
			return realSave(job, options);
		};

		const touchErrors: unknown[] = [];
		let progressAfterFailedTouch: number | null | undefined = -1;
		agenda.define('task', async job => {
			for (const progress of [10, 20]) {
				try {
					await job.touch(progress);
				} catch (error) {
					touchErrors.push(error);
					progressAfterFailedTouch = job.attrs.progress;
				}
			}
		});

		seedDue(repo, '10', 'task');
		await agenda.start();
		await delay(500);
		await agenda.stop();

		// only the failed write reports an error: progress is rolled back, and the next touch() and end write still hold the lock
		expect(touchErrors).toHaveLength(1);
		expect((touchErrors[0] as Error).message).toBe('network error');
		expect(progressAfterFailedTouch).toBeUndefined();
		expect(errors).toEqual([]);
		const stored = repo.stored('10')!;
		expect(stored.progress).toBe(20);
		expect(stored.lastFinishedAt).toBeInstanceOf(Date);
		expect(stored.lockedAt).toBeUndefined();
	}, 20000);

	it('does not lock the job again when touch() is called after the run ended', async () => {
		const { agenda, repo } = setup();

		let finishedJob: Job | undefined;
		agenda.define('task', async job => {
			finishedJob = job;
		});

		seedDue(repo, '11', 'task');
		await agenda.start();
		await delay(500);

		expect(finishedJob).toBeDefined();
		expect(repo.stored('11')!.lockedAt).toBeUndefined();
		await expect(finishedJob!.touch()).rejects.toBeInstanceOf(JobLockLostError);
		expect(repo.stored('11')!.lockedAt).toBeUndefined();

		await agenda.stop();
	}, 20000);
});

describe('JobProcessor queued job whose lock expired before it started', () => {
	it('drops the local lock too, so it does not count against lockLimit forever', async () => {
		const backend = new InMemoryBackend();
		const repo = backend.repository;
		// maxConcurrency 1: while `long` runs, `short` has to wait in the local queue
		const agenda = new Agenda({ backend, processEvery: 100, maxConcurrency: 1 });
		agenda.on('error', () => {});

		agenda.define(
			'long',
			async job => {
				for (let i = 0; i < 6; i++) {
					await delay(250);
					await job.touch();
				}
			},
			{ lockLifetime: 1000, lockLimit: 1 }
		);
		let shortRuns = 0;
		agenda.define(
			'short',
			async () => {
				shortRuns += 1;
			},
			{ lockLifetime: 1000, lockLimit: 1 }
		);

		repo.seed({
			_id: '1',
			name: 'long',
			priority: 0,
			type: 'normal',
			nextRunAt: new Date(Date.now() - 2000)
		} as never);
		repo.seed({
			_id: '2',
			name: 'short',
			priority: 0,
			type: 'normal',
			nextRunAt: new Date(Date.now() - 1000)
		} as never);

		await agenda.start();
		await delay(4000);
		const stats = await agenda.getRunningStats();
		await agenda.stop();

		expect(shortRuns).toBe(1);
		expect(stats.jobStatus?.short?.locked).toBe(0);
		expect(stats.lockedJobs).toBe(0);
	}, 20000);
});

describe('JobProcessor failing to release a future-dated job', () => {
	it('emits an error event when unlockJob rejects instead of leaving an unhandled rejection', async () => {
		class FailingUnlockRepository extends InMemoryRepository {
			async unlockJob(): Promise<void> {
				throw new Error('db hiccup in unlockJob');
			}
		}
		class FailingUnlockBackend extends InMemoryBackend {
			readonly repository = new FailingUnlockRepository();
		}

		const backend = new FailingUnlockBackend();
		const agenda = new Agenda({ backend, processEvery: 100 });
		const errors: Error[] = [];
		agenda.on('error', err => errors.push(err));

		agenda.define('recurring', async () => {}, { lockLifetime: 10000 });
		await agenda.start();

		// Stale lock with a nextRunAt further out than processEvery: the processor
		// picks it up and hands the lock back, which is the call that fails here.
		backend.repository.seed({
			_id: '901',
			name: 'recurring',
			priority: 0,
			type: 'normal',
			nextRunAt: new Date(Date.now() + 800),
			lockedAt: new Date(Date.now() - 100000)
		} as never);

		await delay(1000);
		await agenda.stop();

		expect(errors.map(e => e.message)).toContain('db hiccup in unlockJob');
	}, 20000);
});

describe('Job cancellation signal', () => {
	const setup = (options: { maxConcurrency?: number } = {}) => {
		const backend = new InMemoryBackend();
		const agenda = new Agenda({
			backend,
			processEvery: 100,
			maxConcurrency: options.maxConcurrency ?? 10,
			defaultConcurrency: 10
		});
		const errors: Error[] = [];
		agenda.on('error', error => errors.push(error));
		return { agenda, repo: backend.repository, errors };
	};

	const seedDue = (repo: InMemoryRepository, id: string, name: string) =>
		repo.seed({
			_id: id,
			name,
			priority: 0,
			type: 'normal',
			nextRunAt: new Date(Date.now() - 1000)
		} as never);

	/** resolves true when the signal aborts, false after `ms` */
	const abortedOrTimeout = (signal: AbortSignal, ms: number) =>
		new Promise<boolean>(resolve => {
			if (signal.aborted) {
				resolve(true);
				return;
			}
			const timer = setTimeout(() => resolve(false), ms);
			signal.addEventListener(
				'abort',
				() => {
					clearTimeout(timer);
					resolve(true);
				},
				{ once: true }
			);
		});

	it('aborts job.signal when the lock expires, and a handler that honours it stops', async () => {
		const { agenda, repo, errors } = setup();

		let abortedBeforeStart: boolean | undefined;
		let sawAbort: boolean | undefined;
		let reason: unknown;
		let touchError: unknown;
		let startedAt = 0;
		let returnedAt = 0;
		agenda.define(
			'stuck',
			async job => {
				// the expired lock lets the job be locked and run again: look at the first run only
				if (startedAt) return;
				startedAt = Date.now();
				abortedBeforeStart = job.signal.aborted;
				// never touches: the watchdog cancels it once lockLifetime is exceeded
				sawAbort = await abortedOrTimeout(job.signal, 10000);
				reason = job.signal.reason;
				touchError = await job.touch().catch(error => error);
				returnedAt = Date.now();
				job.signal.throwIfAborted();
			},
			{ lockLifetime: 500, concurrency: 1 }
		);

		seedDue(repo, '1', 'stuck');
		await agenda.start();
		await delay(2500);
		await agenda.stop();

		expect(abortedBeforeStart).toBe(false);
		expect(sawAbort).toBe(true);
		expect(returnedAt - startedAt).toBeLessThan(2000);
		// the abort reason is the error the watchdog emitted
		expect(reason).toBeInstanceOf(Error);
		expect(errors).toContain(reason);
		expect((reason as Error).message).toMatch(/canceled, execution took more than 500ms/);
		// touch() keeps throwing once the job is canceled
		expect(touchError).toBeInstanceOf(Error);
		expect((touchError as Error).message).toMatch(/got canceled already/);
	}, 20000);

	it('keeps counting a canceled job as running until its handler returns', async () => {
		const { agenda, repo, errors } = setup({ maxConcurrency: 1 });

		let active = 0;
		let maxActive = 0;
		let stuckRuns = 0;
		let stuckReturnedAt = 0;
		let otherStartedAt = 0;
		agenda.define(
			'stuck',
			async job => {
				active += 1;
				maxActive = Math.max(maxActive, active);
				stuckRuns += 1;
				if (stuckRuns === 1) {
					// ignores the signal for a while after it aborted
					await abortedOrTimeout(job.signal, 10000);
					await delay(1000);
					stuckReturnedAt = Date.now();
				}
				active -= 1;
			},
			{ lockLifetime: 500 }
		);
		agenda.define('other', async () => {
			active += 1;
			maxActive = Math.max(maxActive, active);
			otherStartedAt = Date.now();
			await delay(50);
			active -= 1;
		});

		seedDue(repo, '1', 'stuck');
		await agenda.start();
		await delay(200);
		seedDue(repo, '2', 'other');
		await delay(4000);
		await agenda.stop();

		expect(errors.length).toBeGreaterThan(0);
		expect(stuckReturnedAt).toBeGreaterThan(0);
		expect(otherStartedAt).toBeGreaterThanOrEqual(stuckReturnedAt);
		// maxConcurrency 1 holds even though the first run was canceled
		expect(maxActive).toBe(1);
	}, 20000);

	it('does not abort job.signal for a job that finishes normally', async () => {
		const { agenda, repo, errors } = setup();

		let signal: AbortSignal | undefined;
		// callback-style handlers get job.signal too
		agenda.define('cb', (job, done) => {
			signal = job.signal;
			setTimeout(() => done(), 50);
		});

		seedDue(repo, '1', 'cb');
		await agenda.start();
		await delay(800);
		await agenda.stop();

		expect(signal).toBeDefined();
		expect(signal!.aborted).toBe(false);
		expect(errors).toEqual([]);
		expect(repo.stored('1')!.lastFinishedAt).toBeInstanceOf(Date);
	}, 20000);

	it('aborts job.signal of running jobs on stop()', async () => {
		const { agenda, repo } = setup();

		let sawAbort: boolean | undefined;
		let reason: unknown;
		let started = false;
		agenda.define(
			'long',
			async job => {
				started = true;
				sawAbort = await abortedOrTimeout(job.signal, 5000);
				reason = job.signal.reason;
			},
			{ lockLifetime: 10000 }
		);

		seedDue(repo, '1', 'long');
		await agenda.start();
		await delay(500);
		expect(started).toBe(true);
		await agenda.stop();
		await delay(100);

		expect(sawAbort).toBe(true);
		expect((reason as Error).message).toBe('agenda was stopped');
	}, 20000);

	it('lets running jobs finish on drain(), and aborts them when drain() times out', async () => {
		const { agenda, repo } = setup();

		const aborted: Record<string, boolean> = {};
		agenda.define(
			'job',
			async job => {
				const id = job.attrs._id!.toString();
				aborted[id] = await abortedOrTimeout(job.signal, id === '1' ? 300 : 5000);
			},
			{ lockLifetime: 10000 }
		);

		seedDue(repo, '1', 'job');
		seedDue(repo, '2', 'job');
		await agenda.start();
		await delay(200);
		const result = await agenda.drain({ timeout: 1000 });
		await delay(100);

		expect(result.timedOut).toBe(true);
		expect(result.completed).toBe(1);
		// finished within the drain timeout without being canceled
		expect(aborted['1']).toBe(false);
		// still running when the timeout hit: canceled
		expect(aborted['2']).toBe(true);
	}, 20000);
});

describe('JobProcessor lock checks', () => {
	let agenda: Agenda;
	let repo: InMemoryRepository;
	let errors: Error[];
	let ran: string[];

	function seed(id: string, fork = false, offset = 0) {
		repo.seed({
			_id: toJobId(id),
			name: 'work',
			type: 'normal',
			priority: 0,
			data: {},
			fork,
			nextRunAt: new Date(Date.now() + offset)
		});
	}

	beforeEach(() => {
		vi.useFakeTimers();
		vi.mocked(fork).mockReset();
		const backend = new InMemoryBackend();
		repo = backend.repository;
		agenda = new Agenda({
			backend,
			processEvery: 1000,
			maxConcurrency: 1,
			lockLimit: 2,
			forkHelper: { path: 'worker.js' }
		});
		errors = [];
		ran = [];
		agenda.on('error', error => errors.push(error));
		agenda.define(
			'work',
			async job => {
				ran.push(job.attrs._id!.toString());
			},
			{ lockLifetime: 1000 }
		);
	});

	afterEach(async () => {
		await agenda.stop();
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	it('drops a fork job removed while waiting for its scheduled time', async () => {
		seed('1', true, 250);
		await agenda.start();
		await vi.advanceTimersByTimeAsync(1);
		expect(repo.stored('1')?.lockedAt).toBeInstanceOf(Date);
		await repo.removeJobs({ id: '1' });
		await vi.advanceTimersByTimeAsync(250);
		expect(fork).not.toHaveBeenCalled();
		expect(errors).toEqual([]);
		expect((await agenda.getRunningStats()).lockedJobs).toBe(0);
	});

	it('releases a failed lock check and starts the next job before the next poll', async () => {
		seed('1', false, -100);
		seed('2');
		const failure = new Error('transient db failure');
		vi.spyOn(Job.prototype, 'isExpired').mockRejectedValueOnce(failure);
		await agenda.start();
		await vi.advanceTimersByTimeAsync(10);
		expect(errors).toEqual([failure]);
		expect(ran).toEqual(['2']);
		expect(repo.stored('1')?.lockedAt).toBeUndefined();
		expect((await agenda.getRunningStats()).jobStatus?.work.locked).toBe(0);
	});

	it('reports the original check error once if unlocking also fails', async () => {
		seed('1');
		const failure = new Error('check failed');
		vi.spyOn(Job.prototype, 'isExpired').mockRejectedValueOnce(failure);
		const unlock = vi.spyOn(repo, 'unlockJob').mockRejectedValueOnce(new Error('offline'));
		await agenda.start();
		await vi.advanceTimersByTimeAsync(10);
		expect(unlock).toHaveBeenCalledOnce();
		expect(errors).toEqual([failure]);
		expect((await agenda.getRunningStats()).lockedJobs).toBe(0);
	});

	it('preserves a replacement lock when the pre-start check fails', async () => {
		seed('1');
		const replacement = new Date(Date.now() + 1);
		vi.spyOn(Job.prototype, 'isExpired').mockImplementationOnce(async () => {
			repo.stored('1')!.lockedAt = replacement;
			throw new Error('check failed');
		});
		await agenda.start();
		await vi.advanceTimersByTimeAsync(10);
		expect(repo.stored('1')?.lockedAt).toBe(replacement);
		expect((await agenda.getRunningStats()).lockedJobs).toBe(0);
	});

	it('finishes draining when a fork job loses its lock during startup', async () => {
		seed('1', true);
		repo.saveJobStateDelay = () => 50;
		await agenda.start();
		await vi.advanceTimersByTimeAsync(1);
		expect((await agenda.getRunningStats()).runningJobs).toBe(1);
		const drain = agenda.drain(200);
		await repo.removeJobs({ id: '1' });
		await vi.advanceTimersByTimeAsync(250);
		expect(await drain).toEqual({ completed: 0, running: 0, timedOut: false, aborted: false });
		expect(fork).not.toHaveBeenCalled();
		expect(errors).toEqual([]);
	});

	it.each(['stale', 'rejected'])(
		'ignores a %s status read after the child exits',
		async outcome => {
			seed('1', true);
			const child = new EventEmitter();
			vi.mocked(fork).mockReturnValueOnce(child as ChildProcess);
			const query = repo.queryJobs.bind(repo);
			const read = vi.spyOn(repo, 'queryJobs').mockImplementationOnce(async options => {
				const snapshot = await query(options);
				await delay(100);
				if (outcome === 'rejected') {
					throw new Error('late read');
				}
				return snapshot;
			});
			await agenda.start();
			await vi.advanceTimersByTimeAsync(510);
			expect(read).toHaveBeenCalledOnce();
			repo.saveJobStateDelay = () => 200;
			child.emit('close', 0);
			await vi.advanceTimersByTimeAsync(250);
			expect(errors).toEqual([]);
			expect(repo.stored('1')?.lockedAt).toBeUndefined();
			expect(repo.stored('1')?.lastFinishedAt).toBeInstanceOf(Date);
		}
	);

	it.each([true, false])(
		'keeps the slot and signal intact during the final write (fork=%s)',
		async forked => {
			seed('1', forked);
			const child = new EventEmitter();
			vi.mocked(fork).mockReturnValueOnce(child as ChildProcess);
			let signal: AbortSignal | undefined;
			agenda.on('success', job => {
				signal = job.signal;
				repo.saveJobStateDelay = () => 700;
			});
			await agenda.start();
			await vi.advanceTimersByTimeAsync(1);
			if (forked) {
				child.emit('close', 0);
			}
			await vi.advanceTimersByTimeAsync(550);
			expect(signal?.aborted).toBe(false);
			expect(errors).toEqual([]);
			expect((await agenda.getRunningStats()).runningJobs).toBe(1);
			await vi.advanceTimersByTimeAsync(200);
			expect((await agenda.getRunningStats()).runningJobs).toBe(0);
			expect(repo.stored('1')?.lastFinishedAt).toBeInstanceOf(Date);
			expect(repo.stored('1')?.lockedAt).toBeUndefined();
		}
	);
});
