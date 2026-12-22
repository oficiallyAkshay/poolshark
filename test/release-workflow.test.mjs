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

test('the first job refuses, before the tests, a version the registry already holds', async () => {
  const { execFileSync } = await import('node:child_process');
  const { mkdtempSync, writeFileSync, chmodSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const check = yml.slice(yml.indexOf('\n  check:'), yml.indexOf('\n  build:'));
  const at = check.indexOf('- name: Refuse when the registry already holds this version');
  assert.ok(at >= 0, 'the check job has the step');
  assert.ok(check.indexOf('actions/checkout@') < at, 'the step reads a checked-out package.json');
  const script = check.slice(at).split('run: |\n')[1].split('\n').filter((l) => l.startsWith('          ')).map((l) => l.slice(10)).join('\n');
  const runStep = (registryHolds) => {
    const dir = mkdtempSync(join(tmpdir(), 'release-check-'));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'sample-pkg', version: '1.2.3' }));
    const npm = join(dir, 'npm');
    writeFileSync(npm, registryHolds ? '#!/bin/sh\n[ "$2" = "sample-pkg@1.2.3" ] && echo 1.2.3\n' : '#!/bin/sh\necho "npm error 404" >&2\nexit 1\n');
    chmodSync(npm, 0o755);
    try {
      execFileSync('bash', ['-e', '-c', script], { cwd: dir, env: { ...process.env, PATH: `${dir}:${process.env.PATH}` }, stdio: 'pipe' });
      return 'passed';
    } catch (e) {
      return String(e.stdout);
    }
  };
  assert.match(runStep(true), /refused: the registry already holds sample-pkg@1\.2\.3/);
  assert.equal(runStep(false), 'passed');
});
