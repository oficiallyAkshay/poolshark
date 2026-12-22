// The landing page's hero diagram: drawn at its real width so no text shrinks,
// and a still picture in the page for a visit without JavaScript.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const PAGE = new URL('../' + 'site/', import.meta.url);
const read = (f) => readFileSync(new URL(f, PAGE), 'utf8');
const mod = { exports: {} };
vm.runInNewContext(read('site.js'), { module: mod, Math, location: { hostname: '' } });
const { geometry, simulate } = mod.exports;

// Drawing widths the page gives the hero at 390, 768 and 1500 px windows, and the edges of the range.
const WIDTHS = [280, 324, 615, 819, 820, 846, 1100];

test('the hero drawing is laid out for its drawn width, so it is never scaled down', () => {
  for (const w of WIDTHS) assert.equal(geometry(w).W, w, `width ${w}`);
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
  assert.match(hero, /<svg class="rt-svg rt-still" role="img" aria-label="[^"]+" viewBox="0 0 324 \d+">/);
  assert.ok((hero.match(/<text /g) || []).length >= 10, 'the still has its labels');
  assert.match(hero, /<p class="rt-cap">[^<]+<\/p>/);
  const strip = /<div class="strip" id="strip"[^>]*>(.*?)<\/div>/.exec(html)[1];
  const kinds = [...strip.matchAll(/<i class="k-(\w+)"><\/i>/g)].map((m) => m[1]);
  assert.deepEqual(kinds, [...simulate('router').jobs.map((j) => j.kind)]);
});
