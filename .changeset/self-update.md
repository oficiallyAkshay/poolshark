---
"poolshark": minor
---

Pool Shark installs its own fixes and features: `poolshark update` (also run by `tick`) checks npm's integrity value and provenance, runs the new version's self-test, switches, and goes back by itself when the new version does not start. `update --check` only says what it would do and `update --back` goes back by hand. Set `"updates": "off"` to opt out, or a version to pin it. A major version only shows a notice in `status`.
