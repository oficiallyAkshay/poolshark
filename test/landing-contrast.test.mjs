// The landing page's small text keeps a 4.5:1 contrast on its background,
// its small controls stay at least 24 px high, and every table header has a name.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const PAGE = new URL('../' + 'site/', import.meta.url);
const css = readFileSync(new URL('style.css', PAGE), 'utf8');
const html = readFileSync(new URL('index.html', PAGE), 'utf8');
const vars = Object.fromEntries([...css.match(/:root\{([^}]*)\}/)[1].matchAll(/--([\w-]+):(#[0-9a-f]{6})/gi)].map((m) => [m[1], m[2]]));

// The value of one property in the first rule with exactly this selector.
function prop(selector, name) {
  const at = css.indexOf('\n' + selector + '{');
  assert.ok(at >= 0, `rule ${selector}`);
  const body = css.slice(at + selector.length + 2, css.indexOf('}', at));
  const m = body.match(new RegExp('(?:^|;)' + name + ':([^;]+)'));
  assert.ok(m, `${selector} sets ${name}`);
  const v = m[1].trim();
  return v.startsWith('var(--') ? vars[v.slice(6, -1)] : v;
}

const lum = (hex) => {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
};
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

test('small grey and teal text on the page has at least 4.5:1 contrast', () => {
  const pairs = [
    ['.rt-days', vars.card],
    ['.seg button', prop('.seg', 'background')],
    ['.eyebrow', vars.bg],
    ['.viz-l span', vars.card],
    ['.runs b.off', vars.card],
    ['.ad-g li.off', vars.card],
    ['.np-bad .chips li', prop('.np-bad .chips li', 'background')],
  ];
  for (const [sel, bg] of pairs) {
    const fg = prop(sel, 'color');
    assert.ok(ratio(fg, bg) >= 4.5, `${sel}: ${fg} on ${bg} is ${ratio(fg, bg).toFixed(2)}:1`);
  }
  assert.ok(!/\.ad-g li\.off\{opacity:/.test(css), 'an off adapter is not faded below its colour');
});

test('the text-sized controls get vertical padding so they reach 24 px', () => {
  for (const sel of ['.re-def', '.top-nav a:not(.btn)']) {
    const [top] = prop(sel, 'padding').split(/\s+/);
    // 14-15 px text is about 17 px high (the measured box); 4 px above and below brings it to 25 px.
    assert.ok(parseFloat(top) >= 4, `${sel} padding ${top}`);
  }
});

test('the corner cell of the results table has a name for screen readers', () => {
  const head = html.match(/<table class="res">\s*<thead>(.*?)<\/thead>/s)[1];
  for (const th of head.match(/<th>.*?<\/th>/g)) assert.notEqual(th.replace(/<[^>]+>/g, '').trim(), '', th);
});
