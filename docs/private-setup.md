# A private setup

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
