---
'agenda': patch
---

Reject invalid options in the built-in backoff strategies (`constant`, `linear`, `exponential`) when the strategy is created. A negative or NaN `delay` previously scheduled the retry in the past or at an invalid date, and a NaN `maxRetries` retried forever; these, along with out-of-range `maxDelay`, `jitter`, `increment` and `factor`, now throw a `RangeError`. A negative linear `increment` still shrinks the delay, but it is now clamped at zero.
