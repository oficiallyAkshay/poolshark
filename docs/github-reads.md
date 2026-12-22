# GitHub reads without the login's budget

`poolshark gh install` puts a small wrapper in the place of `gh` and keeps the real program beside it as `gh-real`. The wrapper sends the REST reads of a repository (`gh api repos/...` with no write flag, `gh run view`, `gh run list`) to a token that `poolshark lend github-reads` gives from a group of GitHub Apps, so these reads do not spend the login's hourly budget. Every other call goes to the real gh with the login, unchanged, and so does a read the lent token is refused. `GH_POOL=off` turns the wrapper off for one call, and `poolshark gh remove` puts the real gh back. A gh upgrade that writes `gh` again removes the wrapper; `poolshark doctor` says so on its `gh` line, and `poolshark gh install` puts it back. Both commands are safe to run twice.

Set up the group before the wrapper. Name your GitHub Apps in the group file, `~/.poolshark/linear-pools.json` (or the `file` of an `app-group` source), and give each app its secrets: `GITHUB_APP_<APP>_ID`, `GITHUB_APP_<APP>_PRIVATE_KEY` and, when set, `GITHUB_APP_<APP>_INSTALLATION_ID`.

```json
{ "groups": { "github-reads": ["READS_APP"] } }
```

`poolshark gh install` refuses a group that holds no app (exit 2) and leaves `gh` as it is.
