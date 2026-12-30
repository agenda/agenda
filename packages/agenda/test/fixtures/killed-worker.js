// Fork helper that dies the way the OOM killer ends a process: by a signal, without an exit code
const die = () => process.kill(process.pid, 'SIGKILL');

const [, , jobName] = process.argv;
if (jobName === 'sends-message') {
	process.send({ done: true }, die);
} else {
	die();
}
