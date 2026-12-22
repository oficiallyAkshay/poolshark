# Duties a caller needs, one by one

poolshark takes the place of an earlier private router. This list names every duty its callers used, and says for each one whether poolshark **has it**, it was **added here**, or it was **dropped, because** of the reason given. The contract (`docs/contract.md`) holds the exact rules.

## Commands and flags

| Duty | State |
|---|---|
| `run` with `--kind`, `--model`, `--text-only`, `--batchable`, `--credit-only`, `--max-tokens`, `--column`, `--caller`, `--dry-run`, `--batch-jobs`, `--json` | Has it |
| `run` with tools: `--cwd`, `--permission-mode`, `--allowed-tools`, `--disallowed-tools`, `--add-dir`, `--system`, `--timeout`, `--deny-settings`, `--env-allow` | Has it |
| `run --repo <name> --branch <branch>`: a job on a pushed branch, run by the job service | Has it (client); the service side is added here |
| `run --job-id <id>`: the caller makes the job id | Added here (C-SVC-1) |
| `api`: one versioned envelope on stdin | Has it |
| `keys [--json]` | Has it |
| `status [--json] [--pool-only]` | Has it |
| `self-test [--agent] [--role]` | Has it |
| `doctor [--json] [--repo <name>]`: the no-lane checks without a job; each no-lane run names its reason code | Added here (C-EXIT-6) |
| `collect <id>` for a batch, an intent or a detached job | Has it |
| `wait <job-id>`, `cancel <job-id>` | Has it (client); the service routes are added here |
| Exit codes 0, 1, 2, 3, 4, 5 and 10; exit 5 kept 24 hours by the request hash | Has it |
| `decide`, and `run --kind decision`, with `--type`, `--question`, `--option`, `--level`, `--state`, `--min-confidence` and a third-party decision provider | Dropped, because a caller asks for one word with a plain run: `poolshark run --kind mechanical --max-tokens 16 -- "Answer only yes or no: <question>"`, and checks the word it gets back. A run takes the same credit-first lanes, so the quick pick needs no command of its own. |
| `message <job-id> "<text>"`: text a running job reads before its next tool call | Dropped, because no script or program sends one, and it needs a hook inside every pool job. To change a running job, cancel it and send a new one. |
| `seed`: the first push of a new, empty repository through the job service | Dropped, because it is a person's one-time step that `git push` does; no program calls it. |

## The job service

| Duty | State |
|---|---|
| A service on one machine that runs jobs sent from another (`serve`) | Added here (contract section 2.4) |
| Health, detached run, poll by id, cancel, repository list | Added here |
| A bearer token and a protocol version on every request | Added here |
| Each job carries an id the caller made; the service refuses an id it has seen, also after a restart, so no job runs twice | Added here (C-SVC-1) |
| The client runs a job on its own machine only when the service never acknowledged it | Added here (C-SVC-2) |
| A named caller set to local only (`localOnlyCallers`) | Added here (C-SVC-3) |
| A repository job in a fresh worktree, pushing only its own branch | Added here (C-SVC-4) |
| A cap on running jobs (429 with Retry-After) | Added here (`service.maxConcurrent`) |
| A drain on a stop signal (503 with `draining`) | Added here |
| A cap by free memory | Dropped, because the cap on running jobs bounds the load, and a memory reading differs on each machine. |
| A hand-off to a new service process during an update, with running jobs kept | Dropped, because a restart drains, and while the service is down the client runs jobs on its own machine (C-SVC-2). |
| A route where the client reports its credit-lane runs to the service | Dropped, because each machine keeps its own running-jobs file, and key turns already spread jobs over keys. |
| A route that runs one private test bench | Dropped, because that caller runs `poolshark run` for each cell. |
| The protocol version before 1 | Dropped, because poolshark has one version. |

## The tick

| Duty | State |
|---|---|
| A tick every 15 minutes: credit readings, expiry warnings and reset claims (`poolshark tick`) | Has it |
| An install tick that updated the router from its repository and restarted the service | Filled from npm: `tick` and `poolshark update` install the newest allowed version after its checks, and the job service drains and starts again on it (C-UPD-1 to C-UPD-7). |
