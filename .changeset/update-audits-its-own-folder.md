---
"poolshark": patch
---

`poolshark update` installs a new version again. Its install folder now names the package in a `package.json`, so `npm audit signatures` has the package to check; before, npm found nothing to audit and every update stopped with "npm audit signatures did not verify the signature and provenance".
