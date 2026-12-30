---
"agenda": patch
---

Fail a forked job when its child process is killed by a signal, for example by the operating system when it runs out of memory. Before, such a job was reported as successful: `success` was emitted, `backoff` did not retry it, and `removeOnComplete` removed it.
