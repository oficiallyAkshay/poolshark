---
"poolshark": minor
---

`brew upgrade gh` works with the gh wrapper in place: `poolshark gh install` now writes the wrapper in its own folder, `~/.poolshark/bin`, which you put ahead of the real gh's folder on `PATH`, and leaves `gh` to Homebrew. A wrapper written in the place of `gh` by an earlier version is a `doctor` warning; `poolshark gh install` moves it and puts Homebrew's links for gh back, and `poolshark update` and each `tick` do the same by themselves.
