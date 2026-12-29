---
"agenda": patch
---

Skip automatic retries scheduled after a job's `endDate`. A retry exactly at the deadline is still allowed, and skipping a late retry preserves any regular run within the date range.
