---
"agenda": patch
"@agendajs/mongo-backend": patch
"@agendajs/postgres-backend": patch
"@agendajs/redis-backend": patch
---

Refresh a job's lock when it starts, with a compare-and-set, so a job that waited in the local queue for most of its `lockLifetime` is not re-locked and run a second time. If another worker re-locked the job in the meantime, the job is skipped instead of run by both. Adds an optional `renewLock` method to `JobRepository`, implemented by the Mongo, Postgres and Redis backends.
