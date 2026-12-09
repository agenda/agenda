---
'@agendajs/mongo-backend': patch
'@agendajs/postgres-backend': patch
'@agendajs/redis-backend': patch
---

Serialize concurrent `unique()` saves per job name and unique values. Saving the same unique job concurrently (also from different processes) could insert duplicates or compute debounce state from a stale read, because the backends looked up the matching job and wrote it in separate steps. Each backend now holds a short per-key lock around that lookup and write: a transaction-scoped advisory lock on PostgreSQL, a lock document in the `<collection>_uniqueLocks` collection on MongoDB, and a `SET NX PX` key on Redis. On MongoDB, debounced saves now also update the job they read instead of the first job matching the unique query.
