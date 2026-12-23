import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parseChangeset, nextVersion, baseVersion, planRelease, pendingChangesets, shippedChangesetEdits, applyRelease, scanText, scanFolder, writeNotes,
} from '../../scripts/release.mjs';

const cs = (bump, text = 'A change users can see.') => `---\n"poolshark": ${bump}\n---\n\n${text}\n`;
const sh = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' });

function repo() {
  const dir = mkdtempSync(join(tmpdir(), 'release-repo-'));
  sh(dir, 'init', '-q', '-b', 'main');
  sh(dir, 'config', 'user.name', 'Sample Person');
  sh(dir, 'config', 'user.email', 'person@example.com');
  mkdirSync(join(dir, '.changeset'));
  writeFileSync(join(dir, '.changeset', 'README.md'), 'rules\n');
  sh(dir, 'add', '-A');
  sh(dir, 'commit', '-q', '-m', 'start');
  return dir;
}
function merge(dir, name, bump) {
  writeFileSync(join(dir, '.changeset', `${name}.md`), cs(bump, `Change ${name}.`));
  sh(dir, 'add', '-A');
  sh(dir, 'commit', '-q', '-m', `merge ${name}`);
}
// What the workflow does for one run: plan, then (on success) the release makes the tag.
function run(dir, { npm = new Set(), failBeforeTag = false } = {}) {
  const { base, changesets } = pendingChangesets(dir, '0.1.0');
  const first = planRelease({ base, changesets });
  if (!first.release) return first;
  const plan = planRelease({ base, changesets, npmHolds: npm.has(first.version), releaseExists: sh(dir, 'tag', '--list', `v${first.version}`).trim() !== '' });
  if (!plan.release) return plan;
  if (plan.publish) npm.add(plan.version);
  if (failBeforeTag) throw new Error('the run failed after the publish');
  if (plan.createRelease) sh(dir, 'tag', `v${plan.version}`);
  return plan;
}

test('the version is the highest pending bump', () => {
  const plan = planRelease({ base: '0.1.0', changesets: [{ name: 'a.md', text: cs('patch') }, { name: 'b.md', text: cs('minor') }, { name: 'c.md', text: cs('patch') }] });
  assert.equal(plan.version, '0.2.0');
  assert.equal(nextVersion('1.4.2', 'patch'), '1.4.3');
  assert.equal(nextVersion('1.4.2', 'minor'), '1.5.0');
});

test('a breaking change after 1.0 is a major; before 1.0 a major stays below 1.0', () => {
  assert.equal(nextVersion('1.4.2', 'major'), '2.0.0');
  assert.equal(nextVersion('0.9.3', 'major'), '0.10.0');
});

test('the changelog is written from the changesets, and a bad changeset is refused', () => {
  const notes = writeNotes('0.2.0', [parseChangeset(cs('minor', 'Adds a thing.'), 'a.md'), parseChangeset(cs('patch', 'Fixes a thing.'), 'b.md')]);
  assert.match(notes, /^## 0\.2\.0\n\n### Minor changes\n\n- Adds a thing\.\n\n### Patch changes\n\n- Fixes a thing\.\n$/);
  assert.throws(() => parseChangeset('no front matter', 'x.md'), /front matter/);
  assert.throws(() => parseChangeset('---\n"poolshark": huge\n---\ntext\n', 'x.md'), /front matter/);
});

test('the base version is the highest tag, else package.json', () => {
  assert.equal(baseVersion(['v0.2.0', 'v0.10.0', 'v0.9.1', 'nightly'], '0.1.0'), '0.10.0');
  assert.equal(baseVersion([], '0.1.0'), '0.1.0');
});

test('a merge with no changeset releases nothing', () => {
  const dir = repo();
  assert.equal(run(dir).release, false);
  merge(dir, 'one', 'patch');
  assert.equal(run(dir).version, '0.1.1');
  writeFileSync(join(dir, 'code.txt'), 'a code change with no changeset\n');
  sh(dir, 'add', '-A');
  sh(dir, 'commit', '-q', '-m', 'code only');
  const again = run(dir);
  assert.equal(again.release, false);
  assert.match(again.reason, /no pending changeset/);
});

test('an edit or a deletion of a changeset that already shipped is named, so CI refuses it', () => {
  const dir = repo();
  merge(dir, 'one', 'patch');
  merge(dir, 'two', 'patch');
  assert.equal(run(dir).version, '0.1.1');
  assert.deepEqual(shippedChangesetEdits(dir), []);
  merge(dir, 'one', 'minor');
  sh(dir, 'rm', '-q', '.changeset/two.md');
  sh(dir, 'commit', '-q', '-m', 'drop two');
  assert.match(run(dir).reason, /no pending changeset/);
  assert.deepEqual(shippedChangesetEdits(dir), ['.changeset/one.md', '.changeset/two.md']);
  merge(dir, 'three', 'patch');
  assert.deepEqual(shippedChangesetEdits(dir), ['.changeset/one.md', '.changeset/two.md']);
});

test('two merges close together make one or two correct releases, never a clash', () => {
  // Two runs, one after the other: two releases.
  let dir = repo();
  merge(dir, 'one', 'patch');
  assert.equal(run(dir).version, '0.1.1');
  merge(dir, 'two', 'minor');
  const second = run(dir);
  assert.equal(second.version, '0.2.0');
  assert.doesNotMatch(second.notes, /Change one/);
  // The first run was replaced in the queue: one release holds both.
  dir = repo();
  merge(dir, 'one', 'patch');
  merge(dir, 'two', 'patch');
  const both = run(dir);
  assert.equal(both.version, '0.1.1');
  assert.match(both.notes, /Change one[\s\S]*Change two/);
  assert.equal(run(dir).release, false);
});

test('a rerun after a failure finishes the release and never publishes twice', () => {
  const dir = repo();
  const npm = new Set();
  merge(dir, 'one', 'minor');
  assert.throws(() => run(dir, { npm, failBeforeTag: true }), /failed after the publish/);
  assert.deepEqual([...npm], ['0.2.0']);
  assert.equal(sh(dir, 'tag', '--list', 'v*').trim(), '');
  const rerun = run(dir, { npm });
  assert.equal(rerun.version, '0.2.0');
  assert.equal(rerun.publish, false);
  assert.equal(rerun.createRelease, true);
  assert.equal(sh(dir, 'tag', '--list', 'v*').trim(), 'v0.2.0');
  assert.equal(run(dir, { npm }).release, false);
});

test('a version npm and GitHub both hold is not released again', () => {
  const plan = planRelease({ base: '0.1.0', changesets: [{ name: 'a.md', text: cs('patch') }], npmHolds: true, releaseExists: true });
  assert.equal(plan.release, false);
});

test('apply writes the version and the changelog into the package', () => {
  const dir = mkdtempSync(join(tmpdir(), 'release-apply-'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'sample', version: '0.1.0', files: ['src'] }));
  applyRelease(dir, '0.2.0', '## 0.2.0\n');
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  assert.equal(pkg.version, '0.2.0');
  assert.ok(pkg.files.includes('CHANGELOG.md'));
  assert.match(readFileSync(join(dir, 'CHANGELOG.md'), 'utf8'), /^# Changelog\n\n## 0\.2\.0/);
});

test('the leak scan stops private shapes and passes clean text', () => {
  const ip = ['192', '168', '1', '9'].join('.');
  const host = `box${'.ts'}.net`;
  const home = `/${'Users'}/someone/work`;
  const key = `sk-${'a'.repeat(30)}`;
  for (const bad of [ip, host, home, key, ['me', 'corp.test'].join('@'), `-----BEGIN ${'RSA PRIVATE'} KEY-----`]) {
    assert.ok(scanText(`see ${bad} here`).length > 0, bad);
  }
  assert.deepEqual(scanText('Plain text, a@example.com and 1.2.3 are fine.'), []);
  const dir = mkdtempSync(join(tmpdir(), 'release-scan-'));
  writeFileSync(join(dir, 'a.txt'), `x ${ip}`);
  assert.equal(scanFolder(dir).length, 1);
});

test('the real package packs, installs in an empty folder, starts, and leaks nothing', async () => {
  const { smoke } = await import('../../scripts/release.mjs');
  const out = mkdtempSync(join(tmpdir(), 'release-pack-'));
  const root = new URL('../..', import.meta.url).pathname;
  const name = execFileSync('npm', ['pack', '--ignore-scripts', '--silent', '--pack-destination', out], { cwd: root, encoding: 'utf8' }).trim().split('\n').pop();
  const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
  assert.match(smoke(join(out, name), version), new RegExp(version.replace(/\./g, '\\.')));
  const un = mkdtempSync(join(tmpdir(), 'release-unpacked-'));
  execFileSync('tar', ['-xzf', join(out, name), '-C', un]);
  assert.deepEqual(scanFolder(un), []);
});
