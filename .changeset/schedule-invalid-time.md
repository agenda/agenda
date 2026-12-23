---
"agenda": patch
---

Throw on an unparseable `job.schedule()` time instead of silently scheduling the job for now. `date.js` returns the current time when it cannot parse a string, so `schedule('every second')` ran immediately; it now throws `Invalid schedule time`, as does an invalid `Date`. Strings that genuinely mean now (`'now'`, `'in 0 seconds'`) still schedule immediately.
