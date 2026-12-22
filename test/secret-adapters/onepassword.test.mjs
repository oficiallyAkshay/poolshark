import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadSetup, makeSecrets, makeVault } from "../../src/cli.mjs";
import { makeEvent } from "../../src/engine/events.mjs";
import { createKeyWalk } from "../../src/engine/keys.mjs";
import { chainSecrets, createEnvSecrets, createOnePasswordSecrets } from "../../src/secret-adapters/index.mjs";
import { onePasswordFault } from "../../src/secret-adapters/onepassword.mjs";
import { KEY_NAME, KEY_VALUE, TOKEN, runAcceptance, runCase } from "../../scripts/acceptance-secrets.mjs";
import { lockOpts, testConfig } from "../engine/fixtures/helpers.mjs";
import { startConnect } from "./fixtures/stand-in-1password.mjs";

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

test("the acceptance run passes: a job runs with its key read by service account and by Connect, each fault gives its line, and no value or token reaches the output, an event or a file", async () => {
	const results = await runAcceptance();
	assert.deepEqual(results.filter((r) => !r.ok), []);
	assert.equal(results.length, 9);
	const ok = results.filter((r) => r.name.includes("a job runs")).map((r) => JSON.parse(r.line));
	assert.deepEqual(ok.map((e) => [e.key, e.key_source, e.result]), [[KEY_NAME, "1password", "ok"], [KEY_NAME, "1password", "ok"]]);
});

test("the acceptance search fires on a planted leak: a file in the state folder that holds the key value fails the case", async () => {
	const connect = await startConnect({ token: TOKEN, vaults: { Tools: { "Model keys": { sample: KEY_VALUE } } } });
	try {
		const r = await runCase({ name: "planted", onePassword: { mode: "connect", connectUrl: connect.url }, env: { OP_CONNECT_TOKEN: TOKEN }, want: { ok: true }, plant: true });
		assert.equal(r.ok, false);
		assert.equal(r.why, "a secret is in the file planted.txt");
	} finally {
		await connect.close();
	}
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

test("service account: the adapter runs `op read` on the reference, with the token in the child's environment only", async () => {
	const calls = [];
	const exec = async (file, args, env) => (calls.push({ file, args, env }), { err: null, stdout: `${VALUE}\n`, stderr: "" });
	const s = createOnePasswordSecrets({ settings: { mode: "service-account", opPath: "/opt/tools/op", refs }, env: { OP_SERVICE_ACCOUNT_TOKEN: "tok-made-up", PATH: "/bin", HOME: "/srv/sample", OTHER: "x" }, exec });
	assert.equal(await s.get("SAMPLE_KEY"), VALUE);
	assert.deepEqual(calls, [{ file: "/opt/tools/op", args: ["read", "--no-newline", "op://Tools/Model keys/sample"], env: { PATH: "/bin", HOME: "/srv/sample", OP_SERVICE_ACCOUNT_TOKEN: "tok-made-up" } }]);
	const plain = createOnePasswordSecrets({ settings: { mode: "service-account", refs }, env: { OP_SERVICE_ACCOUNT_TOKEN: "t" }, exec });
	await plain.get("SAMPLE_KEY");
	assert.equal(calls[1].file, "op", "with no opPath the program is found on PATH");
});

test("a failed read names the reference and the cause in fixed words, and holds neither a value nor the token", async () => {
	const op = (stderr, err = { code: 1 }) => createOnePasswordSecrets({ settings: { mode: "service-account", refs }, env: { OP_SERVICE_ACCOUNT_TOKEN: "tok-made-up-12345" }, exec: async () => ({ err, stdout: "", stderr }) });
	const line = (why) => `SecretReadError: 1password: SAMPLE_KEY (Tools/Model keys/sample) not read: ${why}`;
	assert.equal(await message(() => op(`[ERROR] could not read secret: "Model keys" isn't an item in the "Tools" vault`).get("SAMPLE_KEY")), line("the item was not found"));
	assert.equal(await message(() => op(`[ERROR] "Tools" isn't a vault in this account`).get("SAMPLE_KEY")), line("the vault was not found"));
	assert.equal(await message(() => op("[ERROR] item 'Tools/Model keys' does not have a field 'sample'").get("SAMPLE_KEY")), line("the field was not found"));
	assert.equal(await message(() => op("[ERROR] error initializing client: Validation: (failed to session.DecodeSACredentials)").get("SAMPLE_KEY")), line("the token was refused"));
	assert.equal(await message(() => op("[ERROR] dial tcp: lookup host: no such host").get("SAMPLE_KEY")), line("1Password was not reachable"));
	assert.equal(await message(() => op("", { code: "ENOENT" }).get("SAMPLE_KEY")), line("the op program was not found"));
	assert.equal(await message(() => op("", { killed: true }).get("SAMPLE_KEY")), line("1Password did not answer in time"));
	// Text the program printed is sorted into a cause and never passed on, so a value or token in it cannot reach the line.
	assert.equal(await message(() => op(`odd failure tok-made-up-12345 ${VALUE}`).get("SAMPLE_KEY")), line("the op program failed"));
	assert.equal(await message(() => createOnePasswordSecrets({ settings: { mode: "service-account", refs }, env: {}, exec: async () => ({}) }).get("SAMPLE_KEY")), line("the token is not set (environment name OP_SERVICE_ACCOUNT_TOKEN)"));
	assert.equal(await message(() => createOnePasswordSecrets({ settings: { mode: "service-account", refs }, env: { OP_SERVICE_ACCOUNT_TOKEN: "t" }, exec: async () => ({ err: null, stdout: "" }) }).get("SAMPLE_KEY")), line("the field is empty"));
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
	assert.equal(onePasswordFault({ mode: "service-account", opPath: "/opt/tools/op", tokenEnv: "MY_TOKEN", cacheSeconds: 0, refs }), null);
	const field = (block) => onePasswordFault(block)?.[0];
	assert.equal(field(null), "secrets.onePassword");
	assert.equal(field({ ...ok, mode: "desktop" }), "secrets.onePassword.mode");
	assert.equal(field({ ...ok, tokenEnv: "my token" }), "secrets.onePassword.tokenEnv");
	assert.equal(field({ ...ok, opPath: "op" }), "secrets.onePassword.opPath");
	assert.equal(field({ ...ok, connectUrl: "https://user:pw@connect.example.com" }), "secrets.onePassword.connectUrl");
	assert.equal(field({ mode: "connect", refs }), "secrets.onePassword.connectUrl");
	assert.equal(field({ ...ok, cacheSeconds: 901 }), "secrets.onePassword.cacheSeconds");
	assert.equal(field({ ...ok, refs: [] }), "secrets.onePassword.refs");
	assert.equal(field({ ...ok, refs: { "lower-name": refs.SAMPLE_KEY } }), "secrets.onePassword.refs.lower-name");
	assert.equal(field({ ...ok, refs: { A_KEY: { vault: "Tools", item: "a/b", field: "x" } } }), "secrets.onePassword.refs.A_KEY.item");
	assert.equal(field({ ...ok, refs: { A_KEY: { vault: "Tools", item: "Model keys" } } }), "secrets.onePassword.refs.A_KEY.field");
});

test("loadSetup takes adapter names joined by +, needs the onePassword block only when the list names 1password, and refuses a bad list", () => {
	const dir = (config) => {
		const d = fs.mkdtempSync(path.join(os.tmpdir(), "poolshark-1p-"));
		fs.writeFileSync(path.join(d, "config.json"), JSON.stringify(config));
		return { POOLSHARK_STATE_DIR: d };
	};
	const block = { mode: "connect", connectUrl: "https://connect.example.com", refs };
	const s = loadSetup(dir({ secrets: { adapter: "env+1password", onePassword: block } }));
	assert.equal(s.adapter, "env+1password");
	assert.deepEqual(s.onePassword, block);
	assert.equal(loadSetup(dir({ secrets: { adapter: "keychain+env" } })).onePassword, null);
	assert.throws(() => loadSetup(dir({ secrets: { adapter: "1password" } })), /^Error: config secrets\.onePassword: must be an object/);
	assert.throws(() => loadSetup(dir({ secrets: { adapter: "env+1password", onePassword: { ...block, mode: "x" } } })), /^Error: config secrets\.onePassword\.mode: "x" is not one of service-account, connect$/);
	assert.throws(() => loadSetup(dir({ secrets: { adapter: "env+env" } })), /secrets\.adapter/);
	assert.throws(() => loadSetup(dir({ secrets: { adapter: "" } })), /secrets\.adapter/);
});

test("the chain tells onFault of a failed read and tries the next adapter; it lists the adapters' own names and says which adapter gave a value", async () => {
	const faults = [];
	const failing = { name: "1password", names: () => ["A_KEY", "B_KEY"], get: async () => { throw new Error("not read"); } };
	const c = chainSecrets([failing, createEnvSecrets({ env: { A_KEY: "from-env" } })], { onFault: (name, e) => faults.push([name, e.message]) });
	assert.equal(await c.get("A_KEY"), "from-env");
	assert.deepEqual(faults, [["A_KEY", "not read"]]);
	assert.deepEqual(c.names(), ["A_KEY", "B_KEY"]);
	assert.equal(c.sourceOf("A_KEY"), "env");
	assert.equal(c.sourceOf("B_KEY"), null);
});

test("the vault lists a 1Password reference that matches the key pattern beside the environment names, and the key walk names each key's source", async () => {
	const connect = await startConnect({ token: "tok-made-up", vaults: { Tools: { "Model keys": { sample: VALUE } } } });
	try {
		const env = { ANTHROPIC_API_KEY_B: "handed-value-b", OP_CONNECT_TOKEN: "tok-made-up" };
		const settings = { mode: "connect", connectUrl: connect.url, refs: { ANTHROPIC_API_KEY_A: refs.SAMPLE_KEY, OTHER_SECRET: refs.SAMPLE_KEY } };
		const secrets = makeSecrets("env+1password", env, { onePassword: settings });
		const vault = makeVault(secrets, "^ANTHROPIC_API_KEY_[A-Z0-9_]+$", env);
		assert.deepEqual(await vault.list(), ["ANTHROPIC_API_KEY_A", "ANTHROPIC_API_KEY_B"]);
		const walk = createKeyWalk({ config: testConfig({ keyPattern: "^ANTHROPIC_API_KEY_[A-Z0-9_]+$" }), vault, env, lockOpts });
		assert.equal(walk.sourceOf("ANTHROPIC_API_KEY_A"), null, "before any read");
		const { keys } = await walk.creditKeys();
		assert.deepEqual(keys.map((k) => [k.id, k.value, walk.sourceOf(k.id)]), [["ANTHROPIC_API_KEY_A", VALUE, "1password"], ["ANTHROPIC_API_KEY_B", "handed-value-b", "env"]]);
	} finally {
		await connect.close();
	}
});

test("an event line carries key_source, the name of the adapter that gave the key, and null when it is not known", () => {
	assert.equal(makeEvent({ caller: "a", lane: "credit", outcome: "ok", key: "A_KEY", keySource: "1password" }, 0).key_source, "1password");
	assert.equal(makeEvent({ caller: "a", lane: "credit", outcome: "ok", key: "A_KEY" }, 0).key_source, null);
});
