---
"agenda": patch
---

Parse unknown priority names as normal priority instead of returning inherited `Object.prototype` members such as `toString` or `__proto__` as the job priority. Non-finite numeric priorities also fall back to normal.
