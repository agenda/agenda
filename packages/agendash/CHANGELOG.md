# agendash

## 9.0.0

### Patch Changes

- Updated dependencies [dc2b21b]
- Updated dependencies [c71faf5]
- Updated dependencies [c2f32e7]
- Updated dependencies [9e47cce]
- Updated dependencies [97cf059]
- Updated dependencies [15fca2e]
- Updated dependencies [215dd8a]
  - agenda@6.3.0

## 8.2.7

### Patch Changes

- 4e90629: Sort the job list on the server. The API always sorted by `nextRunAt` (desc) and returned 50 jobs, and clicking a column only re-sorted those 50 in the browser. On the "All jobs" page this could show only jobs due far in the future (for example every row "5 days ago") and hide jobs that ran recently (#1802). Column clicks now pass `sortBy` (`name`, `nextRunAt`, `lastRunAt`, `lastFinishedAt`) and `sortDir` (`asc`/`desc`) to `/api`, so the database sorts all jobs before paging. Without these parameters the API keeps its previous `nextRunAt` desc order.
- Updated dependencies [c94d23d]
- Updated dependencies [6a9c967]
- Updated dependencies [66b5ee2]
  - agenda@6.2.9

## 8.2.6

### Patch Changes

- Updated dependencies [6f57ce1]
- Updated dependencies [1f4d6a5]
  - agenda@6.2.8

## 8.2.5

### Patch Changes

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

## 8.2.4

### Patch Changes

- ca44630: Correct the middleware factory names in the README examples (`createExpressMiddleware`, `createKoaMiddleware`, `createFastifyPlugin`, `createHapiPlugin` — the previously documented unprefixed names do not exist) and drop an unused `koa-router` import from the Koa example. Patch release so the corrected README reaches the npm package page.
- b9c4768: Replace deprecated dependency `koa-router` with `@koa/router`
- Updated dependencies [3369032]
- Updated dependencies [a072e7b]
- Updated dependencies [d90be16]
- Updated dependencies [42d17a3]
- Updated dependencies [2b6c926]
- Updated dependencies [08b1e22]
- Updated dependencies [24e7591]
- Updated dependencies [fd01a64]
  - agenda@6.2.6

## 8.2.3

### Patch Changes

- Updated dependencies [4a3db25]
  - agenda@6.2.5

## 8.2.2

### Patch Changes

- 8335748: Show job fail reason directly in the job list table instead of only in tooltips and raw data. Replace the mobile card view with a single responsive table for consistent UI across all screen sizes. Improve the job detail dialog to display fail reasons in a scrollable block and show failure info even after retries.
- Updated dependencies [c386cd6]
  - agenda@6.2.4

## 8.2.1

### Patch Changes

- 1fe985c: Convert framework optionalDependencies (Express, Koa, Fastify, Hapi) to optional peerDependencies so consumers only resolve the framework they already use. Added Koa 3.x support.

## 8.2.0

### Minor Changes

- c0fb87e: Add retry action to rerun existing failed jobs without creating a new job

## 8.1.2

### Patch Changes

- Updated dependencies [d365969]
- Updated dependencies [f9437cc]
- Updated dependencies [38530b6]
  - agenda@6.2.3

## 8.1.1

### Patch Changes

- 75bb2ba: Add "default" export condition to all packages to support CommonJS require()

  The exports map only specified the "import" condition, which prevented CommonJS projects from using require() to load these packages. Node.js require() matches "require" or "default" conditions, not "import". With require(esm) now stable in Node.js 20.19+, 22.12+, and 24+, adding a "default" condition allows CJS projects to consume these ESM packages directly.

- Updated dependencies [75bb2ba]
  - agenda@6.2.2

## 8.1.0

### Minor Changes

- 045fe5e: CVE-2026-25128 by overriding fast-xml-parser to ^5.3.4 in root package.json

### Patch Changes

- fb05ddd: fix failed jobs
- Updated dependencies [fb05ddd]
  - agenda@6.2.1

## 8.0.1

### Patch Changes

- Security: Fix CVE-2026-25128 (fast-xml-parser RangeError DoS) via pnpm override to ^5.3.4

## 8.0.0

### Patch Changes

- Updated dependencies [758cb99]
- Updated dependencies [09e7b54]
  - agenda@6.2.0

## 7.0.0

### Minor Changes

- 605ba67: bi-directional state notificatoins
- 71cd27d: keyboard events

### Patch Changes

- 4df1f8f: add progress bar
- Updated dependencies [c34ae31]
- Updated dependencies [9c6843e]
- Updated dependencies [605ba67]
  - agenda@6.1.0

## 6.0.1

### Patch Changes

- e784be4: relative path for assets

## 6.0.0

### Minor Changes

- 7e2eaa1: Modernize Agendash frontend with Vue 3 + Vite

### Patch Changes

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

## 6.0.0-alpha.0

### Patch Changes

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
