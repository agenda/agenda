import type { Agenda } from 'agenda';

/**
 * Job definition used by the fork-mode tests of `agendaTestSuite`.
 *
 * Agenda passes this file's path to the fork helper, which imports it in the
 * child process to define `some job` there as well.
 */
export default (agenda: Agenda, _definitionOnly = false) => {
	agenda.define('some job', async job => {
		if (job.attrs.data?.progress !== undefined) {
			await job.touch(job.attrs.data.progress);
		}
		if (job.attrs.data?.failIt === 'error') {
			throw new Error('intended error :-)');
		} else if (job.attrs.data?.failIt === 'die') {
			process.exit(2);
		}
	});
};
