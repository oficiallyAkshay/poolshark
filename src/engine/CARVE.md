# Carve record: engine and runners

What was carried from the earlier source copy, and what changed.

| Part | Now in | Change |
|---|---|---|
| Root files of the module, and `redact.mjs` | `src/engine/` | Imports follow the new folders; header comments name the new paths. |
| `lanes/*.mjs` (pool, credit, batch, agent, loop) | `src/runners/` | Imports of engine files read `../engine/`. |
| `tests/*.test.mjs`, `tests/fixtures/` | `test/engine/`, with the lane tests (lanes, batch, loop, agent, agent-binary) in `test/runners/` | Imports follow the new folders. |

Private assumptions turned into settings:

| Was | Now |
|---|---|
| A fixed list of blocked tool names that included one private panel tool (`pool.mjs`) | The `disallowedTools` setting; the default holds only the two Claude desktop app servers |
| A fixed list of plugin names turned off for a pool job (`pool.mjs`) | The `pluginsOff` setting; the default is empty |
| The Agent SDK folder found under a private install tree (`agent-binary` test) | `POOLSHARK_AGENT_SDK_DIR`, else `node_modules/@anthropic-ai/claude-agent-sdk`; the test skips when absent |
| The private-word screen read the word lists of private boards | `private-words.test.mjs` screens home paths, mail addresses and tokens, and reads a maintainer's own list from `POOLSHARK_PRIVATE_WORDS` |

Removed text: dated internal-history comments (`router.mjs`, `run-cli.test.mjs`), the progress-pane wording of one test and its fixture, and the module's private repository references in header comments.

Joined: `src/cli.mjs` is the `poolshark` command. It reads the settings file (`--config`, `POOLSHARK_CONFIG`, or `<state dir>/config.json`), builds the secret chain (env, keychain, 1Password), wires the reset lane into the engine, and adds `tick`, `credit`, `resets`, `lend` and `report`. `scripts/consumer-run.mjs` packs the tarball and runs a consumer's suites on an offline install.

Open differences from `docs/contract.md`: none for C-CMD-2; only the `credit-running.json` state file remains, with no command.

Added: columns (`columns` setting, `--column` flag, the reset tier and the router's claim step). The default column is `claude-text`: credit, then the pool, then a reset.
