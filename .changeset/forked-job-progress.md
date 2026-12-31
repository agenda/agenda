---
"agenda": patch
"@agendajs/testing": patch
---

Keep the progress that a forked job reports with `touch(progress)`. The child process saved it, but the parent process overwrote it with its own value when the job finished.
