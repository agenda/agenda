---
"@agendajs/postgres-backend": patch
---

Wait for PostgresJobLogger to finish setting up its table before concurrent calls use it. Retry setup after a failure.
