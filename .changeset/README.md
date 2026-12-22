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

No workflow reads these files yet: a maintainer applies the highest pending bump to the `version` field at release time. Do not edit the `version` field in a pull request.
