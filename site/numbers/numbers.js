// The numbers block: one entrance on scroll into view, and the slow flow of look B while it is on screen.
(function () {
  'use strict';
  var sec = document.getElementById('numbers');
  if (!sec) return;
  var root = document.documentElement, NS = 'http://www.w3.org/2000/svg';
  var still = window.matchMedia('(prefers-reduced-motion: reduce)');
  var flow = sec.querySelector('.nb-flow'), svg = sec.querySelector('.nb-wires');
  var inView = false, entered = false, raf = 0, enterRaf = 0, paths = [], dots = [], clock = 0, last = 0;

  function empty() { return root.dataset.state === 'empty'; }

  /* entrance: the lead counts up and its credit meter fills to used */
  function settle(f) {
    var e = 1 - Math.pow(1 - f, 3);
    sec.querySelectorAll('[data-to]').forEach(function (n) { n.textContent = Math.round(+n.dataset.to * e); });
    sec.querySelectorAll('.na-meter i,.nb-meter i').forEach(function (i) { i.style.width = (100 * f) + '%'; });
  }
  function enter() {
    cancelAnimationFrame(enterRaf);
    entered = true;
    if (still.matches || empty()) { settle(1); return; }
    var t0 = performance.now();
    settle(0);
    (function step(now) {
      var f = Math.max(0, Math.min(1, (now - t0 - 250) / 1600));
      settle(f);
      if (f < 1) enterRaf = requestAnimationFrame(step);
    })(t0);
  }

  /* wires: measured from the parts, in the hero's right-angled lines */
  function box(el) {
    var a = el.getBoundingClientRect(), o = flow.getBoundingClientRect();
    return { l: a.left - o.left, r: a.right - o.left, t: a.top - o.top, b: a.bottom - o.top, x: a.left - o.left + a.width / 2, y: a.top - o.top + a.height / 2 };
  }
  function add(tag, attrs) {
    var e = document.createElementNS(NS, tag);
    for (var k in attrs) e.setAttribute(k, attrs[k]);
    svg.appendChild(e);
    return e;
  }
  function wire() {
    svg.textContent = ''; paths = []; dots = [];
    if (!flow.offsetWidth) return;
    var chips = Array.prototype.map.call(flow.querySelectorAll('.nb-keys .keychip'), box);
    var n = box(flow.querySelector('.nb-node')), o = box(flow.querySelector('.nb-out'));
    var down = window.matchMedia('(max-width:900px)').matches, ins, out;
    if (down) {
      var by = (chips[0].b + n.t) / 2;
      ins = chips.map(function (c) { return 'M' + c.x + ' ' + c.b + 'V' + by + 'H' + n.x + 'V' + n.t; });
      out = 'M' + n.x + ' ' + n.b + 'V' + o.t;
    } else {
      var far = Math.max.apply(null, chips.map(function (c) { return c.r; }));
      var bx = (far + n.l) / 2;
      ins = chips.map(function (c) { return 'M' + c.r + ' ' + c.y + 'H' + bx + 'V' + n.y + 'H' + n.l; });
      out = 'M' + n.r + ' ' + n.y + 'H' + o.l;
    }
    var off = empty();
    ins.concat(out).forEach(function (d, i) {
      var hot = i === ins.length && !off;
      var p = add('path', { d: d, 'class': 'rt-ln' + (hot ? ' is-hot' : '') });
      if (hot) p.style.stroke = 'var(--teal)';
      if (off) p.style.strokeDasharray = '4 4';
      paths.push(p);
    });
    if (off || still.matches) return;
    paths.forEach(function (p, i) {
      var len = p.getTotalLength(), isOut = i === ins.length, count = isOut ? Math.max(1, Math.round(len / 60)) : 2;
      for (var k = 0; k < count; k++) {
        dots.push({ p: p, len: len, at: (k + (isOut ? 0 : i / 3)) / count, el: add('circle', { r: 5.5, fill: isOut ? '#0e9fb8' : '#121418' }) });
      }
    });
    place();
  }
  function place() {
    dots.forEach(function (d) {
      var s = (d.at * d.len + clock * 45) % d.len, p = d.p.getPointAtLength(s);
      d.el.setAttribute('cx', p.x); d.el.setAttribute('cy', p.y);
    });
  }
  function frame(now) {
    clock += Math.min(0.1, (now - last) / 1000); last = now;
    place();
    raf = requestAnimationFrame(frame);
  }
  function run() {
    cancelAnimationFrame(raf); raf = 0;
    if (inView && dots.length && !document.hidden) { last = performance.now(); raf = requestAnimationFrame(frame); }
  }
  function redraw() { wire(); run(); }

  if (window.ResizeObserver) new ResizeObserver(redraw).observe(flow);
  redraw();
  if (window.IntersectionObserver) {
    if (!still.matches) settle(0);
    new IntersectionObserver(function (es) {
      var e = es[es.length - 1];
      inView = e.isIntersecting;
      if (inView && !entered && e.intersectionRatio >= 0.3) enter();
      run();
    }, { threshold: [0, 0.3] }).observe(sec);
  }
  addEventListener('mock:change', function () { entered = false; redraw(); if (inView) enter(); else settle(still.matches ? 1 : 0); });
  document.addEventListener('visibilitychange', run);
  addEventListener('load', redraw);
})();
