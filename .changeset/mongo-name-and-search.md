---
"@agendajs/mongo-backend": patch
"@agendajs/testing": patch
---

`queryJobs()` now applies `name` (or `names`) and `search` together. Before, the search pattern overwrote the name filter, so searching in Agendash with a job selected returned matching jobs of every name. The `@agendajs/testing` repository suite checks this behavior.
