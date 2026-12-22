// The landing page's hero diagram: drawn at its real width so no text shrinks, down to the
// smallest phone width, and a still picture in the page for a visit without JavaScript.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const PAGE = new URL('../' + 'site/', import.meta.url);
const read = (f) => readFileSync(new URL(f, PAGE), 'utf8');
const mod = { exports: {} };
vm.runInNewContext(read('site.js'), { module: mod, Math });
const { geometry, simulate } = mod.exports;

const css = read('style.css');

// Every declaration block whose selector is exactly sel, base rules and media rules alike, in file order.
const rules = (sel) => [...css.matchAll(new RegExp('(?:^|[{}\\s])' + sel.replace(/[.()*:]/g, '\\$&') + '\\{([^}]*)\\}', 'gm'))].map((m) => m[1]);
const px = (body, name) => { const m = body.match(new RegExp('(?:^|;)' + name + ':([\\d.]+)px')); return m ? +m[1] : null; };
const last = (sel, name) => rules(sel).map((b) => px(b, name)).filter((v) => v !== null).pop();
const fontPx = (sel) => +rules(sel).map((b) => b.match(/(?:^|;)font:[^;]*?([\d.]+)px/)?.[1]).filter(Boolean).pop();

// The width the hero drawing gets in a 320 px window: the page margin, the panel padding and its border
// come off each side (all the max-width media rules apply at 320 px).
const padX = (sel) => { const v = rules(sel).map((b) => b.match(/(?:^|;)padding:([^;]+)/)?.[1]).filter(Boolean).pop().trim().split(/\s+/); return parseFloat(v[1] ?? v[0]); };
const SMALLEST = 320 - 2 * padX('.wrap') - 2 * padX('.rt') - 2 * +rules('.rt')[0].match(/border:([\d.]+)px/)[1];

// Drawing widths the page gives the hero at 320, 390, 768 and 1500 px windows, and the edges of the range.
const WIDTHS = [SMALLEST, 280, 324, 615, 819, 820, 846, 1100];

// A text's width from its font size: the monospace fonts are 0.6 em a glyph, and these short labels average
// under 0.56 em a glyph in the system sans fonts (DejaVu Sans, the widest of them, sets 'agent 3' at 3.84 em).
const textW = (s, sel) => s.length * fontPx(sel) * (/var\(--mono\)/.test(rules(sel).join(';')) ? 0.61 : 0.56);

test('the hero drawing is laid out for its drawn width, so it is never scaled down', () => {
  for (const w of WIDTHS) assert.equal(geometry(w).W, w, `width ${w}`);
});

test('at the smallest width the drawing is not scaled, and no text of it is drawn under 12 px', () => {
  assert.equal(SMALLEST, 254);
  const scale = SMALLEST / geometry(SMALLEST).W;
  assert.equal(scale, 1);
  assert.match(read('site.js'), /'viewBox', '0 0 ' \+ G\.W \+ ' ' \+ G\.H/, 'the viewBox is the laid-out width');
  for (const sel of ['.rt-chip', '.rt-node-l', '.rt-name', '.rt-exp', '.rt-num', '.rt-val', '.rt-note', '.tk-t']) {
    assert.ok(fontPx(sel) * scale >= 12, `${sel} is drawn at ${fontPx(sel) * scale} px`);
  }
});

test('every label of the hero drawing fits inside its box, and the ticket text ends before the tear line', () => {
  for (const w of WIDTHS) {
    const g = geometry(w);
    const c = g.chip(0), label = textW('agent 3', '.rt-chip');
    if (g.chipDot) assert.ok(28 + label + 6 <= c.w, `width ${w}: chip label after the dot`);
    else assert.ok(label + 12 <= c.w, `width ${w}: chip label alone`);
    assert.ok(14 + textW(g.ticket, '.tk-t') + 6 <= g.ticketW - 40, `width ${w}: "${g.ticket}" before the tear line`);
    assert.ok(textW('poolshark', '.rt-node-l') + 16 <= g.node.w, `width ${w}: node label`);
    for (const name of ['API credit', 'Weekly usage', 'Free reset']) assert.ok(46 + textW(name, '.rt-name') + 18 <= g.cardW, `width ${w}: ${name}`);
    for (const exp of ['expires Sun night', 'renews Mon']) {
      const room = g.row.expLeft ? g.cardW - 46 - 12 : g.cardW - 46 - textW('Weekly usage', '.rt-name') - 18 - 12;
      assert.ok(textW(exp, '.rt-exp') <= room, `width ${w}: ${exp}`);
    }
  }
  assert.equal(geometry(SMALLEST).ticket, 'ends Sun 12:00');
  assert.equal(geometry(324).ticket, 'reset · ends Sun 12:00');
});

test('every box of the hero drawing fits inside its width, and the agent chips do not overlap', () => {
  for (const w of WIDTHS) {
    const g = geometry(w);
    const boxes = [g.node, g.tray, ...g.cardY.map((y) => ({ x: g.cardX, y, w: g.cardW, h: g.cardH }))];
    const chips = [0, 1, 2].map(g.chip);
    for (const b of boxes.concat(chips)) {
      assert.ok(b.x >= 0 && b.x + b.w <= w, `width ${w}: box at x ${b.x} with width ${b.w}`);
      assert.ok(b.y >= 0 && b.y + b.h <= g.H, `width ${w}: box at y ${b.y} with height ${b.h}`);
    }
    if (g.narrow) for (let k = 1; k < 3; k++) assert.ok(chips[k].x >= chips[k - 1].x + chips[k - 1].w, `width ${w}: chip ${k}`);
    // A card narrower than its name and expiry on one line puts the expiry on a second line.
    if (g.cardW < 340) assert.notEqual(g.row.exp, g.row.name, `width ${w}`);
  }
});

test('the wide layout is used only where the cards keep room for their text', () => {
  assert.equal(geometry(819).narrow, true);
  const g = geometry(846);
  assert.equal(g.narrow, false);
  assert.ok(g.cardW >= 360);
  assert.ok(g.node.x > 205 && g.node.x + g.node.w < g.cardX - 60);
});

test('without JavaScript the hero holds a still picture and the strip holds the default week', () => {
  const html = read('index.html');
  const at = html.indexOf('id="rt-hero"');
  const hero = html.slice(at, html.indexOf('</section>', at));
  // The still is drawn for the smallest width and never shown wider than that, so it is never scaled.
  const vb = hero.match(/<svg class="rt-svg rt-still" role="img" aria-label="[^"]+" viewBox="0 0 (\d+) \d+">/);
  assert.ok(vb, 'the still svg');
  assert.equal(+vb[1], SMALLEST);
  assert.equal(last('.rt-still', 'max-width'), SMALLEST);
  assert.match(hero, />ends Sun 12:00<\/text>/);
  assert.ok((hero.match(/<text /g) || []).length >= 10, 'the still has its labels');
  assert.match(hero, /<p class="rt-cap">[^<]+<\/p>/);
  const strip = /<div class="strip" id="strip"[^>]*>(.*?)<\/div>/.exec(html)[1];
  const kinds = [...strip.matchAll(/<i class="k-(\w+)"><\/i>/g)].map((m) => m[1]);
  assert.deepEqual(kinds, [...simulate('router').jobs.map((j) => j.kind)]);
});

test('the header shows the 64 px patch, not the large one', () => {
  const src = read('index.html').match(/<img class="mark-patch" src="([^"]+)"/)[1];
  assert.equal(src, 'art/infinity-patch-64.png');
  const png = readFileSync(new URL(src, PAGE));
  assert.equal(png.readUInt32BE(16), 64, 'width');
  assert.equal(png.readUInt32BE(20), 64, 'height');
});

// A small stand-in for the browser's DOM: enough for site.js to draw the hero, and to read back what it drew.
function fakeElement(tag) {
  const el = {
    tag, attrs: {}, children: [], style: {}, textContent: '', className: '', parentNode: null, cache: {},
    classList: { add() {}, remove() {}, contains: () => false },
    setAttribute(k, v) { el.attrs[k] = String(v); },
    getAttribute(k) { return k in el.attrs ? el.attrs[k] : null; },
    appendChild(c) { c.parentNode = el; el.children.push(c); return c; },
    addEventListener() {},
    getBoundingClientRect: () => ({ width: SMALLEST, top: 0 }),
    querySelector(sel) { return (el.cache[sel] ??= Object.assign(fakeElement(sel), { parentNode: fakeElement('parent') })); },
    querySelectorAll(sel) { return (el.cache[sel + ' all'] ??= Array.from({ length: sel === '.rt-days span' ? 7 : 2 }, () => fakeElement(sel))); },
  };
  Object.defineProperty(el, 'innerHTML', { set() { el.children = []; el.cache = {}; } });
  return el;
}

// The drawing as markup: what a visit sees, so an element drawn hidden (opacity 0), an empty group and an empty class are left out.
function markup(el) {
  const kids = el.children.filter((c) => c.attrs.opacity !== '0').map(markup).filter(Boolean);
  const attrs = Object.entries(el.attrs).filter(([k, v]) => !(k === 'class' && v === ''));
  if (el.tag === 'g' && !attrs.length && !kids.length) return '';
  return '<' + el.tag + attrs.map(([k, v]) => ' ' + k + '="' + v + '"').join('') + '>' + (kids.join('') || el.textContent) + '</' + el.tag + '>';
}

test('the still picture for a visit without JavaScript is what site.js draws for the default week at the smallest width', () => {
  const host = fakeElement('div');
  host.setAttribute('data-router', 'router');
  const document = {
    readyState: 'complete',
    documentElement: fakeElement('html'),
    createElementNS: (ns, tag) => fakeElement(tag),
    createElement: fakeElement,
    getElementById: () => null,
    querySelectorAll: (sel) => (sel === '[data-router]' ? [host] : []),
  };
  // Reduced motion draws the week's last frame at once, as the still shows it.
  const window = { matchMedia: () => ({ matches: true }), addEventListener() {} };
  vm.runInNewContext(read('site.js'), { document, window, location: { search: '' }, Math, String, Array, setTimeout });
  const svg = host.cache['.rt-svg'];
  const html = read('index.html');
  const still = html.match(/<svg class="rt-svg rt-still"[^>]*viewBox="([^"]+)">([\s\S]*?)<\/svg>/);
  assert.equal(svg.attrs.viewBox, still[1]);
  assert.equal(svg.children.map(markup).join(''), still[2].replace(/>\s+</g, '><').trim());
});
