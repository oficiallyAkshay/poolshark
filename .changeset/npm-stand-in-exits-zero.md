---
"poolshark": patch
---

The test build of a fresh copy now passes: a bare `node --test` of the whole repository ran the npm stand-in with no command, which exited 1. The stand-in now exits 0 with no command, so `poolshark update` to this release builds on a machine that runs the full test build.
