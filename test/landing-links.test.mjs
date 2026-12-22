// The landing page's links: every GitHub link opens the repository without
// JavaScript, and the footer names the licence, the repository and the package.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const REPO = 'https://github.com/oficiallyAkshay/poolshark';
const page = readFileSync(new URL('../site/index.html', import.meta.url), 'utf8');

test('every GitHub link of the page opens the repository with JavaScript off', () => {
  const links = [...page.matchAll(/<a\b[^>]*\bdata-repo="poolshark"[^>]*>/g)].map((m) => m[0]);
  assert.equal(links.length, 4);
  for (const a of links) assert.match(a, new RegExp(`href="${REPO}"`), a);
  assert.doesNotMatch(page, /href="https:\/\/github\.com\/?"/);
});

test('the footer shows text with links to the licence, the repository and the npm package', () => {
  const foot = page.match(/<footer class="foot">([\s\S]*?)<\/footer>/)[1];
  assert.ok(foot.replace(/<[^>]+>/g, '').trim().length > 0, 'the footer has visible text');
  assert.match(foot, new RegExp(`href="${REPO}/blob/main/LICENSE"[^>]*>MIT licence<`));
  assert.match(foot, new RegExp(`href="${REPO}"[^>]*>github.com/oficiallyAkshay/poolshark<`));
  assert.match(foot, /href="https:\/\/www\.npmjs\.com\/package\/poolshark"[^>]*>npm package</);
});
