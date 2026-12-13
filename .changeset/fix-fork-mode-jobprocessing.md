---
"agenda": patch
"@agendajs/testing": patch
---

Handle pre-start lock checks safely in `JobProcessor.jobProcessing()` and remove a race condition in the fork-mode conformance tests:

- `Job.isExpired()` now only fetches status from the database for processor-owned fork jobs once a forked child process is actually running; before the child is spawned, local `lockedAt` is authoritative and `Job.run()`'s compare-and-set handles external removal or re-locking cleanly via `JobLockLostError`.
- `JobProcessor.jobProcessing()` now catches rejections from `job.isExpired()`, cleans up local `lockedJobs` / `jobStatus` accounting so a lock slot is never leaked, stops early if the processor was stopped while awaiting, and emits `error` instead of triggering an unhandled promise rejection.
- `@agendajs/testing` fork-mode conformance tests now wait for the `complete:some job` event instead of polling `delay(50)` + `job.isRunning()` (which could exit before the job started under load) and always stop `agendaFork` in `afterEach`.
