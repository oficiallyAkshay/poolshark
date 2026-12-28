(function (root) {
  'use strict';
  var URL = 'https://raw.githubusercontent.com/oficiallyAkshay/footfall/footfall/products/poolshark.json';
  var KEYS = ['installs', 'users', 'credit', 'pools', 'keys'];
  var FIELDS = { installs: ['installs'], users: ['unique_users', 'users'], credit: ['credit_used_usd', 'credit_used'], pools: ['pools'], keys: ['keys'] };

  // A total is a finite number of 0 or more. Anything else is unread: null, never 0.
  function read(data) {
    var src = data && typeof data === 'object' ? (data.totals && typeof data.totals === 'object' ? data.totals : data) : {};
    var out = {};
    KEYS.forEach(function (k) {
      out[k] = null;
      FIELDS[k].forEach(function (f) {
        var v = src[f];
        if (out[k] === null && typeof v === 'number' && isFinite(v) && v >= 0) out[k] = v;
      });
    });
    return out;
  }

  function show(k, v) {
    if (v === null) return null;
    var s = Math.round(v).toLocaleString('en-US');
    return k === 'credit' ? '$' + s : s;
  }

  function load(fetchFn) {
    return fetchFn(URL, { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(read, function () { return read(null); });
  }

  function paint(doc, totals) {
    KEYS.forEach(function (k) {
      var el = doc.querySelector('[data-num="' + k + '"]');
      if (!el) return;
      var t = show(k, totals[k]);
      el.textContent = t === null ? 'not enough data yet' : t;
      el.className = t === null ? 'na' : '';
    });
  }

  var api = { URL: URL, read: read, show: show, load: load, paint: paint };
  root.PoolsharkNumbers = api;
  if (root.document && root.fetch) load(root.fetch.bind(root)).then(function (t) { paint(root.document, t); });
})(typeof window !== 'undefined' ? window : globalThis);
