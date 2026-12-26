---
"poolshark": patch
---

`gh` keeps working after `brew upgrade gh`: the wrapper's `gh-real` follows the link Homebrew keeps current, not one version. A `gh-real` that does not run is a `doctor` warning, and `poolshark gh install` repairs it.
