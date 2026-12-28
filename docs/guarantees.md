# Delivery Guarantees and Failure Behavior

This page says what Agenda guarantees, and what it does not, when things go wrong: crashed
workers, deploys, several replicas, downtime, clock changes. It describes the current
behavior of the code, the same for the MongoDB, PostgreSQL and Redis backends unless a
section says otherwise.

**In one sentence:** a job record is run by at most one worker at a time _while its lock is
fresh_. Locks are time-based (`lockedAt` + `lockLifetime`), so a job whose lock expires can
be picked up again. One-time jobs are therefore delivered **at least once**, and handlers
should be idempotent.

## How locking works

- A worker claims a job with one atomic operation: `findOneAndUpdate` on MongoDB,
  `UPDATE … WHERE id = (SELECT … FOR UPDATE SKIP LOCKED) RETURNING *` on PostgreSQL, a Lua
  script on Redis. Two workers can never claim the same job at the same moment.
- Claiming sets `lockedAt`. A job counts as locked until `lockedAt` is older than the
  job's `lockLifetime` (default `defaultLockLifetime`, 10 minutes). After that, any worker
  may claim it again. This is how jobs of crashed workers are recovered.
- `job.touch()` moves `lockedAt` forward. Long-running jobs must call it more often than
  `lockLifetime` (see [Long-running jobs](#long-running-jobs)).
- Every write a worker makes under a lock (start, `touch()`, end) is a compare-and-set on
  the `lockedAt` it holds. Once another worker has re-claimed the job, or the job was
  unlocked or removed, the old worker's writes do nothing: `touch()` throws
  `JobLockLostError` and the final state is not saved. `touch()` after the run ended
  throws `JobLockLostError` too, instead of locking the job again.
- Workers prefetch: a worker may lock jobs that are due within the next `processEvery`
  and hold them in a local queue. A job whose lock expires while it waits in that queue is
  dropped locally and never started by that worker. When a worker hands back a prefetched
  job during processing (lock limit reached, or the job is not due yet), it releases the
  lock only while that lock is still its own; `stop()` and `drain()` release prefetched
  jobs with `unlockJobs()`, which does not check the owner.

## Scenarios

### A worker crashes or is killed mid-job (`kill -9`, OOM, power loss)

Nothing releases the lock, so the job stays locked until `lockLifetime` has passed since
the last `lockedAt` write. Then:

| Job kind                                                 | What happens after the lock expires                                                                                                                                |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| One-time job (`now()`, `schedule()`, `create().save()`)  | Another worker claims it and runs it **again**.                                                                                                                    |
| Recurring job (`every()`, `repeatEvery()`, `repeatAt()`) | The interrupted run is **not** repeated. Its next run time was already computed and saved when the run started, so the job simply runs at its next scheduled time. |

So the delay before recovery is up to `lockLifetime`. A shorter `lockLifetime` recovers
faster but requires long jobs to `touch()` more often.

### A job runs longer than its lock lifetime

If a job neither finishes nor calls `touch()` within `lockLifetime`:

1. The worker running it cancels the job: it emits `error`, logs an `expired` event and
   aborts `job.signal` with the cancel error as its `reason`. `touch()` throws from then on,
   and a forked job's child process receives `'cancel'`.
2. **The handler is not stopped by force.** JavaScript cannot abort a running promise, so
   an in-process handler keeps running until it notices the abort (by honouring
   `job.signal` or calling `touch()`) or finishes. Until then it keeps its concurrency slot
   on that worker.
3. Other workers may now claim the job. For a one-time job whose handler ignores the
   signal, this means it can run **twice at the same time**. For a recurring job whose next
   run is in the future, the claiming worker releases it again and it runs at its next
   scheduled time.
4. When the old handler finishes, its final state write is skipped if another worker has
   re-claimed or released the job in the meantime.

Handlers that run long must call `touch()` regularly and should honour `job.signal` (see
[Long-running jobs](#long-running-jobs)).

### Graceful shutdown and deploys

- **`agenda.drain()`** stops claiming new jobs, releases the locks of prefetched jobs that
  have not started (so other instances can run them right away), and waits for running jobs
  to finish without cancelling them. Pass a timeout or an `AbortSignal` to bound the wait;
  when the timeout passes or the signal aborts, the jobs still running are cancelled
  (`job.signal` is aborted). Use this in `SIGTERM` handlers.
- **`agenda.stop()`** stops claiming new jobs, releases prefetched jobs and cancels running
  jobs (`job.signal` is aborted), but does **not** wait for them. They keep their locks.
  If the process exits before they finish, they are treated like a crash (see above). If
  `stop()` closes the database connection, running jobs can no longer save their final
  state.

During a rolling deploy, old and new instances overlap safely: a job is claimed by only one
of them, and jobs released by a draining instance are picked up by the others.

### Several replicas define the same recurring job at startup

It is safe to call `agenda.every('5 minutes', 'cleanup')` on every replica at startup.
`every()` creates a job of type `single`, and each backend keeps exactly one record per name
(a partial unique index on PostgreSQL, an atomic upsert on MongoDB, a Lua script on Redis).
Later calls update that record instead of creating new ones.

Calling `every()` again updates the job's data, interval, timezone and options. It does not
touch its lock, so a run in progress is not disturbed. What happens to the next run time is
described in the next section.

### Missed runs while all workers were down

Agenda does not replay missed occurrences one by one. When workers come back:

- **Human-readable or millisecond intervals** (`'5 minutes'`, `60000`): an overdue job runs
  **once**, and the next run is computed from the time that run started. Calling `every()`
  again at startup keeps the existing (overdue) next run time, so the catch-up run still
  happens. Exception: with `skipImmediate: true`, `every()` moves the next run into the
  future and the overdue run is skipped.
- **Cron expressions** (`'0 3 * * *'`): an overdue job also runs only once if a worker picks
  it up before `every()` is called again. But calling `every()` sets the next run time to
  the next future occurrence, which **replaces an overdue run**. Since applications usually
  call `every()` at startup, treat missed cron runs as skipped. If a run must not be lost,
  have the job itself check for missed work (for example, process everything since the
  last successful run).

Because interval runs are scheduled from the actual start time, interval jobs drift slightly
(by the processing delay) over time. Cron jobs do not drift.

### Daylight saving time and time zones

Pass `timezone` to `every()` / `repeatEvery()` to evaluate cron expressions in a time zone;
without it, the process's local time zone is used. Using `'UTC'` avoids all DST effects.
On a DST change:

- A cron time that does not exist (02:30 on the spring-forward day) runs at the first time
  after the gap (03:30).
- A cron time that happens twice (02:30 on the fall-back day) runs once, at its first
  occurrence.
- Cron schedules that fire every N minutes keep firing on real time through the change.
- Human-readable intervals are fixed durations: `'1 day'` is always 24 hours, so a daily
  interval job shifts by an hour on the wall clock after a DST change. Use a cron
  expression with a `timezone` for "every day at 03:00 local time".

### Clock skew between machines

Lock timestamps and lock deadlines come from each worker's clock (on PostgreSQL,
`lockJob()` uses the database's `NOW()`). If clocks differ, the difference eats into
`lockLifetime`: a worker whose clock runs ahead may consider a lock expired too early. Keep
clocks synchronized (NTP) and keep `lockLifetime` well above any plausible skew.

### Database or network outage

- While the database is unreachable, claims and state writes fail. Failures are emitted as
  `error` events (always attach an `error` handler) and polling retries every
  `processEvery`.
- A job that is running during the outage keeps running. If it cannot `touch()` for longer
  than `lockLifetime`, the scenario [A job runs longer than its lock
  lifetime](#a-job-runs-longer-than-its-lock-lifetime) applies.

### Notifications are hints, polling is the guarantee

Notification channels (PostgreSQL LISTEN/NOTIFY, Redis Pub/Sub, MongoDB change streams,
custom channels) only make workers react faster. Workers poll every `processEvery` whether
or not a channel is configured, so a lost notification delays a job by at most
`processEvery`; it is never lost.

### Concurrent `unique()` saves

Saves of jobs with a `unique()` constraint (including debounced saves) are serialized per
job name and unique values, also across processes: each backend holds a short lock while it
looks up the matching job and updates or inserts it (a transaction-scoped advisory lock on
PostgreSQL, a lock document in the `<collection>_uniqueLocks` collection on MongoDB, a
`SET NX` key on Redis). Concurrent saves of the same unique job therefore never create
duplicates, and debounce state is never computed from a stale read. Saves with different
unique values still run in parallel.

On MongoDB and Redis, a lock left behind by a crashed process expires after 30 seconds, and a
save that cannot get the lock within 30 seconds fails with an error. On PostgreSQL the lock
ends with its transaction, so it is released automatically on commit, rollback or a lost
connection.

## Failures and retries

- When a handler throws (or calls `done(err)`), Agenda sets `failReason`, increments
  `failCount`, sets `failedAt` and emits `fail`.
- Without a `backoff` on the job definition, a failed one-time job is not run again; a
  failed recurring job runs again at its next scheduled time.
- With a `backoff` (see [Automatic Retry with Backoff](../README.md#automatic-retry-with-backoff)),
  the job is rescheduled after the computed delay. When the strategy returns `null`,
  Agenda emits `retry exhausted`; the job then stays failed (one-time) or continues its
  normal schedule (recurring).
- If the computed retry time is after the job’s `endDate`, Agenda does not schedule the
  retry or emit a retry event. A retry exactly at `endDate` is allowed. Any regular
  recurring run already scheduled within the date range is preserved. This limits the
  scheduled retry time, not when a worker actually starts a previously queued job.
- A successful run resets `failCount` to 0.
- There is no separate dead-letter queue. Failed one-time jobs remain in the database with
  `failedAt` set and no next run time; query them with `agenda.queryJobs({ state: 'failed' })`
  (or view them in agendash) and re-run them with `job.schedule(new Date()).save()` or `agenda.now()`.

## Concurrency limits are per process

`concurrency`, `lockLimit`, `maxConcurrency` and `defaultConcurrency` limit what **one Agenda
instance** runs or holds. They are not cluster-wide: three workers with `concurrency: 1` can
run three different jobs of the same name at once. A single job record is never run by two
workers at once (except after lock expiry, see above), so a recurring `single` job does not
overlap itself as long as its runs finish or `touch()` within `lockLifetime`.

## Long-running jobs

- Call `job.touch()` (optionally with a progress value, `job.touch(50)`) more often than the
  job's `lockLifetime`, or raise `lockLifetime` for that job definition.
- Honour `job.signal`, an `AbortSignal` that is aborted when the job is cancelled (lock
  expired, `stop()`, or `drain()` timing out or being aborted). Pass it to APIs that accept
  one (`fetch(url, { signal: job.signal })`) or check it between steps
  (`job.signal.throwIfAborted()`). See
  [Long-running jobs and cancellation](../README.md#long-running-jobs-and-cancellation).
- `touch()` throws when the job was cancelled or its lock was taken over. Let that error
  end the handler.
- A cancelled job keeps its concurrency slot until its handler returns, so a handler that
  ignores the signal and never returns holds the slot until the process restarts.
- For work that must be stopped hard, use fork mode: cancelling a forked job sends
  `'cancel'` to the child process.

## Ordering

Agenda runs due jobs ordered by `nextRunAt` and then `priority`, but it does not guarantee
strict FIFO execution: concurrency limits, prefetching and multiple workers can reorder jobs
that are due at nearly the same time.

## Summary

| Question                                               | Answer                                                                                                                                                                                    |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Can two workers claim the same job at the same moment? | No. Claims are atomic on every backend.                                                                                                                                                   |
| Can a job run twice?                                   | Yes. A one-time job runs again if its worker crashes, or runs concurrently if it exceeds `lockLifetime` without `touch()` and its handler ignores `job.signal`. Make handlers idempotent. |
| Is a crashed recurring run retried?                    | No. The job continues at its next scheduled time.                                                                                                                                         |
| How long until a crashed worker's job is recovered?    | Up to `lockLifetime` (default 10 minutes).                                                                                                                                                |
| Is `every()` at startup on many replicas safe?         | Yes. One record per name.                                                                                                                                                                 |
| Can concurrent `unique()` saves create duplicates?     | No. They are serialized per job name and unique values.                                                                                                                                   |
| Are missed runs caught up?                             | Interval jobs: one catch-up run. Cron jobs: treat as skipped. Never one run per missed occurrence.                                                                                        |
| Are concurrency limits global?                         | No, per Agenda instance.                                                                                                                                                                  |
| Can notifications be lost?                             | They can, but polling (`processEvery`) still picks the job up.                                                                                                                            |
