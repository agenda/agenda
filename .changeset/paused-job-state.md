---
"agenda": patch
---

Report disabled jobs as `paused` from `computeJobState()`. Before, a disabled job still reported `scheduled`, `repeating` or `running` in query results, even though the backends counted and filtered it as paused, so state filters and overview counts disagreed with the state on each job.
