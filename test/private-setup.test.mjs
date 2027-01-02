import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runWithKeys as run } from "./support/env-secrets.mjs";
import { HOOK_EVENTS, POINTS, hookRunner, loadPlugin, ownerOnly } from "../src/setup/index.mjs";
import { tmpDir } from "./support/tmp.mjs";

// A made-up private setup (test/fixtures/private-setup) that uses every plug-in point. It is copied to a folder of its
// own and named with --setup or POOLSHARK_SETUP: no file of the package is changed to use it.
const FIXTURE = fileURLToPath(new URL("./fixtures/private-setup/", import.meta.url));
const PLUGINS = { secrets: "vault.mjs", accounts: "logins.mjs", callerGuard: "guard.mjs", hooks: "hooks.mjs" };
const NOW = Date.UTC(2030, 0, 10);
const HOUR = 3_600_000;

/** A copy of the made-up setup with its settings file; `files` replaces or adds module files. Returns the folder and its call record. */
async function madeUpSetup({ settings = {}, files = {}, plugins = PLUGINS } = {}) {
	const dir = fs.realpathSync(tmpDir("poolshark-setup"));
	fs.chmodSync(dir, 0o700);
	for (const f of fs.readdirSync(FIXTURE)) fs.writeFileSync(path.join(dir, f), fs.readFileSync(path.join(FIXTURE, f)), { mode: 0o600 });
	for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), text, { mode: 0o600 });
	const config = {
		stateDir: path.join(dir, "state"),
		defaultModel: "model-made-up",
		secrets: { adapter: "1password" },
		sources: { logins: { type: "claude-accounts", beta: "beta-1", claudeVersion: "2.1.0" } },
		columns: { "pool-first": { tiers: [{ kind: "pool", source: "logins" }, { kind: "credit-keys" }] } },
		plugins,
		...settings,
	};
	fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify(config), { mode: 0o600 });
	const { calls } = await import(pathToFileURL(path.join(dir, "record.mjs")).href);
	return { dir, calls };
}

function fakeProc(argv, env = {}) {
	const p = { argv: ["node", "poolshark", ...argv], env, out: "", err: "", exitCode: undefined };
	p.stdout = { write: (t, cb) => ((p.out += t), cb?.()) };
	p.stderr = { write: (t) => (p.err += t) };
	p.stdin = { isTTY: true };
	p.once = () => {};
	p.removeListener = () => {};
	return p;
}

const go = async (argv, deps = {}) => {
	const p = fakeProc(argv);
	// No test reaches the network: a key is asked only through the stand-in below, which answers as a key with room.
	const code = await run(p, { env: {}, home: tmpDir("poolshark-home"), now: () => NOW, engine: { fetch: roomy }, ...deps });
	return { code, out: p.out, err: p.err };
};
const roomy = async () => new Response(JSON.stringify({ id: "msg_1", type: "message", role: "assistant", model: "model-made-up", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }), { status: 200, headers: { "content-type": "application/json" } });
const spent = async () => new Response(JSON.stringify({ type: "error", error: { type: "billing_error", message: "credit balance is too low" } }), { status: 402, headers: { "content-type": "application/json" } });
const usage = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ seven_day: { utilization: 40, resets_at: new Date(NOW + 60 * HOUR).toISOString() }, cedar_ember: { eligible: true, grants: [{ id: "g1", resets_left: 1, ends_at: new Date(NOW + 240 * HOUR).toISOString(), usable_now: true, clears: ["seven_day"] }] } }) });
const plan = (r) => JSON.parse(r.out);

test("secrets: the setup's adapter lists and hands a credit key that no environment value holds", async () => {
	const { dir, calls } = await madeUpSetup();
	const bare = await go(["run", "--kind", "mechanical", "--dry-run", "--json", "--", "p"], { env: { POOLSHARK_STATE_DIR: path.join(dir, "bare") } });
	assert.deepEqual(plan(bare).steps, [], "with no setup there is no key");
	const r = await go(["--setup", dir, "run", "--kind", "mechanical", "--dry-run", "--json", "--", "p"]);
	assert.equal(r.code, 0, r.err);
	assert.deepEqual(plan(r).steps.map((s) => [s.lane, s.keys]), [["credit", ["ANTHROPIC_API_KEY_MADEUP"]]]);
	const sent = [];
	const live = await go(["--setup", dir, "run", "--kind", "mechanical", "--", "p"], { engine: { fetch: async (url, o) => (sent.push(o.headers["x-api-key"] ?? new Headers(o.headers).get("x-api-key")), spent()) } });
	assert.equal(live.code, 3, live.err);
	assert.deepEqual(sent, ["value-made-up"], "the value the plug-in handed is the key that is sent");
	assert.ok(calls.some(([point, name]) => point === "secrets" && name === "ANTHROPIC_API_KEY_MADEUP"));
});

test("columns: the setup's settings file puts the pool before the credit keys, and the environment names the folder too", async () => {
	const first = await madeUpSetup();
	const usual = await go(["--setup", first.dir, "run", "--kind", "mechanical", "--dry-run", "--json", "--", "p"]);
	assert.match(plan(usual).skipped.join("\n"), /^pool/m);
	assert.equal(plan(usual).steps[0].lane, "credit", "the default column walks the credit first");
	const { dir } = await madeUpSetup({ settings: { kindColumns: { mechanical: "pool-first" }, columns: { "pool-first": { tiers: [{ kind: "pool", source: "logins" }] } } } });
	const r = await go(["run", "--kind", "mechanical", "--dry-run", "--json", "--", "p"], { env: { POOLSHARK_SETUP: dir } });
	assert.equal(r.code, 3, "the setup's column has a pool tier only, so the plug-in key is never planned");
	assert.deepEqual(plan(r).steps, []);
});

test("sources: the setup's accounts plug-in gives the logins, with no accounts program", async () => {
	const { dir, calls } = await madeUpSetup();
	const r = await go(["--setup", dir, "resets", "list", "--json"], { fetch: usage });
	assert.equal(r.code, 0, r.err);
	assert.deepEqual(JSON.parse(r.out).resets.map((row) => row.account), [7]);
	assert.ok(calls.some(([point]) => point === "accounts"));
});

test("guard: the setup's caller guard refuses a caller with exit 10 before any lane", async () => {
	const { dir, calls } = await madeUpSetup();
	const r = await go(["--setup", dir, "run", "--kind", "mechanical", "--caller", "night-shift", "--", "p"], { engine: { fetch: () => assert.fail("no request is sent") } });
	assert.equal(r.code, 10);
	assert.match(r.err, /refused: night-shift may not run here/);
	assert.deepEqual(calls.filter(([point]) => point === "callerGuard"), [["callerGuard", "night-shift"]]);
	assert.deepEqual(calls.filter(([point]) => point === "request"), [], "a refused job is no request");
});

test("hooks: a request, a failed job and a warning each reach the setup's hook, without the prompt", async () => {
	const { dir, calls } = await madeUpSetup({ files: { "logins.mjs": "export const accounts = async () => { throw new Error('the logins store is shut'); };\n" } });
	const r = await go(["--setup", dir, "run", "--kind", "mechanical", "--caller", "day-shift", "--", "a prompt nobody logs"], { engine: { fetch: spent } });
	assert.equal(r.code, 3, r.err);
	const of = (event) => calls.filter(([e]) => e === event).map(([, payload]) => payload);
	assert.deepEqual(of("request").map((e) => [e.caller, e.kind]), [["day-shift", "mechanical"]]);
	assert.deepEqual(of("failedJob").map((e) => [e.caller, e.exitCode, e.lane]), [["day-shift", 3, "none"]]);
	assert.doesNotMatch(JSON.stringify(calls), /a prompt nobody logs/);
	const t = await go(["--setup", dir, "tick", "--json"], { fetch: usage });
	assert.equal(t.code, 0, t.err);
	assert.deepEqual(of("warning").map((e) => e.kind), ["logins-not-read"]);
	assert.match(of("warning")[0].detail, /the logins store is shut/);
	assert.deepEqual(Object.keys(POINTS), Object.keys(PLUGINS), "the made-up setup uses every plug-in point");
	assert.deepEqual(HOOK_EVENTS, ["request", "warning", "failedJob"]);
});

test("a plug-in with a fault is named and stops only what needs it", async () => {
	const broken = "export const secrets = {;\n";
	const { dir } = await madeUpSetup({ files: { "vault.mjs": broken, "guard.mjs": "export const other = 1;\n", "hooks.mjs": "export const hooks = { request: () => { throw new Error('the pager is off'); }, sunrise: () => {} };\n" } });
	const status = await go(["--setup", dir, "keys", "--json"]);
	assert.equal(status.code, 2);
	assert.match(status.err, /^\[poolshark\] plug-in secrets \(vault\.mjs\): did not load: /);
	for (const argv of [["credit"], ["help"], ["resets", "list", "--json"]]) assert.equal((await go(["--setup", dir, ...argv], { fetch: usage })).code, 0, `${argv[0]} needs no secret and runs`);

	const guard = await madeUpSetup({ files: { "guard.mjs": "export const other = 1;\n" } });
	const refused = await go(["--setup", guard.dir, "run", "--kind", "mechanical", "--", "p"], { engine: { fetch: () => assert.fail("no request is sent") } });
	assert.equal(refused.code, 2);
	assert.match(refused.err, /plug-in callerGuard \(guard\.mjs\): has no export named callerGuard/);
	assert.equal((await go(["--setup", guard.dir, "keys", "--json"])).code, 0, "keys runs no job and needs no guard");

	const hooks = await madeUpSetup({ files: { "hooks.mjs": "export const hooks = { sunrise: () => {} };\n" } });
	const ran = await go(["--setup", hooks.dir, "run", "--kind", "mechanical", "--", "p"], { engine: { fetch: spent } });
	assert.equal(ran.code, 3, "a hooks fault stops no job");
	assert.equal(ran.err.match(/plug-in hooks \(hooks\.mjs\): sunrise is not a hook function/g)?.length, 1, "and is named once");

	const thrower = await madeUpSetup({ files: { "hooks.mjs": "export const hooks = { request: () => { throw new Error('the pager is off'); } };\n" } });
	const went = await go(["--setup", thrower.dir, "run", "--kind", "mechanical", "--", "p"], { engine: { fetch: spent } });
	assert.equal(went.code, 3);
	assert.match(went.err, /plug-in hooks \(hooks\.mjs\) request: the pager is off/);
});

test("a hook that never answers is named after the time limit and stops nothing", async () => {
	const said = [];
	const fire = hookRunner({ warning: () => new Promise(() => {}) }, "hooks.mjs", (t) => said.push(t), { limitMs: 20 });
	await fire("warning", {});
	await fire("request", {});
	assert.deepEqual(said, ["plug-in hooks (hooks.mjs) warning: no answer in 20 ms"]);
});

test("a plug-in is never run from a folder or a file that others can write to, or from outside the setup folder", { skip: process.getuid === undefined && "no user ids on this system" }, async () => {
	const { dir } = await madeUpSetup();
	fs.writeFileSync(path.join(dir, "ran.mjs"), `import fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(path.join(dir, "ran.txt"))}, "ran");\nexport const callerGuard = () => null;\n`, { mode: 0o600 });
	const load = () => loadPlugin(dir, "callerGuard", "ran.mjs");
	fs.chmodSync(dir, 0o777);
	await assert.rejects(load, (e) => e.name === "PluginFault" && /not run: .* can be written by others/.test(e.message));
	fs.chmodSync(dir, 0o700);
	fs.chmodSync(path.join(dir, "ran.mjs"), 0o620);
	await assert.rejects(load, /ran\.mjs can be written by others/);
	fs.chmodSync(path.join(dir, "ran.mjs"), 0o600);
	assert.match(ownerOnly(path.join(dir, "ran.mjs"), { uid: process.getuid() + 1 }), /belongs to another user/);
	const whole = await go(["--setup", dir, "run", "--kind", "mechanical", "--", "p"], { engine: { fetch: spent } });
	assert.equal(whole.code, 3, whole.err);
	fs.chmodSync(dir, 0o770);
	const open = await go(["--setup", dir, "run", "--kind", "mechanical", "--", "p"], { engine: { fetch: () => assert.fail("no request is sent") } });
	assert.equal(open.code, 2);
	assert.match(open.err, /plug-in secrets \(vault\.mjs\): not run: /);
	fs.chmodSync(dir, 0o700);
	assert.equal(fs.existsSync(path.join(dir, "ran.txt")), false, "the refused file never ran");

	const outside = path.join(tmpDir("poolshark-out"), "far.mjs");
	fs.writeFileSync(outside, "export const callerGuard = () => null;\n");
	fs.symlinkSync(outside, path.join(dir, "link.mjs"));
	await assert.rejects(loadPlugin(dir, "callerGuard", "link.mjs"), /the file is outside the setup folder/);
	await assert.rejects(loadPlugin(dir, "callerGuard", "missing.mjs"), /the file is not found/);
	assert.equal(typeof (await load()), "function", "the same file loads once nobody else can write it");
});

test("the settings file names plug-ins only by a known point and a file inside a setup folder", async () => {
	const { dir } = await madeUpSetup({ plugins: { teleport: "x.mjs" } });
	assert.match((await go(["--setup", dir, "keys"])).err, /config plugins\.teleport: no such plug-in point; the points are secrets, accounts, callerGuard, hooks/);
	const abs = await madeUpSetup({ plugins: { secrets: "/opt/x.mjs" } });
	assert.match((await go(["--setup", abs.dir, "keys"])).err, /config plugins\.secrets: must be a file name inside the setup folder/);
	const loose = await go(["--config", path.join(dir, "config.json"), "keys"], { env: { POOLSHARK_STATE_DIR: dir } });
	assert.equal(loose.code, 2);
	const plain = await madeUpSetup({ plugins: PLUGINS });
	assert.match((await go(["--config", path.join(plain.dir, "config.json"), "keys"])).err, /config plugins: plug-ins load only from a setup folder/);
	assert.match((await go(["--setup"])).err, /--setup needs a folder/);
});
