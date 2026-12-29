---
"@agendajs/mongo-backend": patch
"@agendajs/postgres-backend": patch
"@agendajs/redis-backend": patch
"@agendajs/testing": patch
---

Start a new `maxWait` cycle when a trailing-debounced job that has already run is saved again. Before, the backends kept measuring `maxWait` from the first save of the finished cycle, so the first save of a later burst could be scheduled immediately, or earlier than `delay`, instead of waiting for the quiet period. The `@agendajs/testing` debounce suite checks this behavior.
