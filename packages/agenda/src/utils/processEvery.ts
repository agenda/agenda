import humanInterval from 'human-interval';

export function calculateProcessEvery(input: number | string = 5000): number {
	const interval = typeof input === 'number' ? input : (humanInterval(input) as number);
	return Number.isFinite(interval) && interval > 0 ? interval : 5000;
}
