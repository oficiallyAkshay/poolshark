---
"poolshark": patch
---

The gh wrapper also sends `gh pr view`, `list`, `checks` and `diff` and GraphQL queries to the lent token, keeps the login for mutations and `@me` or `viewer` reads, sends `gh pr update-branch` over REST, and tells the pool the GraphQL budget as well as the REST one.
