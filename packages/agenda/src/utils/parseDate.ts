import date from 'date.js';

/**
 * Parse a human-readable date with date.js, correcting calendar-day phrases
 * ("tomorrow", "yesterday") around DST transitions.
 *
 * date.js implements those phrases by adding or subtracting a fixed 24 hours.
 * On the evening before spring-forward, "tomorrow at noon" therefore lands a
 * day late (the intervening day has only 23 hours), and early on fall-back
 * day it lands later the same day (that day has 25 hours). Calendar phrases
 * should resolve to the adjacent calendar date, keeping the wall-clock time
 * the phrase specifies (or the current wall-clock time when it specifies
 * none, e.g. a bare "tomorrow").
 */
export function parseDate(input: string, offset?: Date): Date {
	const now = offset ?? new Date();
	const parsed = offset ? date(input, offset) : date(input);

	const match = /\b(tomorrow|yesterday)\b/i.exec(input);
	if (!match) {
		return parsed;
	}

	const dayOffset = match[1].toLowerCase() === 'tomorrow' ? 1 : -1;
	const intended = new Date(now);
	intended.setDate(intended.getDate() + dayOffset);

	const hasExplicitTime =
		/\b(noon|midnight|morning|afternoon|evening|night|tonight)\b/i.test(input) ||
		/\d{1,2}(:\d{2})?\s*(am|pm)\b/i.test(input) ||
		/\d{1,2}:\d{2}/.test(input) ||
		/\bat\s+\d{1,2}\b/i.test(input);

	const result = new Date(parsed);
	result.setFullYear(intended.getFullYear(), intended.getMonth(), intended.getDate());
	if (!hasExplicitTime) {
		result.setHours(now.getHours(), now.getMinutes(), now.getSeconds(), now.getMilliseconds());
	}
	return result;
}
