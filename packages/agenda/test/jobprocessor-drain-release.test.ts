import { afterEach, describe, it, expect, vi } from 'vitest';
import { Agenda } from '../src/index.js';
import type { AgendaBackend } from '../src/index.js';
import type { JobRepository, RemoveJobsOptions } from '../src/types/JobRepository.js';
import type { JobParameters } from '../src/types/JobParameters.js';

const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/**
 * Minimal in-memory repository with the backends' locking semantics. getNextJobToRun
 * can be paused (`hold()`), to simulate a lock query that is still in flight at the
 * database when agenda.stop() runs, as happens with Postgres under CI load.
 */
class InMemoryRepository implements JobRepository {
	private store = new Map<string, JobParameters>();

	private nextId = 1;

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

	async saveJobState(job: JobParameters) {
		if (!job._id) {
			return;
		}
		const existing = this.store.get(job._id.toString());
		if (!existing) {
			return;
		}
		existing.lockedAt = job.lockedAt;
		existing.lastRunAt = job.lastRunAt;
		existing.lastFinishedAt = job.lastFinishedAt;
		existing.nextRunAt = job.nextRunAt;
		existing.progress = job.progress;
		existing.failCount = job.failCount;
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
		if (existing && existing.nextRunAt != null) {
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

	private gate?: Promise<void>;

	private releaseGate?: () => void;

	/** resolves once a getNextJobToRun call is waiting at the gate */
	queryWaiting?: Promise<void>;

	private signalWaiting?: () => void;

	hold(): void {
		this.gate = new Promise(resolve => {
			this.releaseGate = resolve;
		});
		this.queryWaiting = new Promise(resolve => {
			this.signalWaiting = resolve;
		});
	}

	release(): void {
		this.gate = undefined;
		this.releaseGate?.();
	}

	async getNextJobToRun(name: string, nextScanAt: Date, lockDeadline: Date, now?: Date) {
		if (this.gate) {
			this.signalWaiting?.();
			await this.gate;
		}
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

	// test helper
	lockedCount(name: string): number {
		return [...this.store.values()].filter(j => j.name === name && j.lockedAt != null).length;
	}
}

class InMemoryBackend implements AgendaBackend {
	readonly name = 'InMemory';

	readonly repository = new InMemoryRepository();

	readonly ownsConnection = false;

	async connect(): Promise<void> {}

	async disconnect(): Promise<void> {}
}


describe('drain() releases locks of jobs that never started', () => {
	const waitFor = async (cond: () => boolean) => {
		const deadline = Date.now() + 5000;
		while (Date.now() < deadline && !cond()) {
			await delay(10);
		}
	};

	it('unlocks a prefetched job when no job is running (drain, then stop)', async () => {
		const backend = new InMemoryBackend();
		const repo = backend.repository;
		const agenda = new Agenda({ backend, processEvery: 5000 });
		agenda.on('error', () => {});
		let started = 0;
		agenda.define('future', async () => {
			started++;
		});

		// due in 4s: the first scan locks it (prefetch) long before it would start
		await repo.saveJob({
			name: 'future',
			type: 'normal',
			priority: 0,
			nextRunAt: new Date(Date.now() + 4000),
			data: {}
		} as JobParameters);
		await agenda.start();
		await waitFor(() => repo.lockedCount('future') === 1);
		expect(repo.lockedCount('future')).toBe(1);
		expect(started).toBe(0);

		const result = await agenda.drain();
		expect(result.running).toBe(0);
		await agenda.stop();

		expect(repo.lockedCount('future')).toBe(0);
		expect(started).toBe(0);
	}, 20000);

	it('keeps the lock of a running job but releases the queued one', async () => {
		const backend = new InMemoryBackend();
		const repo = backend.repository;
		const agenda = new Agenda({ backend, processEvery: 50 });
		agenda.on('error', () => {});
		let releaseRunning: () => void = () => {};
		agenda.define(
			'busy',
			() =>
				new Promise<void>(resolve => {
					releaseRunning = resolve;
				}),
			{ concurrency: 1 }
		);

		await agenda.start();
		await Promise.all([agenda.now('busy'), agenda.now('busy')]);
		await waitFor(() => repo.lockedCount('busy') === 2);
		expect(repo.lockedCount('busy')).toBe(2);

		// the running job never finishes, so drain times out
		const result = await agenda.drain(100);
		expect(result.timedOut).toBe(true);

		expect(repo.lockedCount('busy')).toBe(1);
		releaseRunning();
	}, 20000);

	it('releases a queued job while draining and does not start it when the running job finishes', async () => {
		const backend = new InMemoryBackend();
		const repo = backend.repository;
		const agenda = new Agenda({ backend, processEvery: 50 });
		agenda.on('error', () => {});
		let started = 0;
		let releaseRunning: () => void = () => {};
		agenda.define(
			'busy',
			() => {
				started++;
				return new Promise<void>(resolve => {
					releaseRunning = resolve;
				});
			},
			{ concurrency: 1 }
		);

		await agenda.start();
		await Promise.all([agenda.now('busy'), agenda.now('busy')]);
		await waitFor(() => repo.lockedCount('busy') === 2 && started === 1);
		expect(started).toBe(1);

		const draining = agenda.drain();
		// the queued job is released while the running one is still busy
		await waitFor(() => repo.lockedCount('busy') === 1);
		expect(repo.lockedCount('busy')).toBe(1);

		releaseRunning();
		const result = await draining;

		expect(result).toEqual({ completed: 1, running: 0, timedOut: false, aborted: false });
		expect(started).toBe(1);
		expect(repo.lockedCount('busy')).toBe(0);
	}, 20000);

	it.each([Infinity, 2 ** 31])('waits for the running job when the timeout is %s', async timeout => {
		const agenda = new Agenda({ backend: new InMemoryBackend(), processEvery: 50 });
		agenda.on('error', () => {});
		let started = false;
		agenda.define('busy', async () => {
			started = true;
			await delay(300);
		});

		await agenda.start();
		await agenda.now('busy');
		await waitFor(() => started);

		expect(await agenda.drain(timeout)).toEqual({
			completed: 1,
			running: 0,
			timedOut: false,
			aborted: false
		});
	}, 20000);

	describe('with a timeout longer than one setTimeout can wait', () => {
		const maxDelay = 2 ** 31 - 1;

		const drainBusyJob = async (timeout: number) => {
			const agenda = new Agenda({ backend: new InMemoryBackend(), processEvery: 50 });
			agenda.on('error', () => {});
			let started = false;
			let finishJob = () => {};
			agenda.define('busy', async () => {
				started = true;
				await new Promise<void>(resolve => {
					finishJob = resolve;
				});
			});

			await agenda.start();
			await agenda.now('busy');
			await waitFor(() => started);

			vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
			const onSettled = vi.fn();
			const result = agenda.drain(timeout);
			result.then(onSettled);
			// Let drain() release its locks and start waiting for the job
			await new Promise<void>(resolve => setImmediate(resolve));
			return { result, onSettled, finishJob: () => finishJob() };
		};

		afterEach(() => {
			vi.useRealTimers();
		});

		it.each([Infinity, maxDelay + 1000])(
			'still waits after the first timer when the timeout is %s',
			async timeout => {
				const { result, onSettled, finishJob } = await drainBusyJob(timeout);

				await vi.advanceTimersByTimeAsync(maxDelay + 500);
				expect(onSettled).not.toHaveBeenCalled();

				finishJob();
				expect(await result).toEqual({
					completed: 1,
					running: 0,
					timedOut: false,
					aborted: false
				});
			}
		);

		it('times out once the whole timeout has passed', async () => {
			const { result, onSettled, finishJob } = await drainBusyJob(maxDelay + 1000);

			await vi.advanceTimersByTimeAsync(maxDelay + 999);
			expect(onSettled).not.toHaveBeenCalled();

			await vi.advanceTimersByTimeAsync(1);
			expect(await result).toEqual({
				completed: 0,
				running: 1,
				timedOut: true,
				aborted: false
			});
			finishJob();
		});
	});
});
