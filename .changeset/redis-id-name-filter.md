---
"@agendajs/redis-backend": patch
"@agendajs/testing": patch
---

Combine `id` / `ids` with `name`, `names` and `notNames` in the Redis backend, like the MongoDB and PostgreSQL backends do. Before, the name filters were ignored when an ID was given, so `agenda.cancel({ ids, notNames: ['keep'] })` also removed the `keep` jobs. The `@agendajs/testing` repository suite checks this behavior.
