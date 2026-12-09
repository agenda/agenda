---
"agenda": patch
"@agendajs/mongo-backend": patch
"@agendajs/postgres-backend": patch
"@agendajs/redis-backend": patch
---

Fix jobs running twice when they wait in the local queue for most of their `lockLifetime` (#1824). Every write a worker makes while holding a job's lock is now a compare-and-set on `lockedAt`: the write at job start, which also refreshes the lock so the lock lifetime counts from the start of the run; `touch()`; and the write at job end, which releases the lock. If another worker re-locked the job in the meantime, the start is skipped, `touch()` throws a `JobLockLostError`, and the end write leaves the other worker's lock and state alone. Before, the end write cleared that worker's lock, and `touch()` took it back.

`saveJobState()` takes a new `expectedLockedAt` option and resolves to `false` when the lock is no longer held. It is implemented by the Mongo, Postgres and Redis backends; custom backends that ignore it keep working with unconditional writes.
