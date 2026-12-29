export type JobPriority = number | keyof typeof priorityMap;

const priorityMap = {
	lowest: -20,
	low: -10,
	normal: 0,
	high: 10,
	highest: 20
};

/**
 * Internal method to turn priority into a number
 */
export function parsePriority(priority?: JobPriority): number {
	if (typeof priority === 'number' && Number.isFinite(priority)) {
		return priority;
	}

	if (typeof priority === 'string' && Object.hasOwn(priorityMap, priority)) {
		return priorityMap[priority as keyof typeof priorityMap];
	}

	return priorityMap.normal;
}
