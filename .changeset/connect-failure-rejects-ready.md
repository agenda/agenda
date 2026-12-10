---
"agenda": patch
---

Report a failed backend `connect()`. Before, the rejection was not handled: `agenda.ready` and every call waiting for it (`start()`, `every()`, `now()`, ...) waited forever, the constructor callback was never called, and Node.js reported an unhandled rejection, which ends the process by default. Now `agenda.ready` rejects with the connect error, so do the calls waiting for it, the constructor callback receives the error, and Agenda emits an `error` event.
