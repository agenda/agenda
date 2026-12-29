---
"agenda": patch
---

Reject non-positive repeat intervals instead of scheduling the next run at or before the last run. `every(0)`, `every(-5000)`, `every('0 seconds')` and similar values now fail the job with an invalid repeat interval error, matching other invalid intervals, instead of silently never running or re-running in a tight loop.
