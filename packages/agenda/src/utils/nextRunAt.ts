import { DateTime } from 'luxon';
import date from 'date.js';
import debug from 'debug';
import { CronExpressionParser } from 'cron-parser';
import humanInterval from 'human-interval';
import { isValidDate } from './isValidDate.js';
import { applyAllDateConstraints } from './dateConstraints.js';
import type { JobParameters } from '../types/JobParameters.js';

const log = debug('agenda:nextRunAt');

const dateForTimezone = (timezoneDate: Date, timezone?: string): DateTime =>
	DateTime.fromJSDate(timezoneDate, { zone: timezone });

export function isValidHumanInterval(value: unknown): value is string {
	const transformedValue = humanInterval(value as string);
	return typeof transformedValue === 'number' && Number.isNaN(transformedValue) === false;
}

/**
 * Internal method that computes the interval
 */
export const computeFromInterval = (attrs: JobParameters<unknown>): Date | null => {
	log('[%s:%s] computing next run via interval [%s]', attrs.name, attrs._id, attrs.repeatInterval);

	const lastRun = dateForTimezone(attrs.lastRunAt || new Date(), attrs.repeatTimezone);

	const cronOptions = {
		currentDate: lastRun.toJSDate(),
		tz: attrs.repeatTimezone
	};

	let nextRunAt: Date | null = null;

	let error;

	// A numeric repeatInterval (or a string that is purely numeric) is treated as
	// milliseconds. The public API allows `agenda.every(5000, 'job')`, and some
	// backends persist the interval as a string (e.g. "5000"), which is neither a
	// valid cron expression nor a human interval and would otherwise throw.
	const numericInterval =
		typeof attrs.repeatInterval === 'number'
			? attrs.repeatInterval
			: typeof attrs.repeatInterval === 'string' &&
				  attrs.repeatInterval.trim() !== '' &&
				  Number.isFinite(Number(attrs.repeatInterval))
				? Number(attrs.repeatInterval)
				: undefined;

	if (numericInterval !== undefined) {
		nextRunAt = attrs.lastRunAt
			? new Date(lastRun.valueOf() + numericInterval)
			: new Date(lastRun.valueOf());
	} else if (typeof attrs.repeatInterval === 'string') {
		try {
			let cronTime = CronExpressionParser.parse(attrs.repeatInterval, cronOptions);
			let nextDate = cronTime.next().toDate();
			if (nextDate.valueOf() <= lastRun.valueOf()) {
				// cron-parser returned the same (or earlier) instant as lastRun, so nudge past it.
				// Comparing against the stored nextRunAt instead would skip a valid occurrence.
				cronOptions.currentDate = new Date(lastRun.valueOf() + 1000);
				cronTime = CronExpressionParser.parse(attrs.repeatInterval, cronOptions);
				nextDate = cronTime.next().toDate();
			}

			nextRunAt = nextDate;
		} catch (err) {
			error = err;
		}
	}

	if (isValidHumanInterval(attrs.repeatInterval)) {
		if (!attrs.lastRunAt) {
			nextRunAt = new Date(lastRun.valueOf());
		} else {
			const intervalValue = humanInterval(attrs.repeatInterval) as number;
			nextRunAt = new Date(lastRun.valueOf() + intervalValue);
		}
	}

	if (!isValidDate(nextRunAt)) {
		log(
			'[%s:%s] failed to calculate nextRunAt due to invalid repeat interval',
			attrs.name,
			attrs._id
		);
		throw new Error(
			`failed to calculate nextRunAt due to invalid repeat interval (${attrs.repeatInterval}): ${
				error || 'no readable human interval'
			}`
		);
	}

	// Apply date constraints (startDate, endDate, skipDays)
	if (attrs.startDate || attrs.endDate || attrs.skipDays) {
		nextRunAt = applyAllDateConstraints(nextRunAt, {
			startDate: attrs.startDate,
			endDate: attrs.endDate,
			skipDays: attrs.skipDays,
			timezone: attrs.repeatTimezone
		});

		if (nextRunAt === null) {
			log('[%s:%s] nextRunAt is null after applying date constraints', attrs.name, attrs._id);
		}
	}

	return nextRunAt;
};

/**
 * Internal method to compute next run time from the repeat string
 */
export function computeFromRepeatAt(attrs: JobParameters<unknown>): Date | null {
	const lastRun = attrs.lastRunAt || new Date();
	const repeatAt = attrs.repeatAt;
	if (!repeatAt) {
		throw new Error('repeatAt is required');
	}

	const nextDate = date(repeatAt).valueOf();

	// If you do not specify offset date for below test it will fail for ms
	const offset = Date.now();

	if (offset === date(repeatAt, new Date(offset)).valueOf()) {
		log('[%s:%s] failed to calculate repeatAt due to invalid format', attrs.name, attrs._id);
		throw new Error('failed to calculate repeatAt time due to invalid format');
	}

	let nextRunAt: Date;
	if (attrs.repeatTimezone) {
		// date.js only parses in the server's local timezone, so extract the
		// wall-clock time (and any explicit day offset, e.g. "tomorrow at ...")
		// it resolves to, then place that wall-clock time in repeatTimezone.
		// Parsing against local midnight keeps date.js from rolling a plain
		// time-of-day to tomorrow just because it already passed locally.
		const localMidnight = new Date(offset);
		localMidnight.setHours(0, 0, 0, 0);
		const parsed = date(repeatAt, localMidnight);
		const dayOffset = Math.round(
			(Date.UTC(parsed.getFullYear(), parsed.getMonth(), parsed.getDate()) -
				Date.UTC(
					localMidnight.getFullYear(),
					localMidnight.getMonth(),
					localMidnight.getDate()
				)) /
				86400000
		);

		const nowInZone = DateTime.fromMillis(offset, { zone: attrs.repeatTimezone });
		if (!nowInZone.isValid) {
			log(
				'[%s:%s] failed to calculate repeatAt due to invalid timezone [%s]',
				attrs.name,
				attrs._id,
				attrs.repeatTimezone
			);
			throw new Error(
				`failed to calculate repeatAt time due to invalid timezone (${attrs.repeatTimezone})`
			);
		}

		let candidate = nowInZone
			.startOf('day')
			.plus({ days: dayOffset })
			.set({
				hour: parsed.getHours(),
				minute: parsed.getMinutes(),
				second: parsed.getSeconds(),
				millisecond: parsed.getMilliseconds()
			});
		// Mirror date.js: a time-of-day that already passed today (in the
		// configured timezone) rolls to tomorrow.
		if (dayOffset === 0 && candidate.toMillis() < offset) {
			candidate = candidate.plus({ days: 1 });
		}
		if (candidate.toMillis() === lastRun.valueOf()) {
			candidate = candidate.plus({ days: 1 });
		}
		nextRunAt = candidate.toJSDate();
	} else if (nextDate === lastRun.valueOf()) {
		nextRunAt = date('tomorrow at ' + repeatAt);
	} else {
		nextRunAt = date(repeatAt);
	}

	// Apply date constraints (startDate, endDate, skipDays)
	if (attrs.startDate || attrs.endDate || attrs.skipDays) {
		const constrainedDate = applyAllDateConstraints(nextRunAt, {
			startDate: attrs.startDate,
			endDate: attrs.endDate,
			skipDays: attrs.skipDays,
			timezone: attrs.repeatTimezone
		});

		if (constrainedDate === null) {
			log('[%s:%s] nextRunAt is null after applying date constraints', attrs.name, attrs._id);
			return null;
		}

		nextRunAt = constrainedDate;
	}

	return nextRunAt;
}
