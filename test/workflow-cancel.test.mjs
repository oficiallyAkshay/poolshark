// A merge to main is never cancelled by the next merge: only pull request runs cancel in progress.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const dir = new URL('../.github/workflows/', import.meta.url);
const files = readdirSync(dir).filter((f) => f.endsWith('.yml'));

test('a workflow that cancels in progress does so for pull_request events only', () => {
  let cancelling = 0;
  for (const f of files) {
    const yml = readFileSync(new URL(f, dir), 'utf8');
    const m = yml.match(/^\s*cancel-in-progress:\s*(.+)$/m);
    if (!m || m[1].trim() === 'false') continue;
    cancelling++;
    assert.equal(m[1].trim(), "${{ github.event_name == 'pull_request' }}", f);
  }
  assert.equal(cancelling, 9);
});
