---
"agendash": patch
"@agendajs/mongo-backend": patch
"@agendajs/postgres-backend": patch
"@agendajs/redis-backend": patch
---

Fix README examples that do not work with the current API: the Koa, Hapi and basic auth examples in agendash, the options of the standalone `MongoJobLogger` and `PostgresJobLogger` examples, and a `name` option that `PostgresBackend` and `RedisBackend` do not take. Patch release so the corrected READMEs reach the npm package pages.
