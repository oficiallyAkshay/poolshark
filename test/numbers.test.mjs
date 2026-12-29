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
	const t = N.read({ status: "ok", installs_sending: "12", usage: { pools: -1, keys: 1.5 } });
	assert.equal(t.installs, null);
	assert.equal(t.pools, null);
	assert.equal(t.keys, null);
	assert.equal(N.show("keys", null), null);
});

test("totals are shown with k and m short forms", () => {
	const t = N.read({ status: "ok", installs_sending: 930, adoption: { unique_users: 780 }, impact: { credit_used_usd: 186400 }, usage: { pools: 1700, keys: 4900 } });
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
	assert.match(html, /Totals from people who chose to share\./);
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

const page = async (file) => {
	const els = Object.fromEntries(["installs", "users", "credit", "pools", "keys"].map((k) => [k, { classList: { toggle() {} } }]));
	const doc = { querySelector: (q) => els[q.split('"')[1]], getElementById: () => null };
	N.paint(doc, await N.load(async () => ({ ok: true, json: async () => file })));
	return Object.fromEntries(Object.entries(els).map(([k, el]) => [k, el.textContent]));
};

test("a file in the documented shape fills each number on the page", async () => {
	const file = { version: "1.0", product: "poolshark", status: "ok", window_days: 30, installs_sending: 34, active_installs: 22, usage: { daily_reports: 760, pools: 88, keys: 121 }, adoption: { installs_reporting: 34, unique_users: 57 }, impact: { credit_used_usd: 18640 } };
	assert.deepEqual(await page(file), { installs: "34", users: "57", credit: "$19k", pools: "88", keys: "121" });
});

test('a "no data yet" file leaves every number unread', async () => {
	for (const t of Object.values(await page({ version: "1.0", product: "poolshark", status: "no data yet" }))) assert.equal(t, "not enough data yet");
});
