---
"@agendajs/mongo-backend": patch
"@agendajs/postgres-backend": patch
"@agendajs/redis-backend": patch
---

Make `queryJobs()` paging stable when jobs share sort values. The sort now ends with the job id as a unique tiebreaker. Before, MongoDB and PostgreSQL could return jobs with equal sort values (for example all finished one-time jobs, whose `nextRunAt` is `null`) in a different order on each page, so `skip`/`limit` pages repeated some jobs and never showed others. This affected the job list in agendash, which pages on the server since its server-side sorting change.
