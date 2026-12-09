---
"agenda": patch
---

Keep `job.touch()` from breaking the lock the job holds:

- When the `touch()` write fails (for example with a network error), the job keeps expecting the lock that is still in the database. Before, it expected the new `lockedAt` that was never written, so every later `touch()` threw `JobLockLostError` and the end of the run neither saved the job's state nor released its lock. A failed start write likewise keeps the lock the database still has.
- `touch()` called after the run ended throws `JobLockLostError`. Before, it wrote a new `lockedAt` without a compare-and-set, which locked the finished job again until its lock expired.
