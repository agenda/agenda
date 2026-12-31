---
"@agendajs/postgres-backend": patch
"@agendajs/redis-backend": patch
"@agendajs/testing": patch
---

`unique()` now finds the existing job for nested data like `{ 'data.user.id': 1 }`, and for objects, arrays and dates, in the PostgreSQL and Redis backends. `null` on PostgreSQL and date fields like `nextRunAt` on Redis work as well. Before, such a constraint never matched, so each save created another job. The `@agendajs/testing` repository suite checks this behavior.
