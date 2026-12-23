# Changesets

Every change that users can see adds one file here, named in kebab case, for example `adds-retry-option.md`:

```
---
"poolshark": patch
---

One line for users, up to 200 characters.
```

The front matter has one line: the package name in double quotes, a colon, then the bump (`patch`, `minor` or `major`).

Before 1.0 a breaking change needs a `minor` and an addition a `patch`; from 1.0 a breaking change needs a `major` and an addition a `minor`.

A merge to `main` with pending changesets makes one release by itself (`.github/workflows/release.yml`): the version is the highest pending bump, the changelog is written from the changesets, and the tag, the GitHub release and the npm package (trusted publishing, with provenance) follow. A merge with no changeset releases nothing. A changeset that already shipped is never edited or deleted: CI refuses it, so add a new changeset for a new change. Before 1.0 a `major` is released as a minor: going to 1.0 is the owner's word. Do not edit the `version` field in a pull request: the workflow sets it in the packed file.
