---
"agenda": patch
"@agendajs/testing": patch
---

Fix lock checks and shutdown around forked jobs.

- Check forked jobs locally until the child starts. Backends that honor `expectedLockedAt` skip removed or re-locked jobs at startup.
- On a failed pre-start check, report the error, try to release the lock and continue the queue even at `maxConcurrency: 1`.
- Keep the job's slot through the final write without cancelling it. Let `drain()` finish if a job loses its lock before it starts.
- Wait for completion in fork-mode tests and clean up listeners, timers and workers even when startup fails.
