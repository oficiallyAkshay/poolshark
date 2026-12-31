# Drills

A drill breaks one thing on purpose, checks that Pool Shark kept its promise, and puts the thing back.

## other-mac-cut

Proves that when the other Mac cannot be reached, this Mac runs a job alone, and that no job id runs on both Macs.

```
poolshark drill other-mac-cut [--json]
```

The drill:

1. makes a job id of 12 hex characters;
2. cuts the route to the other Mac;
3. runs one job here with that id;
4. puts the route back, always, even when the job failed or a step threw;
5. asks the other Mac whether it holds the same job id;
6. appends one line to the drills file and exits 0 when `ok` is true, 1 when not.

The line is `{"drill":"other-mac-cut","ok":true,"job":"<id>","made":"<ISO time>"}`; a not-ok line also holds a `reason`. `ok` is false when the job failed, when the other Mac holds the same id, when the route could not be restored, or when the other Mac could not be asked.

### Settings

The drill holds no host or path of its own. Name each step in the settings file under `drill`; each is a program and its arguments, and `{job}` in a word is replaced by the job id.

```json
{
  "drill": {
    "cutRoute": ["/path/to/cut-route"],
    "restoreRoute": ["/path/to/restore-route"],
    "runJob": ["poolshark", "run", "--kind", "drill", "--job-id", "{job}", "--", "say ok"],
    "findJob": ["/path/to/ask-other-mac", "{job}"],
    "file": "/path/to/drills.jsonl"
  }
}
```

`findJob` exits 0 when the other Mac holds the job, 1 when it does not; any other exit means it could not be asked. `file` is optional and defaults to `drills.jsonl` in the state folder.
