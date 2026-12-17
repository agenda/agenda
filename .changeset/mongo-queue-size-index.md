---
"@agendajs/mongo-backend": patch
---

Index `nextRunAt` on the first queue size check so MongoDB can count due jobs across all names without scanning the collection. Reuse suitable existing indexes that start with `nextRunAt` and respect `ensureIndex: false`.
