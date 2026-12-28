import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { COMMON, EVENTS, KEY, askOnce, clean, dailyProps, faultClass, isOn, sendDaily, sendFault, setTelemetry } from "../src/telemetry.mjs";
import { tmpDir } from "./support/tmp.mjs";

const NOW = Date.parse("2026-12-20T10:00:00Z");
const props = { version: "0.1.0", os: "darwin", credit_used_usd: 12.5, pools: 2, keys: 3 };
const spy = () => {
	const calls = [];
	return { calls, fetch: async (url, init) => (calls.push({ url, body: JSON.parse(init.body) }), { ok: true }) };
};
const on = (dir) => setTelemetry(dir, true);

test("off, no answer, DO_NOT_TRACK and CI each send nothing", async () => {
	const cases = [
		["no answer", (dir) => {}, {}],
		["off", (dir) => setTelemetry(dir, false), {}],
		["DO_NOT_TRACK", on, { DO_NOT_TRACK: "1" }],
		["CI", on, { CI: "true" }],
	];
	for (const [name, setup, env] of cases) {
		const dir = tmpDir("tele");
		setup(dir);
		const s = spy();
		const r = await sendDaily({ dir, env, fetch: s.fetch, now: () => NOW, props });
		assert.equal(r.sent, false, name);
		assert.equal(s.calls.length, 0, name);
		assert.equal(fs.existsSync(path.join(dir, "telemetry-id")), false, `${name} makes no install id`);
	}
});

test("on sends one anonymous daily event, once a day, with the shared project key", async () => {
	const dir = tmpDir("tele");
	on(dir);
	const s = spy();
	assert.equal((await sendDaily({ dir, env: {}, fetch: s.fetch, now: () => NOW, props })).sent, true);
	assert.equal((await sendDaily({ dir, env: {}, fetch: s.fetch, now: () => NOW + 3600_000, props })).sent, false);
	assert.equal((await sendDaily({ dir, env: {}, fetch: s.fetch, now: () => NOW + 86_400_000, props })).sent, true);
	assert.equal(s.calls.length, 2);
	const { api_key, batch } = s.calls[0].body;
	assert.equal(api_key, KEY);
	assert.equal(s.calls[0].url, "https://us.i.posthog.com/i/v0/e/");
	const [e] = batch;
	assert.equal(e.event, "daily_report");
	assert.match(e.distinct_id, /^[0-9a-f-]{36}$/);
	assert.equal(e.properties.product, "poolshark");
	assert.equal(e.properties.$process_person_profile, false);
	assert.equal(e.properties.$geoip_disable, true);
	assert.equal(batch[0].distinct_id, s.calls[1].body.batch[0].distinct_id);
});

test("off deletes the install id", async () => {
	const dir = tmpDir("tele");
	on(dir);
	await sendDaily({ dir, env: {}, fetch: spy().fetch, now: () => NOW, props });
	assert.equal(fs.existsSync(path.join(dir, "telemetry-id")), true);
	setTelemetry(dir, false);
	assert.equal(fs.existsSync(path.join(dir, "telemetry-id")), false);
	assert.equal(isOn(dir), false);
});

test("a field outside the list, or a value of the wrong kind, never leaves", () => {
	const out = clean("daily_report", { ...props, job_text: "secret words", account: "me", key_name: "K", pools: -1, os: "plan9" });
	assert.deepEqual(Object.keys(out).sort(), ["credit_used_usd", "keys", "version"]);
	assert.equal(clean("other_event", props), null);
	for (const bad of ["job_text", "account", "key_name"]) assert.equal(Object.hasOwn(out, bad), false);
});

test("the daily figures come from the last credit reading: dollars used and keys, with the pool count when known", () => {
	const p = dailyProps({ orgs: [{ spend_usd: 10.25, keys: ["A", "B"] }, { spend_usd: null, keys: ["C"] }], pools: 4, version: "0.1.0", os: "linux" });
	assert.deepEqual(p, { version: "0.1.0", os: "linux", credit_used_usd: 10.25, pools: 4, keys: 3 });
});

test("the question asks once, defaults to no, and never asks without a terminal", async () => {
	const dir = tmpDir("tele");
	const ask = (answer, tty = true) => { const w = []; return askOnce({ dir, tty, ask: async (q) => (w.push(q), answer) }).then((r) => ({ r, w })); };
	assert.equal((await ask("", false)).w.length, 0);
	assert.equal(isOn(dir), false);
	assert.equal((await ask("")).w.length, 1);
	assert.equal(isOn(dir), false);
	assert.equal((await ask("yes")).w.length, 0, "an answer is asked once");
	setTelemetry(dir, false);
	const dir2 = tmpDir("tele");
	assert.equal((await askOnce({ dir: dir2, tty: true, ask: async () => "yes" })), true);
	assert.equal(isOn(dir2), true);
});

test("docs/telemetry.md lists every field of the code, and nothing else", () => {
	const doc = fs.readFileSync(new URL("../docs/telemetry.md", import.meta.url), "utf8");
	const rows = (section) => {
		const part = doc.split(/^### /m).find((s) => s.startsWith(section)) ?? "";
		return [...part.matchAll(/^\| `([a-z_$]+)` \|/gm)].map((m) => m[1]).sort();
	};
	assert.deepEqual(rows("Properties on every event"), Object.keys(COMMON).sort());
	for (const name of Object.keys(EVENTS)) assert.deepEqual(rows(`\`${name}\``), Object.keys(EVENTS[name]).sort(), name);
	assert.ok(doc.includes(KEY));
});

test("a fault event holds only its class and place, never a message, path or name, and goes once an hour for each class", async () => {
	const dir = tmpDir("tele");
	on(dir);
	const s = spy();
	const args = { dir, env: {}, fetch: s.fetch };
	assert.equal((await sendFault({ ...args, now: () => NOW, cls: "update", place: "tick:update-failed" })).sent, true);
	assert.equal((await sendFault({ ...args, now: () => NOW + 60_000, cls: "update", place: "tick:update-failed" })).sent, false);
	assert.equal((await sendFault({ ...args, now: () => NOW + 60_000, cls: "gh", place: "tick:gh-not-repaired" })).sent, true);
	assert.equal((await sendFault({ ...args, now: () => NOW + 3600_000, cls: "update", place: "tick:update-failed" })).sent, true);
	const p = s.calls[0].body.batch[0].properties;
	assert.equal(s.calls[0].body.batch[0].event, "fault");
	assert.deepEqual(Object.keys(p).filter((k) => !Object.hasOwn(COMMON, k)).sort(), ["class", "place"]);
	// outside the list, or a message, path, account or key name: nothing leaves
	for (const [cls, place] of [["update", "/Users/me/.poolshark:crash"], ["update", "tick:update failed: ENOENT /home/me"], ["me@example.com", "tick:x"], ["update", "tick:" + "a".repeat(40)], ["update", "nocolon"]]) {
		assert.equal((await sendFault({ ...args, now: () => NOW + 9e9, cls, place })).sent, false, `${cls} ${place}`);
	}
	assert.deepEqual(clean("fault", { class: "update", place: "tick:x-y", message: "boom", path: "/a" }), { class: "update", place: "tick:x-y" });
	const off = tmpDir("tele");
	assert.equal((await sendFault({ dir: off, env: {}, fetch: s.fetch, now: () => NOW, cls: "gh", place: "tick:x" })).sent, false);
	assert.equal(faultClass("update-failed"), "update");
	assert.equal(faultClass("whatever"), "other");
	setTelemetry(dir, false);
	assert.equal(fs.existsSync(path.join(dir, "telemetry-fault-update")), false);
});

test("the daily event holds only the listed fields and is sent again 21 hours later on the same UTC day", async () => {
	const dir = tmpDir("tele");
	on(dir);
	const s = spy();
	const t0 = Date.parse("2026-12-20T01:00:00Z");
	assert.equal((await sendDaily({ dir, env: {}, fetch: s.fetch, now: () => t0, props: { ...props, job_text: "x", diag_schema: 1 } })).sent, true);
	assert.equal((await sendDaily({ dir, env: {}, fetch: s.fetch, now: () => t0 + 19 * 3600_000, props })).sent, false);
	assert.equal((await sendDaily({ dir, env: {}, fetch: s.fetch, now: () => t0 + 21 * 3600_000, props })).sent, true);
	const keys = Object.keys(s.calls[0].body.batch[0].properties).filter((k) => !k.startsWith("$")).sort();
	assert.deepEqual(keys, ["credit_used_usd", "keys", "os", "pools", "product", "schema_version", "version"]);
});
