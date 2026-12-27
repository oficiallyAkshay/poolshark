// The landing page's links are easy to tap: in a real browser, every link is at least 24 px high
// at 1440, 700 and 390 px.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const CHROME = process.env.CHROME || ['/usr/local/bin/chromium', '/usr/bin/chromium', '/usr/bin/chromium-browser']
  .find((p) => spawnSync(p, ['--version']).status === 0);

const probe = `<script>addEventListener('load',()=>{setTimeout(()=>{
const out=[...document.querySelectorAll('a')].map(a=>{const r=a.getBoundingClientRect();return {t:a.textContent.trim().slice(0,30),h:r.height,shown:r.width>0}});
const el=document.createElement('pre');el.id='probe';el.textContent=JSON.stringify(out);document.body.append(el)},300)})</script>`;

function heights(dir, width) {
  const r = spawnSync(CHROME, ['--headless=new', '--no-sandbox', '--disable-gpu', '--allow-file-access-from-files',
    `--window-size=${width},900`, '--virtual-time-budget=3000', '--dump-dom', `file://${join(dir, 'index.html')}`],
  { encoding: 'utf8', maxBuffer: 64e6 });
  const m = r.stdout.match(/<pre id="probe">([\s\S]*?)<\/pre>/);
  assert.ok(m, `probe ran at ${width}px: ${r.stderr.slice(0, 200)}`);
  return JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>'));
}

test('every visible landing page link is at least 24 px high at 1440, 700 and 390 px', { skip: !CHROME && 'no browser' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'landing-'));
  try {
    cpSync(new URL('../site/', import.meta.url), dir, { recursive: true });
    const html = readFileSync(join(dir, 'index.html'), 'utf8').replace('</body>', probe + '</body>');
    writeFileSync(join(dir, 'index.html'), html);
    for (const width of [1440, 700, 390]) {
      const links = heights(dir, width).filter((l) => l.shown);
      assert.ok(links.length >= 8, `links found at ${width}px`);
      for (const l of links) assert.ok(l.h >= 24, `${l.t} is ${l.h}px high at ${width}px`);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
