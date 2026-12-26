---
"poolshark": minor
---

The gh wrapper can make each GitHub write wait for a turn from a program named in `POOLSHARK_WRITE_LIMITER`, and refuses a write that goes round it; the container image now holds gh and installs the wrapper when the job service starts.
