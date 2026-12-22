# Contributing to poolshark

Thank you for helping. This page says how to report a problem, propose a change and get it merged.

## Reporting a problem or an idea

Open an issue with the bug report or feature request template. Say what you did, what you expected and what happened. For a security problem, use the repository's private vulnerability reporting (the Security tab), not a public issue.

## Making a change

1. Fork the repository and make a branch.
2. Install without running scripts: `npm install --ignore-scripts`.
3. Make one change per pull request, and add or update a test for it.
4. Run `npm test` and make sure it passes.
5. Run `npm run leak-scan`: it refuses a home path, a private host name, a private address and a key, in the files and in the package. Use made-up names in examples.
6. Add a changeset (below), then open the pull request.

## Changesets

A change that users can see adds one changeset file. The rule is in [.changeset/README.md](.changeset/README.md).

## Dependencies

Dependencies are pinned to exact versions and the lockfile is committed. Please keep new dependencies to a minimum and say why each is needed.

## Conduct

Be kind and assume good faith. Maintainers may close issues and pull requests that are abusive or off topic.
