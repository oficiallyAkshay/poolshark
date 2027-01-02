import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadSetup, makeSecrets, makeVault, run } from "../../src/cli.mjs";
import { makeEvent } from "../../src/engine/events.mjs";
import { createKeyWalk } from "../../src/engine/keys.mjs";
import { chainSecrets, createOnePasswordSecrets } from "../../src/secret-adapters/index.mjs";
import { creditLeft } from "../../src/credit/index.mjs";
import { onePasswordFault } from "../../src/secret-adapters/onepassword.mjs";
import { KEY_NAME, runAcceptance } from "../../scripts/acceptance-secrets.mjs";
import { lockOpts, testConfig } from "../engine/fixtures/helpers.mjs";
import { startConnect } from "./fixtures/stand-in-1password.mjs";
import { tmpDir } from "../support/tmp.mjs";

const VALUE = "made-up-value-in-the-stand-in";
const refs = { SAMPLE_KEY: { vault: "Tools", item: "Model keys", field: "sample" } };
const vaults = { Tools: { "Model keys": { sample: VALUE } } };
const connectSettings = (url, extra = {}) => ({ mode: "connect", connectUrl: url, refs, ...extra });
const message = async (fn) => {
	try {
		await fn();
	} catch (e) {
		return `${e.name}: ${e.message}`;
	}
	return "no error";
};

test("the acceptance run passes: a job runs with its key read by Connect, each fault gives its line, and no value or token reaches the output, an event or a file", async () => {
	const results = await runAcceptance();
	assert.deepEqual(results.filter((r) => !r.ok), []);
	assert.equal(results.length, 4);
	const ok = results.filter((r) => r.name.includes("a job runs")).map((r) => JSON.parse(r.line));
	assert.deepEqual(ok.map((e) => [e.key, e.key_source, e.result]), [[KEY_NAME, "1password", "ok"]]);
});

test("Connect: a read asks the vault, the item and the field by name with the bearer token, and is kept in memory for cacheSeconds only", async () => {
	const connect = await startConnect({ token: "tok-made-up", vaults });
	try {
		const t = { now: 1_000_000 };
		const s = createOnePasswordSecrets({ settings: connectSettings(connect.url, { cacheSeconds: 30 }), env: { OP_CONNECT_TOKEN: "tok-made-up" }, now: () => t.now });
		assert.equal(s.name, "1password");
		assert.deepEqual(s.names(), ["SAMPLE_KEY"]);
		assert.equal(await s.get("SAMPLE_KEY"), VALUE);
		assert.deepEqual(connect.requests.map((r) => r.path), ["/v1/vaults", "/v1/vaults/v0/items", "/v1/vaults/v0/items/i0"]);
		assert.ok(connect.requests.every((r) => r.authorization === "Bearer tok-made-up"));
		t.now += 29_000;
		assert.equal(await s.get("SAMPLE_KEY"), VALUE);
		assert.equal(connect.requests.length, 3, "a read inside the cache time asks nothing");
		t.now += 2_000;
		assert.equal(await s.get("SAMPLE_KEY"), VALUE);
		assert.equal(connect.requests.length, 6, "a read after the cache time asks again");
		assert.equal(await s.get("OTHER_NAME"), null, "a name with no reference is not this adapter's");
		assert.equal(connect.requests.length, 6);
		const never = createOnePasswordSecrets({ settings: connectSettings(connect.url, { cacheSeconds: 0, tokenEnv: "MY_TOKEN" }), env: { MY_TOKEN: "tok-made-up" } });
		await never.get("SAMPLE_KEY");
		await never.get("SAMPLE_KEY");
		assert.equal(connect.requests.length, 12, "cacheSeconds 0 keeps nothing");
		const both = createOnePasswordSecrets({ settings: connectSettings(connect.url), env: { OP_CONNECT_TOKEN: "tok-made-up" } });
		assert.deepEqual(await Promise.all([both.get("SAMPLE_KEY"), both.get("SAMPLE_KEY")]), [VALUE, VALUE]);
		assert.equal(connect.requests.length, 15, "two callers at once make one read");
	} finally {
		await connect.close();
	}
});

test("a failed read names the reference and the cause in fixed words, and holds neither a value nor the token", async () => {
	const line = (why) => `SecretReadError: 1password: SAMPLE_KEY (Tools/Model keys/sample) not read: ${why}`;
	assert.equal(await message(() => createOnePasswordSecrets({ settings: connectSettings("https://connect.example.com"), env: {} }).get("SAMPLE_KEY")), line("the token is not set (environment name OP_CONNECT_TOKEN)"));
	const reply = (status, body) => async () => new Response(JSON.stringify(body), { status });
	const co = (fetch) => createOnePasswordSecrets({ settings: connectSettings("https://connect.example.com"), env: { OP_CONNECT_TOKEN: "tok-made-up-12345" }, fetch });
	assert.equal(await message(() => co(reply(403, {})).get("SAMPLE_KEY")), line("the token was refused (HTTP 403)"));
	assert.equal(await message(() => co(reply(500, {})).get("SAMPLE_KEY")), line("the Connect server answered HTTP 500"));
	assert.equal(await message(() => co(reply(200, [])).get("SAMPLE_KEY")), line("the vault was not found"));
	assert.equal(await message(() => co(async () => new Response("<html>", { status: 200 })).get("SAMPLE_KEY")), line("the Connect server's answer was not JSON"));
	assert.equal(await message(() => co(async () => { throw new TypeError(`fetch failed tok-made-up-12345`); }).get("SAMPLE_KEY")), line("the Connect server was not reachable"));
	assert.equal(await message(() => co(async () => { throw Object.assign(new Error("late"), { name: "TimeoutError" }); }).get("SAMPLE_KEY")), line("the Connect server did not answer in time"));
	const connect = await startConnect({ token: "tok-made-up-12345", vaults });
	try {
		const field = createOnePasswordSecrets({ settings: connectSettings(connect.url, { refs: { SAMPLE_KEY: { ...refs.SAMPLE_KEY, field: "other" } } }), env: { OP_CONNECT_TOKEN: "tok-made-up-12345" } });
		assert.equal(await message(() => field.get("SAMPLE_KEY")), "SecretReadError: 1password: SAMPLE_KEY (Tools/Model keys/other) not read: the field was not found");
	} finally {
		await connect.close();
	}
});

test("the settings check names the first fault of the onePassword block and reads no value", () => {
	const ok = { mode: "connect", connectUrl: "https://connect.example.com", refs };
	assert.equal(onePasswordFault(ok), null);
	assert.equal(onePasswordFault({ connectUrl: "https://connect.example.com", tokenEnv: "MY_TOKEN", cacheSeconds: 0, refs }), null);
	const field = (block) => onePasswordFault(block)?.[0];
	assert.equal(field(null), "secrets.onePassword");
	assert.equal(field({ ...ok, mode: "service-account" }), "secrets.onePassword.mode");
	assert.equal(field({ ...ok, tokenEnv: "my token" }), "secrets.onePassword.tokenEnv");
	assert.equal(field({ ...ok, connectUrl: "https://user:pw@connect.example.com" }), "secrets.onePassword.connectUrl");
	assert.equal(field({ mode: "connect", refs }), "secrets.onePassword.connectUrl");
	assert.equal(field({ ...ok, cacheSeconds: 901 }), "secrets.onePassword.cacheSeconds");
	assert.equal(field({ ...ok, refs: [] }), "secrets.onePassword.refs");
	assert.equal(field({ ...ok, refs: { "lower-name": refs.SAMPLE_KEY } }), "secrets.onePassword.refs.lower-name");
	assert.equal(field({ ...ok, refs: { A_KEY: { vault: "Tools", item: "a/b", field: "x" } } }), "secrets.onePassword.refs.A_KEY.item");
	assert.equal(field({ ...ok, refs: { A_KEY: { vault: "Tools", item: "Model keys" } } }), "secrets.onePassword.refs.A_KEY.field");
});

test("loadSetup takes only the 1password adapter, with no Connect block holding no key, and refuses another adapter or a service-account mode", () => {
	const dir = (config) => {
		const d = tmpDir("poolshark-1p");
		fs.writeFileSync(path.join(d, "config.json"), JSON.stringify(config));
		return { POOLSHARK_STATE_DIR: d };
	};
	const block = { connectUrl: "https://connect.example.com", refs };
	const s = loadSetup(dir({ secrets: { adapter: "1password", onePassword: block } }));
	assert.equal(s.adapter, "1password");
	assert.deepEqual(s.onePassword, block);
	assert.equal(loadSetup(dir({})).onePassword, null);
	assert.throws(() => loadSetup(dir({ secrets: { adapter: "env" } })), /secrets\.adapter/);
	assert.throws(() => loadSetup(dir({ secrets: { adapter: "keychain+1password", onePassword: block } })), /secrets\.adapter/);
	assert.throws(() => loadSetup(dir({ secrets: { adapter: "env+keychain" } })), /secrets\.adapter/);
	assert.throws(() => loadSetup(dir({ secrets: { adapter: "1password", onePassword: { ...block, mode: "service-account" } } })), /^Error: config secrets\.onePassword\.mode: "service-account" is not supported/);
	assert.throws(() => loadSetup(dir({ secrets: { adapter: "" } })), /secrets\.adapter/);
});

test("the chain tells onFault of a failed read and tries the next adapter; it lists the adapters' own names and says which adapter gave a value", async () => {
	const faults = [];
	const failing = { name: "1password", names: () => ["A_KEY", "B_KEY"], get: async () => { throw new Error("not read"); } };
	const c = chainSecrets([failing, { name: "second", get: async (n) => (n === "A_KEY" ? "from-second" : null) }], { onFault: (name, e) => faults.push([name, e.message]) });
	assert.equal(await c.get("A_KEY"), "from-second");
	assert.deepEqual(faults, [["A_KEY", "not read"]]);
	assert.deepEqual(c.names(), ["A_KEY", "B_KEY"]);
	assert.equal(c.sourceOf("A_KEY"), "second");
	assert.equal(c.sourceOf("B_KEY"), null);
});

test("the vault lists a 1Password reference that matches the key pattern and never an environment name, and the key walk names each key's source", async () => {
	const connect = await startConnect({ token: "tok-made-up", vaults: { Tools: { "Model keys": { sample: VALUE } } } });
	try {
		const env = { ANTHROPIC_API_KEY_B: "handed-value-b", OP_CONNECT_TOKEN: "tok-made-up" };
		const settings = { mode: "connect", connectUrl: connect.url, refs: { ANTHROPIC_API_KEY_A: refs.SAMPLE_KEY, OTHER_SECRET: refs.SAMPLE_KEY } };
		const secrets = makeSecrets("1password", env, { onePassword: settings });
		const vault = makeVault(secrets, "^ANTHROPIC_API_KEY_[A-Z0-9_]+$", env);
		assert.deepEqual(await vault.list(), ["ANTHROPIC_API_KEY_A"]);
		const walk = createKeyWalk({ config: testConfig({ keyPattern: "^ANTHROPIC_API_KEY_[A-Z0-9_]+$" }), vault, env, lockOpts });
		assert.equal(walk.sourceOf("ANTHROPIC_API_KEY_A"), null, "before any read");
		const { keys } = await walk.creditKeys();
		assert.deepEqual(keys.map((k) => [k.id, k.value, walk.sourceOf(k.id)]), [["ANTHROPIC_API_KEY_A", VALUE, "1password"]]);
	} finally {
		await connect.close();
	}
});

test("an event line carries key_source, the name of the adapter that gave the key, and null when it is not known", () => {
	assert.equal(makeEvent({ caller: "a", lane: "credit", outcome: "ok", key: "A_KEY", keySource: "1password" }, 0).key_source, "1password");
	assert.equal(makeEvent({ caller: "a", lane: "credit", outcome: "ok", key: "A_KEY" }, 0).key_source, null);
});

test("Connect: a vault and an item are found by name or by id, as op takes them", async () => {
	const connect = await startConnect({ token: "tok-made-up", vaults, realIds: true });
	try {
		const env = { OP_CONNECT_TOKEN: "tok-made-up" };
		const one = (vault, item) => createOnePasswordSecrets({ settings: connectSettings(connect.url, { refs: { SAMPLE_KEY: { vault, item, field: "sample" } } }), env });
		const vaultId = "v0".padEnd(26, "a");
		const itemId = "i0".padEnd(26, "a");
		assert.equal(await one("Tools", "Model keys").get("SAMPLE_KEY"), VALUE, "both by name");
		assert.equal(await one(vaultId, "Model keys").get("SAMPLE_KEY"), VALUE, "the vault by id");
		assert.equal(await one("Tools", itemId).get("SAMPLE_KEY"), VALUE, "the item by id");
		assert.equal(await one(vaultId, itemId).get("SAMPLE_KEY"), VALUE, "both by id");
		assert.match(await message(() => one("v9".padEnd(26, "a"), itemId).get("SAMPLE_KEY")), /not read: the vault was not found$/);
		assert.match(await message(() => one(vaultId, "i9".padEnd(26, "a")).get("SAMPLE_KEY")), /not read: the item was not found$/);
	} finally {
		await connect.close();
	}
});

test("keys and credit show why a key was not read, and keys names a reference the pattern leaves out, with no secret in the output", async () => {
	const connect = await startConnect({ token: "tok-made-up-12345", vaults });
	try {
		const pattern = "^ANTHROPIC_API_KEY_[A-Z0-9_]+$";
		const ref = (extra) => ({ ...refs.SAMPLE_KEY, ...extra });
		const cases = [
			["a wrong vault", { vault: "Nowhere" }, "OP_CONNECT_TOKEN", "the vault was not found"],
			["a wrong item", { item: "No such item" }, "OP_CONNECT_TOKEN", "the item was not found"],
			["a refused token", {}, "WRONG_TOKEN", "the token was refused"],
		];
		for (const [label, change, tokenName, cause] of cases) {
			const env = { OP_CONNECT_TOKEN: tokenName === "OP_CONNECT_TOKEN" ? "tok-made-up-12345" : "tok-refused-99999" };
			const settings = { mode: "connect", connectUrl: connect.url, refs: { ANTHROPIC_API_KEY_A: ref(change), OTHER_SECRET: ref({}) } };
			const secrets = makeSecrets("1password", env, { onePassword: settings });
			const vault = makeVault(secrets, pattern, env);
			const walk = createKeyWalk({ config: testConfig({ keyPattern: pattern }), vault, env, lockOpts });
			await walk.creditKeys();
			assert.deepEqual(walk.problems().map((p) => p.name), ["ANTHROPIC_API_KEY_A"], label);
			assert.match(walk.problems()[0].why, new RegExp(`not read: ${cause}`), label);
			assert.deepEqual(walk.skipped(), ["OTHER_SECRET"], `${label}: the reference the pattern leaves out is named`);
			const credit = await creditLeft({ orgs: [{ name: "org-a", adminKey: "ANTHROPIC_API_KEY_A", planUsd: 200, grantDay: 12, keys: [] }], readSecret: () => null, why: (n) => secrets.problem(n) });
			assert.match(credit.orgs[0].detail, new RegExp(`^admin key not available: 1password: ANTHROPIC_API_KEY_A .* not read: ${cause}`), label);
			const shown = JSON.stringify([walk.problems(), walk.skipped(), credit.orgs]);
			for (const secret of ["tok-made-up-12345", "tok-refused-99999", VALUE]) assert.ok(!shown.includes(secret), `${label}: no secret in the output`);
		}
	} finally {
		await connect.close();
	}
});

test("poolshark keys, through the command, says why a key was not read and names a reference the pattern leaves out, with no secret in its output", async () => {
	const connect = await startConnect({ token: "tok-made-up-12345", vaults });
	try {
		const dir = fs.realpathSync(tmpDir("poolshark-keys"));
		const config = {
			stateDir: path.join(dir, "state"),
			defaultModel: "model-made-up",
			secrets: { adapter: "1password", onePassword: { mode: "connect", connectUrl: connect.url, refs: { ANTHROPIC_API_KEY_A: { ...refs.SAMPLE_KEY, vault: "Nowhere" }, OTHER_SECRET: refs.SAMPLE_KEY } } },
		};
		fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify(config), { mode: 0o600 });
		const go = async (argv) => {
			const p = { argv: ["node", "poolshark", ...argv], env: {}, out: "", err: "", exitCode: undefined, stdin: { isTTY: false }, once() {}, removeListener() {} };
			p.stdout = { write: (t, cb) => ((p.out += t), cb?.()) };
			p.stderr = { write: (t) => (p.err += t) };
			await run(p, { env: { OP_CONNECT_TOKEN: "tok-made-up-12345", POOLSHARK_STATE_DIR: path.join(dir, "state") }, home: "/nobody", now: () => 1_900_000_000_000 });
			return p;
		};
		const json = await go(["--config", path.join(dir, "config.json"), "keys", "--json"]);
		const said = JSON.parse(json.out);
		assert.equal(said.keys, 0);
		assert.match(said.unread[0].why, /ANTHROPIC_API_KEY_A .* not read: the vault was not found$/);
		assert.deepEqual(said.notCounted, ["OTHER_SECRET"]);
		const text = await go(["--config", path.join(dir, "config.json"), "keys"]);
		assert.match(text.out, /key ANTHROPIC_API_KEY_A was not read: .*the vault was not found/);
		assert.match(text.out, /1Password reference OTHER_SECRET is not counted as a credit key: its name does not match /);
		for (const secret of ["tok-made-up-12345", VALUE]) assert.ok(!(json.out + text.out + json.err + text.err).includes(secret));
	} finally {
		await connect.close();
	}
});
