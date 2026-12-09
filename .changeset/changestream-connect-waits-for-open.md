---
"@agendajs/mongo-backend": patch
---

Fix `MongoChangeStreamNotificationChannel` missing jobs saved right after `connect()`. `connect()` reported `connected` as soon as `watch()` returned, but the driver opens the change stream on the server only afterwards, so a job saved in between (for example right after `agenda.start()`) produced no notification and waited for the next poll. `connect()` now resolves once the server has opened the change stream, and rejects if opening it fails (for example when MongoDB is not a replica set), instead of reporting the error afterwards.
