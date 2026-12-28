(function (root) {
  'use strict';
  var URL = 'https://raw.githubusercontent.com/oficiallyAkshay/footfall/footfall/products/poolshark.json';
  var KEYS = ['installs', 'users', 'credit', 'pools', 'keys'];
  // Where each number sits in the file: a group and a key, or a key of the file itself.
  var FIELDS = { installs: ['installs_sending'], users: ['adoption', 'unique_users'], credit: ['impact', 'credit_used_usd'], pools: ['usage', 'pools'], keys: ['usage', 'keys'] };

  // A total is a whole number of 0 or more. Anything else is unread: null, never 0.
  function read(data) {
    var src = data && typeof data === 'object' && data.status === 'ok' ? data : {};
    var out = {};
    KEYS.forEach(function (k) {
      var v = FIELDS[k].reduce(function (at, f) { return at && typeof at === 'object' ? at[f] : undefined; }, src);
      out[k] = Number.isInteger(v) && v >= 0 ? v : null;
    });
    return out;
  }

  // 930 -> "930", 4900 -> "4.9k", 186400 -> "186k", 2500000 -> "2.5m".
  function short(v) {
    var n = Math.round(v);
    if (n < 1000) return String(n);
    var unit = n >= 999500 ? 'm' : 'k', d = unit === 'm' ? 1e6 : 1e3;
    var x = n / d, s = x < 10 ? (Math.round(x * 10) / 10).toString() : String(Math.round(x));
    return s + unit;
  }

  function show(k, v) {
    if (v === null) return null;
    return (k === 'credit' ? '$' : '') + short(v);
  }

  function state(totals) { return totals.credit === null ? 'empty' : 'full'; }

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
      el.classList.toggle('na-none', t === null);
    });
    var sec = doc.getElementById('numbers');
    if (sec) sec.setAttribute('data-state', state(totals));
  }

  var api = { URL: URL, read: read, short: short, show: show, state: state, load: load, paint: paint };
  root.PoolsharkNumbers = api;
  if (root.document && root.fetch) load(root.fetch.bind(root)).then(function (t) { paint(root.document, t); });
})(typeof window !== 'undefined' ? window : globalThis);
