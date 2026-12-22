---
"poolshark": patch
---

A text job runs on your OpenAI API keys when it asks with `--provider openai` or an OpenAI column; no other job is sent to a paid key. Keys take turns, a refused key is skipped, a call that may have been billed is never sent again, and the run line states the cost or `not reported`. A Codex job runs on a key only with `codexJobs` in the source.
