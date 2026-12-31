---
"agenda": patch
"@agendajs/testing": patch
---

`cancel()`, `disable()` and `enable()` no longer match any job when `ids` or `names` is an empty list. Before, the empty list was ignored if another filter was set, so `agenda.cancel({ name: 'sendEmail', ids: [] })` removed every `sendEmail` job.
