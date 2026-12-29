---
"agenda": minor
---

Throw on an invalid `processEvery` instead of polling the backend in a tight loop: zero, negative, `NaN`, infinite and sub-millisecond values, and anything above the `setInterval` limit of 2^31-1 ms (~24.8 days, e.g. `'1 month'`), now throw from both the constructor config and the `processEvery()` method. Note that `new Agenda({ processEvery: 0 })` and `processEvery: NaN` previously started with the 5 second default and now throw. Unparseable strings such as `'100ms'` still fall back to the 5 second default.
