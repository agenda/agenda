---
"agenda": patch
"@agendajs/mongo-backend": patch
"@agendajs/postgres-backend": patch
"@agendajs/redis-backend": patch
---

Keep a debounced or unique `save()` made while the job is running. The end write (and `touch()`) used to overwrite `nextRunAt` with the value computed when the run started, which is `null` for a one-time job, so the saved run never happened. `saveJobState` now accepts `expectedNextRunAt`: the stored `nextRunAt` is only overwritten while it still equals the value the run started with, and the MongoDB, PostgreSQL and Redis backends preserve a newer one while still writing the other state fields.
