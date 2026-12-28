import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const src = fs.readFileSync(new URL("../site/numbers.js", import.meta.url), "utf8");
const ctx = {};
new Function("globalThis", src.replace("typeof window !== 'undefined' ? window : globalThis", "globalThis"))(ctx);
const N = ctx.PoolsharkNumbers;

test("a missing or bad number reads as unread, never 0", () => {
	assert.deepEqual(N.read(null), { installs: null, users: null, credit: null, pools: null, keys: null });
	const t = N.read({ installs: "12", pools: -1, keys: NaN });
	assert.equal(t.installs, null);
	assert.equal(t.pools, null);
	assert.equal(N.show("keys", null), null);
});

test("totals are read and shown", () => {
	const t = N.read({ installs: 1234, unique_users: 567, credit_used_usd: 890, pools: 0, keys: 118 });
	assert.equal(N.show("installs", t.installs), "1,234");
	assert.equal(N.show("credit", t.credit), "$890");
	assert.equal(t.pools, 0);
});

test("the page names its source and keeps the unread state", () => {
	const html = fs.readFileSync(new URL("../site/index.html", import.meta.url), "utf8");
	assert.match(html, /come from people who chose to share/);
	assert.equal((html.match(/data-num="[a-z]+" class="na">not enough data yet/g) || []).length, 5);
	assert.ok(N.URL.endsWith("/footfall/products/poolshark.json"));
});

test("a failed fetch paints the unread state", async () => {
	const t = await N.load(() => Promise.reject(new Error("down")));
	assert.equal(t.installs, null);
});
