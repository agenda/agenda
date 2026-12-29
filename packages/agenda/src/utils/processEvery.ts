import humanInterval from 'human-interval';

const MAX_INTERVAL = 2 ** 31 - 1; // setInterval limit

export function calculateProcessEvery(input: number | string = 5000): number {
	const interval = typeof input === 'number' ? input : (humanInterval(input) as number) || 5000;
	if (!(interval >= 1 && interval <= MAX_INTERVAL)) {
		throw new Error(
			`Invalid processEvery: ${input}. Must be between 1ms and ${MAX_INTERVAL}ms (~24.8 days)`
		);
	}
	return interval;
}
