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

interface RepeatAtClock {
	hour: number;
	minute: number;
	second: number;
}

const repeatAtDayPartClocks: Record<string, RepeatAtClock> = {
	morning: { hour: 8, minute: 0, second: 0 },
	noon: { hour: 12, minute: 0, second: 0 },
	afternoon: { hour: 14, minute: 0, second: 0 },
	evening: { hour: 17, minute: 0, second: 0 },
	night: { hour: 19, minute: 0, second: 0 },
	midnight: { hour: 0, minute: 0, second: 0 }
};

/**
 * Parse the clock-time part of a repeatAt string ("3:30pm", "15:30",
 * "at 5", "noon", ...), following date.js's conversions. Returns null
 * for anything else, including out-of-range times date.js would roll
 * over into the next day.
 */
function parseRepeatAtClock(text: string): RepeatAtClock | null {
	const dayPart = /^(?:at\s+)?(morning|noon|afternoon|evening|night|midnight)$/.exec(text);
	if (dayPart) {
		return repeatAtDayPartClocks[dayPart[1]];
	}

	const meridiem = /^(?:at\s+)?(\d{1,2})(?:[:.](\d{1,2}))?(?:[:.](\d{1,2}))?\s*([ap]m)$/.exec(text);
	const hourMinute = meridiem ?? /^(?:at\s+)?(\d{1,2})[:.](\d{1,2})(?:[:.](\d{1,2}))?$/.exec(text);
	const match = hourMinute ?? /^at\s+(\d{1,2})$/.exec(text);
	if (!match) {
		return null;
	}

	let hour = Number(match[1]);
	const minute = Number(match[2] ?? 0);
	const second = Number(match[3] ?? 0);
	if (meridiem?.[4] === 'pm' && hour < 12) {
		hour += 12;
	} else if (meridiem?.[4] === 'am' && hour === 12) {
		hour = 0;
	}
	if (hour > 23 || minute > 59 || second > 59) {
		return null;
	}
	return { hour, minute, second };
}

function repeatAtWeekday(name: string): number {
	// JavaScript day-of-week numbering: Sunday is 0.
	if (name.startsWith('sun')) return 0;
	if (name.startsWith('mon')) return 1;
	if (name.startsWith('tue')) return 2;
	if (name.startsWith('wed')) return 3;
	if (name.startsWith('thu')) return 4;
	if (name.startsWith('fri')) return 5;
	return 6;
}

/**
 * Resolve a repeatAt string on repeatTimezone's calendar, keeping the
 * requested clock time separate until it is placed in that timezone.
 *
 * date.js only parses in the server's local timezone, so feeding it a
 * local date carrying repeatTimezone's fields lets the server's DST
 * rules leak in: a clock time inside the server's spring-forward gap
 * is shifted by the gap, and its epoch-based day additions can land
 * on the wrong calendar date across a server transition. The common
 * repeatAt forms (a clock time, optionally with tomorrow, yesterday
 * or a weekday) are therefore resolved here with calendar arithmetic
 * in the job's timezone; anything else returns null and falls back
 * to date.js.
 */
function resolveRepeatAtInZone(repeatAt: string, nowInZone: DateTime): DateTime | null {
	const text = repeatAt.trim().toLowerCase();
	const dayMatch =
		/\b(?:(next|last)\s+)?(tomorrow|yesterday|sun(?:day)?|mon(?:day)?|tues(?:day)?|wed(?:nesday)?|thur(?:sday|s)?|fri(?:day)?|sat(?:urday)?)s?\b/.exec(
			text
		);

	let dayOffset = 0;
	let roll: 'plain' | 'weekday' | 'none' = 'plain';
	let clockText = text;
	if (dayMatch) {
		const [, qualifier, day] = dayMatch;
		clockText =
			`${text.slice(0, dayMatch.index)} ${text.slice(dayMatch.index + dayMatch[0].length)}`
				.trim()
				.replace(/\s+/g, ' ');
		if (day === 'tomorrow' || day === 'yesterday') {
			if (qualifier) {
				return null;
			}
			dayOffset = day === 'tomorrow' ? 1 : -1;
			roll = 'none';
		} else {
			// Luxon weekdays run Monday 1 to Sunday 7; % 7 maps Sunday to 0.
			const diff = (repeatAtWeekday(day) - (nowInZone.weekday % 7) + 7) % 7;
			if (qualifier === 'last') {
				dayOffset = diff - 7;
				roll = 'none';
			} else {
				dayOffset = diff;
				roll = 'weekday';
			}
		}
	}

	const clock =
		clockText === '' && dayMatch
			? { hour: nowInZone.hour, minute: nowInZone.minute, second: nowInZone.second }
			: parseRepeatAtClock(clockText);
	if (!clock) {
		return null;
	}

	// Compare wall-clock fields on the job's calendar, not instants:
	// a requested time that does not exist in the job's timezone is
	// shifted when resolved below, and that shift must not change
	// whether the time has already passed today.
	const targetDate = nowInZone.plus({ days: dayOffset });
	const wallCandidate = Date.UTC(
		targetDate.year,
		targetDate.month - 1,
		targetDate.day,
		clock.hour,
		clock.minute,
		clock.second,
		nowInZone.millisecond
	);
	const wallNow = Date.UTC(
		nowInZone.year,
		nowInZone.month - 1,
		nowInZone.day,
		nowInZone.hour,
		nowInZone.minute,
		nowInZone.second,
		nowInZone.millisecond
	);
	let extraDays = 0;
	if (roll === 'plain' && wallNow - wallCandidate > 60_000) {
		// date.js rolls a plain time-of-day to tomorrow once it is
		// more than a minute in the past.
		extraDays = 1;
	} else if (roll === 'weekday' && wallCandidate < wallNow) {
		extraDays = 7;
	}

	const dateFields = targetDate.plus({ days: extraDays });
	return DateTime.fromObject(
		{
			year: dateFields.year,
			month: dateFields.month,
			day: dateFields.day,
			hour: clock.hour,
			minute: clock.minute,
			second: clock.second,
			millisecond: nowInZone.millisecond
		},
		{ zone: nowInZone.zone }
	);
}

/**
 * Undo a server spring-forward shift in a date.js parse: if the
 * repeatAt string names a single clock time and the parsed local
 * time differs from it only because that clock time does not exist
 * on the server that day, the requested clock time on the intended
 * calendar date is the one meant in repeatTimezone.
 */
function correctServerGapShift(repeatAt: string, parsed: Date, timezone: string): DateTime | null {
	if (/\d{4}-\d{2}-\d{2}/.test(repeatAt)) {
		return null;
	}
	const clockMatches = [
		...repeatAt
			.toLowerCase()
			.matchAll(
				/\b(?:at\s+)?(?:\d{1,2}(?:[:.]\d{1,2})?(?:[:.]\d{1,2})?\s*[ap]m|\d{1,2}[:.]\d{1,2}(?:[:.]\d{1,2})?)\b|\bat\s+\d{1,2}\b|\b(?:morning|noon|afternoon|evening|night|midnight)\b/g
			)
	];
	if (clockMatches.length !== 1) {
		return null;
	}
	const clock = parseRepeatAtClock(clockMatches[0][0].trim());
	if (
		!clock ||
		(clock.hour === parsed.getHours() &&
			clock.minute === parsed.getMinutes() &&
			clock.second === parsed.getSeconds())
	) {
		return null;
	}

	for (const dayOffset of [0, -1]) {
		const intended = new Date(
			parsed.getFullYear(),
			parsed.getMonth(),
			parsed.getDate() + dayOffset,
			clock.hour,
			clock.minute,
			clock.second,
			parsed.getMilliseconds()
		);
		// A nonexistent local time is normalized forward by the gap;
		// landing exactly on the parsed instant proves the intended
		// fields were this clock time on this calendar date.
		if (intended.getTime() === parsed.getTime()) {
			const intendedDate = new Date(
				Date.UTC(parsed.getFullYear(), parsed.getMonth(), parsed.getDate() + dayOffset)
			);
			return DateTime.fromObject(
				{
					year: intendedDate.getUTCFullYear(),
					month: intendedDate.getUTCMonth() + 1,
					day: intendedDate.getUTCDate(),
					hour: clock.hour,
					minute: clock.minute,
					second: clock.second,
					millisecond: parsed.getMilliseconds()
				},
				{ zone: timezone }
			);
		}
	}
	return null;
}

/**
 * Internal method to compute next run time from the repeat string
 */
export function computeFromRepeatAt(attrs: JobParameters<unknown>): Date | null {
	const lastRun = attrs.lastRunAt || new Date();
	const repeatAt = attrs.repeatAt;
	if (!repeatAt) {
		throw new Error('repeatAt is required');
	}

	// If you do not specify offset date for below test it will fail for ms
	const offset = Date.now();

	// date.js returns its anchor unchanged for a string it cannot
	// parse, which is how an invalid format is detected. That check
	// parses in the server's local timezone, so it is only applied to
	// forms that go through date.js: a form resolved on
	// repeatTimezone's calendar is valid even when its clock time
	// happens to equal the server's current time.
	const assertValidFormat = () => {
		if (offset === date(repeatAt, new Date(offset)).valueOf()) {
			log('[%s:%s] failed to calculate repeatAt due to invalid format', attrs.name, attrs._id);
			throw new Error('failed to calculate repeatAt time due to invalid format');
		}
	};

	let nextRunAt: Date;
	if (attrs.repeatTimezone) {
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

		let candidate = resolveRepeatAtInZone(repeatAt, nowInZone);
		if (!candidate) {
			assertValidFormat();
			// Forms resolveRepeatAtInZone does not cover still go
			// through date.js, which only parses in the server's local
			// timezone, so parse against a local date carrying
			// repeatTimezone's calendar fields and place the calendar
			// date and wall-clock time it resolves to in
			// repeatTimezone, undoing any shift from a spring-forward
			// gap on the server.
			const zoneNow = new Date(
				nowInZone.year,
				nowInZone.month - 1,
				nowInZone.day,
				nowInZone.hour,
				nowInZone.minute,
				nowInZone.second,
				nowInZone.millisecond
			);
			const parsed = date(repeatAt, zoneNow);

			candidate =
				correctServerGapShift(repeatAt, parsed, attrs.repeatTimezone) ??
				DateTime.fromObject(
					{
						year: parsed.getFullYear(),
						month: parsed.getMonth() + 1,
						day: parsed.getDate(),
						hour: parsed.getHours(),
						minute: parsed.getMinutes(),
						second: parsed.getSeconds(),
						millisecond: parsed.getMilliseconds()
					},
					{ zone: attrs.repeatTimezone }
				);
		}
		if (candidate.toMillis() === lastRun.valueOf()) {
			candidate = candidate.plus({ days: 1 });
		}
		nextRunAt = candidate.toJSDate();
	} else {
		assertValidFormat();
		if (date(repeatAt).valueOf() === lastRun.valueOf()) {
			nextRunAt = date('tomorrow at ' + repeatAt);
		} else {
			nextRunAt = date(repeatAt);
		}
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
