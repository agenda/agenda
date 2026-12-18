/**
 * Unit tests for computeFromInterval (pure logic, no backend).
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { computeFromInterval, computeFromRepeatAt } from '../src/utils/nextRunAt.js';
import type { JobParameters } from '../src/index.js';

function baseAttrs(overrides: Partial<JobParameters<unknown>>): JobParameters<unknown> {
	return {
		name: 'test',
		priority: 0,
		type: 'normal',
		nextRunAt: null,
		data: {},
		...overrides
	} as JobParameters<unknown>;
}

describe('computeFromInterval - numeric millisecond repeatInterval', () => {
	it('treats a numeric repeatInterval as milliseconds', () => {
		const lastRunAt = new Date('2026-01-01T00:00:00.000Z');
		const result = computeFromInterval(
			baseAttrs({ repeatInterval: 5000, lastRunAt, nextRunAt: lastRunAt })
		);
		expect(result?.getTime()).toBe(lastRunAt.getTime() + 5000);
	});

	it('treats a purely-numeric string repeatInterval as milliseconds', () => {
		const lastRunAt = new Date('2026-01-01T00:00:00.000Z');
		const result = computeFromInterval(
			baseAttrs({ repeatInterval: '5000', lastRunAt, nextRunAt: lastRunAt })
		);
		expect(result?.getTime()).toBe(lastRunAt.getTime() + 5000);
	});

	it('uses lastRunAt as-is for the first numeric run when lastRunAt is absent', () => {
		const result = computeFromInterval(baseAttrs({ repeatInterval: 5000 }));
		expect(result).toBeInstanceOf(Date);
	});

	it('still parses cron expressions', () => {
		const lastRunAt = new Date('2026-01-01T00:00:00.000Z');
		const result = computeFromInterval(
			baseAttrs({ repeatInterval: '0 * * * *', lastRunAt, nextRunAt: lastRunAt })
		);
		expect(result).toBeInstanceOf(Date);
		expect(result!.getTime()).toBeGreaterThan(lastRunAt.getTime());
	});

	it('still parses human intervals', () => {
		const lastRunAt = new Date('2026-01-01T00:00:00.000Z');
		const result = computeFromInterval(
			baseAttrs({ repeatInterval: '5 minutes', lastRunAt, nextRunAt: lastRunAt })
		);
		expect(result?.getTime()).toBe(lastRunAt.getTime() + 5 * 60 * 1000);
	});
});

describe('computeFromRepeatAt - repeatTimezone', () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it('interprets repeatAt as wall-clock time in repeatTimezone, not server time', () => {
		// 2026-01-01T00:00:00Z is 09:00 in Asia/Tokyo (UTC+9, no DST).
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));

		const result = computeFromRepeatAt(
			baseAttrs({ repeatAt: '3:30pm', repeatTimezone: 'Asia/Tokyo' })
		);
		// 15:30 in Tokyo is 06:30 UTC on the same day.
		expect(result?.toISOString()).toBe('2026-01-01T06:30:00.000Z');
	});

	it('rolls to tomorrow in repeatTimezone when the time already passed there', () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));

		// 08:00 in Tokyo already passed (it is 09:00 there), so the next
		// run is 08:00 Tokyo time tomorrow, i.e. 23:00 UTC today.
		const result = computeFromRepeatAt(
			baseAttrs({ repeatAt: '8:00am', repeatTimezone: 'Asia/Tokyo' })
		);
		expect(result?.toISOString()).toBe('2026-01-01T23:00:00.000Z');
	});

	it('schedules tomorrow when lastRunAt is exactly the repeatAt time in repeatTimezone', () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));

		const result = computeFromRepeatAt(
			baseAttrs({
				repeatAt: '3:30pm',
				repeatTimezone: 'Asia/Tokyo',
				lastRunAt: new Date('2026-01-01T06:30:00.000Z')
			})
		);
		expect(result?.toISOString()).toBe('2026-01-02T06:30:00.000Z');
	});

	it('throws for an invalid repeatTimezone', () => {
		expect(() =>
			computeFromRepeatAt(baseAttrs({ repeatAt: '3:30pm', repeatTimezone: 'Not/AZone' }))
		).toThrow(/invalid timezone/);
	});

	it('still parses repeatAt in server-local time without repeatTimezone', () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));

		const result = computeFromRepeatAt(baseAttrs({ repeatAt: '3:30pm' }));
		expect(result).toBeInstanceOf(Date);
		expect(result!.getHours()).toBe(15);
		expect(result!.getMinutes()).toBe(30);
	});
});
