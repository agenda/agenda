---
"agenda": patch
---

`agenda.drain()` waits for running jobs when its timeout is `Infinity` or longer than about 24.8 days. Before, it returned with `timedOut: true` after 1 ms, because `setTimeout` does not support such delays.
