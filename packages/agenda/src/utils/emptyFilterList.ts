import type { RemoveJobsOptions } from '../types/JobRepository.js';

/**
 * Whether the options select jobs with an empty `ids` or `names` list, which matches no job.
 * Backends skip empty lists, so without this check only the other filters would apply, e.g.
 * `{ name: 'sendEmail', ids: [] }` would match every `sendEmail` job.
 * An empty `notNames` excludes nothing, and a list is not used if `id` or `name` is set.
 */
export function hasEmptyFilterList({ id, ids, name, names }: RemoveJobsOptions): boolean {
	return (!id && ids?.length === 0) || (!name && names?.length === 0);
}
