---
"agenda": patch
---

Fix `job.schedule('tomorrow at noon')` landing a day late when called the evening before clocks go forward (and later the same day early on fall-back day). Calendar-day phrases now resolve to the adjacent calendar date instead of a fixed 24-hour offset.
