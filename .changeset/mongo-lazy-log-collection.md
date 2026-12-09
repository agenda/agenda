---
"@agendajs/mongo-backend": patch
---

Create the job log collection (`agenda_logs`) and its indexes on the first log entry instead of on `connect()`. Before, every `MongoBackend` created the collection and three indexes when it connected, also when logging was never enabled. With `ensureIndex: false`, the log collection's indexes are no longer created either, same as the jobs index.
