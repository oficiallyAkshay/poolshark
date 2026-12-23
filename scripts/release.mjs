// Automatic release management. A merge to main with pending changesets makes one release.
// Pure functions first (tested), then a small command line the release workflow calls:
//   plan   decide whether to release and which version (reads git, npm and GitHub)
//   apply  write the version and the changelog into the working copy before packing
//   smoke  install a packed file in an empty folder and start its command
//   scan   public leak scan of a folder
//   check  refuse an edit or a deletion of a changeset that already shipped (CI runs it)
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, readdirSync, statSync, mkdtempSync, appendFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const RANK = { patch: 0, minor: 1, major: 2 };
const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;

export function parseChangeset(text, name = 'changeset') {
  const m = /^---\r?\n"([^"\n]+)":\s*(patch|minor|major)\r?\n---\r?\n([\s\S]*)$/.exec(text);
  if (!m) throw new Error(`${name}: the front matter must be one line "package": patch|minor|major`);
  const summary = m[3].trim().replace(/\s*\n\s*/g, ' ');
  if (!summary) throw new Error(`${name}: the changeset has no text`);
  return { name, pkg: m[1], bump: m[2], summary };
}

export function highestBump(bumps) {
  return bumps.reduce((a, b) => (RANK[b] > RANK[a] ? b : a));
}

// Going to 1.0 is the owner's word: before 1.0 a major bump is released as a minor.
export function nextVersion(base, bump) {
  const m = SEMVER.exec(base);
  if (!m) throw new Error(`not a version: ${base}`);
  let [major, minor, patch] = m.slice(1).map(Number);
  if (bump === 'major' && major === 0) bump = 'minor';
  if (bump === 'major') return `${major + 1}.0.0`;
  if (bump === 'minor') return `${major}.${minor + 1}.0`;
  return `${major}.${minor}.${patch + 1}`;
}

export function compareVersions(a, b) {
  const x = SEMVER.exec(a).slice(1).map(Number);
  const y = SEMVER.exec(b).slice(1).map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

// The version releases continue from: the highest v<semver> tag, else the package.json version.
export function baseVersion(tags, packageVersion) {
  const found = tags.map((t) => /^v(\d+\.\d+\.\d+)$/.exec(t)?.[1]).filter(Boolean).sort(compareVersions);
  return found.length ? found[found.length - 1] : packageVersion;
}

export function writeNotes(version, changesets) {
  const parts = [`## ${version}`];
  for (const [bump, title] of [['major', 'Major changes'], ['minor', 'Minor changes'], ['patch', 'Patch changes']]) {
    const items = changesets.filter((c) => c.bump === bump).sort((a, b) => a.name.localeCompare(b.name));
    if (items.length) parts.push(`### ${title}\n\n${items.map((c) => `- ${c.summary}`).join('\n')}`);
  }
  return `${parts.join('\n\n')}\n`;
}

// state: { base, changesets: [{name,text}], npmHolds, releaseExists }
export function planRelease({ base, changesets, npmHolds = false, releaseExists = false }) {
  if (!changesets.length) return { release: false, reason: 'no pending changeset' };
  const parsed = changesets.map((c) => parseChangeset(c.text, c.name));
  const bump = highestBump(parsed.map((c) => c.bump));
  const version = nextVersion(base, bump);
  const publish = !npmHolds;
  const createRelease = !releaseExists;
  if (!publish && !createRelease) return { release: false, reason: `${version} is already released` };
  return { release: true, version, bump, publish, createRelease, notes: writeNotes(version, parsed) };
}

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

// Changesets added since the base tag (all of them when no tag exists), still present at HEAD.
export function pendingChangesets(cwd, packageVersion) {
  const tags = git(cwd, 'tag', '--list', 'v*').split('\n').filter(Boolean);
  const base = baseVersion(tags, packageVersion);
  const tag = `v${base}`;
  let names;
  if (tags.includes(tag)) {
    names = git(cwd, 'log', '--diff-filter=A', '--name-only', '--format=', `${tag}..HEAD`, '--', '.changeset/*.md').split('\n');
  } else {
    names = git(cwd, 'ls-files', '.changeset/*.md').split('\n');
  }
  const files = [...new Set(names.filter((n) => /^\.changeset\/[^/]+\.md$/.test(n) && n !== '.changeset/README.md'))].sort();
  const changesets = files.filter((f) => existsSync(join(cwd, f)))
    .map((f) => ({ name: f.replace('.changeset/', ''), text: readFileSync(join(cwd, f), 'utf8') }));
  return { base, changesets };
}

// A changeset in the latest v* tag already shipped. The plan reads only changesets added since that tag,
// so an edit or a deletion of a shipped one releases nothing: name each such file, to refuse it.
export function shippedChangesetEdits(cwd) {
  const tags = git(cwd, 'tag', '--list', 'v*').split('\n').filter(Boolean);
  if (!tags.length) return [];
  const tag = `v${baseVersion(tags, '0.0.0')}`;
  return git(cwd, 'diff', '--no-renames', '--diff-filter=MD', '--name-only', tag, '--', '.changeset/*.md')
    .split('\n').filter((n) => n && n !== '.changeset/README.md');
}

// Generic public leak scan: nothing private reaches a published file.
export const LEAK_PATTERNS = [
  ['home folder path', /(?:\/Users\/|\/home\/(?!node\b)|[A-Za-z]:\\Users\\)[A-Za-z0-9._-]+/],
  ['private network address', /\b(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\b/],
  ['private host name', /\.ts\.net\b|\.local\b(?![\w/-])|\.internal\b/],
  ['key-shaped value', /\b(?:sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|npm_[A-Za-z0-9]{30,})\b/],
  ['private key block', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['email address', /\b[A-Za-z0-9._%+-]+@(?!example\.(?:com|org)\b)[A-Za-z0-9-]+\.[A-Za-z]{2,}\b/],
];

export function scanText(text) {
  return LEAK_PATTERNS.filter(([, re]) => re.test(text)).map(([what]) => what);
}

export function scanFolder(dir) {
  const hits = [];
  const walk = (d) => {
    for (const e of readdirSync(d)) {
      const p = join(d, e);
      if (statSync(p).isDirectory()) walk(p);
      else for (const what of scanText(readFileSync(p, 'latin1'))) hits.push(`${relative(dir, p)}: ${what}`);
    }
  };
  walk(dir);
  return hits;
}

export function smoke(tarball, version) {
  const dir = mkdtempSync(join(tmpdir(), 'release-smoke-'));
  writeFileSync(join(dir, 'package.json'), '{"name":"smoke","version":"0.0.0","private":true}\n');
  execFileSync('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', tarball], { cwd: dir, stdio: 'pipe' });
  const out = execFileSync(join(dir, 'node_modules', '.bin', 'poolshark'), ['--version'], { cwd: dir, encoding: 'utf8' }).trim();
  if (!out.includes(version)) throw new Error(`the installed command printed "${out}", not ${version}`);
  return out;
}

export function applyRelease(cwd, version, notes) {
  const file = join(cwd, 'package.json');
  const pkg = JSON.parse(readFileSync(file, 'utf8'));
  pkg.version = version;
  if (!pkg.files.includes('CHANGELOG.md')) pkg.files.push('CHANGELOG.md');
  writeFileSync(file, `${JSON.stringify(pkg, null, 2)}\n`);
  writeFileSync(join(cwd, 'CHANGELOG.md'), `# Changelog\n\n${notes}`);
}

function main(argv) {
  const [cmd, ...rest] = argv;
  const cwd = process.cwd();
  if (cmd === 'plan') {
    const outDir = rest[0];
    const pkg = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'));
    const { base, changesets } = pendingChangesets(cwd, pkg.version);
    const probe = (file, args) => { try { return execFileSync(file, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; } };
    let plan = planRelease({ base, changesets });
    if (plan.release) {
      const version = plan.version;
      plan = planRelease({
        base, changesets,
        npmHolds: probe('npm', ['view', `${pkg.name}@${version}`, 'version']) === version,
        releaseExists: probe('gh', ['release', 'view', `v${version}`, '--json', 'tagName', '-q', '.tagName']) === `v${version}`,
      });
    }
    const { notes, ...summary } = plan;
    writeFileSync(join(outDir, 'plan.json'), `${JSON.stringify({ ...summary, name: pkg.name }, null, 2)}\n`);
    if (notes) writeFileSync(join(outDir, 'notes.md'), notes);
    console.log(JSON.stringify(summary));
    if (process.env.GITHUB_OUTPUT) {
      appendFileSync(process.env.GITHUB_OUTPUT, `release=${plan.release}\nversion=${plan.version ?? ''}\n`);
    }
  } else if (cmd === 'apply') {
    applyRelease(cwd, rest[0], readFileSync(rest[1], 'utf8'));
  } else if (cmd === 'smoke') {
    console.log(smoke(rest[0], rest[1]));
  } else if (cmd === 'scan') {
    const hits = scanFolder(rest[0]);
    if (hits.length) { console.error(`leak scan found ${hits.length} hit(s):\n${hits.join('\n')}`); process.exit(1); }
    console.log('leak scan clean');
  } else if (cmd === 'check') {
    const edits = shippedChangesetEdits(cwd);
    if (edits.length) {
      console.error(`these changesets already shipped, so a change to them releases nothing:\n${edits.join('\n')}\n`
        + 'Put them back as the release tag has them, and add a new changeset for the new change.');
      process.exit(1);
    }
    console.log('no shipped changeset changed');
  } else {
    console.error('usage: release.mjs plan <dir> | apply <version> <notes> | smoke <tgz> <version> | scan <dir> | check');
    process.exit(2);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try { main(process.argv.slice(2)); } catch (e) { console.error(e.message); process.exit(1); }
}
