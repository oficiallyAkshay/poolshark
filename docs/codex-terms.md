# Codex: what was checked about the terms

Checked on 2026-12-22, for one person who runs their own Codex logins with poolshark. This is a record of what was read, not legal advice. Read the terms yourself before you turn Codex on.

## What was read

| Source | What it says |
|---|---|
| OpenAI Terms of Use, the version effective January 1, 2026 (`https://openai.com/policies/row-terms-of-use/`) | "You may not share your account credentials or make your account available to anyone else and are responsible for all activities that occur under your account." |
| The same page, the list of what you cannot do | You may not "circumvent any rate limits or restrictions or bypass any protective measures or safety mitigations we put on our Services." |
| The Codex repository's docs (`docs/exec.md` and `docs/authentication.md` in `openai/codex`) | They name non-interactive mode (`codex exec`) and sign-in as documented uses and point to `https://developers.openai.com/codex/noninteractive` and `https://developers.openai.com/codex/auth`. |
| The Codex source (`codex-rs/exec` and `codex-rs/protocol`) | `codex exec --json` prints one JSON event a line, and a `token_count` event carries `rate_limits` with `used_percent`, `window_minutes` and `resets_at` for each window. poolshark reads only these. |

## What poolshark does with a Codex login

- It starts the official `codex` program with `codex exec`, the documented non-interactive mode. For a job on a Codex login it sends no request to OpenAI itself and sets no User-Agent. (A job that asks for an OpenAI API key is another path: the key is the user's own paid key, used as the API documents; `docs/contract.md`, C-OAI-1 to C-OAI-6.)
- It serves one person. It never proxies a login for another person and never moves a login to another machine.
- It never reads, copies or refreshes a login's `auth.json`. It only checks that the file is there. You sign in with `codex login` yourself.
- It removes `OPENAI_API_KEY` and `CODEX_API_KEY` from the job's environment, so a job is paid by the login it was given.
- It reads room only from what Codex wrote in that login's own session files. With nothing written, it says "not read".

## What stays your risk

- **Several logins that take turns.** When one login is full, poolshark runs the job on your next login. The terms forbid a way around a rate limit, and that sentence can be read to cover this. The pages read do not say how many accounts one person may hold. With one login in the config, this risk does not exist.
- **Whose logins.** Only your own accounts are in scope. A login that belongs to another person breaks the first sentence above.
- **Plan rules.** A team or enterprise plan can have its own rules. They were not read.

Codex is off until the config names a `codex-logins` source, and a job uses it only when the job asks.
