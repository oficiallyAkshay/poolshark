---
"poolshark": patch
---

With no claude path in the config, `self-test` and agent jobs now find claude on PATH and its agent SDK beside it, and the job service's health check looks claude up without starting it.
