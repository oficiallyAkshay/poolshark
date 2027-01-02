# poolshark: the public contract

This file fixes the public interface of poolshark. A change to a line here is a new decision by the maintainer, never a side effect of a build. Each line has an id (`C-<area>-<n>`). The parity table at the end maps every behaviour to the ids and the test files.

Scope: the command, the column config, the status JSON, the event and run lines, the `api` envelope, `lend` and `report`, and the three adapter interfaces. The job service client is in this contract (section 2.4); the service it calls is not; how a person places machines and roles is not.

## 1. Column order (replaces a decision)

- C-ORD-1. The default Claude column `claude-text` is: tier 1 credit keys, tier 2 the subscription pool, tier 3 a free reset (action). Every column is configurable (C-CFG-1).
- C-ORD-2. The column is configurable; the default is credit keys first, then the pool, and then resets.
- C-ORD-3. The default is credit first. A user who wants pool first writes that order in the column config; no flag is needed.
- C-ORD-4. `claude-agent` is credit agent lane (read-only tools), then the pool. A judgment job with tools uses the pool tier only. A credit-only job has no pool tier. A job kind that may not use credit maps to a column with no credit tier.

## 2. The command

Name: `poolshark`. A shim named by the user keeps old callers working (C-PAR-10). The help text is `poolshark help`, `--help` or `-h` before any `--`; it exits 0. `poolshark --version` or `-v` prints the package version and exits 0, before any config is read.

### 2.1 Commands

| Command | Does | Output on stdout |
|---|---|---|
| `run` | Routes one job through its column and runs it | the answer; with `--json`, one pretty JSON run record plus `result` and `reason` |
| `api` | One versioned envelope on stdin to the fixed origin (section 5) | one JSON header line, then the reply body unchanged |
| `status` | Reads state; never claims, never spends, never deletes | text, or the status JSON with `--json` (section 4) |
| `tick [--json] [--dry-run]` | Evaluates reset rule 2, the grant readings and the expiry warnings, repairs the faults of section 13 (`--dry-run` only lists them), and deletes each batch intent file last written over 24 hours ago that is done, failed or does not parse; run every 15 minutes. `--dry-run` claims nothing, deletes nothing and writes no event, also when claims are off | one JSON line `{at, claimed:[...], warnings:[...], readings:[...]}` with `--json`, plus `planned:[{account, grant, rule}]` (the resets it would claim) with `--dry-run`, `repairs:[{fault, state, detail, action?}]` when a fault was found, and in ask mode `requested:[<id>]` (the requests this tick made) and `request` on each planned entry; else text |
| `lend <group> [--repo ...] [--permissions ...] [--caller ...]` | Lend-a-key: returns one lease (section 6) | one JSON line |
| `report <lease>` | Sends the budget a caller read (section 6) | none; exit code only |
| `gh install [--bin <path of gh>] [--group <name>]`, `gh remove [--bin <path of gh>]` | Writes the gh wrapper in its own folder, `<stateDir>/bin`, and the login profile line that puts that folder first on `PATH`, or deletes both (C-LND-9). Each is safe to run twice | one line that says what is in place |
| `gh calls [--since <window>] [--json]` | Totals of the gh wrapper's call log (C-LND-13) over the last `<window>` (a number with s, m or h; default 24h): calls by kind and by token, the login's share in percent, and the time of the first line the log holds. A window that starts before that line says it is incomplete (JSON `complete: false`) | the totals as text, or one JSON line |
| `gh check <owner/name> <number> [--json]` | Reads one pull request through the installed wrapper (`gh pr view`, number only) and then the call log (C-LND-13). Exit 0 and `ok: pull request read with a lent token (app:<pool name>)` only when the call log holds a pull request read answered by a lent app token; exit 1 and `not lent: ...` when the login answered (with its why), the wrapper wrote no line or the read failed; exit 2 for a bad repository or number. Prints no token, title or body | one line, or one JSON line |
| `resets` | `list [--json]`; `claim <account> [--grant <id>] [--json]` (by hand); `requests [--json]`, `approve <id> [--json]` and `reject <id> [--json]` (the reset requests of `claims.mode: "ask"`, section 3.3) | text or JSON |
| `credit` | Credit left per org (section 4.3); `--json` | text or JSON |
| `telemetry [on\\|off]` | Shows, or sets, whether the anonymous usage numbers may be sent (`docs/telemetry.md`); with no word, asks once in a terminal, default no | one line |
| `keys` | Are all credit keys spent; `--json` | text; with `--json` `null` (not every key spent) or `{"until": <time or null>}`; with no credit key, "no credit key found" and the key name pattern, or `{"keys": 0}` with `--json` |
| `collect <id>` | Reads a pending batch (intent id or `msgbatch_` id) or a detached job id; `--batch-timeout <d>`, `--json` | the answer; the id while pending |
| `wait <job-id>` | Waits on a detached job; `--batch-timeout <d>` (default 30m), `--json` | one line, or `{job_id, state, detail}` |
| `cancel <job-id>` | Stops a detached job, or a repository job running on this machine (C-JOB-1); `--json` | one line, or the service's JSON |
| `self-test` | Checks code and environment; `--json`, `--agent`, `--role production\|dev` | rows, or one last-line JSON with `code` and `environment` lists |
| `doctor` | Why a run would find no lane, without a job: the job service answers, its token is present, its repository list (`--repo <name>`: that one is on it), free accounts; `--json`. Read only: GET requests and one secret read, nothing written. Then one row for each fault a machine repairs by itself (section 13): one row `ok repairs: no fault found in 8 checks` on a healthy machine. `--fix` repairs the faults it lists now | four lines `ok   <check>: ...` or `FAIL <check>: <what failed>. Next: <one step>`; with `--json`, `{ok, checks: [{name, ok, code, detail}]}`; repair rows never change the exit code |

- C-CMD-1. `wait`, `cancel` and detached `collect` talk to a job service. They refuse with exit 2 when no service is configured, except `cancel` of a repository job this machine runs (C-JOB-1). The client ships in this package (section 2.4); the service does not. Every request the client sends ends at once on a stop signal, or after its 30-second timeout.
- C-CMD-2. There is no `decide`, `message`, `seed` or `credit-running` command, and no `decision` kind: `docs/duties.md` gives each reason. A one-word answer is a plain `run` that asks for one word.
- C-CMD-3. An unknown command or argument exits 2. A usage error on a known command prints the error and that command's usage line on stderr; an unknown command prints the error and the whole help text. A command with no name exits 2.
- C-CMD-4. `status` accepts only `--json` and `--pool-only`. `keys` accepts only `--json`. `api` accepts no argument. `tick` accepts only `--json` and `--dry-run`; `credit` and `resets list` only `--json` (plain `resets list` with no login prints `no login: ...`, never an empty line); `resets claim <account>` only `--grant <id>` and `--json`; `resets requests` only `--json`; `resets approve <id>` and `resets reject <id>` only `--json`; `lend` one group, `--repo <owner/name,...>`, `--permissions <name=read|write,...>`, `--caller <name>` and `--keep <name>`; `report` one lease, `--remaining <n>` and `--reset-at <time>`. `gh install` accepts only `--bin <path>`, `--group <name>`, `--merge-caller <name>` and `--merge-group <name>`; `gh remove` only `--bin <path>`; `gh calls` only `--since <window>` and `--json`; `gh check` only `--json`. Plain `status` ends with one `warning: <text>` line per warning; plain `credit` gives the reason an org was not read.

### 2.2 `run` flags

`poolshark run --kind <kind> [flags] -- "<prompt>"`. The prompt is the words after `--`, else stdin; with both, the prompt, a blank line, then stdin.

| Flag | Value | Rule |
|---|---|---|
| `--kind` | kind name | Required. `mechanical`, `judgment`, or a kind in config `kinds`. `decision` is not a kind |
| `--model` | model id | `[A-Za-z0-9._[\]-]+`. A short name (`sonnet`, `opus`, `haiku`, `fable`) matches any id of its family |
| `--cwd` | folder | Working folder of a job with tools |
| `--resume` | Claude session id | The job goes on in that session, with its prompt as the next message (C-RUN-4). Only a `judgment` job on a Claude login of this machine; not with `--repo`, `--detach`, `--text-only`, `--credit-only`, `--batchable` or another provider |
| `--permission-mode` | mode name | `[A-Za-z][A-Za-z-]*`, for example `acceptEdits` |
| `--allowed-tools` | list | Tool grant |
| `--add-dir` | folder | Extra folder |
| `--system` | file | System prompt file; unreadable is exit 2 |
| `--max-tokens` | 1 to 128000 | Whole number |
| `--timeout` | minutes | Whole number, 1 to 720 |
| `--batch-timeout` | `30m`, `90s`, `2h`, or bare seconds | At most 12h |
| `--repo`, `--branch` | name | Go together; run through the job service, or on this machine when no service is set (C-JOB-1). Repo `[A-Za-z0-9][A-Za-z0-9._-]{0,99}`; a `git push` to another branch in the prompt is refused |
| `--provider` | `claude`, `codex` or `openai` | The provider the job asks for (section 3.4). `codex` needs a `codex-logins` source and `openai` an `openai-keys` source; each picks its own column, and does not go with a `--column` of another provider |
| `--caller` | short name | `[A-Za-z0-9._:/-]{1,80}`; goes on every event and run line |
| `--job-id` | 12 lower-case hex characters | The id the job service knows the job by; made by the caller. Without it the client makes one |
| `--detach` | boolean | Returns with exit 4 and the job id once the job service took the job; a later stop of the caller leaves that job running. Exit 2 with no service set. A lane on this machine that takes the job runs it to its end as usual |
| `--deny-settings` | file | One JSON object holding only a `permissions` block |
| `--disallowed-tools` | list | Added after the built-in disallowed list |
| `--env-allow` | comma list | Each name must be on the config `envAllow` list |
| `--batch-jobs` | whole number from 1 | With `--dry-run` only: does a batch of that size fit the pool room |
| `--batchable` | boolean | The job may run as a one-request batch |
| `--credit-only` | boolean | Never the pool; only with kind `mechanical` or `--text-only`, and no tool flags |
| `--text-only` | boolean | No tools, no folders; not with `--cwd`, `--permission-mode`, `--allowed-tools`, `--add-dir`, `--repo` |
| `--dry-run` | boolean | Prints the plan (lanes, skipped lanes) and starts nothing; exit 0 with a step, 3 with none (1 when `--credit-only`) |
| `--json` | boolean | Machine output |

- C-FLG-1. Both `--flag value` and `--flag=value` are accepted, on `run` and on every command of C-CMD-4. A flag that takes a value, given twice, is refused (exit 2) with `--<flag> is given twice` (`test/engine/run-cli.test.mjs`, `test/cli.test.mjs`). `--lane` is refused (exit 2): the lane is chosen from the job. `poolshark help` names every `run` flag.
- C-FLG-4. The setting `requireModel` (true or false, default false): when true, a Claude job whose `--model` and settings give no model is refused before any lane, exit 10, `refused: the job names no model and the settings give none (requireModel is on)`. Test: `test/engine/job-rules.test.mjs`.
- C-FLG-5. The setting `privateWordsFile` (an absolute path, default none): one regular expression a line, case-insensitive; blank lines and lines starting with `#` are skipped. A job whose prompt or `--system` text matches one is refused before any lane, exit 10, and the line names only the line number, never the pattern or the text. A file that cannot be read, or a line that is no pattern, refuses the job as well. The package ships no pattern. Test: `test/engine/job-rules.test.mjs`.
- C-FLG-6. `run --steps` is accepted and changes nothing: the steps of a job on the service already go to stderr, each told once (C-SVC-7).
- C-FLG-2. The caller guard is a plug-in point, filled the same way a private adapter plugs in (C-ADP-5): an engine provider `callerGuard(job, { config, env, cwd, home })`. The route: import `run` from the package's `src/cli.mjs` and call `run(process, { engine: { callerGuard } })`; the `engine` object is merged over the wired providers. The guard answers null, `{ refused: <why> }` or `{ board: true }`. A refused job exits 10 with `refused: <why>` before any lane, and a run line is still written; a `board` answer runs a judgment job with nothing to read as text, as a `run:<id>` caller does. The public package ships no guard: the board-session guard lives in the private layer. A setup folder fills the same point with no code of its own: its `callerGuard` plug-in (C-SET-2).
- C-FLG-3. stderr carries one status line per run: `[poolshark] lane=<lane> key=<name>|account=<n> model=<m> cost=<usd|not reported>`, then a line for the end state (`job failed: ...`, `settled: ... It may be billed; do not re-run`, `lane=none reason=<code> <sentence> (<what each lane said>)`, `still processing: collect with poolshark collect <id>`). A job that asked for Codex or OpenAI adds ` provider=<codex|openai> asked=<flag|column>` to the first line. An OpenAI job's first line names the key (`key=<name>`) and its cost (C-OAI-5).

### 2.3 Exit codes

| Code | Meaning |
|---|---|
| 0 | Done |
| 1 | Failed. For `api`: outcome unknown, may be billed |
| 2 | Usage or config fault |
| 3 | No lane has room (or the environment cannot serve, for `self-test`) |
| 4 | Batch or detached job pending: collect later |
| 5 | Settled, may be billed: do not re-run. Kept 24 hours by request hash |
| 10 | Refused, not billed |

- C-EXIT-6. A run that ends with no lane names its cause with one code from a fixed list, on the `lane=none` line: `unreachable` (the job service does not answer, or no job service is set up for a `--repo` job), `no-token` (the service token is missing or refused), `repo-not-listed` (the service does not hold the `--repo` repository), `accounts-full` (every account and key here, or the service at capacity, has no room; also any cause on this machine alone), `draining` (the service is restarting). A machine with no `cswapPath` and no `ownLogin` has no logins: the plan, `status` and `doctor` say `no logins are set up: the config names no cswapPath`, never that a limit is reached (test: `test/engine/planner.test.mjs`). The cause the job service gave wins over this machine's. Exit codes do not change: 3 for no lane; a `--repo` job the service refuses stays exit 1, with the `lane=none reason=repo-not-listed` line in place of `job failed`. On the `accounts` row, `doctor` uses two codes of its own, never printed on a `lane=none` line: `no-logins` (no `cswapPath` and no `ownLogin`; the step names the `cswapPath` setting) and `accounts-unreadable` (the account list could not be read; the step says to run the account list command by hand or check the job service); `accounts-full` stays for no account with room. `doctor` exits 0 when all four checks pass, else 3. A service that answers its health check as not ready (503) fails the service check with what it lists as failed (`answers but is not ready: git does not start`), never `does not answer` (test: `test/engine/doctor.test.mjs`). A fifth line, `gh`, tells the state of the gh wrapper (C-LND-9) and never changes the exit code: `ok   gh: ...`, or `warn gh: ...` when the wrapper is in the place of `gh` (the earlier layout), another `gh` comes first on `PATH`, the real gh it runs does not run or is pinned to one Homebrew gh version (`<prefix>/Cellar/gh/<version>/bin/gh`) while `<prefix>/opt/gh/bin/gh` runs, or a `gh-real` of the earlier layout is left beside a `gh` a package manager wrote again (`warn: true` on the row with `--json`).
- C-EXIT-1. `status`, `keys`, `credit` and `tick` exit 0 on any read, including a read with warnings; a source that cannot be read is a field in the output, not an exit code.
- C-EXIT-2. `self-test` exits 1 on a code fault and 3 on an environment fault.
- C-EXIT-3. `lend` exits 0 with a lease, 3 when no app in the column has room, 2 on usage or a bad column name. `report` exits 0 when recorded, 2 on usage or an unknown or expired lease.
- C-EXIT-4. `wait` exits 0 done, 4 pending (the 30-minute cap or the timeout is a pending state), 1 on a lost lane or a failure. `cancel` exits 0 or 1.
- C-JOB-1. With no `remote` block, `run --repo <name> --branch <branch>` runs on this machine as a job runner (`docs/job-runner.md`): it takes the lane with room, runs the agent in a fresh clone of the branch from the `origin` of its folder, lets the job push only that branch, and pushes the job's unpushed commits to it after an ok run. A stderr line `job <id> is running` names the job; `cancel <id>` stops its process group. Exit 0 done, 2 a call it does not take (no `--branch`, a folder of another repository, a branch not pushed, `main` or `master`), 3 no room, 1 a failed job. Test: `test/engine/repo-job.test.mjs`.
- C-EXIT-5. A fatal fault in the command itself prints `[poolshark] fatal: <message up to 300 chars>` and exits 1.

### 2.4 The job service client

Another machine can run this machine's jobs: set `role: "dev"` and `remote: { url, tokenField }`, or `remote: { urls: [...], tokenField }` for several service machines. The service that takes the jobs is not part of this package (`docs/job-service.md`). Every request but `GET /health` sends the bearer token and protocol version 1. The client calls these routes.

| Route | What the client reads |
|---|---|
| `GET /health` | 200 `{ok, draining}`, plus `providers` when the service runs more than Claude; 503 `{ok: false, draining, failed: [why]}` |
| `POST /run` | Sends `{protocol, jobId, kind, prompt, detach, model?, timeoutMin?, caller?, maxTokens?, textOnly?, repo?, branch?, permissionMode?, provider?}`. 202 takes the job; 409 `{seen: true}`; 429 at capacity, or with `{code: "machine-busy"}`; 503 `{draining: true}`; 422 `{code: "repo-not-listed"}`; 401 for a wrong token; 426 for an old client |
| `GET /version` | `{waits?, callOptions?}`: `waits: true` when the service can hold a question about a job; `callOptions` lists the options it honours for a job with no repository (`maxTokens`, `textOnly`) |
| `GET /jobs/<id>?steps=1[&waitMs=<up to 20000>]` | 202 `{status, steps?}` while `queued` or `running`, then the stored answer `{jobId, exitCode, result, reason, lane, account, model, usage?, cost?}`; 404 for an id it does not know |
| `POST /jobs/<id>/cancel` | `{state}` |
| `GET /repos` | `{repos: [names]}` |
| `GET /room` | `{accounts, free}`, for `doctor` |

- C-SVC-1. The caller makes the job id. An id a service has seen is never sent again.
- C-SVC-2. The client runs a job on its own machine only when the service never acknowledged it (no 202): unreachable, restarting, at capacity, or refused. After a 202, or after a request that left with no answer, the job is the service's (exit 1 or 5), never another lane. An id the service has seen ends with exit 5 and the `collect` line. A repository job sent to a service never runs on the client.
- C-SVC-5. With several service machines (`remote.urls`), the client tries them in order and sends the job to the first that takes it. A machine that is unreachable, restarting, full, busy or that refuses the token did not take the job, so the next is tried; only the last is waited on. After a 202, or a request that left with no answer, the job belongs to that machine and is never sent to another. An id any machine has seen is never sent again. `collect`, `wait` and `cancel` ask the machines in order and use the first that knows the id. The reason a job is not taken (no room, wrong token, not reachable, repository not listed) is the one of the last machine tried, with the count of the others. The client tells each step of a job on stderr as `job <id>: <step>`.
- C-SVC-7. The client asks for the job at once. When `/version` says `waits: true`, each later question carries `waitMs` and the service answers when the job ends, or at the end of that time. Any other service is asked again after 1, 2, 4, 8, 16 and then every 20 seconds.
- C-SVC-8. SIGINT or SIGTERM to a `run` whose job is on the service stops that job through the cancel route, within 5 seconds in all, and the run ends with exit 5. A line on stderr says that the job was stopped, had already ended, or could not be stopped. A job sent with `--detach` is left running. A client killed with SIGKILL can stop nothing: `cancel <id>` does.
- C-SVC-9. `--max-tokens` and `--text-only` go only to a service that lists them in `callOptions`; with none, the job is not sent and the next lane takes it. `--max-tokens` with `--repo` is never sent. `--caller` is always sent. `--batchable` and `--batch-timeout` allow a slower, cheaper way and do not keep a job off the service: it runs there at once, and a line on stderr says so.
- C-SVC-10. `run --json` and `collect --json` of a service's job hold the `model`, the token counts and `total_cost_usd` when the service gave `model`, `usage` and `cost`.
- C-SVC-6. `ownLogin: true` makes the pool this machine's own Claude login (one account, no switch tool): `CLAUDE_CODE_OAUTH_TOKEN` and `CLAUDE_CONFIG_DIR` stay in the job's environment, and every API key and token for a service is still removed. It is for a container. Keys come from 1Password Connect only.
- C-SVC-11. A send the service refuses with 401 is made once more with the token read again from its vault, past any kept copy (1Password keeps one for `cacheSeconds`), when that second read differs from the first. A second refusal ends as `no-token`, as before. A token handed in the environment is not read again. Test: `test/engine/job-rules.test.mjs`.
- C-SVC-3. `localOnlyCallers` (a list of caller names) keeps those callers off the service: a name matches itself and `<name>:<anything>`. Their jobs plan this machine's lanes only.

## 3. The column config

One JSON file. Path: `--config <file>` (any command), else the environment value `POOLSHARK_CONFIG`, else `config.json` in the setup folder when one is named (section 3.5), else `config.json` in the state folder (`POOLSHARK_STATE_DIR` when set, else `~/.poolshark`). The file holds the module config object (every field of `src/engine/settings.mjs`, kept as is: `name`, `stateDir`, `eventsDir`, `macId`, `keyPattern`, `defaultModel`, `kinds`, `localOnlyCallers`, `agentReadyKinds`, `batchableKinds`, `laneKeys`, `keyExpiry`, `envAllow`, `claudePath`, `cswapPath`, `codexPath`, `claudeVersionFloor`, `sdkPath`, `dailyAgentUsd`, `reviewLoop` and the rest) plus the four blocks below.

```
{
  "columns": {
    "claude-text": { "tiers": [ {"kind":"credit-keys"}, {"kind":"pool","source":"claude-accounts"}, {"kind":"reset","source":"claude-accounts"} ] },
    "linear-pages": { "tiers": [ {"kind":"lend","source":"linear-pages"} ] }
  },
  "kindColumns": { "mechanical": "claude-text", "judgment": "claude-text" },
  "sources": { "claude-accounts": { "type": "claude-accounts" }, "console": { "type": "console-credit", "orgs": [ { "name": "org-a", "adminKey": "ADMIN_KEY_A", "planUsd": 200, "grantDay": 12, "keys": ["KEY_A1"] } ] }, "linear-pages": { "type": "app-group" } },
  "secrets": { "adapter": "1password", "onePassword": { "connectUrl": "https://connect.example.invalid", "refs": {} } },
  "claims": { "mode": "auto" }
}
```

- C-CFG-1. `columns` maps a column name to an ordered `tiers` list. A tier `kind` is one of `credit-keys`, `pool`, `reset`, `lend`. Order in the list is the order the engine walks. Every column, including the defaults, is editable; poolshark ships `claude-text`, `claude-agent`, `linear-pages` and `linear-workers` as defaults that a config entry replaces whole.
- C-CFG-2. A job names its column with its kind (`kindColumns`) or by the column default for its kind. Tiers do not nest.
- C-CFG-3. Name rules: a column, kind or command name is `^[a-z][a-z0-9-]{0,31}$`. A key or secret name is an environment-style name `^[A-Z][A-Z0-9_]*$`. Every path is absolute.
- C-CFG-4. Load check (runs on every command that reads config). The first fault stops the command with exit 2 and one line `config <field>: <why>`. A fault is any of: a root that is not an object; an empty `tiers` list; a tier `kind` not in the closed list; a tier `source` that names no entry in `sources`; a source `type` with no adapter; a column named by `kindColumns` or by a job that does not exist; a `reset` tier in a column with no `pool` tier before it; a `lend` tier mixed with a non-`lend` tier in one column; an app named in two groups of columns that forbid it (C-LND-5); a missing or relative path; a key name that is not an environment name; a `kinds` entry with a shell tool (`Bash`, `BashOutput`, `KillShell`, `KillBash`, `WebFetch`, `WebSearch`); `agentReadyKinds` naming a kind with no entry; `planUsd` below 0 (0 is an org with no paid plan); `grantDay` not a whole number from 1 to 31; two orgs with the same name.
- C-CFG-9. A config that names no `claudePath` or `sdkPath` takes the installed ones, found as a shell finds them: the first runnable `claude` on `PATH`, and `@anthropic-ai/claude-agent-sdk` in the global `node_modules` folder beside it. A named path always wins. When none is found, `self-test` and the agent lane say how to install it or name it (test: `test/engine/find-claude.test.mjs`).
- C-CFG-5. The check never reads a secret value. A value is looked up only when a tier runs.
- C-CFG-8. 1Password Connect is the only place a key is read from: `secrets.adapter` is `1password` (the default); the env, keychain and service-account readers are gone, and a key held only in the environment or a keychain is never used. The `secrets.onePassword` block `{ connectUrl, tokenEnv?, cacheSeconds?, refs }` (C-ADP-7) holds references only; its faults are load faults named `config secrets.onePassword.<field>: <why>`: a `mode` other than `connect`, no `connectUrl`, a `connectUrl` that is not http or https or holds a credential, a `tokenEnv` or reference name that is not an environment name, a `cacheSeconds` outside 0 to 900, a reference part that is empty or holds a slash. The Connect token is read from its environment variable (`OP_CONNECT_TOKEN` unless `tokenEnv` says otherwise) and is never stored or printed. With Connect unreachable, a job ends with the cause and runs on no stored copy.
- C-CFG-6. `claims.mode` is `auto` (the default), `ask` or `off`. `auto` claims by rules 1 and 2. `ask` makes a request for each reset a rule wants and claims it only after `resets approve` (section 3.3). `off` turns both rules off; `resets claim` by hand still works in `auto` and `off`. The older `claims.enabled` still loads: `true` is `auto`, `false` is `off`, and `mode` wins when both are set. The README states the `User-Agent` risk next to this default.
- C-CFG-7. A `claude-accounts` source may set `api`, the address of the usage read and the claim: an `https` address with no path, or `http` on `127.0.0.1` or `localhost` (a stand-in for a test). The default is Anthropic's API.
- C-CFG-7. The private layer may still pass one config object to the entry function instead of a file; the checks are the same.

### 3.1 Room, per tier kind

- C-ROOM-1. Pool account: more than 5% headroom on both the 5-hour and the weekly window. The reading must be young: a `stale` reading read over 15 minutes ago, a failed one and an expired login are unread and never have room.
- C-ROOM-2. A pool job runs on the account with room whose weekly window refills soonest, also when the active login has room (an account with no reset time last; on a tie the active login, then the most headroom, then the lower number). When that account is not the active login, the switch tool runs the job (test: `test/engine/planner.test.mjs`).
- C-ROOM-2. Credit key: the key has not refused this job for a spent balance or a spend limit. Credit-left figures never pick or skip a key; the grant expiry date only orders keys, soonest first. Keys with the same or no known expiry take turns (one counter per machine).
- C-ROOM-3. Lend app: the next lend goes to the app with the most budget left; an app that reported zero has no room until its reset time. Unknown budgets keep config order.
- C-ROOM-4. Batch is a way to run on the credit tier, not its own tier.

### 3.2 Reset rules

- C-RST-1. Rule 1 (column dry): when every pool and credit tier of the column has no room, claim one reset on the pool account whose weekly use is at least 95% and whose weekly reset is furthest away and more than 24 hours off, using only a reset that refills the weekly limit; then retry the pool tier. A column with no credit tier claims when its pool tier is dry.
- C-RST-2. Rule 2 (before it is lost): a usable reset that ends within 24 hours is claimed on its account with no column dry, when that end is no more than two ticks (30 minutes) away, so one late tick loses no reset. The time is measured from the reset's own end only, in auto and ask mode: the account's own weekly reset coming first does not make it due, because the reset stays valid after it. Only `tick` evaluates it.
- C-RST-3. The 5-hour reset (`juniper_tide`) is read and shown, never claimed, in version one.
- C-RST-4. One claim lock per account; the request id is written before the send; a claim is never repeated after a reply that may have spent the reset; no claim without a fresh reading; a refused claim is reported, never retried blind. A running job does not stop a claim: tick claims a reset in its last 30 minutes also on an account a job uses.
- C-RST-5. The usage read and the claim send Claude Code's own `User-Agent`.

### 3.3 Reset requests (`claims.mode: "ask"`)

- C-ASK-1. In ask mode a rule claims nothing by itself. A reset that rule 1 or rule 2 wants becomes one request, the file `<stateDir>/claims/requests/<id>.json`: `{id, state, rule, reason, account, email (masked), grant, resets_left, weekly_pct, weekly_resets_at, reset_ends_at, created_at, expires_at, answered_at, closed_at, why, claim_request_id}`. Rule 1 makes it when a job finds the column dry; the job then finds no lane. Rule 2 makes it when the reset has 24 hours left; it is still claimed only when rule 2 is due (C-RST-2).
- C-ASK-2. `state` is `open`, `approved`, `rejected`, `expired`, `sent`, `claimed`, `failed` or `not-claimed`. `resets approve <id>` stores the yes on an open or a rejected request, and `resets reject <id>` the no on an open or an approved one. No answer is a no: an open request is `expired` after `expires_at` (rule 1: the account's own weekly reset or the reset's end, the sooner; rule 2: the reset's end).
- C-ASK-3. No claim is sent in ask mode without a stored yes: every claim path (rule 1, rule 2 and `resets claim` by hand) goes through one check, inside the account's claim lock, that the named request is `approved` for that rule and account. A claim by hand names no request and is refused.
- C-ASK-4. An approved request is claimed only when its rule still holds on a fresh reading. When it does not, nothing is sent and the request is `not-claimed` with `why`: `the account reset by itself`, `the account has room again (weekly use <n>%)`, `the reset is used or ended` or `another claim used a reset of this grant since the request`. A waiting request is checked the same way on each tick and each dry column. A `not-claimed` request opens again, with a new event, when its rule holds again.
- C-ASK-5. One request is claimed once. The request is marked `sent` before the send and no state after `approved` lets a claim go; a second `approve` of a claimed request exits 1 and sends nothing. The id comes from the rule, the account's organization, the reset, its count and its window, and the claim's `request_id` comes from the id, so a second machine makes the same request and sends the same claim; its fresh reading also stops it once the first claim landed.
- C-ASK-6. A new request is one event (C-EVT-4), and `status` lists the open requests (`reset_requests`). `resets requests` lists every request; one that closed over 30 days ago is deleted.

### 3.4 Providers

A provider is `claude`, `codex` or `openai`. The source `"<name>": { "type": "codex-logins", "logins": [{ "name", "home" }] }` holds the Codex logins: `home` is the absolute path of a Codex home folder (`CODEX_HOME`) the user signed in to. `codexPath` is the absolute path of the `codex` program.

- C-PRV-1. A job is a Codex job only when it asks: `--provider codex`, or `--column` with a Codex column. Every other job is a Claude job. A Claude job's plan holds no Codex step, also when every Claude account and key is full (exit 3). A Codex job's plan holds no credit, batch, agent, pool or reset step, also when every Codex login is full (exit 3). Tests: `test/engine/providers.test.mjs`, `test/acceptance/providers.acceptance.mjs` (`npm run test:acceptance-providers`: the workflow `acceptance-providers.yml`, on every pull request, every merge to `main` and once a night, with stand-in programs).
- C-PRV-2. A Codex column is one `pool` tier on the `codex-logins` source and nothing else. The load check refuses a column that mixes it with another tier, a second `codex-logins` source, a login name used twice, a relative `home`, and a `kindColumns` entry that names a Codex column. A config with the source and no column named `codex` gets the column `codex`.
- C-PRV-3. Room comes only from what Codex wrote: the newest `rate_limits` record (`used_percent`, `window_minutes`, `resets_at`) in the login's own session files. A login is `room` (headroom = 100 minus its fuller open window), `full` (an open window at 100 or more, until its reset), `no login` (no `auth.json` in its home) or `not read` (no record, no reset time, or every reported window has ended). No figure is guessed. The plan holds one step for each login in state `room`, most headroom first, then each login `not read`; `full` and `no login` are skipped with the reason.
- C-PRV-4. The runner starts `<codexPath> exec --json --skip-git-repo-check --sandbox <mode> --cd <folder> [--model <id>] [--add-dir <dir>] -` with the prompt on stdin and `CODEX_HOME` set to the login's home. The child environment holds no credit key, no service token and no `OPENAI_API_KEY` or `CODEX_API_KEY` (a key step, C-OAI-6, is the one exception). The sandbox is the job's permission mode: none, `default` and `plan` are `read-only`; `acceptEdits` is `workspace-write`; `bypassPermissions` is `danger-full-access`. Any other mode, `--allowed-tools`, `--disallowed-tools`, `--deny-settings`, `--batchable` and `--credit-only` are refused with exit 2, never dropped. A Codex job never takes `defaultModel`: with no `--model`, Codex picks.
- C-PRV-5. A login that answers with a usage limit, or that is signed out before any turn, hands the job to the next login. Any other failure ends the run with exit 1: the job never runs twice. Exit codes are those of section 2.3.
- C-PRV-6. Through the job service: the client sends a Codex job (`provider: "codex"`) only to a service whose `/health` lists `codex`; any other service is skipped with the reason, and the job runs on this machine's Codex logins. poolshark never reads the contents of `auth.json`, never refreshes a login and, for a Codex job, sends no request to OpenAI itself. `docs/codex-terms.md` records what was checked about the terms.

The source `"<name>": { "type": "openai-keys", "keys": [<key name>], "model"?, "price"?: { "input", "output", "cachedInput"? }, "codexJobs"?, "api"? }` holds the OpenAI API keys by name. A name is one the secret adapters hold (section 7.3); the config never holds a key value. `price` is USD for each million tokens. `api` is `https://api.openai.com` (the default), or `http` on `127.0.0.1` or `localhost` for a stand-in in a test; nothing else loads. Tests for the lines below: `test/engine/openai.test.mjs`, `test/acceptance/providers.acceptance.mjs`.

- C-OAI-1. A job is an OpenAI job only when it asks: `--provider openai`, or `--column` with an OpenAI column. No other job is sent to an OpenAI key, also when every Claude account and key is full (exit 3). An OpenAI job's plan holds one `openai` step and no credit, batch, agent, pool, reset, Codex or job-service step; it runs on this machine.
- C-OAI-2. An OpenAI column is one `credit-keys` tier on the `openai-keys` source and nothing else. The load check refuses a column that mixes it with another tier, a second `openai-keys` source, a key name used twice or that is not an environment name, a bad `price` or `api`, and a `kindColumns` entry that names an OpenAI column. A config with the source and no column named `openai` gets the column `openai`.
- C-OAI-3. Only a text job runs on a key: `--kind mechanical` or `--text-only`, with no tools or folders. Any other job, `--batchable` and `--credit-only` are refused with exit 2. The model is the job's `--model`, else the source's `model`; with neither the job is refused with exit 2. An OpenAI job never takes `defaultModel`.
- C-OAI-4. The run is one `POST <api>/v1/responses` with `{model, input, instructions?, max_output_tokens, store: false}` and the key as a bearer token. Keys take turns by the per-machine turn counter (C-MNY-4's counter); a name with no value is left out. A key that answers 401, 403 or 429 did no work: it is skipped and the next key gets the job. With every key refused the job ends with exit 3. A 5xx answer ends the step unbilled (exit 3), and any other refusal of the request itself ends the run with exit 1. A failure after the send, an answer cut off while it is read, and an answer that did not complete and holds no text may be billed: the job settles with exit 5, no other key gets it, and an identical request in 24 hours sends nothing (C-MNY-2).
- C-OAI-5. OpenAI reports token counts and no cost. With `price` in the source, `total_cost_usd` is the reported tokens times those prices (cached input tokens at `cachedInput`, else at `input`); with no `price` it is null and the status line says `cost=not reported`. No price is guessed.
- C-OAI-6. A Codex job (C-PRV-1) runs on an OpenAI key only when the source sets `"codexJobs": true`. Its plan then holds, after every Codex login step, one `codex` step for each key, in config order: the same `codex exec` command with `CODEX_API_KEY` set to that one key and `CODEX_HOME` set to the folder `codex-key-home` in the state folder, which holds no login. A key that is refused before any turn, or that has no value, hands the job to the next key. With `codexJobs` unset or false, no Codex job reaches a key. A Claude job never does.

### 3.5 A private setup, in its own folder

- C-SET-1. One place holds a private setup: a folder the user names with `--setup <dir>` (before the command, any command) or the environment value `POOLSHARK_SETUP`; the flag wins. Its `config.json` is the settings file (section 3: sources, columns, `kindColumns`, the secrets adapter and every other field) unless `--config` or `POOLSHARK_CONFIG` names another. No file of the package changes.
- C-SET-2. The settings file's `plugins` block maps a plug-in point to a module file inside the folder; each module exports its point under the point's name. `secrets`: `{ get(name), list?() }`, read before the built-in adapters; `list()` adds key names that match `keyPattern`. `accounts`: `async () -> logins`, in place of the source's `accountsCommand`. `callerGuard`: C-FLG-2. `hooks`: `{ request?, warning?, failedJob? }`. A point outside this list, a file name that is absolute, or a `plugins` block with no setup folder is a config fault (exit 2).
- C-SET-3. Hook events. `request`: `{ at, caller, kind, column, model, repo }`, once for each `run` that passes the guard and is not a dry run. `failedJob`: `{ at, caller, kind, lane, exitCode, reasonCode, reason }`, for each run that ends neither 0 nor 4. `warning`: `{ at, kind, detail }`, for each warning of a `tick` that is not a dry run. No event holds a prompt or a key value. A hook that throws or gives no answer in 5 seconds is named on stderr and stops nothing.
- C-SET-4. A plug-in loads only when the command uses its point, and never for help or `--version`. A fault is one line `plug-in <point> (<file>): <why>` and stops only what needs it: `secrets` stops every command but `credit`, `resets`, `gh` and help (exit 2); `callerGuard` stops `run` (exit 2); `accounts` stops only the reset rules (`resets` fails, a run's reset lane is refused, `tick` warns `logins-not-read`); `hooks` is named once on stderr and stops nothing.
- C-SET-5. A plug-in never runs from a place others can write to. The module file, its folder and every folder above must belong to this user or to root and have no write bit for the group or for others; a sticky folder passes. The file's real path must be inside the setup folder's real path. A refusal is a fault of that plug-in (C-SET-4): `not run: <path> can be written by others (chmod go-w)`. A system with no user ids is not checked.
- C-SET-6. The public repository holds no private text. The Spillproof step (the action, pinned to a full commit, in the `repo-checks` job) screens the commits a change adds; this repository holds no scan, sample or planted value of its own.

## 4. Status JSON

`poolshark status --json` prints one pretty JSON object (2-space indent) on stdout, exit 0. `--pool-only` reads only the account list. Fields (a field never disappears; a value that cannot be read is `null` or an empty array):

| Field | Shape |
|---|---|
| `credit_source` | `"vault"` (keys listed by the secrets adapter), `"handed"` (the list failed: keys from the environment only), `"disabled"` (the disable switch is set) or `"skipped"` (`--pool-only`) |
| `credit` | array of `{id, answer, until, status, detail}`; `answer` is `answers`, `credit-too-low`, `usage-limit`, `rejected` or `no-answer`; `until` is a time or null |
| `browser_key` | the same row, or null |
| `pool` | array of account rows (number, masked address, 5-hour and weekly use, resets held), or null when unreadable |
| `remote` | null, or `{reachable: boolean, restarting?: true}` |
| `active_login` | `{number, email}` with the address masked, or null |
| `open_batches` | whole number |
| `decisions_today` | `{<lane>: count}` from this month's run file, for today (UTC) |
| `recent_jobs` | the 10 newest, oldest first: `{ts, caller, lane, used}` where `used` is the key name or `account <n>` |
| `date_utc` | `YYYY-MM-DD` |
| `agent` | `{not_covered_since, spent_today_usd, self_tested_claude}` |
| `rows` | optional: the contents of `<stateDir>/status-rows.json`, passed through |
| `next_run_at`, `head`, `last_tick_at` | `head` is the tick time (same as `last_tick_at`); `next_run_at` is the soonest `next_grant_at` of `credit_orgs`, or null; `last_tick_at` older than 1 hour adds the warning `tick has not run since <time>`, and no tick yet adds `tick has never run` |
| `credit_orgs` | array, one per org, section 4.3; an org in state `not read`, `spend not read` or `not known` adds the warning `credit not read: <org>` (`tick` gives it as a `credit-not-read` warning) |
| `resets` | array of `{account, grant, kind, ends_at, usable}` |
| `reset_requests` | array of the open reset requests (C-ASK-6): `{id, rule, account, grant, weekly_pct, weekly_resets_at, reset_ends_at, expires_at, reason}`; plain `status` prints one `reset request <id>` line for each |
| `codex` | only when the config holds a `codex-logins` source: one row for each login, `{login, state, headroom, resets_at, read_at, primary, secondary}`; `state` is `room`, `full`, `not read` or `no login`; a window is `{used_pct, window_minutes, resets_at}` or null (C-PRV-3). The text status has one `codex` row for each login |
| `warnings` | array of strings; empty when none |

- C-STA-1. Addresses are masked everywhere (status, events, run lines).
- C-STA-2. `status` reports what `tick` would do and never claims or spends.

### 4.3 Credit left (`poolshark credit --json` and `credit_orgs`)

Per org: `{org, plan_usd, grant_day, next_grant_at, grants:[{at, expires_at, usd}], spend_usd, left_usd, spend_read_to (a whole UTC day), keys:[names], shared_with, state, warning}`.

- C-CRD-1. The source is the Admin API: spend per org in whole UTC days (the day is stated), from the cost report, or from the analytics cost endpoint where the cost report refuses the org (an Individual org); grants from config (`planUsd` and `grantDay`). No Console browser session and no sign-in, ever.
- C-CRD-2. Credit left = the grants the org holds minus the spend since each grant, the grant that expires first used first. A grant is added on its grant day and expires 33 days later; the next grant day is the expiry minus 3 days. Each reading checks it and replaces a mismatch.
- C-CRD-3. `state` is one of `ok`, `spend not read` (an Individual org that neither spend source reads), `not known` (the key works but no credit is counted: `left_usd` is null, never 0), `spent` (no credit left, or the key is refused for a low balance), `not read` (key listed, org not yet read), `paused by limit` (the key refused with "specified API usage limits"; kept apart from `spent`).
- C-CRD-4. One figure per org: a second key in the same org shows `shared_with` the first, never 0.
- C-CRD-5. Output names what poolshark cannot see: credit bought or granted outside the plan, a first grant shorter than 33 days, a changed grant pattern.
- C-CRD-6. Expiry warning: a grant or reset that will expire with value left is reported with the dollars at stake. A `paused by limit` warning appears when the credit that expires before the limit resets is more than the limit allows.
- C-CRD-7. `tick` reads spend every hour and once just after each grant expiry.

## 5. Events, run lines and the `api` envelope

### 5.1 Event line

File `<eventsDir>/<YYYY-MM-DD>.jsonl` (UTC day), one JSON line per credit, batch or agent call (a pool-only call, a status read and a dry run write none):

`{at, type:"credit", caller, lane, outcome, result, status, key, key_source, input_tokens, output_tokens, reported_cost_usd, detail}`

- C-EVT-1. `lane` is `credit`, `batch` or `agent`. `caller` matches `[A-Za-z0-9._:/-]{1,80}`, else `unknown`. `detail` is cut at 200 characters.
- C-EVT-2. `outcome` is the alarm word: `ok`, `key-refused`, `crash`, `rate-limited`, `network`, `spent`, `job-failed`, `no-lane`, `pending`, `collect`, `not-covered`. `result` is the finer word: `ok`, `spent`, `rejected`, `refused`, `transient`, `crash`, `unknown`, `settled`, `not-covered`, `bad-envelope`, `pending`, `error` (the 12 values). A `collect` poll is always outcome `collect`.
- C-EVT-3. An event holds no prompt, no key value and no estimated cost: only what the API reported. A log write failure never loses the answer.
- C-EVT-5. `key_source` names where the key's value came from: a secret adapter's name (`1password`), `vault` (a provider that names no adapter) or null (a `collect` poll, or not known). It is never a value.
- C-EVT-4. Three event types are added by tick and claims and use the same file: `type:"claim"` `{at, account, grant, rule, outcome, request_id}`, `type:"warning"` `{at, kind, detail}` and `type:"reset-request"` `{at, id, account, grant, rule, reason, weekly_pct, weekly_resets_at, reset_ends_at, expires_at}`, written once when a request is made (C-ASK-1), so a watcher of the file can tell the owner.

- C-EVT-6. A repair is one event, `type:"repair"` `{at, fault, action, result, detail}`, where `result` is `repaired` or `failed`. A fault that is repaired too often gives one `type:"alarm"` `{at, fault, reason}` (C-REP-3). Neither holds a path, an address, an account email or a token.
- C-EVT-5. A job that asked for Codex writes one more line when it ends: `{at, type:"provider", caller, provider:"codex", asked, lane, login, outcome, exit_code}`. `asked` is `flag` (`--provider`) or `column` (`--column`); `lane` is `codex`, `remote` or `none`; `login` is the login's name or null; `outcome` is `ok`, `no-lane` or `job-failed`. A job that asked for OpenAI writes the same line with `provider:"openai"`, `lane` `openai` or `none`, `login` null and one more field, `key`: the name of the key that ran it, or null. A Codex job that ran on a key (C-OAI-6) has `login` null and `key` set. A Claude job writes none.

### 5.2 Run line

File `<stateDir>/runs-<YYYY-MM>.jsonl` (UTC month), one line per job (a dry run writes none; a refusal writes one):

`{ts, kind, caller, model, model_run, lane, account, key_item_id, duration_ms, total_cost_usd, is_error, input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens, stop_reason, batchable, batch_id, intent_id, cwd_kind, settled, exit_code, attempts, prompt_sha256, permission_mode}`

- C-RUN-1. `lane` is `credit`, `batch`, `agent`, `pool`, `codex`, `openai`, `remote` or `none`. A Codex job's line has `account` set to the login's name (the key's name for a key step, C-OAI-6) and two more fields, `provider: "codex"` and `provider_asked` (`flag` or `column`); the `--json` record does not carry them. An OpenAI job's line has `key_item_id` set to the key's name, `total_cost_usd` as C-OAI-5 says, `provider: "openai"` and `provider_asked`. `cwd_kind` is `repo`, `caller` or `scratch`. The line holds a hash of the prompt, never the prompt. `permission_mode` is `default` when the job names none; the `--json` record does not carry it.
- C-RUN-2. `--json` prints the line (without `permission_mode`) plus `result` and `reason`. `collect --json` adds `collected: true` and `messages`.
- C-RUN-4. A pool job's line and `--json` record have one more field, `session_id`: the Claude session it ran in, which a later job may name with `--resume`, from any folder and on any login that shares this machine's history. When a job with `--resume` fails because its session cannot go on (it is not on this machine, no turn began, or it is too long), the run ends with exit 1 and the record has `session_lost: true`: the caller sends the whole job again without `--resume`. A limit, a lost login, an outage or a stop never sets it (`test/runners/lanes.test.mjs`).
- C-RUN-3. After an ok pool job, one line `{at, pct}` goes to `<stateDir>/pool-use.jsonl`; the mean of the last 50 is the per-job use for `--batch-jobs`.

### 5.3 The `api` envelope, version 1

`poolshark api` reads one JSON object on stdin:

`{v: 1, caller, path, headers, body, timeout_ms, deadline, started_at?, caching, stream}`

- C-API-1. `v` must be 1; any other value is refused (exit 10), with a `bad-envelope` event. `path` is `/v1/messages` or `/v1/messages/count_tokens`. `body` is an object. `headers`, if present, is an object. `timeout_ms` is a whole number above 0 and at most the module maximum. `deadline` is an epoch time in milliseconds. `caching: true` on `/v1/messages` adds `cache_control: {type: "ephemeral"}` when the body has none.
- C-API-2. The origin is fixed: `https://api.anthropic.com`, API version `2023-06-01`. No flag, environment value or envelope field moves it. Only the self-test passes another origin, in-process.
- C-API-3. stdout is one JSON line `{v, status, headers}` and then the reply body unchanged. stderr carries markers: `[poolshark] sending` (written synchronously before each socket opens) and `[poolshark] refused, not billed: <why>` after a known refusal. The last marker counts.
- C-API-4. Exit 0: any answer the caller should see, an in-stream error event included. Exit 10: refused, not billed (a bad envelope, a spent or rejected key list, a deadline reached before the send, a failure before the socket opened). Exit 1: outcome unknown (a reset or timeout after the send, a cut stream): may be billed, never sent again.
- C-API-5. Retry only a failure before the socket opens, and a 429 or 5xx with an API error body; never after a stdout byte. A new attempt starts only before half the caller's budget and before the deadline.
- C-API-6. The envelope is published as lane `api` while it is sent. A later envelope version is accepted for one release after it ships (`ENVELOPE_VERSIONS`).

## 6. `lend` and `report`

- C-LND-1. `poolshark lend <column>` (library `lend(column)`) prints one JSON line `{app, secret, lease, lease_ends_at}`. `secret` is the app's token. `lease_ends_at` is the token's own expiry, at most one hour away. No runner is involved.
- C-LND-2. `poolshark report <lease> --remaining <n> --reset-at <time>` (library `lease.report(headers)`) records the budget the caller read from the reply headers. `--remaining` is a whole number of 0 or more; `--reset-at` is an ISO time.
- C-LND-3. The next lend prefers the app with the most budget left; unknown budgets keep config order; a zero-budget app has no room until its reset time.
- C-LND-4. Leases are files under `<stateDir>`, written under the owner-recorded lock; an expired lease is removed on the next lend.
- C-LND-5. A worker app never serves a page: an app named in both a `linear-workers` group and a `linear-pages` group is dropped from the page group (today's rule). The group file is read again within a minute of an edit, with no deploy.
- C-LND-6. The lend secret is the only place a secret reaches stdout, and only for `lend`. Every other stdout and stderr line is scrubbed of key values and credential shapes.
- C-LND-7. A group whose name starts with `github` holds GitHub Apps: `lend` trades the app's key (`GITHUB_APP_<APP>_ID`, `GITHUB_APP_<APP>_PRIVATE_KEY`, and `GITHUB_APP_<APP>_INSTALLATION_ID` when set) for an installation token of at most one hour. Every other group holds Linear apps.
- C-LND-8. `lend` and `report` read their groups from the group file: the `file` of the config's `app-group` source (an absolute path), else `<stateDir>/linear-pools.json`. The config `apps` list is read only by the load check (C-CFG-4); a group with no group file has no apps, so `lend` exits 2 with `unknown column`. The group file is one JSON object: `groups` maps a group name to a non-empty list of app names (`^[A-Za-z][A-Za-z0-9_]{0,39}$`, upper-cased); `default` is the group used when none is named (else the first); `workerGroups` lists the worker groups (C-LND-5); `write` lists the groups that can write (C-LND-10); `by`, `reason` and `at` are notes. A Linear app `<APP>` reads the secrets `LINEAR_<APP>_CLIENT_ID` and `LINEAR_<APP>_CLIENT_SECRET`, and the token endpoint `LINEAR_TOKEN_URL`. With the config above, this file makes `poolshark lend linear-pages` lend:

```
{ "groups": { "linear-pages": ["APP_1"] }, "default": "linear-pages" }
```
- C-LND-9. `poolshark gh install` writes a shell wrapper at `<stateDir>/bin/gh` that runs the real gh by its path: the first `gh` on `PATH` outside that folder, or `--bin`. It takes no path a package manager owns, so `brew upgrade gh` links the new version and the wrapper runs it. `gh install` puts the folder first on `PATH` with no step by hand: one line, `export PATH='<stateDir>/bin':"$PATH"` with the mark `# added by poolshark gh install; poolshark gh remove deletes it`, at the end of the login shell's profile (zsh `.zprofile`, in `ZDOTDIR` when set; bash the first of `.bash_profile` and `.bash_login` that exists, else `.profile`; sh, dash and ksh `.profile`; the shell is `SHELL`, else the user database's), written once and after the line that puts Homebrew's folder on `PATH`. A shell with no such profile (fish) gets the line named instead. Every poolshark command puts the folder first on the `PATH` of each job, tick and shell it starts while the wrapper is there; `doctor` and `gh install` tell the `PATH` they were started with. `gh remove` deletes the wrapper, the kept token and the marked line. A second run of either changes nothing. The wrapper sends `gh api repos/...` with no write flag, `gh run view`, `gh run list`, `gh pr view`, `gh pr list`, `gh pr checks`, `gh pr diff` and `gh api graphql` with a query (not a mutation, a `viewer` or `@me` query, a query read from a file, `--input` or a write flag) to a token from `poolshark lend <group>` (`--group`, default `github-reads`; the name must start with `github`, and the group must hold at least one app in the group file of C-LND-8, else `gh install` exits 2 and changes nothing), kept in `<stateDir>/gh-wrapper-token` (mode 600) for 50 minutes. `gh pr update-branch` with no `--rebase` and a pull request number or URL goes over REST (`PUT repos/<repo>/pulls/<n>/update-branch`) with the login, and to gh when REST refuses. A `pr` call with `@me` or `viewer` in it stays with the login. `gh pr checks` that exits 1 or 8 with no refusal on standard error is an answer and is not asked again with the login. The budget told to the pool with `report` is the REST or the GraphQL one, whichever has less left. A rate-limit refusal on standard error rests the app until its own reset only when GitHub says its budget is used up; with calls left it rests for one minute. Every other call goes to the real gh with the login, unchanged: one with `GH_TOKEN`, `GITHUB_TOKEN`, `GH_ENTERPRISE_TOKEN` or `GH_HOST` set, `GH_POOL=off`, a terminal on standard output, a write flag (`-X`, `--method`, `-f`, `-F`, `--field`, `--raw-field`, `--input`) or `--hostname`, and any path that is not a repository's or a GraphQL query's (`rate_limit`, `user`). A read the lent token is refused runs again with the login and only that answer is printed; when the refusal names a rate limit, the wrapper drops the token and tells the pool with `report <lease> --remaining 0`. When the pool lends nothing the read uses the login and the pool is not asked again for a minute. A wrapper of the earlier layout (in the place of `gh`, the real gh beside it as `gh-real`, which made the link step of `brew upgrade gh` fail) is moved by `gh install` (only when the profile line is written or the folder is already ahead on `PATH`; else it is kept and `gh install` exits 1 naming the line) and undone by `gh remove`: `gh-real` goes back to `gh`, as Homebrew's own relative link to the version `<prefix>/opt/gh` names when it points into a Homebrew prefix, and then `brew link gh` links the rest of that version; a stale `gh-real` beside a `gh` a package manager wrote again is deleted. `update` (not `--check` or `--back`) and each `tick` that is not a dry run run the same install again for a wrapper in place, of either layout, with the poolshark command, cache and group the wrapper was written with, so a wrapper of the earlier layout moves and one pinned to one gh version runs the first `gh` on `PATH`; a change is `gh` in their JSON (`gh: <text>` in plain `update`), and a fault is the tick warning `gh-wrapper-not-repaired`. The wrapper calls the command a person runs (the path a forwarded command receives in `POOLSHARK_GLOBAL_CLI`), never a `versions/<version>` folder an update deletes; the same repair replaces a version path or a path that does not run. `doctor` warns, naming `poolshark gh install`, when that path does not run, when the last 5 calls that asked for a lend all got none, and when a new interactive shell finds another gh first (test: `test/gh-wrapper.test.mjs`).
- C-LND-10. A group named in the group file's `write` list holds apps that can write. It is never the default (a `default` that names it is passed over), and a lend with no group name never returns it (exit 2). `lend <write group>` with no `--repo` (one or more `owner/name`, comma separated) or no `--caller` exits 2 and asks for no token. With them, the token request names those repositories (owner cut off) and the `--permissions` given (`name=read` or `name=write`, never admin), so GitHub refuses the token on any other repository or right. Each write lend appends one line to `<stateDir>/lend-log.jsonl` (mode 600): `at`, `event`, `group`, `app`, `caller`, `repositories`, `permissions`, `lease`; no token is in it, in the state file or in any log line (test: `test/sources/lend.test.mjs`, `test/cli.test.mjs`).
- C-LND-11. `doctor` adds one row per GitHub app and group, with the permissions GitHub reports for the app (`GET /app`), as `warn` rows that never change the exit code: it warns when a read group holds an app that can write, when a write group holds an app with admin rights, and when the permissions cannot be read (test: `test/sources/github-apps.test.mjs`).
- C-LND-12. The gh wrapper's merge step is off unless `gh install --merge-caller <name>` turns it on (`--merge-group`, default `github-merges`, must be a write group that holds an app, else exit 2). With it on, `gh pr merge` run with `POOLSHARK_CALLER` equal to that name lends a token from the write group for the one repository named by `-R`, `--repo`, `GH_REPO` or the folder's own, and runs with it; any other caller, a call with a token already set, and a lend that gives nothing run with the login. `update` and `tick` keep the step the wrapper was written with (test: `test/gh-wrapper.test.mjs`).
- C-LND-13. The gh wrapper writes one line for each call it handles, to one file for each UTC day in `<stateDir>/gh-calls`: `<epoch seconds> <kind> <token> <why>`. The kind is `rest`, `graphql`, `pr-read`, `update-branch`, `merge`, `write` or `other`; the token is `app:<pool name of the lent app>`, `merge` (the merge step's app), `login`, or `own` (the caller set `GH_TOKEN`, `GITHUB_TOKEN` or `GH_ENTERPRISE_TOKEN`); the why is `-`, or `ratelimit`, `refused` or `nolend` when the login was used after an app was tried. No token, argument, query text, repository or branch name is in a line. The log costs the call no network and no lend; a log that cannot be written never changes the call's output or exit code. A day file older than 7 days is deleted when a new day file starts. `gh calls` reads it (test: `test/gh-wrapper.test.mjs`, `test/gh-calls.test.mjs`).
- C-LND-14. With `POOLSHARK_WRITE_LIMITER` set to a program, the gh wrapper runs that program with no argument and standard input closed before each write (a `write`, `merge` or `update-branch` call), and runs the write only when the program exits 0. A write with `GH_TOKEN`, `GITHUB_TOKEN`, `GH_ENTERPRISE_TOKEN` or `GH_HOST` set or `GH_POOL=off`, a program that cannot run and a program that exits non-zero refuse the write: exit 3, `gh: write refused: ...` on standard error, and the real gh never runs. A read takes no turn: a verb counts as a read when it is list, view, get, status, checks, check, diff, verify, verify-asset, watch, download, browse, clone, checkout, search, help, ls, ssh, code, forward or logs, or ends in -list, -view or -get (for deploy-key, autolink and codespace ports the third word decides; `codespace ports forward` and a bare `codespace ports` are reads, `codespace ports visibility` is a write); any other unknown verb under a write group (including ssh-key, gpg-key and codespace) is a write, and `label clone` is a write. With the variable unset the wrapper acts as before. The container image holds gh and runs `poolshark gh install` when the service starts (test: `test/gh-wrapper.test.mjs`).
- C-LND-15. `lend <group> --keep <name>` gives the token last lent under that name again (same lease, same end) while more than 10 minutes of it are left, its app is not reported to have fewer than 500 calls left before a reset still ahead, and `GET /rate_limit` with the token answers well; else it lends a new one and keeps that. The token is kept in `<stateDir>/lend-kept.json`, mode 0600. A write group, a group whose name does not start with `github`, and a name that is not a short name exit 2 (test: `test/sources/lend.test.mjs`).

## 7. Adapter interfaces

All three are ES module objects loaded by the engine; an adapter is one file. Adapters live in the main repository until outside authors write several.

### 7.1 Source adapter (`type`)

`{ type, describe(), read({secrets, now}) -> {units: [{id, room, resets, creditLeftUsd, nextGrantAt, spendLimit, state}], readAt} }`

- C-ADP-1. A source reports what capacity exists and its state. It never decides and never refreshes a login it does not own (one source owns each login).
- C-ADP-2. Built-in types: `claude-accounts` (logins from the program at `accountsCommand`, which prints a JSON array of `{ number, email, organizationUuid, accessToken, expiresAt }`; use and resets from Anthropic's usage endpoint with those logins), `console-credit` (Admin API spend plus config grants), `app-group` (Linear and other lend-a-key groups), `codex-logins` (Codex home folders; room from Codex's own limits records, C-PRV-3), `openai-keys` (OpenAI API keys by name, C-OAI-1 to C-OAI-6). A source error becomes a field in the output, never a thrown exit.

### 7.2 Runner adapter

`{ lane, canRun(job, unit), run(job, unit, {secrets, signal, now}) -> {verdict, text, usage, costUsd, stopReason} }`

- C-ADP-3. A runner spends one unit on one job: Claude Code headless on an account (`run --require-session --share-history <account> --`, no key in the child environment), or the Anthropic API on a key (streamed with an idle limit, batch, agent with read-only tools). Verdict is `ok`, `spent`, `rejected`, `refused`, `transient`, `pending` or `unknown`.
- C-ADP-4. A may-be-billed outcome is returned as `unknown`; the engine never resends it (money rules, section 8).

### 7.3 Secret adapter

`{ name, list() -> [names], read(name) -> string }`

- C-ADP-5. Public package: `1password` (C-ADP-7), the only place a key is read from. A private adapter (another password manager, say) plugs in as the `secrets` plug-in of a setup folder (C-SET-2) and stays out of the public repository.
- C-ADP-7. `1password` reads a secret by its reference (`secrets.onePassword.refs`: name to `{ vault, item, field }`) from a Connect server over HTTP with a bearer token. The token comes from the environment name `tokenEnv` (default `OP_CONNECT_TOKEN`) and is never stored or printed. A value is kept in this process's memory for `cacheSeconds` (default 60, at most 900) and never written to a file. A reference whose name matches the key pattern is a listed credit key. A failed read is one stderr line `1password: <NAME> (<vault>/<item>/<field>) not read: <cause>` and one `type:"warning"` event of kind `secret-not-read`; the cause is fixed words and the line holds no value and no token. Each tick writes `proof-keys.json` (C-ADP-8). Guide: `docs/1password.md`. Test: `test/secret-adapters/onepassword.test.mjs`; acceptance: `scripts/acceptance-secrets.mjs`.
- C-ADP-8. On a machine with an `.outcome-factory` folder each tick reads every listed reference through Connect and writes `.outcome-factory/poolshark/proof-keys.json` as `{ writtenAt, value, items: [{ name, ok }], waiting }`: `value` is the number of keys read; it is null, with `waiting` saying why, when Connect cannot be asked or no reference is set. No value is written. Test: `test/proof-keys.test.mjs`.
- C-ADP-6. `list()` is a name list only; `read(name)` hands a value only for a listed name. A value beginning `encrypted:` is ignored. If listing fails, only handed keys are used. A listing is kept 10 minutes (1 minute after a failure), with a 3-second read timeout; a listing kept under other adapters or other 1Password references is read again.

## 8. Money rules (engine contract, unchanged)

- C-MNY-1. Nothing about a key's answers is remembered; every call asks every listed key live. Only key names are kept.
- C-MNY-2. A request that may have been billed is never sent again, on any key. A failure after a tool that can change something settles with exit 5. Exit 5 is kept 24 hours by request hash.
- C-MNY-3. Credit-left figures are display only.
- C-MNY-4. Credit keys are tried soonest expiry first (config `keyExpiry`, epoch milliseconds); all configured keys serve every credit-eligible lane; the agent and batch lanes keep their own allow list (`laneKeys`) and status names a listed key that is not on it.
- C-MNY-5. State files are written under the owner-recorded lock (process id, start time, boot time; a dead owner's lock is taken over).
- C-MNY-6. Spend limits and cards stay the user's fail-safe. poolshark never buys credit and never touches a card.

## 9. Parity table: every behaviour to one contract line and its test file

Every test file in the table passes on poolshark.

| # | Behaviour | Contract line | Test file |
|---|---|---|---|
| 1 | Money rules | C-MNY-1, C-MNY-2, C-MNY-3 | `test/engine/router.test.mjs`, `keys.test.mjs`, `messages.test.mjs`, `run-cli.test.mjs` |
| 2 | Lanes: pool, credit streamed, batch with intents, collect | C-ADP-3, C-RUN-1, C-EXIT-5 | `test/runners/lanes.test.mjs`, `test/runners/batch.test.mjs`, `test/engine/router.test.mjs`, `planner.test.mjs`, `exec.test.mjs` |
| 3 | Planner paths | C-ORD-1, C-ORD-4, C-CFG-1 | `test/engine/planner.test.mjs` |
| 4 | Credit keys soonest expiry first; key walk via the key listing | C-ROOM-2, C-MNY-4, C-ADP-6 | `test/engine/keys.test.mjs`, `router.test.mjs` |
| 5 | Exit codes; run line; `api` rules; state under the lock | C-EXIT-1 to C-EXIT-5, C-RUN-1, C-API-1 to C-API-6, C-MNY-5 | `test/engine/router.test.mjs`, `api.test.mjs`, `run-cli.test.mjs`, `messages.test.mjs`, `lock.test.mjs`, `probe.test.mjs` |
| 6 | Agent lane with read-only tools (built, off) | C-ORD-4, C-CFG-4 (shell tools refused), C-ADP-3 | `test/runners/agent.test.mjs`, `test/runners/agent-binary.test.mjs`, `test/engine/exec.test.mjs` (`agent-binary.test.mjs` skips when the Agent SDK folder is absent) |
| 7 | Review loop over the Messages API (built, off) | Section 3 (config field `reviewLoop`, off by default) | `test/runners/loop.test.mjs` |
| 8 | Dropped: `decide`, `message`, `seed`, `credit-running` | C-CMD-2, `docs/duties.md` | `test/engine/remote.test.mjs` (`message` is an unknown command) |
| 9 | Remote client: the caller's job id, local runs only for a job the service never acknowledged, local-only callers | C-CMD-1, C-FLG-2, C-SVC-1 to C-SVC-3, C-SVC-5, C-SVC-7 to C-SVC-10 | `test/engine/remote.test.mjs` |
| 17 | No-lane reason codes; `doctor` | C-EXIT-6, section 2.1 row `doctor`, `GET /room` | `test/engine/no-lane-reasons.test.mjs`, `test/engine/doctor.test.mjs` |
| 11 | `status`, `--pool-only`, `self-test`, `keys`, `wait`, `cancel`, `collect`, `--dry-run`, every `run` flag, settings parsing | section 2 (C-CMD-3, C-CMD-4, C-FLG-1 to C-FLG-3, C-EXIT-2, C-EXIT-4), section 4 | `test/engine/cli.test.mjs`, `status.test.mjs`, `selftest.test.mjs`, `settings.test.mjs` |
| 12 | Install job | C-CMD-2 (private layer installs the package) | (private layer) |
| 13 | Credit events (11 outcome words, alarm) | C-EVT-1 to C-EVT-3 | `test/engine/events.test.mjs` |
| 20 | Job rules: a model when asked, the private words file, a second read of a refused service token | C-FLG-4 to C-FLG-6, C-SVC-11 | `test/engine/job-rules.test.mjs` |
| 14 | Private-word screens | C-LND-6, C-STA-1 (no private value in public output), C-SET-6; public CI | Spillproof step of `repo-checks.yml` (`test/release-workflow.test.mjs`) |
| 15 | Resets (list; hand claim; reset requests in ask mode); credit left per key | C-RST-1 to C-RST-5, C-ASK-1 to C-ASK-6, C-CFG-6, C-CFG-7, C-CRD-1 to C-CRD-7, section 2.1 rows `resets`, `credit` | `test/resets/resets.test.mjs`, `test/acceptance/resets.test.mjs` (also the workflow `acceptance-resets.yml`: once a night; `ci.yml` runs the file on every merge), `test/credit/credit.test.mjs` |
| 18 | Keys from 1Password Connect only | C-ADP-7, C-CFG-8, C-EVT-5 | `test/secret-adapters/onepassword.test.mjs` |
| 16 | Linear app pools | C-LND-1 to C-LND-5, C-ROOM-3 | `test/sources/linear-groups.test.mjs` |
| 18 | The gh wrapper: `gh install`, `gh remove`, its routing rules, the `gh` line of `doctor` | C-LND-9, section 2.1 row `gh install` | `test/gh-wrapper.test.mjs` |
| 20 | Repairs: the eight faults, the limit of 3 an hour, `doctor --fix`, the held job service | section 13 (C-REP-1 to C-REP-5), C-EVT-6 | `test/repair/repair.test.mjs` |
| 19 | A private setup in its own folder: settings, plug-ins for secrets, logins, caller guard and hooks; a fault is named; no plug-in runs from a place others can write to | C-SET-1 to C-SET-5 | `test/private-setup.test.mjs` |

Callers that must keep working unchanged:

- C-PAR-10. The `poolshark` command and its `~/.local/bin/poolshark` link (a shim, so every scheduled job and script keeps its command line); the `api` envelope version 1; `~/.poolshark/credit-left.json`; `~/.poolshark/linear-pools.json`; the run and event files and their paths.

## 10. Releases

- C-REL-1. A merge to `main` with pending changesets (`.changeset/*.md` added since the latest `v<semver>` tag, or all of them when no tag exists) makes one release. A merge with none releases nothing.
- C-REL-1b. A changeset the latest `v<semver>` tag holds already shipped: CI fails a pull request that edits or deletes one, and says to put it back and add a new changeset. The release reads only added changesets, so such an edit would otherwise release nothing.
- C-REL-2. The version is the latest tag (else the `package.json` version) raised by the highest pending bump. The workflow sets it in the packed file; `package.json` in the repository is not edited per release. Going to 1.0 is the owner's word: before 1.0 a `major` bump is released as a minor. From 1.0 a breaking change is a major version.
- C-REL-3. The changelog is written from the changesets, grouped by bump, and holds only the changesets of that release. It is the body of the GitHub release and the `CHANGELOG.md` in the package.
- C-REL-4. Releases run one at a time. Two merges close together make one release covering both, or two releases in order, never a clash.
- C-REL-5. Before publishing: `npm test` passes, the packed file installs in an empty folder and `poolshark --version` prints the version.
- C-REL-6. The package goes to npm through trusted publishing with provenance, then the GitHub release makes the tag, last. A published release is never deleted or replaced on npm or GitHub: a bad one is marked deprecated (`npm deprecate`) and a newer one follows. A failed run leaves npm and the tag as they were, or a rerun finishes it: it skips the publish when npm already holds the version and the release when it exists.

## 11. What this contract does not cover

A page or dashboard, a proxy for other people or for a chat app or IDE, buying credit, the 5-hour reset in version one, and how a person places machines and roles. They stay out of the public surface.

## 13. Repairs

A machine that nobody watches repairs its common faults. The tick finds and repairs them; `doctor` lists each with its state and `doctor --fix` repairs now. Module: `src/repair/index.mjs`.

| Fault | Check | Repair |
| -- | -- | -- |
| `service-stopped` | `remote.restart` is set (a program and its arguments, run with no shell) and a job service does not answer | The command runs once. A job the service had taken is reported lost once (C-EXIT-4: a lost lane) and never run twice: a repair never sends a job again |
| `version-broken` | The version in service has no files, or `--version` of it does not exit 0 | The version before it is in service again, and the broken one is in `failed`, so it is not tried again (C-UPD-5) |
| `service-unreachable` | No job service answers | Jobs run on this machine. `<stateDir>/remote-hold.json` holds a wait of 1, 2, 4 ... minutes (at most 60) in which the service is not asked. The first answer removes the file |
| `login-expired` | A login is expired (`expired`, no token or `expiresAt` past) | The pool skips the login (reason `login expired`) and the others serve. One `warning` event of kind `login-expired` is given for each expiry. A new sign-in has a new expiry, so it is used again |
| `stale-lock` | A `*.lock` or `*.lock.take` file under the state folder whose owner (process, start time, boot time) is gone | It is released after that check; a live owner's lock is never touched |
| `settings-broken` | The settings file is not readable JSON or fails the load check | The last good settings (`config.last-good.json`, saved by a tick after a clean load) stay in use and the fault is named. A missing named file still stops the command |
| `reading-old` | A pool account is `stale` and read over 15 minutes ago, or its reading failed | It is `unread`, never `has room` (C-ROOM-1: only a young reading counts); the account list is read again |
| `disk-low` | Under 10% of the disk, or under 2 GiB, is free | Finished job folders under `<stateDir>/jobs` are removed. A clone with uncommitted changes, commits no remote branch holds, a running process or an unreadable state is never touched |

- C-REP-1. `doctor` and `tick --dry-run` change nothing. `doctor --fix` and a tick repair each fault they find, one after another, and give the state of each: `ok`, `found`, `repaired`, `failed`, `held` (a wait runs) or `stopped`.
- C-REP-2. A repair is checked after it runs: it counts as `repaired` when the fault is gone, or when it is a fault that is held and not cured (the wait, the last good settings, a skipped login).
- C-REP-3. One fault is repaired at most 3 times in an hour (`<stateDir>/repairs.json`). The next time it is `stopped`, no repair runs, and one alarm event and one `warning` hook call (kind `repair-stopped`) give the reason. It is repaired again when an hour has passed with fewer than 3 repairs.
- C-REP-4. A repair never claims a reset, spends on a paid key, signs in, loosens a limit or removes work that is not pushed.
- C-REP-5. The settings of `remote` may hold `restart`: a list of text (the program, then its arguments).

## 12. Updates

- C-UPD-1. `poolshark update` installs the newest allowed version; `update --check` only says what it would do and changes nothing; after `update --back` it names the version it does not try again, never that the running one is the newest; `tick` runs the same check (`tick --dry-run` as `--check`) and puts its result in `update` of its JSON, with a fault as an `update-failed` warning. Test: `test/update/update.test.mjs`.
- C-UPD-2. The setting `updates`: `auto` (default) takes fixes and features of the running major version; `off` takes nothing; a version (`"1.4.2"`) is a pin that is never moved. Any other value stops the command at load. Test: `test/update/update.test.mjs`.
- C-UPD-3. A major version is never installed by itself: it is stored as waiting, and `status` shows it as a warning line. Test: `test/update/update.test.mjs`.
- C-UPD-4. Before the switch: npm's integrity value matches the installed copy, the version has provenance and passes `npm audit signatures`, and its `self-test` finds no code fault (exit 0, or 3 for an environment fault only). The version is installed beside the others in `<home>/versions/<version>/` (`<home>` is `$POOLSHARK_STATE_DIR`, else `~/.poolshark`), whose `package.json` names it, so `npm audit signatures` has it to check. A failed check keeps the old version and that version is not tried again. Tests: `test/update/update.test.mjs`, `test/acceptance/update.acceptance.mjs`.
- C-UPD-5. After the switch the new version must start (`status --pool-only --json`), else the old one is back in service by itself and the new one is not tried again. `update --back` goes back by hand and the version left is not tried again. Tests: `test/update/update.test.mjs`, `test/acceptance/update.acceptance.mjs`.
- C-UPD-6. A copy run from a git checkout (a `.git` in its folder), or when the folder for new versions cannot be written, is never changed and never runs another version; a copy in a read-only install folder (owned by root) still takes new versions, installed beside it, and forwards to them. Test: `test/update/update.test.mjs`.
- C-UPD-7. The installed command runs the version in service when that one is newer than itself. A switch deletes no folder at once. `<home>/poolshark-current.mjs` is the one stable entry point: it reads the version in service when it starts, and no file Pool Shark writes names a version folder (wrappers, launch jobs and services call it, or the command a person runs). An update keeps the newest 3 version folders and the ones in service, before it or pinned, and deletes an older one only when no running process and no file Pool Shark wrote names its folder; a process list that cannot be read keeps them all. The result holds one line, `cleanup: deleted ...; kept ... (why)`. A pin (`updates` set to a version) is never moved or deleted, and `update --back` needs no network. `acceptance-update.yml` proves it on every merge to `main` and nightly. Test: `test/acceptance/update.acceptance.mjs`.
