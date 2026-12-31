# Duties a caller needs, one by one

poolshark takes the place of an earlier private router. It was compared again on 2026-12-31, by what each did, with the last version of that router that ran and with what the pass-on command did itself. This list names every duty its callers used, and says for each one whether poolshark **has it**, it was **added here**, or it was **dropped, because** of the reason given. The contract (`docs/contract.md`) holds the exact rules.

## Commands and flags

| Duty | State |
|---|---|
| `run` with `--kind`, `--model`, `--text-only`, `--batchable`, `--credit-only`, `--max-tokens`, `--column`, `--caller`, `--dry-run`, `--batch-jobs`, `--json` | Has it |
| `run` with tools: `--cwd`, `--permission-mode`, `--allowed-tools`, `--disallowed-tools`, `--add-dir`, `--system`, `--timeout`, `--deny-settings`, `--env-allow` | Has it |
| `run --repo <name> --branch <branch>`: a job on a pushed branch, run by the job service | Has it (client); the service is not part of this package |
| `run --job-id <id>`: the caller makes the job id | Added here (C-SVC-1) |
| `api`: one versioned envelope on stdin | Has it |
| `keys [--json]` | Has it |
| `status [--json] [--pool-only]` | Has it |
| `self-test [--agent] [--role]` | Has it |
| `doctor [--json] [--repo <name>]`: the no-lane checks without a job; each no-lane run names its reason code | Added here (C-EXIT-6) |
| `collect <id>` for a batch, an intent or a detached job | Has it |
| `wait <job-id>`, `cancel <job-id>` | Has it (client); the service is not part of this package |
| Exit codes 0, 1, 2, 3, 4, 5 and 10; exit 5 kept 24 hours by the request hash | Has it |
| `decide`, and `run --kind decision`, with `--type`, `--question`, `--option`, `--level`, `--state`, `--min-confidence` and a third-party decision provider | Dropped, because a caller asks for one word with a plain run: `poolshark run --kind mechanical --max-tokens 16 -- "Answer only yes or no: <question>"`, and checks the word it gets back. A run takes the same credit-first lanes, so the quick pick needs no command of its own. |
| `message <job-id> "<text>"`: text a running job reads before its next tool call | Dropped, because no script or program sends one, and it needs a hook inside every pool job. To change a running job, cancel it and send a new one. |
| `seed`: the first push of a new, empty repository through the job service | Dropped, because it is a person's one-time step that `git push` does; no program calls it. |

## What the earlier router gained after the first list

| Duty | State |
|---|---|
| Live steps: each step a job on the service takes is one stderr line, told once | Has it (`[<name>] job <id>: <step>`). `run --steps`, which the engine's remote slots send, is accepted and changes nothing, so no call is repeated without it. |
| The real reason when no lane takes a job, in place of "no lane" | Has it (C-EXIT-6): the `lane=none` line names one reason code and the service's own words. |
| A second read of the job service token, past any kept copy, when the service refuses the first | Added here (C-SVC-11): once per send, and only when the second read differs from the first. |
| A job that names no model is refused | Added here (C-FLG-4), as the setting `requireModel`, off by default: a settings file turns it on. |
| A check of a job's text against private words | Added here (C-FLG-5), as the setting `privateWordsFile`: the user's own file of patterns, kept outside the package. The public package holds no word. |
| `status <id>` and `sheet`, which the engine's remote slots may ask | Dropped, because the engine composes a sheet itself when a command does not know the word, and reads a job with `wait` and `collect`. |
| The batch call and the quick pick of the pass-on command | Has it: `run --batchable` and `--batch-jobs`; the quick pick is a plain `run` (see `decide` above). |

## The job service

The service moved out of this package ([The job service moved](job-service.md)). The client stays.

| Duty | State |
|---|---|
| Each job carries an id the caller made, and an id the service has seen is never sent again | Added here (C-SVC-1) |
| The client runs a job on its own machine only when the service never acknowledged it | Added here (C-SVC-2) |
| A named caller set to local only (`localOnlyCallers`) | Added here (C-SVC-3) |

## The tick

| Duty | State |
|---|---|
| A tick every 15 minutes: credit readings, expiry warnings and reset claims (`poolshark tick`) | Has it |
| An install tick that updated the router from its repository | Filled from npm: `tick` and `poolshark update` install the newest allowed version after its checks (C-UPD-1 to C-UPD-7). |
