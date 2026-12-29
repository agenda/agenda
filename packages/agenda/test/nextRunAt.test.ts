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
	const originalTZ = process.env.TZ;

	afterEach(() => {
		vi.useRealTimers();
		if (originalTZ === undefined) {
			delete process.env.TZ;
		} else {
			process.env.TZ = originalTZ;
		}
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
	it('rolls across a DST transition in repeatTimezone', () => {
		vi.useFakeTimers();
		// 2026-03-07T20:00:00Z is 15:00 EST in America/New_York; clocks
		// spring forward overnight, so 09:00 tomorrow is EDT (UTC-4).
		vi.setSystemTime(new Date('2026-03-07T20:00:00.000Z'));

		const result = computeFromRepeatAt(
			baseAttrs({ repeatAt: '9:00am', repeatTimezone: 'America/New_York' })
		);
		expect(result?.toISOString()).toBe('2026-03-08T13:00:00.000Z');
	});

	it('resolves a nonexistent spring-forward time in repeatTimezone', () => {
		vi.useFakeTimers();
		// 2026-03-08T05:30:00Z is 00:30 EST; 02:30 does not exist that
		// day in America/New_York, so it resolves to 03:30 EDT.
		vi.setSystemTime(new Date('2026-03-08T05:30:00.000Z'));

		const result = computeFromRepeatAt(
			baseAttrs({ repeatAt: '2:30am', repeatTimezone: 'America/New_York' })
		);
		expect(result?.toISOString()).toBe('2026-03-08T07:30:00.000Z');
	});

	it('uses the calendar date in repeatTimezone ahead of UTC', () => {
		vi.useFakeTimers();
		// 2026-01-01T00:00:00Z is already 13:00 on Jan 1 in Auckland
		// (UTC+13), so 09:00 there is tomorrow, i.e. 20:00 UTC today.
		vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));

		const result = computeFromRepeatAt(
			baseAttrs({ repeatAt: '9:00am', repeatTimezone: 'Pacific/Auckland' })
		);
		expect(result?.toISOString()).toBe('2026-01-01T20:00:00.000Z');
	});

	it('honors an explicit tomorrow in repeatTimezone', () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));

		const result = computeFromRepeatAt(
			baseAttrs({ repeatAt: 'tomorrow at 3:30pm', repeatTimezone: 'Asia/Tokyo' })
		);
		expect(result?.toISOString()).toBe('2026-01-02T06:30:00.000Z');
	});

	it('resolves a weekday in repeatTimezone, not the server calendar', () => {
		vi.useFakeTimers();
		// 2025-12-31T20:00:00Z is already Thursday Jan 1 in Tokyo, so the
		// next Monday there is Jan 5, i.e. 06:30 UTC that day.
		vi.setSystemTime(new Date('2025-12-31T20:00:00.000Z'));

		const result = computeFromRepeatAt(
			baseAttrs({ repeatAt: 'monday at 3:30pm', repeatTimezone: 'Asia/Tokyo' })
		);
		expect(result?.toISOString()).toBe('2026-01-05T06:30:00.000Z');
	});

	it('ignores a spring-forward gap on the server, not in repeatTimezone', () => {
		// The server is in America/New_York, where 02:30 does not exist on
		// 2027-03-14, but the job runs in Asia/Tokyo, where it does. The
		// requested clock time must not be shifted by the server's gap.
		process.env.TZ = 'America/New_York';
		vi.useFakeTimers();
		// 2027-03-13T15:15:00Z is 00:15 on Mar 14 in Tokyo.
		vi.setSystemTime(new Date('2027-03-13T15:15:00.000Z'));

		const result = computeFromRepeatAt(
			baseAttrs({ repeatAt: '2:30am', repeatTimezone: 'Asia/Tokyo' })
		);
		// 02:30 in Tokyo is 17:30 UTC on Mar 13.
		expect(result?.toISOString()).toBe('2027-03-13T17:30:00.000Z');
	});

	it('ignores a spring-forward gap on a London server for a Tokyo job', () => {
		// Europe/London skips 01:00-02:00 on 2027-03-28; Asia/Tokyo does not.
		process.env.TZ = 'Europe/London';
		vi.useFakeTimers();
		// 2027-03-27T15:15:00Z is 00:15 on Mar 28 in Tokyo.
		vi.setSystemTime(new Date('2027-03-27T15:15:00.000Z'));

		const result = computeFromRepeatAt(
			baseAttrs({ repeatAt: '1:30am', repeatTimezone: 'Asia/Tokyo' })
		);
		// 01:30 in Tokyo is 16:30 UTC on Mar 27.
		expect(result?.toISOString()).toBe('2027-03-27T16:30:00.000Z');
	});

	it('keeps tomorrow and weekday dates on the repeatTimezone calendar across a server gap', () => {
		process.env.TZ = 'America/New_York';
		vi.useFakeTimers();
		// 2027-03-13T14:30:00Z is 23:30 on Saturday Mar 13 in Tokyo, so
		// tomorrow / Sunday there is Mar 14, even though Mar 14 is the
		// server's 23-hour spring-forward day.
		vi.setSystemTime(new Date('2027-03-13T14:30:00.000Z'));

		for (const repeatAt of ['tomorrow at 2:30am', 'sunday at 2:30am']) {
			const result = computeFromRepeatAt(baseAttrs({ repeatAt, repeatTimezone: 'Asia/Tokyo' }));
			expect(result?.toISOString()).toBe('2027-03-13T17:30:00.000Z');
		}
	});
});
