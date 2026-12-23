# GitHub reads without the login's budget

`poolshark gh install` writes a small wrapper at `~/.poolshark/bin/gh` (the `bin` folder of the state folder) and leaves the real gh where its package manager put it. Put that folder ahead of the real gh's folder on `PATH`, for example with `export PATH="$HOME/.poolshark/bin:$PATH"` in your shell profile; `gh install` prints this line when the folder is not there yet. The wrapper sends the REST reads of a repository (`gh api repos/...` with no write flag, `gh run view`, `gh run list`) to a token that `poolshark lend github-reads` gives from a group of GitHub Apps, so these reads do not spend the login's hourly budget. Every other call goes to the real gh with the login, unchanged, and so does a read the lent token is refused. `GH_POOL=off` turns the wrapper off for one call, and `poolshark gh remove` deletes the wrapper. Both commands are safe to run twice.

The wrapper takes no path a package manager owns, so `brew upgrade gh` and `brew reinstall gh` link the new version as usual and the wrapper runs it at once. An earlier version wrote the wrapper in the place of `gh` and kept the real program beside it as `gh-real`; with Homebrew, that made the link step of `brew upgrade gh` fail (exit 1) and left the new version unlinked, without its completions and man pages. `poolshark doctor` warns on its `gh` line about that layout, and `poolshark gh install` moves it: it puts Homebrew's own link back at `bin/gh`, runs `brew link gh` for the rest, and writes the wrapper in its own folder. `gh remove` also gives the real gh back from a wrapper of that layout. `doctor` also warns when another `gh` comes first on `PATH`, when the real gh the wrapper runs does not run, and when it runs one Homebrew version that the next upgrade deletes. `poolshark update` and each `tick` run that same install again for a wrapper in place, with the wrapper's own settings, so an updated Mac is moved or repaired with no step by hand; a repair that cannot run is a `gh-wrapper-not-repaired` warning of the tick.

Set up the group before the wrapper. Name your GitHub Apps in the group file, `~/.poolshark/linear-pools.json` (or the `file` of an `app-group` source), and give each app its secrets: `GITHUB_APP_<APP>_ID`, `GITHUB_APP_<APP>_PRIVATE_KEY` and, when set, `GITHUB_APP_<APP>_INSTALLATION_ID`.

```json
{ "groups": { "github-reads": ["READS_APP"] } }
```

`poolshark gh install` refuses a group that holds no app (exit 2) and leaves `gh` as it is.
