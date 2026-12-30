import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import { Agenda, toJobId } from '../src/index.js';
import type { AgendaBackend, JobRepository, JobParameters } from '../src/index.js';

class RecordingRepo implements JobRepository {
	async connect() {}
	async queryJobs() {
		return { jobs: [], total: 0 };
	}
	async getJobsOverview() {
		return [];
	}
	async getDistinctJobNames() {
		return [];
	}
	async getJobById() {
		return null;
	}
	async getQueueSize() {
		return 0;
	}
	async removeJobs() {
		return 0;
	}
	async saveJob<DATA = unknown>(job: JobParameters<DATA>): Promise<JobParameters<DATA>> {
		return { ...job, _id: job._id || toJobId('mock-id') };
	}
	async saveJobState() {}
	async lockJob() {
		return undefined;
	}
	async unlockJob() {}
	async unlockJobs() {}
	async getNextJobToRun() {
		return undefined;
	}
	async disableJobs() {
		return 0;
	}
	async enableJobs() {
		return 0;
	}
	async purgeAllJobs() {
		return 0;
	}
}

class RecordingBackend implements AgendaBackend {
	readonly name = 'RecordingBackend';
	readonly repository = new RecordingRepo();
	async connect() {}
	async disconnect() {}
}

// On Windows a process that kills itself can end with an exit code instead of a signal
describe.skipIf(process.platform === 'win32')('forked job whose child process is killed', () => {
	async function runKilledJob(name: string) {
		const agenda = new Agenda({
			backend: new RecordingBackend(),
			forkHelper: { path: fileURLToPath(new URL('./fixtures/killed-worker.js', import.meta.url)) }
		});
		await agenda.ready;
		agenda.define(name, async () => {});

		const events: string[] = [];
		agenda.on('success', () => events.push('success'));
		agenda.on('fail', () => events.push('fail'));

		const job = agenda.create(name).forkMode(true);
		job.attrs._id = toJobId('forked-id');
		await job.run();
		return { events, job };
	}

	it('fails the job instead of reporting success', async () => {
		const { events, job } = await runKilledJob('silent');

		expect(events).toEqual(['fail']);
		expect(job.attrs.failCount).toBe(1);
		expect(job.attrs.failReason).toBe('child process was killed by signal: SIGKILL');
	});

	it('does not take an earlier message from the child as the fail reason', async () => {
		const { job } = await runKilledJob('sends-message');

		expect(job.attrs.failReason).toBe('child process was killed by signal: SIGKILL');
	});
});
