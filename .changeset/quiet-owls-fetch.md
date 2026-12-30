---
'agenda-rest': patch
---

Do not send a body with a `GET` or `HEAD` webhook request, because `fetch()` rejects it
