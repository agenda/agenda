---
"@agendajs/testing": patch
---

Fix a race in the fork mode tests. They polled `job.isRunning()`, which is also `false` before the job has started, so on a slow machine a test could check the result too early and fail. The tests now wait for the job's `complete` event.
