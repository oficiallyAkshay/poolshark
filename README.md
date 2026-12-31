<h1 align="center">🦈 poolshark</h1>

<p align="center">
  <b>Stacks your AI subscription's API credit, weekly usage and free resets to maximize your usage.</b>
</p>

<p align="center">
  <a href="https://github.com/oficiallyAkshay/poolshark"><img alt="clones of this repository, last seven days and all time" src="https://img.shields.io/badge/dynamic/json?url=https://raw.githubusercontent.com/oficiallyAkshay/poolshark/badges/clones.json&query=$.badge&label=clones&logo=github&logoColor=white"></a>
</p>

<p align="center"><img alt="The poolshark patch: a shark fin over a pool table" src="https://raw.githubusercontent.com/oficiallyAkshay/poolshark/main/logo/patch/poolshark-patch.png" width="300"></p>

Your AI subscription gives you API credit, weekly usage and free resets. poolshark serves one person's agents, loops and scheduled jobs from all three, so a job never waits on a limit that another unit could serve.

## Features

- 💳 **Credit first.** Monthly API credit is spent soonest expiry first, so it does not lapse unused.
- 🔑 **Logins next.** Your Claude logins take turns, and when the active one is full, the one whose week refills soonest serves the job.
- 🔄 **Free resets last.** A reset is claimed when every other unit is dry, or before it expires.
- 🤝 **Codex on request.** A job runs on your Codex logins only when it asks, and a Claude job never goes there.
- 🔑 **OpenAI keys on request.** A text job runs on your OpenAI API keys only when it asks. A call that may have been billed is never sent again.
- 🧩 **Columns you set.** Credit keys, then logins, then free resets is the default order, and each column is configurable.
- ⏰ **Warned before it is lost.** Credit or a reset that will expire with value left is reported, with the dollars at stake.
- 🗝️ **One pool for any key.** Several keys or apps for one service, such as Linear, take turns in a group.
- **Refuses a job before it starts.** Set `requireModel` to refuse a job with no model, and `privateWordsFile` to a file of patterns (one a line) to refuse a job whose text matches one. A refused job exits 10 and names a line number, never the word. A refused job service token is read a second time before the job gives up.
- 🩹 **Repairs itself.** The tick repairs a stale lock, a broken settings file, an expired login, an old reading, a lost job service, a version that will not start and a full disk, at most 3 times an hour for one fault. `poolshark doctor --fix` repairs now.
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
npm install poolshark
npx poolshark status
```

Install it globally (add `-g`) to run `poolshark` from any folder. On a new machine with nothing set up, `status` shows what is missing:

```text
lane    account  state
------  -------  ---------------------------------------------------
credit  -        no credit key found
agent   -        spent today $0.00
pool    -        no logins are set up: the config names no cswapPath

active login: unknown
open batches: 0
runs today (2026-12-22 UTC): none
warning: tick has never run
```

A first job, such as `poolshark run --kind judgment -- "<prompt>"`, then ends with exit 3 and one `lane=none` line that names the same cause. [Set it up](#set-it-up) gives it a lane.

Pool Shark installs its own fixes and features by itself (`updates: "auto"`, the default): `tick` checks npm, and `poolshark update` does it now. To opt out, set `"updates": "off"` in the settings file, or name a version (`"updates": "1.4.2"`) to stay on it. A major version is never installed by itself: `status` shows a notice. `poolshark update --back` goes back to the version before. A copy run from a git checkout or a read-only folder is never changed.

To remove it, run `poolshark gh remove` if you put the gh wrapper in place, then uninstall the package with npm. The state folder stays until you delete it.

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
- `claims.mode` is `auto`, `ask` or `off`. `auto` claims a reset when a rule wants it. `ask` makes a request and claims only after your yes (see [Approve each reset](docs/resets.md)). `off` turns automatic claims off. The older `claims.enabled` still works: `true` is `auto` and `false` is `off`.
- `sources` holds one entry for each service. `console-credit` needs `planUsd` and `grantDay` for each org; an org with no paid plan has `planUsd` 0. `adminKey` and `keys` are names of secrets, never values.
- `columns` sets the order of tiers for a column. `kindColumns` maps a job kind to a column.
- `cswapPath` is the absolute path of cswap, a separate account-switch tool that runs `claude` as another of your logins. poolshark ships none; without it, the logins tier is skipped.
- `beta` is the `anthropic-beta` header value and `claudeVersion` is the version number that your Claude Code reports. Both go with every usage read and claim.
- `accountsCommand` is the absolute path of a program that you write. poolshark ships none. It takes no arguments and prints one JSON array, one object for each login, with the access token that the login holds now:

```json
[{ "number": 1, "email": "you@example.com", "organizationUuid": "00000000-0000-0000-0000-000000000000", "accessToken": "sk-ant-oat01-…", "expiresAt": 1893456000000 }]
```

`expiresAt` is a time in milliseconds since 1970. poolshark never refreshes a token, and it never calls a login whose token has expired. Run `poolshark resets list` to check the file and the logins: it prints each time in UTC.

## Guides

| Guide | What it covers |
|---|---|
| [Codex](docs/codex.md) | Run a job on your Codex logins when the job asks for it |
| [OpenAI keys](docs/openai-keys.md) | Run a text job on your OpenAI API keys when the job asks for it |
| [1Password](docs/1password.md) | Read keys from 1Password on a Mac or on Linux |
| [A private setup](docs/private-setup.md) | Keep your accounts, hosts, guard and rules in a folder of your own |
| [Several machines](docs/job-service.md) | Run jobs on a second machine: the receiver's guide is `docs/guides/cell.md` in the public outcome-factory repository |
| [Approve each reset](docs/resets.md) | Claim a free reset only after your yes |
| [Run the tick](docs/tick.md) | Read credit, claim an expiring reset and repair common faults every 15 minutes |
| [Run a drill](docs/drills.md) | Cut the route to the other Mac and prove a job runs here alone, never twice |
| [GitHub reads](docs/github-reads.md) | Send GitHub reads to a lent token, not the login's budget |
| [Anonymous numbers](docs/telemetry.md) | The anonymous usage numbers Poolshark can send, every field, and how to keep it off |
| [Contract](docs/contract.md) | What each command does, its exit codes and its rules |

## Security and limits

poolshark needs your own API keys and Claude logins, read through the environment, the macOS keychain or 1Password, and sends each only to the service it belongs to. A Codex login stays in its own folder: poolshark hands the folder to the `codex` program and never reads the login file. An OpenAI key goes only to `api.openai.com`, and only for a job that asked for it.

This repository holds no private text. The `repo-checks` job runs Spillproof as one step, which screens the new commits of a pull request for keys and private files.

- ❌ proxies requests for other people
- ❌ signs in to a Console page
- ❌ sends telemetry unless you say yes: anonymous usage numbers at most once an hour, off by default, and `DO_NOT_TRACK` and CI send nothing ([what it holds](docs/telemetry.md))
- ❌ buys credit

By default, reset claims are on. The usage read and the reset claim both send Claude Code's own User-Agent, because the usage read answers only to it. This can conflict with the provider's terms, and that risk is yours. Only your own accounts are in scope: use poolshark on accounts you own, never on someone else's. Set `claims.mode` to `off` to stop them, or to `ask` to approve each one.

By default, credit left per org comes from your plan amount and grant day in the config, because no API lists grants, so a figure can differ from the Console. A free token-count call with each org's first key checks it: a key refused for a low balance shows $0, and a key that works with no credit counted shows as not known. The 5-hour reset is shown and never claimed. Resets and spend stay current only while the tick command runs.

## Releases

Every merge to `main` with a changeset is released by itself: the version is the highest pending bump (a `major` is a minor before 1.0), the changelog comes from the changesets, and the npm package (trusted publishing, with provenance), the tag and the GitHub release follow once the tests, and an install check pass. A merge with no changeset releases nothing. A published release is never deleted or replaced: a bad one is marked as deprecated and a newer one follows. An update keeps the newest few version folders and any a running process or a file Pool Shark wrote names, and deletes an older one only when nothing names it; a pinned version is never deleted. See `docs/contract.md`, section 10.
