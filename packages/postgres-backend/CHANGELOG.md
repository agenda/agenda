# @agendajs/postgres-backend

## 4.0.0

### Patch Changes

- 796bdc4: Serialize concurrent `unique()` saves per job name and unique values. Saving the same unique job concurrently (also from different processes) could insert duplicates or compute debounce state from a stale read, because the backends looked up the matching job and wrote it in separate steps. Each backend now holds a short per-key lock around that lookup and write: a transaction-scoped advisory lock on PostgreSQL, a lock document in the `<collection>_uniqueLocks` collection on MongoDB, and a `SET NX PX` key on Redis. On MongoDB, debounced saves now also update the job they read instead of the first job matching the unique query.
- 77c1b0b: `queryJobs()` now treats `%`, `_` and `\` in `search` as literal text, same as the MongoDB and Redis backends. Before, they were passed to `ILIKE` as wildcards, so searching for `_` matched every job. The `@agendajs/testing` repository suite checks this behavior.
- dea7894: `unlockJob()` now releases a job's lock only while it is still the lock the caller holds (`job.lockedAt`), the same compare-and-set the start, `touch()` and end writes already use. Agenda calls `unlockJob()` to hand back a job it locked but will not run yet. If that lock had expired in the meantime (a slow database, clock skew between hosts) and another worker re-locked the job, the release cleared the other worker's lock, so a third worker could pick up the same job while that worker still held it. A call without `lockedAt` still unlocks unconditionally. On Redis the check and the release now run in one Lua script. The `@agendajs/testing` repository suite checks this behavior.
- Updated dependencies [dc2b21b]
- Updated dependencies [c71faf5]
- Updated dependencies [c2f32e7]
- Updated dependencies [9e47cce]
- Updated dependencies [97cf059]
- Updated dependencies [15fca2e]
- Updated dependencies [215dd8a]
  - agenda@6.3.0

## 3.0.9

### Patch Changes

- 6a9c967: Fix jobs running twice when they wait in the local queue for most of their `lockLifetime` (#1824). Every write a worker makes while holding a job's lock is now a compare-and-set on `lockedAt`: the write at job start, which also refreshes the lock so the lock lifetime counts from the start of the run; `touch()`; and the write at job end, which releases the lock. If another worker re-locked the job in the meantime, the start is skipped, `touch()` throws a `JobLockLostError`, and the end write leaves the other worker's lock and state alone. Before, the end write cleared that worker's lock, and `touch()` took it back.

  `saveJobState()` takes a new `expectedLockedAt` option and resolves to `false` when the lock is no longer held. It is implemented by the Mongo, Postgres and Redis backends; custom backends that ignore it keep working with unconditional writes.

- f4a789b: Don't wipe `failReason`, `failCount`, and `failedAt` when saving an existing job without failure state. Previously the `_id` update path overwrote those columns with NULL unconditionally, so a plain `job.save()` (which strips processor-managed fields) erased failure state the processor had recorded. The columns are now only written when the caller provides them, matching the mongo backend fix for #1811 and the redis backend.
- 5e422a4: Make `queryJobs()` paging stable when jobs share sort values. The sort now ends with the job id as a unique tiebreaker. Before, MongoDB and PostgreSQL could return jobs with equal sort values (for example all finished one-time jobs, whose `nextRunAt` is `null`) in a different order on each page, so `skip`/`limit` pages repeated some jobs and never showed others. This affected the job list in agendash, which pages on the server since its server-side sorting change.
- Updated dependencies [c94d23d]
- Updated dependencies [6a9c967]
- Updated dependencies [66b5ee2]
  - agenda@6.2.9

## 3.0.8

### Patch Changes

- d5ae838: Fix `getJobsOverview` double-counting disabled jobs. A disabled job was counted in both its computed state bucket and the `paused` bucket, so the per-state buckets summed to `total + (number of disabled jobs)`. Disabled jobs are now counted only as `paused`, consistent with the list view.
- cd5e7f4: Update only the row found by `unique()` instead of every row that matches the unique query.
- Updated dependencies [6f57ce1]
- Updated dependencies [1f4d6a5]
  - agenda@6.2.8

## 3.0.7

### Patch Changes

- 554c3ed: Cap the trailing debounce `nextRunAt` at the `maxWait` deadline. Each save rescheduled the job to `now + delay` without bounding it by `debounceStartedAt + maxWait`, so a save shortly before the deadline pushed execution past `maxWait`, breaking the documented guarantee that the job runs within `maxWait`.
- 6fa9b56: Fix leading-strategy debounce never re-firing after its window elapsed (the debounce window was never reset once the job ran)
- f75e5f4: Use column inference `ON CONFLICT (name) WHERE type = 'single'` for the single-job upsert instead of the expression form `((name))`. Both match the partial unique index on PostgreSQL, but CockroachDB rejects the expression form with a syntax error (#1731).
- 8249685: Persist `failReason`, `failCount`, and `failedAt` when a job is inserted with failure state. Previously these columns were only written on the UPDATE path, so a brand-new job saved with failure state lost it.
- Updated dependencies [09fcbef]
- Updated dependencies [a90c4ec]
- Updated dependencies [57898fa]
- Updated dependencies [ebf0f81]
- Updated dependencies [17a68fa]
- Updated dependencies [63de5c2]
- Updated dependencies [3bc8ebc]
- Updated dependencies [6d19660]
- Updated dependencies [6e691fc]
- Updated dependencies [fc7b7c1]
  - agenda@6.2.7

## 3.0.6

### Patch Changes

- b48ebef: Persist and load `startDate`, `endDate` and `skipDays` so date constraints on repeating jobs are honored (previously these fields were silently dropped — a repeating job with an `endDate` would keep running forever). The PostgreSQL backend adds the `start_date`, `end_date` and `skip_days` columns automatically on connect for existing installations.
- 8e0692d: Prevent SQL injection through `unique()` constraint keys. JSON paths are now bound as query parameters and column names are validated against the table's columns, instead of being concatenated into the SQL.
- Updated dependencies [3369032]
- Updated dependencies [a072e7b]
- Updated dependencies [d90be16]
- Updated dependencies [42d17a3]
- Updated dependencies [2b6c926]
- Updated dependencies [08b1e22]
- Updated dependencies [24e7591]
- Updated dependencies [fd01a64]
  - agenda@6.2.6

## 3.0.5

### Patch Changes

- Updated dependencies [4a3db25]
  - agenda@6.2.5

## 3.0.4

### Patch Changes

- c386cd6: Add `cancelAll()` method to remove all jobs unconditionally. Also fix Redis backend ignoring `data` filter when combined with `name` in `cancel()`.
- Updated dependencies [c386cd6]
  - agenda@6.2.4

## 3.0.3

### Patch Changes

- f9437cc: Fix outdated documentation: rename `jobs()` to `queryJobs()`, update sort values to use `'asc'`/`'desc'` strings, fix sandboxed worker example to use pluggable backend API, correct MongoDB backend package name in comparison table, and rewrite connection recovery section to be backend-agnostic.
- Updated dependencies [d365969]
- Updated dependencies [f9437cc]
- Updated dependencies [38530b6]
  - agenda@6.2.3

## 3.0.2

### Patch Changes

- 75bb2ba: Add "default" export condition to all packages to support CommonJS require()

  The exports map only specified the "import" condition, which prevented CommonJS projects from using require() to load these packages. Node.js require() matches "require" or "default" conditions, not "import". With require(esm) now stable in Node.js 20.19+, 22.12+, and 24+, adding a "default" condition allows CJS projects to consume these ESM packages directly.

- Updated dependencies [75bb2ba]
  - agenda@6.2.2

## 3.0.1

### Patch Changes

- Updated dependencies [fb05ddd]
  - agenda@6.2.1

## 3.0.0

### Patch Changes

- Updated dependencies [758cb99]
- Updated dependencies [09e7b54]
  - agenda@6.2.0

## 2.0.0

### Patch Changes

- 605ba67: bi-directional state notificatoins
- Updated dependencies [c34ae31]
- Updated dependencies [9c6843e]
- Updated dependencies [605ba67]
  - agenda@6.1.0

## 1.0.0

### Major Changes

- f8e62ee: feat: add PostgreSQL backend package with LISTEN/NOTIFY support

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

- f8e62ee: feat: add PostgreSQL backend package with LISTEN/NOTIFY support

### Patch Changes

- 457adf6: full agenda postgres test suite and fixes
- 4a3f8ed: Move lastModifiedBy from backend config to Agenda-level, pass via repository method options
- 94f7e9b: feat: add connection ownership tracking and improve sort direction API
- Updated dependencies [c23769b]
- Updated dependencies [5d53d72]
- Updated dependencies [7b262a6]
- Updated dependencies [457adf6]
- Updated dependencies [0f80e59]
- Updated dependencies [c946a23]
- Updated dependencies [4a3f8ed]
- Updated dependencies [b10bf2d]
- Updated dependencies [0aa54be]
- Updated dependencies [6420cdd]
- Updated dependencies [f8e62ee]
- Updated dependencies [bfbeb12]
- Updated dependencies [225a9f8]
- Updated dependencies [073e62d]
- Updated dependencies [e6b3354]
- Updated dependencies [fda16c1]
- Updated dependencies [ce647d2]
- Updated dependencies [94f7e9b]
- Updated dependencies [f8e62ee]
  - agenda@6.0.0

## 1.0.0-alpha.0

### Major Changes

- f8e62ee: feat: add PostgreSQL backend package with LISTEN/NOTIFY support

### Minor Changes

- f8e62ee: feat: add PostgreSQL backend package with LISTEN/NOTIFY support

### Patch Changes

- 457adf6: full agenda postgres test suite and fixes
- 4a3f8ed: Move lastModifiedBy from backend config to Agenda-level, pass via repository method options
- 94f7e9b: feat: add connection ownership tracking and improve sort direction API
- Updated dependencies [7b262a6]
- Updated dependencies [457adf6]
- Updated dependencies [c946a23]
- Updated dependencies [4a3f8ed]
- Updated dependencies [f8e62ee]
- Updated dependencies [bfbeb12]
- Updated dependencies [225a9f8]
- Updated dependencies [073e62d]
- Updated dependencies [94f7e9b]
- Updated dependencies [f8e62ee]
  - agenda@6.0.0-alpha.0
