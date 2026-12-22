---
"agenda": patch
---

Fall back to the default 5 second `processEvery` interval for zero, negative, `NaN` and infinite values, instead of polling the backend in a tight loop or never polling it.
