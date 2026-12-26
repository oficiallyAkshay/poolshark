---
"poolshark": patch
---

The job service frees a job's slot even when the last write of its record fails, and removes done job records 14 days after they end.
