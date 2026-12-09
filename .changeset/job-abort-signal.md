---
"agenda": minor
---

Add `job.signal`, an `AbortSignal` that is aborted when a running job is canceled, with the cancel error as its `reason`. Until now an in-process handler only learned about a cancellation when it called `touch()`, so a job whose lock had expired kept running while another worker could pick it up again.

The signal is aborted when the job's lock expires while it runs, when `agenda.stop()` is called while it runs, and when `agenda.drain()` times out or is aborted while it still runs. `drain()` does not cancel the jobs it waits for. `touch()` still throws once a job is canceled, and forked jobs still get a `'cancel'` message.

A job canceled because its lock expired now keeps its running slot until its handler returns. Before, the slot was freed right away while the handler kept running, so a worker could run more jobs than `concurrency` and `maxConcurrency` allow. A handler that ignores the signal and never returns now keeps its slot until the process restarts.
