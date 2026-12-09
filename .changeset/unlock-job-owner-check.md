---
"@agendajs/mongo-backend": patch
"@agendajs/postgres-backend": patch
"@agendajs/redis-backend": patch
"@agendajs/testing": patch
---

`unlockJob()` now releases a job's lock only while it is still the lock the caller holds (`job.lockedAt`), the same compare-and-set the start, `touch()` and end writes already use. Agenda calls `unlockJob()` to hand back a job it locked but will not run yet. If that lock had expired in the meantime (a slow database, clock skew between hosts) and another worker re-locked the job, the release cleared the other worker's lock, so a third worker could pick up the same job while that worker still held it. A call without `lockedAt` still unlocks unconditionally. On Redis the check and the release now run in one Lua script. The `@agendajs/testing` repository suite checks this behavior.
