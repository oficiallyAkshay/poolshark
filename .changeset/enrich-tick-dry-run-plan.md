---
"poolshark": patch
---

`poolshark tick --dry-run --json` now lists the resets it would claim in `planned`, also when `claims.enabled` is false, so you can check the plan before you switch claims on. A tick without `--dry-run` is unchanged.
