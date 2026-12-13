import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { startAndWaitForEvent } from '../src/test-utils.js';

it('removes the completion listener and timer when startup fails', async () => {
	vi.useFakeTimers();
	try {
		const agenda = Object.assign(new EventEmitter(), {
			start: async () => {
				throw new Error('connection failed');
			}
		});
		await expect(startAndWaitForEvent(agenda, 'complete:work')).rejects.toThrow(
			'connection failed'
		);
		expect(agenda.eventNames()).toEqual([]);
		expect(vi.getTimerCount()).toBe(0);
	} finally {
		vi.useRealTimers();
	}
});
