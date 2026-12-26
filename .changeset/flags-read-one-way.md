---
"poolshark": patch
---

Every command reads `--flag=value` the same as `--flag value`, so `report --remaining=5` and `resets claim 1 --grant=<id>` now work. A flag that takes a value, given twice, exits 2 and names the flag, so a second `--disallowed-tools` list can no longer replace the first. `poolshark help` now lists every `run` flag.
