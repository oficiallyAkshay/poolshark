<h1 align="center">🦈 poolshark</h1>

<p align="center">
  <b>Stacks your AI subscription's API credit, weekly usage and free resets to maximize your usage.</b>
</p>

<p align="center"><img alt="The poolshark patch: a shark fin over a pool table" src="https://raw.githubusercontent.com/oficiallyAkshay/poolshark/main/logo/patch/poolshark-patch.png" width="300"></p>

Your AI subscription gives you API credit, weekly usage and free resets. poolshark serves one person's agents, loops and scheduled jobs from all three, so a job never waits on a limit that another unit could serve.

## Features

- 💳 **Credit first.** Monthly API credit is spent soonest expiry first, so it does not lapse unused.
- 🔑 **Logins next.** Your Claude logins take turns, and the one with the most room serves the job.
- 🔄 **Free resets last.** A reset is claimed when every other unit is dry, or before it expires.
- 🤝 **Codex on request.** A job runs on your Codex logins only when it asks, and a Claude job never goes there.
- 🔑 **OpenAI keys on request.** A text job runs on your OpenAI API keys only when it asks. A call that may have been billed is never sent again.
- 🧩 **Columns you set.** Credit keys, then logins, then free resets is the default order, and each column is configurable.
- ⏰ **Warned before it is lost.** Credit or a reset that will expire with value left is reported, with the dollars at stake.
- 🗝️ **One pool for any key.** Several keys or apps for one service, such as Linear, take turns in a group.
- 🧾 **Data out.** Status and events come as JSON that any page or script can read.

## Fit

Use it when:

- You run several Claude logins, API keys or both for your own work.
- You run headless jobs that stall on a limit while another account sits idle.
- You hold monthly API credit or free resets that expire if no job uses them.

Look elsewhere when:

- You need a proxy for other people's requests or for a chat app.
- You want a gateway that sets budgets for API keys alone.

## Install and run

poolshark needs Node 22 or later. It runs as one command on your own machine, with its state kept there.

```sh
npm install -g poolshark
poolshark run --kind judgment -- "Summarize the open pull requests in one paragraph"
```

Pool Shark installs its own fixes and features by itself (`updates: "auto"`, the default): `tick` checks npm, and `poolshark update` does it now. To opt out, set `"updates": "off"` in the settings file, or name a version (`"updates": "1.4.2"`) to stay on it. A major version is never installed by itself: `status` shows a notice. `poolshark update --back` goes back to the version before. A copy run from a git checkout or a read-only folder is never changed.

`run` sends the job to the first tier of its column that has room and prints the answer. `poolshark help` lists every command, and [docs/contract.md](docs/contract.md) states what each one does.

## Set it up

poolshark reads one JSON file: `--config <file>`, else `$POOLSHARK_CONFIG`, else `config.json` in the state folder. The state folder is `$POOLSHARK_STATE_DIR` when it is set, else `~/.poolshark`. Without a file, every setting is its default. This example turns on credit, logins and resets. Replace each value with your own.

```json
{
  "secrets": { "adapter": "env+keychain" },
  "claims": { "mode": "auto" },
  "cswapPath": "/usr/local/bin/cswap",
  "sources": {
    "claude-accounts": {
      "type": "claude-accounts",
      "beta": "oauth-2025-04-20",
      "claudeVersion": "2.1.0",
      "accountsCommand": "/usr/local/bin/list-logins"
    },
    "console": {
      "type": "console-credit",
      "orgs": [
        { "name": "main", "adminKey": "ANTHROPIC_ADMIN_KEY_MAIN", "planUsd": 200, "grantDay": 12, "keys": ["ANTHROPIC_API_KEY_MAIN"] }
      ]
    }
  },
  "columns": {
    "claude-text": { "tiers": [{ "kind": "credit-keys" }, { "kind": "pool", "source": "claude-accounts" }, { "kind": "reset", "source": "claude-accounts" }] }
  },
  "kindColumns": { "judgment": "claude-text" }
}
```

- `secrets.adapter` lists the places keys are read from, joined by `+` and tried in order: `env`, `keychain` (macOS) and `1password`. Credit keys are the environment names that match `ANTHROPIC_API_KEY_<NAME>`, plus the 1Password references with such a name.
- `1password` reads a key by service account or by a Connect server, on a Mac or on Linux. The settings hold references (vault, item, field), never a value, and the machine needs only its one token: [docs/1password.md](docs/1password.md).
- `claims.mode` is `auto`, `ask` or `off`. `auto` claims a reset when a rule wants it. `ask` makes a request and claims only after your yes (see [Approve each reset](#approve-each-reset)). `off` turns automatic claims off. The older `claims.enabled` still works: `true` is `auto` and `false` is `off`.
- `sources` holds one entry for each service. `console-credit` needs `planUsd` and `grantDay` for each org; an org with no paid plan has `planUsd` 0. `adminKey` and `keys` are names of secrets, never values.
- `columns` sets the order of tiers for a column. `kindColumns` maps a job kind to a column.
- `cswapPath` is the absolute path of cswap, a separate account-switch tool that runs `claude` as another of your logins. poolshark ships none; without it, the logins tier is skipped.
- `beta` is the `anthropic-beta` header value and `claudeVersion` is the version number that your Claude Code reports. Both go with every usage read and claim.
- `accountsCommand` is the absolute path of a program that you write. poolshark ships none. It takes no arguments and prints one JSON array, one object for each login, with the access token that the login holds now:

```json
[{ "number": 1, "email": "you@example.com", "organizationUuid": "00000000-0000-0000-0000-000000000000", "accessToken": "sk-ant-oat01-…", "expiresAt": 1893456000000 }]
```

`expiresAt` is a time in milliseconds since 1970. poolshark never refreshes a token, and it never calls a login whose token has expired. Run `poolshark resets list` to check the file and the logins: it prints each time in UTC.

## Codex

Codex is off until the config names your Codex logins. A login is one Codex home folder that you signed in to yourself (`CODEX_HOME=/path/to/home codex login`). poolshark ships no `codex` program.

```json
{
  "codexPath": "/usr/local/bin/codex",
  "sources": {
    "codex": { "type": "codex-logins", "logins": [{ "name": "first", "home": "/path/to/codex-home-first" }, { "name": "second", "home": "/path/to/codex-home-second" }] }
  }
}
```

```sh
poolshark run --kind judgment --provider codex -- "Summarize the open pull requests in one paragraph"
```

- A job asks with `--provider codex`, or with `--column` and a Codex column (the source above adds one named `codex`). No other job goes to Codex, also when every Claude account is full. A Codex job never goes to Claude, also when every Codex login is full: it ends with exit 3.
- The login with the most room runs the job. A full login is left out, and the next login takes over when one fills up during a run.
- Room is what Codex itself reported after its last turn on that login. `poolshark status` shows each login as `room`, `full until <time>`, `no login` or `not read`. poolshark never guesses a figure Codex did not report.
- The exit codes, the run line and the job service are the same as for a Claude job. `--permission-mode` becomes the Codex sandbox: none, `default` and `plan` read only, `acceptEdits` writes in the job's folder, `bypassPermissions` runs with no sandbox. `--allowed-tools`, `--disallowed-tools` and `--deny-settings` are Claude limits that Codex cannot take, so a Codex job with one is refused (exit 2).
- With no `--model`, the job runs the model Codex picks. Codex reports no cost for a login, so the cost shows `not reported`.
- Each Codex job writes one event line with `"type": "provider"`, the provider, and how the job asked (`flag` or `column`).

**Terms.** [docs/codex-terms.md](docs/codex-terms.md) records what was checked on 2026-12-22. In short: poolshark starts the official `codex` program in its documented non-interactive mode, for one person, and never reads or shares a login file. OpenAI's terms forbid sharing account credentials and forbid a way around a rate limit. Several of your own logins that take turns when one is full can be read as such a way, and that risk is yours. Use only accounts you own.

## OpenAI keys

OpenAI keys are off until the config names them. The config holds key names only; the values stay in the environment or the macOS keychain.

```json
{
  "sources": {
    "openai": { "type": "openai-keys", "keys": ["OPENAI_KEY_FIRST", "OPENAI_KEY_SECOND"], "model": "gpt-example", "price": { "input": 1.25, "output": 10 } }
  }
}
```

```sh
poolshark run --kind mechanical --provider openai -- "Give this change a one-line title"
```

- A job asks with `--provider openai`, or with `--column` and an OpenAI column (the source above adds one named `openai`). No other job is sent to a paid OpenAI key, also when every Claude account and key is full. An OpenAI job never goes to Claude or to a Codex login.
- Only a text job runs on a key: `--kind mechanical` or `--text-only`, with no tools or folders. The model is `--model`, else the source's `model`.
- Keys take turns. A key that OpenAI refuses (401, 403 or 429) is skipped, and the next key gets the job.
- A call that may have been billed is never sent again. An answer that is cut off ends the job with exit 5, and the same job sends nothing for 24 hours.
- OpenAI reports tokens and no cost. With `price` (USD for each million tokens, your own figures) the run line states the cost; with no `price` it says `not reported`.
- Each OpenAI job writes one event line with `"type": "provider"`, the provider, the key's name and how the job asked.
- Codex jobs stay on your Codex logins. Add `"codexJobs": true` to the source to let a Codex job run on these keys after every login: the `codex` program then gets one key as `CODEX_API_KEY`.

## A private setup

Your accounts, hosts, guard and rules can live in a folder of your own, outside this package. Name the folder with `--setup <dir>` before the command, or with `$POOLSHARK_SETUP`. No file of poolshark changes.

```
my-setup/
  config.json     the settings file above, plus a "plugins" block
  vault.mjs       export const secrets = { get(name), list() }
  logins.mjs      export const accounts = async () => [ ...logins ]
  guard.mjs       export const callerGuard = (job, context) => null
  hooks.mjs       export const hooks = { request, warning, failedJob }
```

```json
{ "plugins": { "secrets": "vault.mjs", "accounts": "logins.mjs", "callerGuard": "guard.mjs", "hooks": "hooks.mjs" } }
```

- `config.json` holds `sources`, `columns`, `kindColumns`, `secrets` and every other setting. `--config` or `$POOLSHARK_CONFIG` still names another file.
- `secrets` is read before the environment and the keychain. `list()` adds key names that no environment value holds.
- `accounts` returns the logins list, in place of `accountsCommand`.
- `callerGuard` answers `null`, `{ refused: "<why>" }` (exit 10, before any lane) or `{ board: true }`.
- `hooks` gets one event object for a request (`run`), a warning (`tick`) and a failed job. No event holds the prompt. A hook that throws, or takes more than 5 seconds, is named on stderr and stops nothing.
- A plug-in with a fault is named, as `plug-in <point> (<file>): <why>`, and stops only what needs it: a `secrets` fault every command that reads a secret, a `callerGuard` fault `run` and `serve`, an `accounts` fault only the reset rules.
- poolshark never runs a plug-in from a folder or a file that another user can write to, or from outside the setup folder. Make them yours alone: `chmod -R go-w my-setup`.

`test/fixtures/private-setup` is a made-up setup that uses every point.

## Two machines

The step-by-step guide is [docs/several-machines.md](docs/several-machines.md): install, token, start at boot, a check, update, and stop and remove, for one machine, a second Mac and a Linux or cloud host. Keep the service on a private network: whoever holds its token can send prompts to the server's Claude login. CI follows the guide's commands on two clean machines every night. In short:

One machine can run jobs for another. On the machine that serves, add `"service": { "port": 8000, "tokenField": "POOLSHARK_SERVICE_TOKEN" }` and run `poolshark serve`. On the other, set `"role": "dev"` and `"remote": { "url": "http://serving-host:8000", "tokenField": "POOLSHARK_SERVICE_TOKEN" }`. Each job carries an id that the caller makes (`run --job-id`, else one is made), and the service never runs an id twice. A job runs on the calling machine only when the service never took it. Callers named in `localOnlyCallers` always run on their own machine. `docs/duties.md` lists each duty a caller can count on. With no `remote` block, `run --repo --branch` and `cancel` work as a job runner on this machine: [docs/job-runner.md](docs/job-runner.md) gives the contract and a settings example. On Linux, run the service from the container image (`Dockerfile`): Node, git, the `claude` program and Pool Shark, run as a user who is not root. Set `POOLSHARK_SERVICE_TOKEN` and `CLAUDE_CODE_OAUTH_TOKEN` in its environment, mount a settings file at `/etc/poolshark/config.json` that lists the repositories (`service.repos`, each a clone with an `origin` it can fetch and push), and set `ownLogin: true` so the pool is the container's own login. `GET /health` answers 503 with the reasons until git and claude start and the state folder can be written. `service.maxLoad` and `service.minFreeMemMb` make the machine refuse new jobs (429, with the reason) while it is over its load or memory limit. To use several service machines, give the client `"remote": { "urls": ["http://host-a:8000", "http://host-b:8000"], "tokenField": "..." }`: a job goes to the first that takes it, and never runs twice when one goes away. `run` tells each step of a job on stderr as it happens. A job that asked for Codex goes to the service only when the service's own config holds Codex logins; it runs there on Codex. The service and its client ship in the package; a stopped `run` ends its open request to the service at once.

When no lane takes a job, the `lane=none` line names the cause with one code: `unreachable`, `no-token`, `repo-not-listed`, `accounts-full` or `draining`. `poolshark doctor` makes the same four checks without a job (the service answers, its token is present, its repository list, free accounts), prints one line each and changes nothing. It exits 0 only when all four pass.

## GitHub reads without the login's budget

`poolshark gh install` puts a small wrapper in the place of `gh` and keeps the real program beside it as `gh-real`. The wrapper sends the REST reads of a repository (`gh api repos/...` with no write flag, `gh run view`, `gh run list`) to a token that `poolshark lend github-reads` gives from a group of GitHub Apps, so these reads do not spend the login's hourly budget. Every other call goes to the real gh with the login, unchanged, and so does a read the lent token is refused. `GH_POOL=off` turns the wrapper off for one call, and `poolshark gh remove` puts the real gh back. A gh upgrade that writes `gh` again removes the wrapper; `poolshark doctor` says so on its `gh` line, and `poolshark gh install` puts it back. Both commands are safe to run twice.

## Security and limits

poolshark needs your own API keys and Claude logins, read through the environment, the macOS keychain or 1Password, and sends each only to the service it belongs to. A Codex login stays in its own folder: poolshark hands the folder to the `codex` program and never reads the login file. An OpenAI key goes only to `api.openai.com`, and only for a job that asked for it.

This repository holds no private text. `scripts/leak-scan.mjs` runs on every pull request, on the tracked files and on the packed file, and fails on a home path, a private host name, a private network or mail address, and a key. Add your own words with `POOLSHARK_PRIVATE_WORDS` (a comma list); that list stays with you.

- ❌ proxies requests for other people
- ❌ signs in to a Console page
- ❌ sends telemetry
- ❌ buys credit

By default, reset claims are on. The usage read and the reset claim both send Claude Code's own User-Agent, because the usage read answers only to it. This can conflict with the provider's terms, and that risk is yours. Only your own accounts are in scope: use poolshark on accounts you own, never on someone else's. Set `claims.mode` to `off` to stop them, or to `ask` to approve each one.

By default, credit left per org comes from your plan amount and grant day in the config, because no API lists grants, so a figure can differ from the Console. A free token-count call with each org's first key checks it: a key refused for a low balance shows $0, and a key that works with no credit counted shows as not known. The 5-hour reset is shown and never claimed. Resets and spend stay current only while the tick command runs.

## Approve each reset

With `"claims": { "mode": "ask" }` poolshark claims no reset by itself. The two rules stay the same:

1. Every credit key and login is out of room: one reset, on the login at 95% weekly use or more whose own weekly reset is furthest away and more than 24 hours off.
2. A reset is about to expire: it is claimed in its own last 30 minutes, also when the login is not full. The login's own weekly reset coming sooner does not move the claim earlier.

When a rule wants a reset, poolshark makes one request. A rule 2 request is made when the reset has 24 hours left, so you have time to answer.

```bash
poolshark resets requests          # each request: login, weekly use, when it resets by itself, when the reset ends, the rule and its reason
poolshark resets approve <id>      # a yes
poolshark resets reject <id>       # a no
```

No answer is a no. An approved request is claimed only when its rule still holds on a fresh reading: if the login reset by itself or has room again, nothing is claimed and the request says why. One request is claimed once, on one machine or two. `poolshark status` shows the open requests, and each new request is one `reset-request` line in the event file (`events/<day>.jsonl` in the state folder), so a watcher of that file can tell you.

## Run the tick

`poolshark tick` reads credit spend, warns before a grant or reset expires and claims a reset that is about to end. Run it every 15 minutes: status warns after an hour without a tick. Use the full path of the command (`command -v poolshark` prints it), because cron and launchd start with a short `PATH`.

Cron, one line in `crontab -e`:

```
*/15 * * * * /full/path/to/poolshark tick
```

launchd, one job in `~/Library/LaunchAgents/poolshark.tick.plist`, then `launchctl load ~/Library/LaunchAgents/poolshark.tick.plist`:

```
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>poolshark.tick</string>
  <key>ProgramArguments</key><array><string>/full/path/to/poolshark</string><string>tick</string></array>
  <key>StartInterval</key><integer>900</integer>
</dict>
</plist>
```

## Releases

Every merge to `main` with a changeset is released by itself: the version is the highest pending bump (a `major` is a minor before 1.0), the changelog comes from the changesets, and the npm package (trusted publishing, with provenance), the tag and the GitHub release follow once the tests, an install check and a leak scan pass. A merge with no changeset releases nothing. See `docs/contract.md`, section 10.
