---
'agenda': patch
---

Fix a job type getting stuck when a queued job's lock expires before it starts. `jobProcessing()` dropped such a job from the local queue but kept it in `lockedJobs` and in `jobStatus[name].locked`, so it kept counting against `lockLimit`/`defaultLockLimit` (with a limit of 1 the job type was never locked again by that worker) and `getRunningStats()` reported it as locked. The expired job is now also removed from the local lock bookkeeping; its database lock is left for the expired-lock recovery to take over.
