# agenda

## 6.3.0

### Minor Changes

- 9e47cce: Add `job.signal`, an `AbortSignal` that is aborted when a running job is canceled, with the cancel error as its `reason`. Until now an in-process handler only learned about a cancellation when it called `touch()`, so a job whose lock had expired kept running while another worker could pick it up again.

  The signal is aborted when the job's lock expires while it runs, when `agenda.stop()` is called while it runs, and when `agenda.drain()` times out or is aborted while it still runs. `drain()` does not cancel the jobs it waits for. `touch()` still throws once a job is canceled, and forked jobs still get a `'cancel'` message.

  A job canceled because its lock expired now keeps its running slot until its handler returns. Before, the slot was freed right away while the handler kept running, so a worker could run more jobs than `concurrency` and `maxConcurrency` allow. A handler that ignores the signal and never returns now keeps its slot until the process restarts.

### Patch Changes

- dc2b21b: Publish the backend conformance suites as `@agendajs/testing`, so custom backends can run the same tests as the official ones. Install it as a dev dependency together with `vitest`. Its release versions match `agenda`.

  `agenda` no longer declares the `agenda/testing` export. It pointed at files that were never included in the published package, so it only worked inside the Agenda repository.

- c71faf5: Report a failed backend `connect()`. Before, the rejection was not handled: `agenda.ready` and every call waiting for it (`start()`, `every()`, `now()`, ...) waited forever, the constructor callback was never called, and Node.js reported an unhandled rejection, which ends the process by default. Now `agenda.ready` rejects with the connect error, so do the calls waiting for it, the constructor callback receives the error, and Agenda emits an `error` event.
- c2f32e7: `agenda.drain()` waits for running jobs when its timeout is `Infinity` or longer than about 24.8 days. Before, it returned with `timedOut: true` after 1 ms, because `setTimeout` does not support such delays.
- 97cf059: Parse unknown priority names as normal priority instead of returning inherited `Object.prototype` members such as `toString` or `__proto__` as the job priority. Non-finite numeric priorities also fall back to normal.
- 15fca2e: Fix `applySkipDays` returning `null` when `skipDays` contains duplicate entries
- 215dd8a: Keep `job.touch()` from breaking the lock the job holds:
  - When the `touch()` write fails (for example with a network error), the job keeps expecting the lock that is still in the database. Before, it expected the new `lockedAt` that was never written, so every later `touch()` threw `JobLockLostError` and the end of the run neither saved the job's state nor released its lock. A failed start write likewise keeps the lock the database still has.
  - `touch()` called after the run ended throws `JobLockLostError`. Before, it wrote a new `lockedAt` without a compare-and-set, which locked the finished job again until its lock expired.

## 6.2.9

### Patch Changes

- c94d23d: Emit an `error` event instead of an unhandled rejection when releasing the lock of a far-future job fails
- 6a9c967: Fix jobs running twice when they wait in the local queue for most of their `lockLifetime` (#1824). Every write a worker makes while holding a job's lock is now a compare-and-set on `lockedAt`: the write at job start, which also refreshes the lock so the lock lifetime counts from the start of the run; `touch()`; and the write at job end, which releases the lock. If another worker re-locked the job in the meantime, the start is skipped, `touch()` throws a `JobLockLostError`, and the end write leaves the other worker's lock and state alone. Before, the end write cleared that worker's lock, and `touch()` took it back.

  `saveJobState()` takes a new `expectedLockedAt` option and resolves to `false` when the lock is no longer held. It is implemented by the Mongo, Postgres and Redis backends; custom backends that ignore it keep working with unconditional writes.

- 66b5ee2: Fix a job type getting stuck when a queued job's lock expires before it starts. `jobProcessing()` dropped such a job from the local queue but kept it in `lockedJobs` and in `jobStatus[name].locked`, so it kept counting against `lockLimit`/`defaultLockLimit` (with a limit of 1 the job type was never locked again by that worker) and `getRunningStats()` reported it as locked. The expired job is now also removed from the local lock bookkeeping; its database lock is left for the expired-lock recovery to take over.

## 6.2.8

### Patch Changes

- 6f57ce1: Fix `drain()` leaving prefetched jobs locked. `drain()` only waited for running jobs and then dropped the job processor, so jobs that were locked but never started kept their `lockedAt` and a following `stop()` could not release them. `drain()` now stops taking new work as soon as it is called: jobs that were locked but not started are released right away (running jobs keep their locks), and they are no longer started when a running job finishes during the drain.
- 1f4d6a5: Fix `stop()` leaving a queued job locked when a lock query was still in flight. A queue fill (periodic scan or notification) whose `getNextJobToRun` completed after `stop()` had unlocked the queued jobs re-locked a job and kept it, because `jobQueueFilling()` never re-checked whether the processor was still running. Such a job is now released again, and `stop()` waits for in-flight queue fills before it resolves. This also fixes the flaky `should clear locks for queued jobs on stop` test on Postgres.

## 6.2.7

### Patch Changes

- 09fcbef: Clear a running job's watchdog timer as soon as the job finishes so it cannot keep the Node.js process alive during shutdown.
- a90c4ec: Keep backoff jitter within `maxDelay`. `applyJitter` could add up to `jitter * delay` on top of the already-capped delay, so a jittered retry delay could exceed the documented `maxDelay` hard cap. The jittered result now stays within `[0, maxDelay]`; overshoots are reflected below the cap rather than clamped, so retries at the cap stay spread out.
- 57898fa: Fix `job.touch()` wiping a job's `progress`. A bare `touch()` keep-alive call set `progress` to `undefined`, discarding a previously reported value. It now only updates `progress` when a value is passed.
- ebf0f81: Fix isExpired()/isDead() throwing a TypeError when the job's definition is not registered in the calling process
- 17a68fa: Clear armed near-future job timers on `stop()`/`drain()`. Previously the JobProcessor armed an untracked `setTimeout` for jobs due within the `processEvery` window; it was never cleared, kept the event loop alive after `stop()`, and for recurring jobs with an interval ≤ `processEvery` could re-arm itself indefinitely — so the process never exited. Timers are now tracked, cleared on teardown, and `unref`'d so an armed timer alone can never block process exit.
- 63de5c2: Fix stop() and drain() called during start() from leaving a JobProcessor running.
- 3bc8ebc: Surface notification handler errors consistently. A subscriber that threw synchronously emitted an `error` event, but one that returned a rejected promise was swallowed by `Promise.allSettled`. Rejected async handlers (for both job and state notifications) now emit `error` like synchronous throws. Errors emitted by the notification channel are now also forwarded to Agenda's `error` event, so a channel without its own `error` listener no longer throws `ERR_UNHANDLED_ERROR`.
- 6d19660: Fix notification channel reconnect ignoring maxAttempts and never applying exponential backoff (infinite tight retry loop)
- 6e691fc: Emit `progress` and `progress:<name>` events locally when `job.touch(progress)` is called, matching the local-emit pattern used by other job lifecycle events.
- fc7b7c1: Fix fluent unique() discarding a previously-set debounce()/uniqueOpts when called without explicit options

## 6.2.6

### Patch Changes

- 3369032: Reset a job's backoff retry counter after a successful run. A recurring job that exhausted its retries earlier in its lifetime kept the old `failCount`, so a later failure was treated as already out of retries and stopped retrying.
- a072e7b: Fix recurring cron jobs skipping a valid occurrence. `computeFromInterval` compared the next cron tick against the stored `nextRunAt`, so when `nextRunAt` was further in the future than the next tick after `lastRunAt`, it bumped past and skipped the legitimate occurrence. It now only re-rolls when the tick is not strictly after `lastRunAt`.
- d90be16: Fix `@Every` jobs registered after the agenda was already ready never being scheduled. The scheduler relied on a one-shot `ready` event that had already fired, so it now uses the `ready` promise, which stays resolved.
- 42d17a3: Release the database lock when the processor frees a job whose `nextRunAt` is too far in the future. Previously such a job, when picked up via the expired-lock recovery path (for example a recurring job left locked by a crashed worker), was removed from the local locked list but never unlocked in the database, so it was re-locked on every scan and never reached its run time.
- 2b6c926: Fix processing queue order. `JobProcessingQueue.insert` placed the highest-priority (or earliest `nextRunAt`) job in the slot that runs last, because the queue is read from the end. Jobs queued in the same tick now run in the correct priority order.
- 08b1e22: Treat a numeric (or purely-numeric string) repeatInterval as milliseconds in computeFromInterval, so recurring jobs scheduled with `agenda.every(5000, 'job')` keep running on backends that persist the interval as a string.
- 24e7591: Fix start() race where concurrent calls leaked a second JobProcessor and connected the notification channel twice
- fd01a64: `stop()` no longer unlocks jobs that are still running, preventing duplicate concurrent execution of the same job occurrence on another instance during rolling restarts. Only jobs that are locked locally but have not started running are unlocked; running jobs keep their database lock until they complete (or `lockLifetime` expires if the process dies).

## 6.2.5

### Patch Changes

- 4a3db25: Document how to capture richer error context with fail event listeners.

## 6.2.4

### Patch Changes

- c386cd6: Add `cancelAll()` method to remove all jobs unconditionally. Also fix Redis backend ignoring `data` filter when combined with `name` in `cancel()`.

## 6.2.3

### Patch Changes

- d365969: Support TypeScript's `exactOptionalPropertyTypes` by adding explicit `| undefined` to optional properties in the `AgendaBackend` interface.
- f9437cc: Fix outdated documentation: rename `jobs()` to `queryJobs()`, update sort values to use `'asc'`/`'desc'` strings, fix sandboxed worker example to use pluggable backend API, correct MongoDB backend package name in comparison table, and rewrite connection recovery section to be backend-agnostic.
- 38530b6: Prevent unhandled 'error' events from crashing the process by registering a default no-op listener in the Agenda constructor.

## 6.2.2

### Patch Changes

- 75bb2ba: Add "default" export condition to all packages to support CommonJS require()

  The exports map only specified the "import" condition, which prevented CommonJS projects from using require() to load these packages. Node.js require() matches "require" or "default" conditions, not "import". With require(esm) now stable in Node.js 20.19+, 22.12+, and 24+, adding a "default" condition allows CJS projects to consume these ESM packages directly.

## 6.2.1

### Patch Changes

- fb05ddd: fix failed jobs

## 6.2.0

### Minor Changes

- 09e7b54: persistent log with pluggable architecture

### Patch Changes

- 758cb99: Remove `I` prefix from interface names for cleaner API

## 6.1.0

### Minor Changes

- 9c6843e: auto cleanup on job completion
- 605ba67: bi-directional state notificatoins

### Patch Changes

- c34ae31: configurable drain timeouts

## 6.0.0

### Major Changes

- 7b262a6: Refactor: Move MongoDB backend to separate package

### Minor Changes

- c23769b: Add job debouncing support to combine rapid job submissions into single execution

  Debouncing delays job execution and resets the timer on subsequent saves, ensuring the job only runs once after a quiet period. This is useful for scenarios like updating search indexes after rapid document changes, syncing user data after multiple updates, or rate-limiting notifications.

  Features:
  - New `.debounce(delay, options?)` method on Job class
  - Trailing strategy (default): execute after quiet period ends
  - Leading strategy: execute immediately, ignore subsequent calls during window
  - maxWait option: guarantee execution within maxWait even if saves keep coming
  - DB-backed implementation: survives process restarts and works across distributed instances
  - New `nowDebounced()` helper method on Agenda class

  Usage:

  ```typescript
  // Basic trailing debounce - execute 2s after last save
  await agenda
  	.create('updateSearchIndex', { entityType: 'products' })
  	.unique({ 'data.entityType': 'products' })
  	.debounce(2000)
  	.save();

  // With maxWait - guarantee execution within 30s
  await agenda
  	.create('syncUser', { userId: 123 })
  	.unique({ 'data.userId': 123 })
  	.debounce(5000, { maxWait: 30000 })
  	.save();

  // Leading strategy - execute immediately, ignore subsequent calls
  await agenda
  	.create('notify', { channel: '#alerts' })
  	.unique({ 'data.channel': '#alerts' })
  	.debounce(60000, { strategy: 'leading' })
  	.save();
  ```

- 5d53d72: Add automatic retry with backoff strategies for job failures
- b10bf2d: Add MongoDB Change Streams support for real-time job notifications
- 0aa54be: Add disable/enable job functionality across all backends
- 6420cdd: Add TypeScript decorators for class-based job definitions
- ce647d2: feat: add date range and skip days support for job scheduling

### Patch Changes

- 457adf6: full agenda postgres test suite and fixes
- 0f80e59: fix examples for Agenda job scheduler
- c946a23: feat: add legacy documentation versions for v4.x users
- 4a3f8ed: Move lastModifiedBy from backend config to Agenda-level, pass via repository method options
- f8e62ee: feat: add PostgreSQL backend package with LISTEN/NOTIFY support
- bfbeb12: Add Redis backend implementation for Agenda job scheduler
- 225a9f8: feat: add drain() method for graceful shutdown
- 073e62d: alpha 6.x release
- e6b3354: fix: race condition in fire-and-forget job.schedule().save() calls
- fda16c1: Simplify Job.save() to always exclude processor-managed fields
- 94f7e9b: feat: add connection ownership tracking and improve sort direction API
- f8e62ee: feat: add PostgreSQL backend package with LISTEN/NOTIFY support

## 6.0.0-alpha.0

### Major Changes

- 7b262a6: Refactor: Move MongoDB backend to separate package

### Patch Changes

- 457adf6: full agenda postgres test suite and fixes
- c946a23: feat: add legacy documentation versions for v4.x users
- 4a3f8ed: Move lastModifiedBy from backend config to Agenda-level, pass via repository method options
- f8e62ee: feat: add PostgreSQL backend package with LISTEN/NOTIFY support
- bfbeb12: Add Redis backend implementation for Agenda job scheduler
- 225a9f8: feat: add drain() method for graceful shutdown
- 073e62d: alpha 6.x release
- 94f7e9b: feat: add connection ownership tracking and improve sort direction API
- f8e62ee: feat: add PostgreSQL backend package with LISTEN/NOTIFY support
