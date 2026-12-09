---
"@agendajs/testing": minor
"agenda": patch
---

Publish the backend conformance suites as `@agendajs/testing`, so custom backends can run the same tests as the official ones. Install it as a dev dependency together with `vitest`. Its release versions match `agenda`.

`agenda` no longer declares the `agenda/testing` export. It pointed at files that were never included in the published package, so it only worked inside the Agenda repository.
