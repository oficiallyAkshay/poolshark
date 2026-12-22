# Clean-machine pass report

Pass 1 (packed 0.1.0, empty home): install, help, status, first job, doctor, keys, credit, resets, tick, self-test, Codex, OpenAI, 1Password, serve, update and back, gh install, remove.

| # | Finding | Fix | Pass 2 |
|---|---|---|---|
| 1 | `gh install` on a clean machine rewrote the gh on PATH with no GitHub App group set up | refuse a group with no app, exit 2, gh left as it is; guide shows the group file | closed |
| 2 | `update` never installed a version: npm audit signatures found no dependency in the install folder | install folder holds a package.json; live: 0.1.0 -> 0.5.0 and back | closed |
| 3 | README did not say how to remove Pool Shark | one line added | closed |

readmerlin v1.2.0 check --pages: pass 1 0 fails / 24 warnings; pass 2 0 fails / 25 warnings, 15 files.
README commands run: install, status (output matches), first job (exit 3, one lane=none line), update, update --back.
