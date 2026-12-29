---
"@agendajs/postgres-backend": patch
"@agendajs/testing": patch
---

`queryJobs()` now treats `%`, `_` and `\` in `search` as literal text, same as the MongoDB and Redis backends. Before, they were passed to `ILIKE` as wildcards, so searching for `_` matched every job. The `@agendajs/testing` repository suite checks this behavior.
