# Keys from 1Password

poolshark can read its keys from 1Password. The settings file holds references (vault, item, field) and never a value. One token in the environment is all that a machine needs, so the same settings work on a Mac, on Linux and on a cloud host.

Every name on this page is made up. Replace each with your own.

## How a key is read

1Password Connect is the only place poolshark reads a key from. A key in the environment, in the macOS keychain or behind a service account is never used, and nothing keeps a key in a file, a keychain or a cache after the job that read it. The settings hold the server's address and references, never a value. The machine needs only one token, in `OP_CONNECT_TOKEN` (or the name `tokenEnv` gives); poolshark never stores or prints it.

The key walk gives each read 3 seconds (contract C-ADP-6). With Connect unreachable, a job ends with the cause and runs on no stored copy.

## Settings

```json
{
  "secrets": {
    "adapter": "1password",
    "onePassword": {
      "connectUrl": "https://connect.example.com",
      "cacheSeconds": 0,
      "refs": {
        "ANTHROPIC_API_KEY_SAMPLE": { "vault": "Tools", "item": "Model keys", "field": "sample" },
        "ANTHROPIC_ADMIN_KEY_SAMPLE": { "vault": "Tools", "item": "Model keys", "field": "admin" }
      }
    }
  }
}
```

- `secrets.adapter` is `1password`, the only adapter.
- `refs` maps a secret name to its place in 1Password. A name that matches the key pattern (`ANTHROPIC_API_KEY_<NAME>`) is a credit key with no environment value needed. Any other secret name of the settings (an `adminKey`, a service token, an app's client secret) can have a reference too.
- `vault`, `item` and `field` are the names you see in 1Password, with no slash. A `vault` or an `item` may also be its id (26 lowercase letters and digits). `field` is the field's label or its id.
- `tokenEnv` is the environment name that holds the token. The default is `OP_CONNECT_TOKEN`. The token itself is never in the settings file.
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
    "adapter": "1password",
    "onePassword": {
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
| The server does not answer | `... not read: the Connect server was not reachable` |
| The token is not set | `... not read: the token is not set (environment name OP_CONNECT_TOKEN)` |

The other causes are `the vault was not found`, `the field was not found`, `the field is empty` and a read that did not answer in 10 seconds.

## Check it

`node scripts/acceptance-secrets.mjs` in a checkout runs a job and each fault above against a stand-in 1Password, then searches the output, the events and the state folder for the key value and the token. The workflow `acceptance-secrets` runs it on every merge to `main` and once a night.

## The number of keys read

On the engine Mac each tick reads every reference above through Connect and writes `~/.outcome-factory/poolshark/proof-keys.json` as `{ "writtenAt", "value", "items": [{ "name", "ok" }], "waiting" }`. `value` counts the keys read; it is `null`, with `waiting` saying why, when Connect cannot be asked or no reference is set. The file holds names only.
