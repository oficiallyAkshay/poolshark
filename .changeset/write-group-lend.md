---
"poolshark": minor
---

A group marked `write` in the group file is lent only by name, for the repositories and permissions the caller names: a lend with no group name never returns it, a lend with no repository is refused, GitHub limits the token to what was named, and the lend record names the caller, group, repositories and time, never the token. `doctor` shows each GitHub app's permissions and warns when a read group holds an app that can write or a write group holds one with admin rights. `gh install --merge-caller` turns on a merge step for `gh pr merge`.
