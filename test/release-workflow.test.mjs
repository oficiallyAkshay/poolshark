// The release workflow releases every merge with pending changesets, with no hand step.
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

test('CI refuses a change to a shipped changeset, with the tags it needs to see one', () => {
  const ci = workflows.find((w) => w.f === 'ci.yml').yml;
  assert.match(ci, /fetch-depth: 0/);
  assert.match(ci, /run: node scripts\/release\.mjs check\n/);
});

test('the required check runs Spillproof as one step, pinned to a full commit, and no workflow runs it as its own job', () => {
  const ci = workflows.find((w) => w.f === 'ci.yml').yml;
  assert.match(ci, /^\s+uses: oficiallyAkshay\/spillproof@[0-9a-f]{40} # v\d+\.\d+\.\d+$/m);
  assert.doesNotMatch(ci, /spillproof@[0-9a-f]{40}[^\n]*\n\s+with:/);
  assert.deepEqual([...ci.matchAll(/^  ([\w-]+):\n    runs-on:/gm)].map((m) => m[1]), ['ci']);
  for (const w of workflows.filter((x) => x.f !== 'ci.yml')) assert.doesNotMatch(w.yml, /spillproof/i, w.f);
});

test('every workflow that runs node sets up its Node version first', () => {
  for (const w of workflows) {
    const at = w.yml.search(/^[^#\n]*\bnode [\w./-]+\.m?js\b/m);
    if (at < 0) continue;
    const setup = w.yml.indexOf('actions/setup-node@');
    assert.ok(setup >= 0 && setup < at, `${w.f} runs node with no setup-node step before it`);
    assert.match(w.yml.slice(setup, setup + 200), /node-version:\s*\S+/, w.f);
  }
});

test('the Pages deploy fills the hero counts before it uploads the site', () => {
  const pages = workflows.find((w) => w.f === 'pages.yml').yml;
  const fill = pages.indexOf('- name: Fill the hero counts');
  assert.ok(fill >= 0, 'the fill step');
  assert.match(pages.slice(fill), /^\s+node scripts\/fill-footfall\.mjs \S+ site\/index\.html$/m);
  assert.ok(fill < pages.indexOf('actions/upload-pages-artifact@'), 'fill comes before the upload');
});

test('a merge to main starts the release, runs one at a time, and checks before it publishes', () => {
  assert.match(yml, /^on:\n  push:\n    branches: \[main\]/m);
  assert.match(yml, /concurrency:\n  group: release\n  cancel-in-progress: false/);
  const at = (needle) => yml.indexOf(needle);
  assert.ok(at('npm test') > 0 && at('npm test') < at('release.mjs smoke'));
  assert.ok(at('release.mjs smoke') < at('release.mjs scan'));
  assert.ok(at('release.mjs scan') < at('npm publish ./dist'));
  assert.ok(at('npm publish ./dist') < at('gh release create'), 'the tag comes last, so a failure leaves it as it was');
  assert.match(yml, /npm publish [^\n]*--provenance/);
});

// npm can take minutes to serve a version it just took; a check that gives up early leaves the release with no tag,
// and every later merge then plans the same version again and fails.
test('the registry check waits at least 5 minutes for the new version before it gives up', () => {
  const check = yml.slice(yml.indexOf('- name: Check the registry holds the built tarball'));
  const tries = Number(/for _ in \$\(seq 1 (\d+)\)/.exec(check)?.[1]);
  const pause = Number(/^\s+sleep (\d+)$/m.exec(check)?.[1]);
  assert.ok(tries * pause >= 300, `the check waits ${tries * pause} seconds`);
});
