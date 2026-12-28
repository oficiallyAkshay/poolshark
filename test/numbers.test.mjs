import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const src = fs.readFileSync(new URL("../site/numbers/numbers.js", import.meta.url), "utf8");
const ctx = {};
new Function("globalThis", src.replace("typeof window !== 'undefined' ? window : globalThis", "globalThis"))(ctx);
const N = ctx.PoolsharkNumbers;
const html = fs.readFileSync(new URL("../site/index.html", import.meta.url), "utf8");

test("a missing or bad number reads as unread, never 0", () => {
	assert.deepEqual(N.read(null), { installs: null, users: null, credit: null, pools: null, keys: null });
	const t = N.read({ installs: "12", pools: -1, keys: NaN });
	assert.equal(t.installs, null);
	assert.equal(t.pools, null);
	assert.equal(N.show("keys", null), null);
});

test("totals are shown with k and m short forms", () => {
	const t = N.read({ installs: 930, unique_users: 780, credit_used_usd: 186400, pools: 1700, keys: 4900 });
	assert.equal(N.show("installs", t.installs), "930");
	assert.equal(N.show("credit", t.credit), "$186k");
	assert.equal(N.show("keys", t.keys), "4.9k");
	assert.equal(N.show("credit", 2500000), "$2.5m");
	assert.equal(N.show("pools", 0), "0");
	assert.equal(N.show("keys", 999999), "1m");
});

test("the page is Look A only: no sample number, no review bar, no second look", () => {
	assert.doesNotMatch(html, /_review|numbers mock-up|look-b|data-look|data-to=/);
	assert.doesNotMatch(html, /186|4\.9k|1\.7k|930|780/);
	assert.match(html, /come from people who chose to share/);
	assert.match(html, /Used, not expired\./);
	assert.ok(N.URL.endsWith("/footfall/products/poolshark.json"));
});

test("with nothing read, every number says not enough data yet", () => {
	assert.equal((html.match(/data-num="[a-z]+">not enough data yet/g) || []).length, 5);
	assert.match(html, /data-state="empty"/);
});

test("a failed fetch paints the unread state", async () => {
	const t = await N.load(() => Promise.reject(new Error("down")));
	assert.equal(t.credit, null);
	assert.equal(N.state(t), "empty");
	assert.equal(N.state({ ...t, credit: 5 }), "full");
});
