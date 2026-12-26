# Codex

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

**Terms.** [docs/codex-terms.md](codex-terms.md) records what was checked on 2026-12-22. In short: poolshark starts the official `codex` program in its documented non-interactive mode, for one person, and never reads or shares a login file. OpenAI's terms forbid sharing account credentials and forbid a way around a rate limit. Several of your own logins that take turns when one is full can be read as such a way, and that risk is yours. Use only accounts you own.
