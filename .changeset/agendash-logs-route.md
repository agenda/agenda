---
"agendash": patch
---

Add the `/api/logs` route to the Koa, Fastify and Hapi middlewares. Only the Express middleware had it, so with the other frameworks the Logs view was always empty, even when logging was enabled.
