import { describe, it, expect } from 'vitest';
import { Agenda } from '../src/index.js';
import type { AgendaBackend, JobRepository } from '../src/index.js';
import { JobsController, Every, registerJobs } from '../src/decorators/index.js';

class FailingBackend implements AgendaBackend {
	readonly name = 'FailingBackend';
	readonly repository = {} as JobRepository;
	constructor(private error: Error) {}
	async connect() {
		throw this.error;
	}
	async disconnect() {}
}

describe('backend connect() failure', () => {
	it('rejects ready and start(), emits error and calls the callback with the error', async () => {
		const connectError = new Error('connect failed');
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on('unhandledRejection', onUnhandled);

		try {
			let callbackError: Error | undefined;
			const agenda = new Agenda({ backend: new FailingBackend(connectError) }, error => {
				callbackError = error;
			});
			const emitted: unknown[] = [];
			agenda.on('error', error => emitted.push(error));

			await expect(agenda.ready).rejects.toBe(connectError);
			await expect(agenda.start()).rejects.toBe(connectError);
			// let the callback and any unhandled rejection surface
			await new Promise(resolve => setTimeout(resolve, 10));

			expect(callbackError).toBe(connectError);
			expect(emitted).toEqual([connectError]);
			expect(unhandled).toEqual([]);
		} finally {
			process.off('unhandledRejection', onUnhandled);
		}
	});

	it('does not leave an unhandled rejection when nothing waits for ready', async () => {
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on('unhandledRejection', onUnhandled);

		try {
			new Agenda({ backend: new FailingBackend(new Error('connect failed')) });
			await new Promise(resolve => setTimeout(resolve, 10));

			expect(unhandled).toEqual([]);
		} finally {
			process.off('unhandledRejection', onUnhandled);
		}
	});

	it('emits the error once when @Every jobs are registered', async () => {
		@JobsController()
		class MyJobs {
			@Every('1 hour', { name: 'recurringTask' })
			async recurringTask() {}
		}

		const connectError = new Error('connect failed');
		const agenda = new Agenda({ backend: new FailingBackend(connectError) });
		const emitted: unknown[] = [];
		agenda.on('error', error => emitted.push(error));
		registerJobs(agenda, [new MyJobs()]);

		await expect(agenda.ready).rejects.toBe(connectError);
		await new Promise(resolve => setTimeout(resolve, 10));

		expect(emitted).toEqual([connectError]);
	});
});
