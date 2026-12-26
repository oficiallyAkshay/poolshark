# OpenAI keys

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
