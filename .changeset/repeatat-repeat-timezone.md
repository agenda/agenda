---
"agenda": patch
---

Honor `repeatTimezone` for `repeatAt` jobs: the `repeatAt` wall-clock time is now resolved in the configured timezone instead of the server's local timezone, matching how cron-based repeats already treat `repeatTimezone`. A time that already passed today in that timezone rolls to tomorrow, and an invalid timezone now throws instead of silently scheduling in server time.
