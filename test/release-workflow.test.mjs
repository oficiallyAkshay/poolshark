// The release workflow publishes the tagged commit with no per-release hash approval (owner, 2026-12-19).
// It publishes straight to latest, so the trusted publisher needs no dist-tag permission, and it then
// proves the registry holds the built tarball.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const workflowsDir = new URL('../.github/workflows/', import.meta.url);
const workflows = readdirSync(workflowsDir).filter((f) => f.endsWith('.yml'))
  .map((f) => ({ f, yml: readFileSync(new URL(f, workflowsDir), 'utf8') }));
const yml = workflows.find((w) => w.f === 'release.yml').yml;
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

test('a release needs no approved hash, and the registry integrity is still checked', () => {
  assert.doesNotMatch(yml, /artifact_sha256|approved hash|tarball is the approved one/);
  assert.match(yml, /npm view [^\n]*dist\.integrity/);
});

test('a release publishes straight to latest and moves no dist-tag', () => {
  assert.match(yml, /npm publish [^\n]*--tag latest/);
  assert.doesNotMatch(yml, /dist-tag add|^\s*promote:|not yet run in Actions/m);
});

test('engines.node is the floor of the node-version every workflow uses, and CI runs npm test', () => {
  const floor = pkg.engines.node.match(/^>=(\d+)$/)?.[1];
  assert.ok(floor, `engines.node is ${pkg.engines.node}`);
  const versions = workflows.flatMap((w) => [...w.yml.matchAll(/node-version:\s*(\S+)/g)].map((m) => m[1]));
  assert.ok(versions.length > 0);
  for (const v of versions) assert.equal(v, floor);
  for (const w of workflows) assert.doesNotMatch(w.yml, /node --test/, w.f);
  assert.match(workflows.find((w) => w.f === 'ci.yml').yml, /run: npm test/);
});
