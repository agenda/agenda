import { describe, expect, it } from 'vitest';
import { constant, exponential, linear } from '../src/utils/backoff.js';
import type { BackoffContext } from '../src/utils/backoff.js';

const context = (attempt = 1): BackoffContext => ({
	attempt,
	error: new Error('boom'),
	jobName: 'job',
	jobData: undefined
});

describe('built-in backoff strategy option validation', () => {
	it('rejects delays that would schedule a retry in the past or at an invalid date', () => {
		expect(() => constant({ delay: -100 })).toThrow(RangeError);
		expect(() => constant({ delay: NaN })).toThrow(RangeError);
		expect(() => constant({ delay: Infinity })).toThrow(RangeError);
		expect(() => linear({ delay: -1 })).toThrow(RangeError);
		expect(() => exponential({ delay: NaN })).toThrow(RangeError);
	});

	it('rejects a maxRetries that would retry forever or never be reached', () => {
		expect(() => constant({ maxRetries: NaN })).toThrow(RangeError);
		expect(() => constant({ maxRetries: -1 })).toThrow(RangeError);
		expect(() => constant({ maxRetries: 2.5 })).toThrow(RangeError);
	});

	it('rejects out-of-range maxDelay, jitter, increment and factor', () => {
		expect(() => constant({ maxDelay: -1 })).toThrow(RangeError);
		expect(() => constant({ maxDelay: NaN })).toThrow(RangeError);
		expect(() => constant({ jitter: -0.1 })).toThrow(RangeError);
		expect(() => constant({ jitter: 1.1 })).toThrow(RangeError);
		expect(() => constant({ jitter: NaN })).toThrow(RangeError);
		expect(() => linear({ increment: NaN })).toThrow(RangeError);
		expect(() => exponential({ factor: -2 })).toThrow(RangeError);
		expect(() => exponential({ factor: NaN })).toThrow(RangeError);
	});

	it('still accepts zero delay, zero retries, infinite retries and full jitter', () => {
		expect(constant({ delay: 0 })(context())).toBe(0);
		expect(constant({ maxRetries: 0 })(context())).toBeNull();
		expect(constant({ maxRetries: Infinity })(context(99))).toBe(1000);
		const jittered = constant({ delay: 1000, jitter: 1 })(context());
		expect(jittered).toBeGreaterThanOrEqual(0);
		expect(jittered).toBeLessThanOrEqual(2000);
	});

	it('clamps a shrinking linear delay at zero instead of going negative', () => {
		const strategy = linear({ delay: 100, increment: -200, maxRetries: 5 });
		expect(strategy(context(1))).toBe(100);
		expect(strategy(context(2))).toBe(0);
		expect(strategy(context(3))).toBe(0);
	});
});
