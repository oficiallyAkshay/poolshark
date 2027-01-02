# Keys from 1Password

poolshark can read its keys from 1Password. The settings file holds references (vault, item, field) and never a value. One token in the environment is all that a machine needs, so the same settings work on a Mac, on Linux and on a cloud host.

Every name on this page is made up. Replace each with your own.

## Two ways to read

| Mode | What reads the key | What the machine needs |
|---|---|---|
| `service-account` | the `op` program (1Password CLI 2), run once for each read | `op` installed, and a service account token in `OP_SERVICE_ACCOUNT_TOKEN` |
| `connect` | an HTTP request to your 1Password Connect server | the server's address in the settings, and a Connect token in `OP_CONNECT_TOKEN` |

poolshark installs neither. A read by `op` starts a program, so it is slower than a Connect read. The key walk gives each read 3 seconds (contract C-ADP-6); a read that takes longer counts as no key for that job.

## Settings

By service account:

```json
{
  "secrets": {
    "adapter": "env+1password",
    "onePassword": {
      "mode": "service-account",
      "opPath": "/usr/local/bin/op",
      "refs": {
        "ANTHROPIC_API_KEY_SAMPLE": { "vault": "Tools", "item": "Model keys", "field": "sample" }
      }
    }
  }
}
```

By Connect:

```json
{
  "secrets": {
    "adapter": "env+1password",
    "onePassword": {
      "mode": "connect",
      "connectUrl": "https://connect.example.com",
      "cacheSeconds": 60,
      "refs": {
        "ANTHROPIC_API_KEY_SAMPLE": { "vault": "Tools", "item": "Model keys", "field": "sample" },
        "ANTHROPIC_ADMIN_KEY_SAMPLE": { "vault": "Tools", "item": "Model keys", "field": "admin" }
      }
    }
  }
}
```

- `secrets.adapter` lists the adapters in the order they are tried, joined by `+`: `env`, `keychain`, `1password`. With `env+1password`, a value in the environment wins and 1Password gives the rest.
- `refs` maps a secret name to its place in 1Password. A name that matches the key pattern (`ANTHROPIC_API_KEY_<NAME>`) is a credit key with no environment value needed. Any other secret name of the settings (an `adminKey`, a service token, an app's client secret) can have a reference too.
- `vault`, `item` and `field` are the names you see in 1Password, with no slash. A `vault` or an `item` may also be its id (26 lowercase letters and digits), in both modes, as the `op` program takes it. In Connect mode `field` is the field's label or its id.
- `tokenEnv` is the environment name that holds the token. The default is `OP_SERVICE_ACCOUNT_TOKEN` or `OP_CONNECT_TOKEN`. The token itself is never in the settings file.
- `opPath` is the absolute path of `op`. Without it, `op` is found on `PATH`.
- `cacheSeconds` is how long a value that was read stays in memory: 60 by default, 900 at most, 0 for never. Nothing is written to a file.

Give the token to one command like this:

```sh
OP_CONNECT_TOKEN="$(cat /run/secrets/connect-token)" poolshark run --kind judgment --text-only -- "Say ok"
```

## A whole example for Anthropic credit keys

Two credit keys and an admin key for the credit reading, read through Connect, the vault and the item each given once by name and once by id. Every name and id is made up.

```json
{
  "secrets": {
    "adapter": "env+1password",
    "onePassword": {
      "mode": "connect",
      "connectUrl": "https://connect.example.com",
      "refs": {
        "ANTHROPIC_API_KEY_TEAM_A": { "vault": "Tools", "item": "Model keys", "field": "team-a" },
        "ANTHROPIC_API_KEY_TEAM_B": { "vault": "abcdefghijklmnopqrstuvwxyz", "item": "zyxwvutsrqponmlkjihgfedcba", "field": "team-b" },
        "ANTHROPIC_ADMIN_KEY_TEAM": { "vault": "Tools", "item": "Model keys", "field": "admin" }
      }
    }
  },
  "keyPattern": "^ANTHROPIC_API_KEY_[A-Z0-9_]+$"
}
```

Run it with the token in the environment, then ask what was read:

```sh
OP_CONNECT_TOKEN="$(cat /run/secrets/connect-token)" poolshark keys
```

- `ANTHROPIC_API_KEY_TEAM_A` and `ANTHROPIC_API_KEY_TEAM_B` match the pattern, so both count as credit keys.
- `ANTHROPIC_ADMIN_KEY_TEAM` does not match, so it is not a credit key. `keys` names it: `1Password reference ANTHROPIC_ADMIN_KEY_TEAM is not counted as a credit key: its name does not match ...`. Name it as an org's `adminKey` in the credit source to read spend with it.
- A key that could not be read is named with its cause, for example `key ANTHROPIC_API_KEY_TEAM_A was not read: 1password: ANTHROPIC_API_KEY_TEAM_A (Tools/Model keys/team-a) not read: the vault was not found`. `poolshark credit`, `tick` and `doctor` show the same cause. It is the fixed words of the table below, never a key or a token.

## What you see

A job's event line names the key and where its value came from, never the value:

```json
{"type":"credit","lane":"credit","outcome":"ok","key":"ANTHROPIC_API_KEY_SAMPLE","key_source":"1password"}
```

A read that fails prints one line and writes one warning event (`kind: "secret-not-read"`). The line names the reference and the cause. The job then goes on with the keys that were read, or ends with no key.

| Cause | Line |
|---|---|
| The item does not exist | `[poolshark] 1password: ANTHROPIC_API_KEY_SAMPLE (Tools/Model keys/sample) not read: the item was not found` |
| The token is refused | `... not read: the token was refused` (Connect adds the HTTP status) |
| The server does not answer | `... not read: the Connect server was not reachable` (by service account: `1Password was not reachable`) |
| The token is not set | `... not read: the token is not set (environment name OP_CONNECT_TOKEN)` |

The other causes are `the vault was not found`, `the field was not found`, `the field is empty`, `the op program was not found` and a read that did not answer in 10 seconds.

## Check it

`node scripts/acceptance-secrets.mjs` in a checkout runs a job in each mode and each fault above against a stand-in 1Password, then searches the output, the events and the state folder for the key value and the token. The workflow `acceptance-secrets` runs it on every merge to `main` and once a night.
