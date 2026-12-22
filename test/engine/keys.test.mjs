import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { createKeyWalk, plainValue, scrubKeys, spreadKeys, withTimeout } from "../../src/engine/keys.mjs";
import { KEY_A, KEY_B, fakeVault, lockOpts, testConfig } from "./fixtures/helpers.mjs";

const walk = (config, vault, env = {}, now = () => 1_000_000) => createKeyWalk({ config, vault, env, now, lockOpts });

test("listed names are read from the vault once and kept for 10 minutes", async () => {
	const config = testConfig();
	const vault = fakeVault({ names: [KEY_B, KEY_A, "OTHER_FIELD"], values: { [KEY_A]: "value-a", [KEY_B]: "value-b" } });
	let t = 1_000_000;
	const w = walk(config, vault, {}, () => t);
	const first = await w.creditKeys();
	assert.equal(first.source, "vault");
	assert.deepEqual(
		first.keys.map((k) => [k.id, k.value, k.handed]),
		[
			[KEY_A, "value-a", false],
			[KEY_B, "value-b", false],
		],
	);
	t += 9 * 60 * 1000;
	await w.creditKeys();
	assert.equal(vault.calls.list, 1, "the names file serves the second call");
	const file = JSON.parse(fs.readFileSync(path.join(config.stateDir, "key-names.json"), "utf8"));
	assert.deepEqual(file.names, [KEY_A, KEY_B], "only names, only credit-key names");
	assert.equal(JSON.stringify(file).includes("value-a"), false);
	t += 2 * 60 * 1000;
	await w.creditKeys();
	assert.equal(vault.calls.list, 2, "a 10-minute-old listing is read again");
});

test("a names file written under another vault setup is listed again, so a newly named vault key is used at once", async () => {
	const config = testConfig();
	const before = fakeVault({ names: [], values: {} });
	before.id = "env";
	assert.deepEqual((await walk(config, before).creditKeys()).keys, []);
	const after = fakeVault({ names: [KEY_A], values: { [KEY_A]: "value-a" } });
	after.id = "env+1password:" + KEY_A;
	assert.deepEqual((await walk(config, after).creditKeys()).keys.map((k) => k.id), [KEY_A]);
	assert.equal(after.calls.list, 1);
	await walk(config, after).creditKeys();
	assert.equal(after.calls.list, 1, "the same setup is still served from the names file");
});

test("a key added to the vault after the caller started is used", async () => {
	const config = testConfig();
	const vault = fakeVault({ names: [KEY_A], values: { [KEY_A]: "value-a", [KEY_B]: "value-b" } });
	let t = 1_000_000;
	const w = walk(config, vault, {}, () => t);
	assert.deepEqual((await w.creditKeys()).keys.map((k) => k.id), [KEY_A]);
	vault.names.push(KEY_B);
	t += 10 * 60 * 1000 + 1;
	assert.deepEqual((await w.creditKeys()).keys.map((k) => k.id), [KEY_A, KEY_B]);
});

test("a key removed from the vault is not used even when handed", async () => {
	const config = testConfig();
	const vault = fakeVault({ names: [KEY_A], values: { [KEY_A]: "value-a" } });
	const w = walk(config, vault, { [KEY_A]: "handed-a", [KEY_B]: "handed-b" });
	const { keys } = await w.creditKeys();
	assert.deepEqual(
		keys.map((k) => [k.id, k.value, k.handed]),
		[[KEY_A, "handed-a", true]],
	);
	assert.deepEqual(vault.calls.read, [], "a handed value for a listed name needs no vault read");
});

test("a ciphertext handed key never reaches the API", async () => {
	const config = testConfig();
	const listed = walk(config, fakeVault({ names: [KEY_A], values: { [KEY_A]: "vault-a" } }), { [KEY_A]: "encrypted:abc" });
	assert.deepEqual((await listed.creditKeys()).keys.map((k) => k.value), ["vault-a"]);
	const down = walk(testConfig(), fakeVault({ fail: true }), { [KEY_A]: "encrypted:abc", [KEY_B]: "plain-b" });
	assert.deepEqual((await down.creditKeys()).keys.map((k) => k.value), ["plain-b"]);
	assert.equal(plainValue("  encrypted:x"), null);
	assert.equal(plainValue(""), null);
	assert.equal(plainValue(3), null);
	assert.equal(plainValue(" v "), "v");
});

test("a vault read failure with handed keys still spends the credit", async () => {
	const w = walk(testConfig(), fakeVault({ fail: true }), { [KEY_B]: "handed-b", [KEY_A]: "handed-a", UNRELATED: "x" });
	const r = await w.creditKeys();
	assert.equal(r.source, "handed");
	assert.match(r.reason, /unreachable/);
	assert.deepEqual(r.keys.map((k) => k.id), [KEY_A, KEY_B]);
});

test("a Connect outage spends no service-account read per call", async () => {
	const config = testConfig();
	const vault = fakeVault({ fail: true });
	let t = 1_000_000;
	const w = walk(config, vault, {}, () => t);
	const r = await w.creditKeys();
	assert.deepEqual(r.keys, [], "with the vault down and no handed keys, no credit step");
	t += 30_000;
	await w.creditKeys();
	assert.equal(vault.calls.list, 1, "a failed listing is kept for a minute");
	t += 31_000;
	await w.creditKeys();
	assert.equal(vault.calls.list, 2);
	assert.deepEqual(Object.keys(vault).sort(), ["calls", "list", "names", "read", "values"], "the vault has only list and read");
});

test("the vault listing has a 3-second limit", async () => {
	const w = walk(testConfig(), fakeVault({ hang: true }), { [KEY_A]: "h" });
	const r = await w.creditKeys();
	assert.equal(r.source, "handed");
	assert.match(r.reason, /did not answer/);
});

test("a listing that is not a list, or no vault at all, counts as a failed listing", async () => {
	const odd = { list: async () => "nope", read: async () => null };
	assert.match((await walk(testConfig(), odd).creditKeys()).reason, /not a list/);
	const none = walk(testConfig(), null, { [KEY_A]: "h" });
	assert.equal((await none.creditKeys()).reason, "no vault configured");
	assert.equal(await none.vaultValue(KEY_A), null);
});

test("the agent and batch lanes use only the key names config lists for them", async () => {
	const vault = fakeVault({ names: [KEY_A, KEY_B], values: { [KEY_A]: "a", [KEY_B]: "b" } });
	const w = walk(testConfig({ laneKeys: { agent: [KEY_B], batch: [] } }), vault);
	assert.deepEqual((await w.creditKeys({ lane: "agent" })).keys.map((k) => k.id), [KEY_B]);
	assert.deepEqual((await w.creditKeys({ lane: "batch" })).keys, []);
	assert.deepEqual((await w.creditKeys()).keys.map((k) => k.id), [KEY_A, KEY_B]);
	const down = walk(testConfig({ laneKeys: { agent: [KEY_B] } }), fakeVault({ fail: true }), { [KEY_A]: "a", [KEY_B]: "b" });
	assert.deepEqual((await down.creditKeys({ lane: "agent" })).keys.map((k) => k.id), [KEY_B]);
});

test("the off switch plans no credit", async () => {
	const w = walk(testConfig(), fakeVault({ names: [KEY_A] }), { TEST_CREDIT_DISABLE: "1" });
	assert.deepEqual(await w.creditKeys(), { source: "disabled", keys: [] });
});

test("a listed name the vault cannot read is left out", async () => {
	const w = walk(testConfig(), fakeVault({ names: [KEY_A, KEY_B], values: { [KEY_B]: "b" } }));
	assert.deepEqual((await w.creditKeys()).keys.map((k) => k.id), [KEY_B]);
});

test("named secrets come handed first, else from one vault read", async () => {
	const vault = fakeVault({ values: { TEST_BROWSER_KEY: "from-vault" } });
	const w = walk(testConfig(), vault, { TEST_DECIDE_KEY: "handed" });
	assert.equal(await w.named("TEST_DECIDE_KEY"), "handed");
	assert.equal(await w.named("TEST_BROWSER_KEY"), "from-vault");
	assert.equal(await w.named(null), null);
	assert.deepEqual(vault.calls.read, ["TEST_BROWSER_KEY"]);
	const broken = walk(testConfig(), fakeVault({ fail: true }));
	assert.equal(await broken.named("TEST_BROWSER_KEY"), null);
});

test("a corrupt, future-dated or malformed names file is read again", async () => {
	const config = testConfig();
	const vault = fakeVault({ names: [KEY_A], values: { [KEY_A]: "a" } });
	const file = path.join(config.stateDir, "key-names.json");
	fs.mkdirSync(config.stateDir, { recursive: true });
	for (const text of ["{bad", JSON.stringify({ at: 2_000_000, ok: true, names: [KEY_A] }), JSON.stringify({ at: 1_000_000, ok: true, names: "x" })]) {
		fs.writeFileSync(file, text);
		await walk(config, vault).creditKeys();
	}
	assert.equal(vault.calls.list, 3);
});

test("a names lock held by a live process falls back to the handed keys", async () => {
	const config = testConfig();
	fs.mkdirSync(config.stateDir, { recursive: true });
	fs.writeFileSync(path.join(config.stateDir, "key-names.lock"), JSON.stringify({ pid: process.pid, start: "s1", boot: "b1" }));
	const w = createKeyWalk({ config, vault: fakeVault({ names: [KEY_A] }), env: { [KEY_B]: "h" }, lockOpts: { ...lockOpts, waitMs: 10 } });
	const r = await w.creditKeys();
	assert.equal(r.source, "handed");
	assert.match(r.reason, /held by a live process/);
});

test("the key read does not block the event loop", async () => {
	let ticks = 0;
	const timer = setInterval(() => ticks++, 5);
	const slow = { list: () => new Promise((r) => setTimeout(() => r([KEY_A]), 60)), read: async () => "a" };
	await walk(testConfig(), slow).creditKeys();
	clearInterval(timer);
	assert.ok(ticks >= 5, `the loop ran ${ticks} times during the read`);
});

test("scrubKeys and withTimeout", async () => {
	assert.equal(scrubKeys("x long-key-value y", ["long-key-value", "short", null]), "x [redacted] y");
	assert.equal(await withTimeout(Promise.resolve(4), 50), 4);
	await assert.rejects(withTimeout(new Promise(() => {}), 5, "thing"), /thing did not answer/);
});

test("key names keep the localeCompare order", async () => {
	const vault = fakeVault({ names: ["TEST_CREDIT_KEY_b", "TEST_CREDIT_KEY_A"].map((n) => n.toUpperCase()).concat(["TEST_CREDIT_KEY_10", "TEST_CREDIT_KEY_9"]), values: { TEST_CREDIT_KEY_A: "a", TEST_CREDIT_KEY_B: "b", TEST_CREDIT_KEY_10: "x", TEST_CREDIT_KEY_9: "y" } });
	const ids = (await walk(testConfig(), vault).creditKeys()).keys.map((k) => k.id);
	assert.deepEqual(ids, [...ids].sort((a, b) => a.localeCompare(b)));
	const down = walk(testConfig(), fakeVault({ fail: true }), { TEST_CREDIT_KEY_B: "b", TEST_CREDIT_KEY_A: "a" });
	assert.deepEqual((await down.creditKeys()).keys.map((k) => k.id), ["TEST_CREDIT_KEY_A", "TEST_CREDIT_KEY_B"]);
	assert.deepEqual((await down.vaultValue("TEST_CREDIT_KEY_A")), null);
	assert.deepEqual(down.seenValues().sort(), ["a", "b"]);
});

test("credit use spreads evenly over every key: the keys take turns as each job's first key, then fail over in name order", async () => {
	const keys = ["A", "B", "C", "D", "E", "F"].map((id) => ({ id }));
	const ids = (turn) => spreadKeys(keys, turn).map((k) => k.id);
	assert.deepEqual(ids(0), ["A", "B", "C", "D", "E", "F"]);
	assert.deepEqual(ids(3), ["D", "E", "F", "A", "B", "C"]);
	assert.deepEqual(ids(11), ["F", "A", "B", "C", "D", "E"]);
	assert.deepEqual(ids(undefined), ["A", "B", "C", "D", "E", "F"]);
	assert.deepEqual(spreadKeys([{ id: "A" }], 5).map((k) => k.id), ["A"]);
	const config = testConfig();
	const w = walk(config, fakeVault({ names: [], values: {} }));
	const firsts = {};
	for (let i = 0; i < 60; i++) {
		const first = spreadKeys(keys, await w.nextTurn())[0].id;
		firsts[first] = (firsts[first] ?? 0) + 1;
	}
	assert.deepEqual(firsts, { A: 10, B: 10, C: 10, D: 10, E: 10, F: 10 });
	fs.writeFileSync(path.join(config.stateDir, "key-turn.json"), "not json");
	assert.equal(await w.nextTurn(), 0);
});

test("credit keys are tried soonest expiry first: same expiry takes turns, and a key with no known expiry comes last", () => {
	const keys = ["A", "B", "C", "D", "E"].map((id) => ({ id }));
	const expiry = { B: 2000, C: 1000, E: 2000 };
	const ids = (turn) => spreadKeys(keys, turn, expiry).map((k) => k.id);
	assert.deepEqual(ids(0), ["C", "B", "E", "A", "D"]);
	assert.deepEqual(ids(1), ["C", "E", "B", "D", "A"], "equal expiry, and unknown expiry, each take turns among themselves");
	assert.deepEqual(spreadKeys(keys, 3, {}).map((k) => k.id), ["D", "E", "A", "B", "C"], "no known expiry keeps the turn order");
});

test("a turn lock held by a live process still gives the job a turn", async () => {
	const config = testConfig();
	fs.mkdirSync(config.stateDir, { recursive: true });
	fs.writeFileSync(path.join(config.stateDir, "key-turn.lock"), JSON.stringify({ pid: process.pid, start: "s1", boot: "b1" }));
	const w = createKeyWalk({ config, vault: fakeVault({ names: [KEY_A] }), env: {}, lockOpts: { ...lockOpts, waitMs: 10 } });
	const turn = await w.nextTurn();
	assert.ok(Number.isSafeInteger(turn) && turn >= 0);
});
