# @agendajs/testing

## 6.3.0

### Minor Changes

- dc2b21b: Publish the backend conformance suites as `@agendajs/testing`, so custom backends can run the same tests as the official ones. Install it as a dev dependency together with `vitest`. Its release versions match `agenda`.

  `agenda` no longer declares the `agenda/testing` export. It pointed at files that were never included in the published package, so it only worked inside the Agenda repository.

### Patch Changes

- 77c1b0b: `queryJobs()` now applies `name` (or `names`) and `search` together. Before, the search pattern overwrote the name filter, so searching in Agendash with a job selected returned matching jobs of every name. The `@agendajs/testing` repository suite checks this behavior.
- 77c1b0b: `queryJobs()` now treats `%`, `_` and `\` in `search` as literal text, same as the MongoDB and Redis backends. Before, they were passed to `ILIKE` as wildcards, so searching for `_` matched every job. The `@agendajs/testing` repository suite checks this behavior.
- dea7894: `unlockJob()` now releases a job's lock only while it is still the lock the caller holds (`job.lockedAt`), the same compare-and-set the start, `touch()` and end writes already use. Agenda calls `unlockJob()` to hand back a job it locked but will not run yet. If that lock had expired in the meantime (a slow database, clock skew between hosts) and another worker re-locked the job, the release cleared the other worker's lock, so a third worker could pick up the same job while that worker still held it. A call without `lockedAt` still unlocks unconditionally. On Redis the check and the release now run in one Lua script. The `@agendajs/testing` repository suite checks this behavior.
