# Changesets

Every change that users can see adds one file here, named in kebab case, for example `adds-retry-option.md`:

```
---
"poolshark": patch
---

One line for users, up to 200 characters.
```

The front matter has one line: the package name in double quotes, a colon, then the bump (`patch`, `minor` or `major`).

The release step reads these files, applies the highest bump and writes the version. Nobody edits the `version` field by hand.
