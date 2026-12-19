// The release workflow publishes the tagged commit with no per-release hash approval (owner, 2026-12-19);
// the promote job still proves the registry holds the built tarball before it moves latest.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const yml = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');

test('a release needs no approved hash, and the registry integrity is still checked', () => {
  assert.doesNotMatch(yml, /artifact_sha256|approved hash|tarball is the approved one/);
  assert.match(yml, /npm view [^\n]*dist\.integrity/);
});
