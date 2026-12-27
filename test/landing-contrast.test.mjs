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

// Every declaration block whose selector list holds sel, base rules and media rules alike.
const blocks = (sel) => [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
  .filter((m) => m[1].split(',').map((x) => x.trim()).includes(sel)).map((m) => m[2]);
const decl = (sels, name) => sels.flatMap(blocks).map((b) => b.match(new RegExp('(?:^|;)' + name + ':([^;]+)'))?.[1]).filter(Boolean);

test('the text-sized controls are at least 24 px high by their style rules', () => {
  // [the control, the rules that reach it, the rule its font size comes from]
  const controls = [['.re-def', ['.re-def'], '.re-def'], ['.top-nav a:not(.btn)', ['.top-nav a:not(.btn)', '.top-nav a'], '.top-nav']];
  for (const [name, sels, fontFrom] of controls) {
    for (const prop of ['height', 'max-height']) for (const v of decl(sels, prop)) assert.ok(parseFloat(v) >= 24, `${name} ${prop}:${v}`);
    for (const v of decl(sels, 'line-height')) assert.ok(/px$/.test(v.trim()) ? parseFloat(v) >= 17 : parseFloat(v) >= 1.2, `${name} line-height:${v}`);
    const pad = decl(sels, 'padding').pop().trim().split(/\s+/).map(parseFloat);
    const font = decl([fontFrom], 'font').map((v) => v.match(/([\d.]+)px/)?.[1]).concat(decl([fontFrom], 'font-size')).filter(Boolean).map(parseFloat).pop();
    // A normal line is at least 1.2 times the font size.
    const high = pad[0] + (pad[2] ?? pad[0]) + font * 1.2;
    assert.ok(high >= 24, `${name} is ${high} px high`);
  }
});

test('the corner cell of the results table has a name for screen readers', () => {
  const head = html.match(/<table class="res">\s*<thead>(.*?)<\/thead>/s)[1];
  for (const th of head.match(/<th>.*?<\/th>/g)) assert.notEqual(th.replace(/<[^>]+>/g, '').trim(), '', th);
});

test('the claimed reset chip draws ink on the amber fill at 4.5:1 or better', () => {
  for (const sel of ['.tk-claimed .tk-t', '.tk-claimed .tk-i', '.tk-claimed .tk-s']) {
    const body = css.match(new RegExp(sel.replace(/\./g, '\\.') + '\\{([^}]*)\\}'))[1];
    const colour = body.match(/(?:fill|stroke):var\(--([\w-]+)\)/)?.[1];
    assert.equal(colour, 'ink', sel);
  }
  assert.ok(ratio(vars.ink, vars.amber) >= 4.5, `ink on amber is ${ratio(vars.ink, vars.amber).toFixed(2)}:1`);
});

test('touch controls are 44 px and no monospace text is under 14 px', () => {
  assert.match(css, /\.seg button\{[^}]*height:44px/);
  assert.match(css, /\.rt-replay\{[^}]*height:44px/);
  assert.match(css, /\.re-b button\{width:44px;height:44px/);
  assert.match(css, /\.re-def\{[^}]*min-height:44px/);
  const small = [...css.matchAll(/font:\d+ ([\d.]+)px var\(--mono\)/g)].filter((m) => parseFloat(m[1]) < 14);
  assert.equal(small.length, 0, small.map((m) => m[0]).join(', '));
});

test('the header patch has an empty alt and no two images share an alt', () => {
  assert.match(html, /class="mark-patch"[^>]*alt=""/);
  const alts = [...html.matchAll(/<img[^>]*\salt="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(new Set(alts).size, alts.length, alts.join('|'));
});

test('the hero caption sets its own dark colour at 4.5:1 on the card', () => {
  const fg = prop('.rt-cap', 'color');
  assert.ok(ratio(fg, vars.card) >= 4.5, `.rt-cap: ${fg} on ${vars.card} is ${ratio(fg, vars.card).toFixed(2)}:1`);
});

test('the scene label stays clear of the logo mark at every width', () => {
  const js = readFileSync(new URL('site.js', PAGE), 'utf8');
  const mark = js.match(/'translate\(' \+ \(n\.cx - 45\) \+ ' ' \+ \(n\.cy - \(G\.narrow \? (\d+) : (\d+)\)\) \+ '\) scale\(\.9\)'/);
  const label = js.match(/txt\(ng, 'rt-node-l', n\.cx, n\.cy \+ \(G\.narrow \? (\d+) : (\d+)\)/);
  assert.ok(mark && label, 'node mark and label offsets');
  for (const i of [1, 2]) {
    // The mark path spans y 8 to 42 of its box, drawn at .9; the label is 19 px, its capitals about 14 px high.
    const markBottom = -Number(mark[i]) + 42 * 0.9;
    const labelTop = Number(label[i]) - 14;
    assert.ok(labelTop - markBottom >= 3, `${i === 1 ? 'narrow' : 'wide'}: gap ${labelTop - markBottom}px`);
  }
});
