# Changesets

Every change that users can see adds one file here, named in kebab case, for example `adds-retry-option.md`:

```
---
package: poolshark
bump: patch
---
One line for users, up to 200 characters.
```

The release step reads these files, applies the highest bump and writes the version. Nobody edits the `version` field by hand.
