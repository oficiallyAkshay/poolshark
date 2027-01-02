# poolshark as a job runner

A build engine can hand an agent step to poolshark. poolshark picks the account with room, runs the agent in a fresh checkout of the step's branch, and pushes only that branch. The engine calls two commands.

## The contract

```bash
poolshark run --kind judgment --repo <name> --branch <branch> --timeout <minutes> --permission-mode <mode> --caller <id>
poolshark cancel <id>
```

- The prompt comes on stdin. The answer goes to stdout.
- A stderr line `job <id> is running` names the job. `cancel <id>` takes that id.
- Run the command in a clone of the repository. Its `origin` remote is where the branch comes from and where it goes back to. `<name>` is the last part of that address, without `.git`.
- The job runs in a fresh clone of `<branch>`, in the `jobs` folder of the state folder. A pre-push hook is a seatbelt, not a guard: it keeps an honest job to `<branch>` and never a delete, but `--no-verify` skips it, so the remote's branch rules are the guard. After an ok run, poolshark fetches the commits the agent made and did not push into your own folder and pushes them from there, never from the clone. The clone is removed when the job ends.
- `cancel <id>` stops the job's process group (a stop signal, then a kill after 10 seconds) and exits 0. The branch stays as it is.

| Exit | Meaning |
| --- | --- |
| 0 | Done. The answer is on stdout. |
| 2 | A call poolshark does not take: no `--branch`, a folder of another repository, a branch that is not pushed, `main` or `master`, or a brief that pushes to another branch. A usage line goes to stderr. The job never started. |
| 3 | No account has room. A line `lane=none reason=...` goes to stderr. The job never started. |
| 10 | Refused. The job never started. |
| 1 | The job failed. |

With a `remote` block in the settings (one `url`, or `urls` for several service machines), `run --repo --branch` goes to the job service on the other machine instead, and `cancel` asks that service ([The job service moved](job-service.md)).

## A settings example

poolshark's settings (`~/.poolshark/config.json`) need only the agent and the pool:

```json
{
  "secrets": { "adapter": "1password", "onePassword": { "connectUrl": "https://connect.example.invalid", "refs": {} } },
  "cswapPath": "/usr/local/bin/cswap",
  "sources": { "claude-accounts": { "type": "claude-accounts", "beta": "oauth-2025-04-20", "claudeVersion": "2.1.0", "accountsCommand": "/usr/local/bin/list-logins" } },
  "columns": { "claude-text": { "tiers": [{ "kind": "pool", "source": "claude-accounts" }] } },
  "kindColumns": { "judgment": "claude-text" }
}
```

The engine's settings name poolshark as the command of its remote slots:

```json
"agent": { "remoteSlots": { "cmd": ["poolshark"], "slots": 2, "repos": ["my-private-repo"], "timeoutMin": 120 } }
```
