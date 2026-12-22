(function () {
  'use strict';

  /* ---------- the simulation: the rules, nothing hard-coded ---------- */
  var JOBS = 60, WEEK = 7, JOB_DOLLARS = 10;
  var CREDIT_JOBS = 20, WEEKLY_JOBS = 30, RESET_ENDS = 6.5, CLAIM_FROM = 5.5;
  var DEFAULT_ORDER = ['credit', 'weekly', 'reset'];

  // mode: 'one' (one login, weekly usage only) or 'router' (walk the order).
  // order: the tiers, first tried first. A reset is claimed when it is reached
  // (the tiers before it have no room) or when it ends within 24 hours.
  function simulate(mode, order) {
    order = order || DEFAULT_ORDER;
    var pooled = mode === 'router';
    var walk = pooled ? order : ['weekly'];
    var credit = CREDIT_JOBS, used = 0, held = true, claimT = null, claimIdx = -1;
    var jobs = [], tot = { ran: 0, credit: 0, weekly: 0, afterReset: 0, waited: 0 };
    var creditSpentT = null, weeklySpentT = null, firstWaitT = null;
    function claim(t, i) { held = false; claimT = t; claimIdx = i; used = 0; }
    for (var i = 0; i < JOBS; i++) {
      var t = (i + 0.5) * WEEK / JOBS, target = null;
      if (pooled && held && t >= CLAIM_FROM && t < RESET_ENDS) claim(CLAIM_FROM, i);
      for (var k = 0; k < walk.length && !target; k++) {
        var tier = walk[k];
        if (tier === 'credit') {
          if (credit > 0) { credit--; target = 'credit'; if (credit === 0) creditSpentT = t; }
        } else if (tier === 'weekly') {
          if (used < WEEKLY_JOBS) { used++; target = 'weekly'; }
        } else if (tier === 'reset') {
          if (held && t < RESET_ENDS) { claim(t, i); if (used < WEEKLY_JOBS) { used++; target = 'weekly'; } }
        }
        if (target === 'weekly' && used === WEEKLY_JOBS && weeklySpentT === null) weeklySpentT = t;
      }
      var kind = target;
      if (target === 'weekly') { if (claimIdx >= 0) { tot.afterReset++; kind = 'after'; } else tot.weekly++; }
      if (target === 'credit') tot.credit++;
      if (!target) { target = 'wait'; kind = 'wait'; tot.waited++; if (firstWaitT === null) firstWaitT = t; }
      else tot.ran++;
      jobs.push({ i: i, t: t, target: target, kind: kind, creditLeft: credit, used: used, claimed: claimIdx >= 0 });
    }
    tot.expiredDollars = credit * JOB_DOLLARS;
    tot.resetUsed = claimT !== null;
    return { mode: mode, order: order, jobs: jobs, totals: tot, claimT: claimT, claimIdx: claimIdx,
      creditSpentT: creditSpentT, weeklySpentT: weeklySpentT, firstWaitT: firstWaitT };
  }

  function clamp(x, a, b) { return Math.max(a, Math.min(b, x)); }

  // The drawing is laid out for its real width in pixels (viewBox width = drawn width),
  // so no text is ever scaled down. Under WIDE_MIN the parts stack; a card too narrow
  // for its name and expiry on one line puts the expiry on a second line. A chip too narrow
  // for its dot and label shows the label alone, centred; a ticket too narrow for its whole
  // text before the tear line shows the short text. MIN_W is the drawn width at a 320 px window.
  var WIDE_MIN = 820, TALL_BELOW = 340, MIN_W = 254, CHIP_DOT_MIN = 98, TICKET_FULL_MIN = 236;
  var TICKET = ['reset · ends Sun 12:00', 'ends Sun 12:00'];
  function geometry(width) {
    var W = Math.max(MIN_W, Math.round(width)), g;
    if (W < WIDE_MIN) {
      var cardW = W - 44, tall = cardW < TALL_BELOW, cardH = tall ? 120 : 100;
      var gap = Math.min(124, Math.round(W / 3)), cw = Math.min(104, gap - 6);
      var cx = [W / 2 - gap, W / 2, W / 2 + gap], mid = W / 2;
      var cardY = [172, 172 + cardH + 12, 172 + 2 * (cardH + 12)];
      var trayY = cardY[2] + cardH + 16;
      g = { narrow: true, W: W, H: trayY + 84, cardX: 34, cardW: cardW, cardH: cardH, cardY: cardY,
        tray: { x: 34, y: trayY, w: cardW, h: 70 },
        node: { x: mid - 60, y: 84, w: 120, h: 64, cx: mid, cy: 116 },
        chip: function (k) { return { x: cx[k] - cw / 2, y: 12, w: cw, h: 44 }; } };
      g.row = tall ? { name: 36, exp: 58, expLeft: true, bar: 70, val: 109 } : { name: 36, exp: 36, bar: 50, val: 89 };
      g.cc = g.cardY.map(function (y) { return y + cardH / 2; });
      g.trayY = g.tray.y + 35;
      g.agentToNode = [0, 1, 2].map(function (k) { return [[cx[k], 56], [cx[k], 70], [mid, 70], [mid, 116]]; });
      g.nodeToCard = [0, 1, 2].map(function (j) { return [[mid, 116], [18, 116], [18, g.cc[j]], [g.cardX + 8, g.cc[j]]]; });
      g.oneWeekly = [0, 1, 2].map(function (k) { return [[cx[k], 56], [cx[k], 70], [18, 70], [18, g.cc[1]], [g.cardX + 8, g.cc[1]]]; });
      g.oneWait = [0, 1, 2].map(function (k) { return [[cx[k], 56], [cx[k], 70], [18, 70], [18, g.trayY], [g.cardX + 8, g.trayY]]; });
      g.waitSwitch = 3;
      g.divert = [[18, g.cc[1]], [18, g.trayY], [g.cardX, g.trayY]];
      g.oneAgents = [0, 1, 2].map(function (k) { return [[cx[k], 56], [cx[k], 70], [18, 70]]; });
    } else {
      var wW = Math.round(clamp(W * 0.42, 360, 420)), wX = W - wW - 20, bus = wX - 60;
      var ncx = Math.round((205 + bus) / 2), nw = Math.min(160, bus - 245);
      g = { narrow: false, W: W, H: 440, cardX: wX, cardW: wW, cardH: 100, cardY: [14, 126, 238],
        tray: { x: wX, y: 358, w: wW, h: 70 },
        node: { x: ncx - nw / 2, y: 126, w: nw, h: 100, cx: ncx, cy: 176 } };
      g.row = { name: 36, exp: 36, bar: 50, val: 89 };
      g.cc = g.cardY.map(function (y) { return y + 50; });
      g.chip = function (k) { return { x: 20, y: g.cc[k] - 22, w: 126, h: 44 }; };
      g.trayY = g.tray.y + 35;
      g.agentToNode = [0, 1, 2].map(function (k) { return [[146, g.cc[k]], [205, g.cc[k]], [205, 176], [ncx, 176]]; });
      g.nodeToCard = [0, 1, 2].map(function (j) { return [[ncx, 176], [bus, 176], [bus, g.cc[j]], [g.cardX + 8, g.cc[j]]]; });
      g.oneWeekly = [0, 1, 2].map(function (k) { return [[146, g.cc[k]], [205, g.cc[k]], [205, 176], [g.cardX + 8, 176]]; });
      g.oneWait = [0, 1, 2].map(function (k) { return [[146, g.cc[k]], [205, g.cc[k]], [205, 176], [bus, 176], [bus, g.trayY], [g.cardX + 8, g.trayY]]; });
      g.waitSwitch = 3;
      g.divert = [[bus, 176], [bus, g.trayY], [g.cardX, g.trayY]];
    }
    g.chipDot = g.chip(0).w >= CHIP_DOT_MIN;
    g.ticketW = Math.min(240, g.cardW - 32);
    g.ticket = TICKET[g.ticketW >= TICKET_FULL_MIN ? 0 : 1];
    return g;
  }

  if (typeof module !== 'undefined' && module.exports) module.exports = { simulate: simulate, DEFAULT_ORDER: DEFAULT_ORDER, geometry: geometry };
  if (typeof document === 'undefined') return;

  document.documentElement.classList.add('js');
  var REVIEW = /[?&]review\b/.test(location.search);
  function qparam(n) { var m = new RegExp('[?&]' + n + '=([\\w.]+)').exec(location.search); return m ? m[1] : null; }
  var fixedT = REVIEW && qparam('t') !== null ? parseFloat(qparam('t')) : null;
  var reduce = REVIEW || (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  function qsa(s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); }

  /* ---------- the one diagram ---------- */
  var NS = 'http://www.w3.org/2000/svg';
  var PLAY = 14.4, TRAVEL = 0.9, LEAD = 0.9;
  var DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  var DAYFULL = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
  var COL = { credit: '#0e9fb8', weekly: '#3d63dd', reset: '#c98a0b', wait: '#e0453a', ink: '#121418' };
  var CARD = ['credit', 'weekly', 'reset'];
  var INF = 'M50 25C38 8 9 6 9 25s29 17 41 0 41-19 41 0-29 17-41 0Z';

  function mk(tag, attrs, parent) {
    var e = document.createElementNS(NS, tag);
    for (var k in attrs) e.setAttribute(k, attrs[k]);
    if (parent) parent.appendChild(e);
    return e;
  }
  function txt(parent, cls, x, y, s, anchor) {
    var e = mk('text', { x: x, y: y, 'class': cls }, parent);
    if (anchor) e.setAttribute('text-anchor', anchor);
    e.textContent = s;
    return e;
  }
  function pathOf(pts) {
    var L = [0];
    for (var i = 1; i < pts.length; i++) L.push(L[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
    return { pts: pts, L: L, len: L[L.length - 1] };
  }
  function at(p, d) {
    if (d <= 0) return p.pts[0];
    for (var i = 1; i < p.pts.length; i++) {
      if (d <= p.L[i]) {
        var f = (d - p.L[i - 1]) / (p.L[i] - p.L[i - 1] || 1);
        return [p.pts[i - 1][0] + (p.pts[i][0] - p.pts[i - 1][0]) * f, p.pts[i - 1][1] + (p.pts[i][1] - p.pts[i - 1][1]) * f];
      }
    }
    return p.pts[p.pts.length - 1];
  }
  function pts2d(pts) { return pts.map(function (p, i) { return (i ? 'L' : 'M') + p[0] + ' ' + p[1]; }).join(' '); }
  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function clock(tc) {
    if (tc >= WEEK) return 'Sun 23:59';
    var d = Math.floor(tc), m = Math.floor((tc - d) * 1440);
    return DAYS[d] + ' ' + pad(Math.floor(m / 60)) + ':' + pad(m % 60);
  }

  function Router(host) {
    var mode = host.getAttribute('data-router') === 'one' ? 'one' : 'router';
    if (REVIEW && qparam('mode') === 'one') mode = 'one';
    var sim, jobs, one, sched, END;
    var T = 0, lastFrame = 0, raf = 0, startAt = 0, started = false, visible = false, builtW = 0, S = null;

    host.classList.add('rt');
    host.innerHTML =
      '<div class="rt-bar"><div class="seg" role="group" aria-label="Which week to show">' +
      '<button type="button" data-m="one" aria-pressed="false">Without poolshark</button>' +
      '<button type="button" data-m="router" aria-pressed="true">With poolshark</button></div>' +
      '<button type="button" class="rt-replay"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 12a8 8 0 1 1-2.6-5.9M20 4v5h-5"/></svg>Replay</button></div>' +
      '<div class="rt-top"><output class="rt-now">Mon 00:00</output>' +
      '<div class="rt-week"><div class="rt-days">' + DAYS.map(function (d) { return '<span>' + d + '</span>'; }).join('') + '</div>' +
      '<div class="rt-line"><i></i></div></div></div>' +
      '<div class="rt-counters">' +
      '<div><b data-c="ran">0</b><span>jobs run</span></div>' +
      '<div><b data-c="wait">0</b><span>jobs waiting</span></div>' +
      '<div><b data-c="exp">$0</b><span>credit expired</span></div></div>' +
      '<svg class="rt-svg" role="img"></svg>' +
      '<p class="rt-cap" aria-live="polite"></p>';
    var svg = host.querySelector('.rt-svg'), capEl = host.querySelector('.rt-cap');
    var nowEl = host.querySelector('.rt-now'), lineEl = host.querySelector('.rt-line i');
    var dayEls = host.querySelectorAll('.rt-days span');
    var cEl = { ran: host.querySelector('[data-c=ran]'), wait: host.querySelector('[data-c=wait]'), exp: host.querySelector('[data-c=exp]') };
    cEl.waitBox = cEl.wait.parentNode; cEl.expBox = cEl.exp.parentNode;
    var segBtns = qsa('.seg button', host);

    function toS(tc) { return LEAD + tc * PLAY / WEEK; }

    function setMode(m) {
      mode = m; one = m === 'one';
      sim = simulate(m); jobs = sim.jobs;
      segBtns.forEach(function (b) { b.setAttribute('aria-pressed', b.getAttribute('data-m') === m ? 'true' : 'false'); });
      svg.setAttribute('aria-label', one
        ? 'Agents send every job to weekly usage only. Credit and the reset are not connected.'
        : 'Agents send jobs to poolshark, which routes each to the capacity that expires first.');
      var T0 = sim.totals, c = [];
      if (one) {
        c.push([0, 'One login: every job uses weekly usage.']);
        c.push([toS(sim.weeklySpentT), DAYFULL[Math.floor(sim.weeklySpentT)] + ': weekly usage is spent. Jobs start to wait.']);
        var s3 = toS(6);
        c.push([s3, 'Sunday: $' + T0.expiredDollars + ' of credit expires unused.']);
        c.push([Math.max(toS(WEEK), s3 + 3.15), T0.waited + ' jobs waited. $' + T0.expiredDollars + ' expired.']);
      } else {
        c.push([0, 'Credit goes first: it expires first.']);
        c.push([toS(sim.creditSpentT), DAYFULL[Math.floor(sim.creditSpentT)] + ': credit is spent. Jobs move to weekly usage.']);
        var cs = toS(sim.claimT);
        c.push([cs, DAYFULL[Math.floor(sim.claimT)] + ' 12:00: the reset ends in 24 hours. poolshark claims it.']);
        c.push([Math.max(toS(WEEK), cs + 3.15), T0.ran + ' of ' + JOBS + ' jobs ran. Nothing expired.']);
      }
      sched = c; END = c[3][0];
    }

    function build(width) {
      var G = geometry(width);
      svg.setAttribute('viewBox', '0 0 ' + G.W + ' ' + G.H);
      svg.innerHTML = '';
      S = { G: G, lines: [], vis: [1, 1, 0], dots: [], routes: [] };
      var gL = mk('g', {}, svg), gD = mk('g', {}, svg), gN = mk('g', {}, svg), gF = mk('g', {}, svg);
      if (!one) {
        G.agentToNode.forEach(function (p) { mk('path', { d: pts2d(p), 'class': 'rt-ln' }, gL); });
        G.nodeToCard.forEach(function (p) { S.lines.push(mk('path', { d: pts2d(p), 'class': 'rt-ln' }, gL)); });
      } else {
        (G.narrow ? G.oneAgents : G.oneWeekly).forEach(function (p) { mk('path', { d: pts2d(p), 'class': 'rt-ln' }, gL); });
        if (G.narrow) mk('path', { d: pts2d([[18, 70], [18, G.cc[1]], [G.cardX, G.cc[1]]]), 'class': 'rt-ln' }, gL);
        S.divertEl = mk('path', { d: pts2d(G.divert), 'class': 'rt-ln rt-ln-wait' }, gL);
        S.divertEl.style.opacity = 0;
      }
      for (var j = 0; j < JOBS; j++) S.dots.push(mk('circle', { r: 5.5, cx: 0, cy: 0, fill: COL.ink, opacity: 0 }, gD));

      for (var k = 0; k < 3; k++) {
        var c = G.chip(k), ag = mk('g', {}, gN);
        mk('rect', { x: c.x, y: c.y, width: c.w, height: c.h, rx: 10, 'class': 'rt-card' }, ag);
        if (G.chipDot) mk('circle', { cx: c.x + 16, cy: c.y + c.h / 2, r: 4, fill: COL.ink }, ag);
        txt(ag, 'rt-chip', G.chipDot ? c.x + 28 : c.x + c.w / 2, c.y + c.h / 2 + 5, 'agent ' + (k + 1), G.chipDot ? '' : 'middle');
      }
      if (!one) {
        var n = G.node, ng = mk('g', {}, gN);
        S.nodeRect = mk('rect', { x: n.x, y: n.y, width: n.w, height: n.h, rx: 14, 'class': 'rt-card rt-node' }, ng);
        var mg = mk('g', { transform: 'translate(' + (n.cx - 45) + ' ' + (n.cy - (G.narrow ? 24 : 34)) + ') scale(.9)' }, ng);
        mk('path', { d: INF, fill: 'none', stroke: COL.credit, 'stroke-width': 5, 'stroke-linejoin': 'round' }, mg);
        txt(ng, 'rt-node-l', n.cx, n.cy + (G.narrow ? 24 : 34), 'poolshark', 'middle');
      }

      var names = ['API credit', 'Weekly usage', 'Free reset'];
      var exps = ['expires Sun night', 'renews Mon', ''];
      S.cards = [];
      for (var q = 0; q < 3; q++) {
        var x = G.cardX, y = G.cardY[q], w = G.cardW, h = G.cardH, R = G.row, cg = mk('g', {}, gN), col = COL[CARD[q]], o = { g: cg };
        o.rect = mk('rect', { x: x, y: y, width: w, height: h, rx: 12, 'class': 'rt-card' }, cg);
        mk('circle', { cx: x + 26, cy: y + 30, r: 11, fill: 'none', stroke: col, 'stroke-width': 1.5 }, cg);
        txt(cg, 'rt-num', x + 26, y + 34.5, String(q + 1), 'middle');
        txt(cg, 'rt-name', x + 46, y + R.name, names[q]);
        if (exps[q]) txt(cg, 'rt-exp', R.expLeft ? x + 46 : x + w - 18, y + R.exp, exps[q], R.expLeft ? '' : 'end');
        o.val = txt(cg, 'rt-val', x + 20, y + R.val, '');
        o.note = txt(cg, 'rt-note', x + w - 18, y + R.val, '', 'end');
        if (q < 2) {
          o.mw = w - 40;
          mk('rect', { x: x + 20, y: y + R.bar, width: o.mw, height: 10, rx: 5, 'class': 'rt-track' }, cg);
          o.fill = mk('rect', { x: x + 20, y: y + R.bar, width: o.mw, height: 10, rx: 5, fill: col }, cg);
        } else {
          var tg = mk('g', { 'class': 'tk-held' }, cg), tx = x + 20, ty = y + R.bar - 6, tw = G.ticketW, th = 26;
          mk('rect', { x: tx, y: ty, width: tw, height: th, rx: 6, 'class': 'tk-r' }, tg);
          mk('line', { x1: tx + tw - 40, x2: tx + tw - 40, y1: ty + 3, y2: ty + th - 3, 'class': 'tk-s' }, tg);
          mk('circle', { cx: tx, cy: ty + th / 2, r: 4.5, fill: '#fff' }, tg);
          mk('circle', { cx: tx + tw, cy: ty + th / 2, r: 4.5, fill: '#fff' }, tg);
          txt(tg, 'tk-t', tx + 14, ty + 17.5, G.ticket);
          o.tkIcon = mk('path', { 'class': 'tk-i', d: '' }, tg);
          o.tk = tg; o.tx = tx; o.ty = ty; o.tw = tw; o.th = th;
        }
        S.cards.push(o);
      }
      var t = G.tray, tg2 = mk('g', {}, gN);
      S.tray = mk('rect', { x: t.x, y: t.y, width: t.w, height: t.h, rx: 12, 'class': 'rt-card rt-tray' }, tg2);
      txt(tg2, 'rt-name', t.x + 20, t.y + 28, 'Waiting');
      S.trayN = txt(tg2, 'rt-val', t.x + t.w - 20, t.y + 28, '0', 'end');
      S.wdots = [];
      var sp = Math.min(13, (t.w - 40) / 30);
      for (var d = 0; d < 30; d++) S.wdots.push(mk('circle', { cx: t.x + 24 + d * sp, cy: t.y + 52, r: Math.min(4.6, sp / 2.6), fill: COL.wait, opacity: 0 }, tg2));
      S.ghost = mk('circle', { r: 8, fill: COL.reset, opacity: 0 }, gF);

      for (var jj = 0; jj < JOBS; jj++) {
        var kk = jj % 3, tg3 = jobs[jj].target, p, sw;
        if (!one) {
          var ti = tg3 === 'wait' ? 1 : CARD.indexOf(tg3);
          p = G.agentToNode[kk].concat(G.nodeToCard[ti].slice(1));
          sw = pathOf(G.agentToNode[kk]).len;
        } else if (tg3 === 'wait') { p = G.oneWait[kk]; sw = pathOf(p).L[G.waitSwitch]; }
        else { p = G.oneWeekly[kk]; sw = 0; }
        S.routes.push({ p: pathOf(p), sw: sw });
      }
      render(T, true, 0);
    }

    function setCap(s) {
      if (capEl.getAttribute('data-s') === s) return;
      capEl.setAttribute('data-s', s);
      capEl.textContent = s;
      if (!reduce) { capEl.classList.remove('is-new'); void capEl.offsetWidth; capEl.classList.add('is-new'); }
    }

    function setTicket(o, state) {
      o.tk.setAttribute('class', 'tk-' + state);
      var x = o.tx + o.tw - 20, y = o.ty + o.th / 2;
      o.tkIcon.setAttribute('d', state === 'claimed' ? 'M' + (x - 6) + ' ' + y + 'l4 4 8-8'
        : state === 'lost' ? 'M' + (x - 5) + ' ' + (y - 5) + 'l10 10m0-10-10 10'
        : 'M' + (x - 6) + ' ' + y + 'h12');
    }

    function render(t, snap, dt) {
      if (!S) return;
      T = t;
      var G = S.G, tc = clamp((t - LEAD) * WEEK / PLAY, 0, WEEK);
      var weekEnd = tc >= WEEK - 1e-9;
      var ran = 0, wait = 0, last = null, i, J;
      for (i = 0; i < JOBS; i++) {
        J = jobs[i];
        if (J.t > tc + 1e-9) break;
        if (J.target === 'wait') wait++; else ran++;
        last = J;
      }
      var claimed = sim.claimT !== null && tc >= sim.claimT - 1e-9;
      var creditLeft = last ? last.creditLeft : CREDIT_JOBS;
      var used = last ? last.used : 0;
      if (claimed && !(last && last.claimed)) used = 0;
      var weeklyLeft = WEEKLY_JOBS - used;
      var sinceClaim = claimed ? t - toS(sim.claimT) : -1;

      var hot = [0, 0, 0], nodeHot = 0, divert = 0;
      for (i = 0; i < JOBS; i++) {
        J = jobs[i];
        var dep = toS(J.t) - TRAVEL, s = t - dep, dot = S.dots[i];
        if (s >= 0 && s < TRAVEL) {
          var R = S.routes[i], d = s / TRAVEL * R.p.len, pt = at(R.p, d);
          dot.setAttribute('cx', pt[0]); dot.setAttribute('cy', pt[1]); dot.setAttribute('opacity', 1);
          var after = d >= R.sw, ti2 = J.target === 'wait' ? -1 : CARD.indexOf(J.target);
          dot.setAttribute('fill', !after && !(one && J.target !== 'wait') ? COL.ink : (J.target === 'wait' ? COL.wait : COL[J.target]));
          if (!one) { if (after && ti2 >= 0) hot[ti2] = 1; if (d < R.sw + 30) nodeHot = 1; }
          if (one && J.target === 'wait' && after) divert = 1;
        } else dot.setAttribute('opacity', 0);
      }
      if (!one) {
        S.lines.forEach(function (el, j) { el.setAttribute('class', 'rt-ln' + (hot[j] ? ' is-hot' : '')); el.style.stroke = hot[j] ? COL[CARD[j]] : ''; });
        S.nodeRect.setAttribute('class', 'rt-card rt-node' + (nodeHot ? ' is-hot' : ''));
      } else {
        S.divertEl.style.opacity = (sim.firstWaitT !== null && tc >= sim.firstWaitT - 0.5) ? 1 : 0;
      }

      // drawdown bars
      var expiredNow = one && weekEnd;
      var tgt = [expiredNow ? 0 : creditLeft / CREDIT_JOBS, weeklyLeft / WEEKLY_JOBS];
      for (var m = 0; m < 2; m++) {
        var rate = snap ? 1 : 1 - Math.exp(-dt * (tgt[m] > S.vis[m] + 0.3 ? 4.5 : 12));
        S.vis[m] += (tgt[m] - S.vis[m]) * rate;
        S.cards[m].fill.setAttribute('width', Math.max(0, S.vis[m]) * S.cards[m].mw);
      }
      var cC = S.cards[0], cW = S.cards[1], cR = S.cards[2];
      var cLeftDollars = expiredNow ? 0 : creditLeft * JOB_DOLLARS;
      cC.val.textContent = '$' + cLeftDollars + ' left';
      cC.val.setAttribute('class', 'rt-val' + (expiredNow ? ' is-bad' : ''));
      cC.note.textContent = expiredNow ? '$' + sim.totals.expiredDollars + ' expired' : (one ? 'not connected' : '');
      cC.note.setAttribute('class', 'rt-note' + (expiredNow ? ' is-bad' : ''));
      cC.g.setAttribute('class', one ? 'is-off' + (expiredNow ? ' is-lit' : '') : '');
      cW.val.textContent = Math.round(weeklyLeft / WEEKLY_JOBS * 100) + '% left';
      var spent = weeklyLeft === 0;
      cW.val.setAttribute('class', 'rt-val' + (spent && one ? ' is-bad' : ''));
      cW.note.textContent = spent && one ? 'jobs wait' : '';
      cW.note.setAttribute('class', 'rt-note is-bad');
      var flash = !one && claimed && sinceClaim < 1.1;
      cW.g.setAttribute('class', flash ? 'is-flash' : '');
      var rstate = claimed ? 'claimed' : (one && tc >= RESET_ENDS ? 'lost' : 'held');
      setTicket(cR, rstate);
      cR.val.textContent = rstate === 'claimed' ? 'claimed, not lost' : rstate === 'lost' ? 'not used' : 'held';
      cR.val.setAttribute('class', 'rt-val' + (rstate === 'lost' ? ' is-bad' : ''));
      cR.note.textContent = one && rstate === 'held' ? 'not connected' : '';
      cR.note.setAttribute('class', 'rt-note');
      cR.g.setAttribute('class', (one ? 'is-off' + (rstate === 'lost' ? ' is-lit' : '') : '') + (flash ? ' is-flash' : ''));
      // the claimed token flies to weekly usage
      if (sinceClaim >= 0 && sinceClaim < 0.9) {
        var f = sinceClaim / 0.9, e = 1 - Math.pow(1 - f, 3);
        var x0 = cR.tx + cR.tw / 2, y0 = cR.ty + cR.th / 2, x1 = G.cardX + G.cardW - 40, y1 = G.cardY[1] + G.row.bar + 5;
        S.ghost.setAttribute('cx', x0 + (x1 - x0) * e); S.ghost.setAttribute('cy', y0 + (y1 - y0) * e); S.ghost.setAttribute('opacity', 1 - f * f);
      } else S.ghost.setAttribute('opacity', 0);

      S.trayN.textContent = String(wait);
      S.tray.setAttribute('class', 'rt-card rt-tray' + (wait ? ' is-bad' : ''));
      for (i = 0; i < 30; i++) S.wdots[i].setAttribute('opacity', i < wait ? 1 : 0);

      nowEl.textContent = clock(tc);
      lineEl.style.width = (tc / WEEK * 100) + '%';
      for (i = 0; i < 7; i++) dayEls[i].className = (tc < WEEK ? Math.floor(tc) === i : i === 6) ? 'is-now' : '';
      cEl.ran.textContent = ran; cEl.wait.textContent = wait;
      var expd = weekEnd ? sim.totals.expiredDollars : 0;
      cEl.exp.textContent = '$' + expd;
      cEl.waitBox.className = wait ? 'is-bad' : ''; cEl.expBox.className = expd ? 'is-bad' : '';

      var cap = sched[0][1];
      for (i = 1; i < 4; i++) if (t >= sched[i][0] - 1e-9) cap = sched[i][1];
      setCap(cap);
    }

    function frame(now) {
      var dt = Math.min(0.1, (now - lastFrame) / 1000); lastFrame = now;
      var el = (now - startAt) / 1000;
      if (el >= END) { render(END, false, dt); raf = 0; return; }
      render(el, false, dt);
      raf = requestAnimationFrame(frame);
    }
    function stop() { if (raf) cancelAnimationFrame(raf); raf = 0; }
    function resetVis() { S.vis = [one ? 1 : 0, 1]; }
    function run() {
      stop();
      if (reduce) { resetVis(); render(END, true, 0); return; }
      S.vis = [one ? 1 : 0, 1];
      render(0, true, 0);
      started = true;
      lastFrame = performance.now(); startAt = lastFrame;
      raf = requestAnimationFrame(frame);
    }
    function layout() {
      var w = Math.round(svg.getBoundingClientRect().width);
      if (w && w !== builtW) { builtW = w; build(w); }
    }

    setMode(mode);
    layout();
    if (fixedT !== null) { S.vis = [one ? 1 : 0, 1]; render(fixedT, true, 0); render(fixedT, true, 0); }
    else if (reduce) { resetVis(); render(END, true, 0); } else { resetVis(); render(0, true, 0); }
    if (window.ResizeObserver) new ResizeObserver(layout).observe(host);
    else window.addEventListener('resize', layout);

    segBtns.forEach(function (b) {
      b.addEventListener('click', function () {
        var m = b.getAttribute('data-m');
        if (m === mode) { if (fixedT === null) run(); return; }
        stop(); setMode(m); build(builtW); fixedT = null;
        run();
      });
    });
    host.querySelector('.rt-replay').addEventListener('click', function () { fixedT = null; run(); });

    if (window.IntersectionObserver && fixedT === null) {
      new IntersectionObserver(function (es) {
        visible = es[0].isIntersecting;
        if (reduce) return;
        if (visible && !started) run();
      }, { threshold: 0.3 }).observe(host);
    } else if (fixedT === null) run();

    this.at = function (x) { stop(); resetVis(); render(x, true, 0); render(x, true, 0); };
    this.setMode = function (m) { stop(); setMode(m); build(builtW); };
    host.__router = this;
  }

  /* ---------- the breakdown ---------- */
  function ease(f) { return 1 - Math.pow(1 - f, 3); }
  function tween(from, to, ms, fn) {
    var t0 = performance.now();
    (function step(now) {
      var f = clamp((now - t0) / ms, 0, 1);
      fn(from + (to - from) * ease(f));
      if (f < 1) requestAnimationFrame(step);
    })(t0);
  }

  function prepKeys(el) {
    qsa('[data-from]', el).forEach(function (chip) {
      var src = document.getElementById(chip.getAttribute('data-from'));
      if (!src) return;
      var a = src.getBoundingClientRect(), b = chip.getBoundingClientRect();
      chip.style.setProperty('--dx', (a.left + 14 - b.left) + 'px');
      chip.style.setProperty('--dy', (a.top + a.height / 2 - b.top - b.height / 2) + 'px');
    });
  }

  function runRoute(el) {
    var keys = qsa('#rr-keys li', el), src = document.getElementById('rr-src');
    var turn = 0, n = 0, counts = { a: 0, b: 0, c: 0 }, order = ['a', 'b', 'c'];
    function show() { keys.forEach(function (k) { k.querySelector('.ct i').textContent = counts[k.getAttribute('data-k')]; }); }
    function fly(fromEl, toEl, ms, cb) {
      var a = fromEl.getBoundingClientRect(), b = toEl.getBoundingClientRect(), host = el.getBoundingClientRect();
      var dot = document.createElement('i');
      dot.style.cssText = 'position:absolute;width:14px;height:14px;border-radius:50%;background:#121418;pointer-events:none;z-index:3;left:' + (a.left + a.width / 2 - host.left - 7) + 'px;top:' + (a.top + a.height / 2 - host.top - 7) + 'px';
      el.style.position = 'relative'; el.appendChild(dot);
      var dx = b.left + b.width / 2 - (a.left + a.width / 2), dy = b.top + b.height / 2 - (a.top + a.height / 2);
      var an = dot.animate([{ transform: 'translate(0,0)' }, { transform: 'translate(' + dx + 'px,' + dy + 'px)' }], { duration: ms, easing: 'cubic-bezier(.4,0,.2,1)', fill: 'forwards' });
      an.onfinish = function () { dot.remove(); cb(); };
    }
    function step() {
      if (n >= 6) return;
      n++;
      var k = order[turn], kel = keys[turn];
      var spent = kel.classList.contains('is-spent');
      fly(src, kel, 520, function () {
        if (!spent) {
          counts[k]++; show(); kel.classList.add('is-hit');
          setTimeout(function () { kel.classList.remove('is-hit'); }, 400);
          turn = (turn + 1) % 3; setTimeout(step, 250);
        } else {
          kel.classList.add('is-refuse');
          var nx = (turn + 1) % 3, nel = keys[nx];
          setTimeout(function () {
            kel.classList.remove('is-refuse');
            fly(kel, nel, 450, function () {
              counts[order[nx]]++; show(); nel.classList.add('is-hit');
              setTimeout(function () { nel.classList.remove('is-hit'); }, 400);
              turn = (nx + 1) % 3; setTimeout(step, 250);
            });
          }, 350);
        }
      });
    }
    setTimeout(step, 500);
  }

  function initReveal() {
    qsa('.chips li').forEach(function (li, i) { li.style.setProperty('--i', i % 3); });
    qsa('.ad-g ul').forEach(function (ul) { qsa('li', ul).forEach(function (li, i) { li.style.setProperty('--i', i); }); });
    qsa('.ad-run li').forEach(function (li, i) { li.style.setProperty('--i', i + 1); });
    var ticks = qsa('[data-tick]');
    function finalRoute(el) {
      var vals = { a: 3, b: 0, c: 3 };
      qsa('#rr-keys li', el).forEach(function (k) { k.querySelector('.ct i').textContent = vals[k.getAttribute('data-k')]; });
    }
    function enter(el) {
      if (el.classList.contains('in')) return;
      if (el.classList.contains('viz-keys')) prepKeys(el);
      el.classList.add('in');
      if (reduce) { if (el.id === 'route') finalRoute(el); return; }
      qsa('[data-tick]', el).forEach(function (t) {
        var to = +t.getAttribute('data-tick');
        t.textContent = '0';
        setTimeout(function () { tween(0, to, 1100, function (v) { t.textContent = Math.round(v); }); }, 200);
      });
      if (el.id === 'route') runRoute(el);
      if (el.id === 'reorder') setTimeout(function () { if (window.__reorderIn) window.__reorderIn(); }, 300);
    }
    var els = qsa('[data-reveal]');
    if (reduce || !window.IntersectionObserver) { els.forEach(enter); return; }
    var io = new IntersectionObserver(function (es) {
      es.forEach(function (e) { if (e.isIntersecting) { enter(e.target); io.unobserve(e.target); } });
    }, { threshold: 0.25 });
    els.forEach(function (e) { io.observe(e); });
  }

  /* the reorder: same simulation, any order */
  function initReorder() {
    var root = document.getElementById('reorder');
    if (!root) return;
    var list = document.getElementById('re-list'), strip = document.getElementById('strip');
    var wEl = document.getElementById('re-w'), eEl = document.getElementById('re-e'), vEl = document.getElementById('re-v');
    var order = DEFAULT_ORDER.slice(), shown = { w: 0, e: 0 }, dots = [];
    strip.textContent = ''; /* drop the still squares the page ships for a visit without JavaScript */
    for (var i = 0; i < JOBS; i++) { var d = document.createElement('i'); strip.appendChild(d); dots.push(d); }
    function lis() { return qsa('li', list); }
    function sync(animate) {
      var r = simulate('router', order), T0 = r.totals;
      r.jobs.forEach(function (J, i) {
        dots[i].style.transitionDelay = animate && !reduce ? (i * 9) + 'ms' : '0ms';
        dots[i].className = 'k-' + J.kind;
      });
      var def = order.join() === DEFAULT_ORDER.join();
      function setNum(el, key, to, fmt) {
        var from = shown[key]; shown[key] = to;
        if (!animate || reduce || from === to) { el.textContent = fmt(to); return; }
        tween(from, to, 600, function (v) { el.textContent = fmt(Math.round(v)); });
      }
      setNum(wEl, 'w', T0.waited, function (v) { return String(v); });
      setNum(eEl, 'e', T0.expiredDollars, function (v) { return '$' + v; });
      wEl.className = T0.waited ? 'is-bad' : ''; eEl.className = T0.expiredDollars ? 'is-bad' : '';
      vEl.textContent = def ? 'The default: expiry first. Nothing waits, nothing expires.'
        : (T0.waited === 0 && T0.expiredDollars === 0 ? 'This order also wastes nothing.' : 'Expiry first does better: it spends what expires first.');
      lis().forEach(function (li, idx) {
        li.querySelector('.num').textContent = idx + 1;
        var up = li.querySelector('[data-d="-1"]'), dn = li.querySelector('[data-d="1"]');
        up.setAttribute('aria-disabled', idx === 0 ? 'true' : 'false');
        dn.setAttribute('aria-disabled', idx === 2 ? 'true' : 'false');
      });
      var cs = ['c1', 'c2', 'c3'];
      lis().forEach(function (li) { /* keep each tier's own colour */
        var k = li.getAttribute('data-k'), num = li.querySelector('.num');
        num.className = 'num ' + cs[DEFAULT_ORDER.indexOf(k)];
      });
    }
    function move(k, dir, focusSel) {
      var from = order.indexOf(k), to = from + dir;
      if (to < 0 || to > 2) return;
      var before = {}; lis().forEach(function (li) { before[li.getAttribute('data-k')] = li.getBoundingClientRect().top; });
      order.splice(from, 1); order.splice(to, 0, k);
      var byK = {}; lis().forEach(function (li) { byK[li.getAttribute('data-k')] = li; });
      order.forEach(function (kk) { list.appendChild(byK[kk]); });
      if (!reduce) lis().forEach(function (li) {
        var dy = before[li.getAttribute('data-k')] - li.getBoundingClientRect().top;
        if (dy && li.animate) li.animate([{ transform: 'translateY(' + dy + 'px)' }, { transform: 'none' }], { duration: 260, easing: 'cubic-bezier(.2,.7,.2,1)' });
      });
      sync(true);
      var btn = byK[k].querySelector(focusSel); if (btn && btn.getAttribute('aria-disabled') !== 'true') btn.focus();
      else { var other = byK[k].querySelector('button:not([aria-disabled=true])'); if (other) other.focus(); }
    }
    list.addEventListener('click', function (e) {
      var b = e.target.closest('button'); if (!b || b.getAttribute('aria-disabled') === 'true') return;
      var dir = parseInt(b.getAttribute('data-d'), 10);
      move(b.closest('li').getAttribute('data-k'), dir, '[data-d="' + dir + '"]');
    });
    document.getElementById('re-def').addEventListener('click', function () {
      order = DEFAULT_ORDER.slice();
      var byK = {}; lis().forEach(function (li) { byK[li.getAttribute('data-k')] = li; });
      order.forEach(function (kk) { list.appendChild(byK[kk]); });
      sync(true);
    });
    sync(false);
    window.__reorderIn = function () { /* the first run sweeps in */ dots.forEach(function (x) { x.className = ''; }); setTimeout(function () { sync(true); }, 60); };
    window.__reorderMove = function (o) { order = o.slice(); var byK = {}; lis().forEach(function (li) { byK[li.getAttribute('data-k')] = li; }); order.forEach(function (kk) { list.appendChild(byK[kk]); }); sync(false); };
  }

  function ready(fn) { if (document.readyState !== 'loading') fn(); else document.addEventListener('DOMContentLoaded', fn); }
  ready(function () {
    qsa('[data-router]').forEach(function (h) { new Router(h); });
    initReorder();
    initReveal();

    var counts = qsa('[data-count]');
    function countUp(el) {
      var to = +el.getAttribute('data-count');
      tween(0, to, 1100, function (v) { el.textContent = Math.round(v); });
    }
    if (!reduce && window.IntersectionObserver) {
      var io = new IntersectionObserver(function (es) {
        es.forEach(function (e) { if (e.isIntersecting) { countUp(e.target); io.unobserve(e.target); } });
      }, { threshold: 0.6 });
      counts.forEach(function (c) { io.observe(c); });
    }
  });
})();
