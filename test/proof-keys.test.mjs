import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { run } from "../src/cli.mjs";
import { keysBody, writeProofKeys } from "../src/proof-keys.mjs";
import { makeSecrets } from "../src/cli.mjs";
import { createKeyWalk } from "../src/engine/keys.mjs";
import { makeVault } from "../src/cli.mjs";
import { testConfig, lockOpts } from "./engine/fixtures/helpers.mjs";
import { startConnect } from "./secret-adapters/fixtures/stand-in-1password.mjs";
import { tmpDir } from "./support/tmp.mjs";

const T0 = Date.parse("2027-01-01T00:00:00Z");
const names = Array.from({ length: 20 }, (_, i) => `SAMPLE_KEY_${String(i + 1).padStart(2, "0")}`);
const refs = Object.fromEntries(names.map((n) => [n, { vault: "Tools", item: "Model keys", field: n }]));
const vaults = { Tools: { "Model keys": Object.fromEntries(names.map((n) => [n, `made-up-${n}`])) } };
const settings = (url) => ({ mode: "connect", connectUrl: url, refs, cacheSeconds: 0 });

test("20 keys read from Connect with only the Connect token set give the number 20 and 20 named rows", async () => {
	const connect = await startConnect({ token: "tok-made-up", vaults });
	try {
		const secrets = makeSecrets("1password", { OP_CONNECT_TOKEN: "tok-made-up" }, { onePassword: settings(connect.url) });
		const body = await keysBody(secrets, T0);
		assert.equal(body.value, 20);
		assert.equal(body.items.length, 20);
		assert.equal(body.waiting, null);
		assert.ok(!JSON.stringify(body).includes("made-up-SAMPLE"), "no value is written");
	} finally {
		await connect.close();
	}
});

test("Connect that cannot be read writes no number and says why", async () => {
	const secrets = makeSecrets("1password", { OP_CONNECT_TOKEN: "tok-made-up" }, { onePassword: settings("http://127.0.0.1:9"), fetch: async () => { throw new Error("down"); } });
	const body = await keysBody(secrets, T0);
	assert.equal(body.value, null);
	assert.match(body.waiting, /Connect server was not reachable/);
	const noToken = await keysBody(makeSecrets("1password", {}, { onePassword: settings("http://127.0.0.1:9") }), T0);
	assert.equal(noToken.value, null);
	assert.match(noToken.waiting, /token is not set/);
	const noBlock = await keysBody(makeSecrets("1password", {}, {}), T0);
	assert.equal(noBlock.value, null);
	assert.match(noBlock.waiting, /no key reference/);
});

test("a key set only in the environment is not used: no name is listed and no value is read", async () => {
	const env = { SAMPLE_KEY_ENVONLY: "made-up-env-value", OP_CONNECT_TOKEN: "tok" };
	const secrets = makeSecrets("1password", env, {});
	assert.equal(await secrets.get("SAMPLE_KEY_ENVONLY"), null);
	const vault = makeVault(secrets, "^SAMPLE_KEY_[A-Z0-9_]+$", env);
	assert.deepEqual(await vault.list(), []);
	const walk = createKeyWalk({ config: testConfig({ stateDir: tmpDir("walk"), keyPattern: "^SAMPLE_KEY_[A-Z0-9_]+$" }), vault, env, lockOpts });
	const got = await walk.creditKeys();
	assert.deepEqual(got.keys, []);
	assert.equal(await walk.named("SAMPLE_KEY_ENVONLY"), null);
});

test("with Connect down a job's keys end with the cause and no stored copy is read", async () => {
	const stateDir = tmpDir("walk");
	const env = { SAMPLE_KEY_ENVONLY: "made-up-env-value", OP_CONNECT_TOKEN: "tok" };
	const secrets = makeSecrets("1password", env, { onePassword: settings("http://127.0.0.1:9"), fetch: async () => { throw new Error("down"); } });
	const vault = { ...makeVault(secrets, "^SAMPLE_KEY_[A-Z0-9_]+$", env), list: async () => { throw new Error("Connect was not reachable"); } };
	const walk = createKeyWalk({ config: testConfig({ stateDir, keyPattern: "^SAMPLE_KEY_[A-Z0-9_]+$" }), vault, env, lockOpts });
	const got = await walk.creditKeys();
	assert.deepEqual(got.keys, []);
	assert.match(got.reason, /not reachable/);
	// a second call reads no stored copy of the names either
	const again = await walk.creditKeys();
	assert.deepEqual(again.keys, []);
});

test("the tick writes proof-keys.json on the machine with an .outcome-factory folder, and nowhere else", async () => {
	const connect = await startConnect({ token: "tok-made-up", vaults });
	try {
		const home = tmpDir("home");
		const state = path.join(home, "state");
		fs.mkdirSync(state, { recursive: true });
		const secrets = makeSecrets("1password", {}, { onePassword: settings(connect.url), ...{} });
		assert.equal(await writeProofKeys({ home, secrets: { names: () => [], get: async () => null } }), null);
		fs.mkdirSync(path.join(home, ".outcome-factory"));
		const cfg = path.join(home, "setup");
		fs.mkdirSync(cfg);
		fs.writeFileSync(path.join(cfg, "config.json"), JSON.stringify({ secrets: { adapter: "1password", onePassword: settings(connect.url) } }));
		const env = { POOLSHARK_STATE_DIR: state, POOLSHARK_SETUP: cfg, OP_CONNECT_TOKEN: "tok-made-up", PATH: process.env.PATH };
		const proc = { argv: ["node", "poolshark", "tick", "--json"], env, out: "", err: "", exitCode: undefined, stdin: { isTTY: true }, once() {}, removeListener() {} };
		proc.stdout = { write: (t, cb) => ((proc.out += t), cb?.()) };
		proc.stderr = { write: (t) => (proc.err += t) };
		await run(proc, { env, home, updateExec: async () => ({ code: 0, stdout: "[]", stderr: "" }) });
		const j = JSON.parse(fs.readFileSync(path.join(home, ".outcome-factory", "poolshark", "proof-keys.json"), "utf8"));
		assert.equal(j.value, 20);
		assert.equal(j.items.length, 20);
		assert.equal(j.waiting, null);
	} finally {
		await connect.close();
	}
});
