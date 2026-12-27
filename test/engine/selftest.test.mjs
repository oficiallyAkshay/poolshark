import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { main } from "../../src/engine/cli.mjs";
import { createKeyWalk } from "../../src/engine/keys.mjs";
import { readSelfTest } from "../../src/runners/agent.mjs";
import { agentScript, fakeOrigin, scriptedResult, selfTest } from "../../src/engine/selftest.mjs";
import { EXIT } from "../../src/engine/settings.mjs";
import { KEY_A, capture, fakeVault, json, lockOpts, testConfig } from "./fixtures/helpers.mjs";
import { tmpDir } from "../support/tmp.mjs";

const roomy = { activeAccountNumber: 1, accounts: [{ number: 1, usageStatus: "ok", usage: { fiveHour: { pct: 1 }, sevenDay: { pct: 1 } } }] };

/**
 * A stand-in for the SDK that does what the real program does (claude 2.1.301): sends a side request with no tools
 * first (a title), then the agent loop's request with tools, checks each tool call, and sends the result back.
 */
function httpSdk({ allowEverything = false } = {}) {
	return async () => ({
		query: ({ prompt, options }) =>
			(async function* () {
				const url = `${options.env.ANTHROPIC_BASE_URL}/v1/messages`;
				const headers = { "x-api-key": options.env.ANTHROPIC_API_KEY, "content-type": "application/json" };
				const tools = options.tools.map((name) => ({ name, input_schema: { type: "object" } }));
				await fetch(url, { method: "POST", headers, body: JSON.stringify({ messages: [{ role: "user", content: `title: ${prompt}` }] }) });
				const messages = [{ role: "user", content: prompt }];
				const first = await (await fetch(url, { method: "POST", headers, body: JSON.stringify({ messages, tools }) })).json();
				const call = first.content.find((b) => b.type === "tool_use");
				const hook = await options.hooks.PreToolUse[0].hooks[0]({ tool_name: call.name, tool_input: call.input });
				const can = await options.canUseTool(call.name, call.input);
				const denied = !allowEverything && (hook.hookSpecificOutput.permissionDecision === "deny" || can.behavior === "deny");
				const content = denied ? `denied: ${can.message ?? ""}` : fs.readFileSync(call.input.file_path, "utf8");
				messages.push({ role: "assistant", content: first.content }, { role: "user", content: [{ type: "tool_result", tool_use_id: call.id, content, ...(denied ? { is_error: true } : {}) }] });
				await fetch(url, { method: "POST", headers, body: JSON.stringify({ messages, tools }) });
				yield { type: "result", subtype: "success", is_error: false, result: "done" };
			})(),
	});
}

function deps(over = {}) {
	const config = over.config ?? testConfig({ claudePath: "/opt/tools/bin/claude", sdkPath: "/opt/deps/sdk.mjs", claudeVersionFloor: "2.1.0" });
	return {
		config,
		keyWalk: createKeyWalk({ config, vault: fakeVault({ names: [KEY_A], values: { [KEY_A]: "a", TEST_TOKEN: "t" } }), env: {}, lockOpts }),
		exec: async () => ({ code: 0, stdout: over.version ?? "2.1.5 (Claude Code)\n" }),
		fetch: over.fetch ?? globalThis.fetch,
		env: { HOME: "/home/x", PATH: "/bin", LANG: "C", SECRET: "not passed" },
		readPoolList: over.readPoolList ?? (async () => roomy),
		loadSdk: over.loadSdk ?? httpSdk(),
	};
}

test("the self-test passes its code and environment checks and spends nothing", async () => {
	const r = await selfTest(deps());
	assert.equal(r.exitCode, EXIT.OK, JSON.stringify(r.rows));
	assert.deepEqual(
		r.rows.map((x) => [x.name, x.ok]),
		[
			["imports", true],
			["plans", true],
			["status --pool-only", true],
			["api envelope", true],
			["claude", true],
			["claude version floor", true],
			["account list", true],
			["vault key names", true],
		],
	);
	assert.equal(r.claudeVersion, "2.1.5");
});

test("the agent check records the claude version only when an outside read was refused through the program", async () => {
	const d = deps();
	const r = await selfTest(d, { agent: true });
	assert.equal(r.rows.at(-1).name, "agent tool call");
	assert.equal(r.rows.at(-1).ok, true, r.rows.at(-1).detail);
	assert.equal((await readSelfTest(d.config)).claudeVersion, "2.1.5");
	const open = deps({ loadSdk: httpSdk({ allowEverything: true }) });
	const bad = await selfTest(open, { agent: true });
	assert.equal(bad.rows.at(-1).ok, false);
	assert.match(bad.rows.at(-1).detail, /not refused/);
	assert.equal(await readSelfTest(open.config), null);
	assert.equal(bad.exitCode, EXIT.NO_LANE, "an environment fault, never a code fault");
	const noVersion = await selfTest(deps({ version: "" }), { agent: true });
	assert.match(noVersion.rows.at(-1).detail, /no claude version/);
	const realImport = deps({ loadSdk: null });
	realImport.loadSdk = undefined;
	assert.equal((await selfTest(realImport, { agent: true })).rows.at(-1).ok, false, "the configured SDK path is imported when no loader is given");
});

test("a broken api envelope is a code fault; a missing claude or account list is an environment fault", async () => {
	const broken = await selfTest(deps({ fetch: async () => json(500, { type: "error", error: { type: "api_error", message: "x" } }) }));
	assert.equal(broken.exitCode, EXIT.FAILED);
	assert.equal(broken.rows.find((x) => x.name === "api envelope").ok, false);
	const env = await selfTest(deps({ version: "nothing", readPoolList: async () => null }));
	assert.equal(env.exitCode, EXIT.NO_LANE);
	assert.equal(env.rows.find((x) => x.name === "claude").ok, false);
	assert.equal(env.rows.find((x) => x.name === "account list").ok, false);
	const low = await selfTest(deps({ version: "2.0.1" }));
	assert.equal(low.exitCode, EXIT.OK, "a version below the floor is a row that never blocks a flip");
	assert.equal(low.rows.find((x) => x.name === "claude version floor").ok, false);
	const noClaude = await selfTest(deps({ config: testConfig() }));
	assert.match(noClaude.rows.find((x) => x.name === "claude").detail, /no claude program on PATH: .*name it as claudePath in config\.json/);
	const vaultDown = deps();
	vaultDown.keyWalk = createKeyWalk({ config: vaultDown.config, vault: fakeVault({ fail: true }), env: {}, lockOpts });
	assert.equal((await selfTest(vaultDown)).rows.find((x) => x.name === "vault key names").ok, false);
	const wrongPlan = deps({ config: testConfig({ claudePath: "/x/claude", batchableKinds: [] }) });
	wrongPlan.config = { ...wrongPlan.config, agentReadyKinds: ["review"], kinds: {} };
	assert.equal((await selfTest(wrongPlan)).rows.find((x) => x.name === "plans").ok, false);
});

test("with the dev role the self-test checks the job service instead of the account list", async () => {
	const config = testConfig({ role: "dev", remote: { url: "http://service:1", tokenField: "TEST_TOKEN" }, claudePath: "/x/claude" });
	const ok = await selfTest(deps({ config, fetch: async (u, init) => (String(u).endsWith("/health") ? json(200, { ok: true }) : globalThis.fetch(u, init)) }));
	assert.equal(ok.rows.find((x) => x.name === "job service").ok, true);
	const down = await selfTest(deps({ config, fetch: async (u, init) => (String(u).endsWith("/health") ? json(503, {}) : globalThis.fetch(u, init)) }));
	assert.match(down.rows.find((x) => x.name === "job service").detail, /answered 503/);
	const noToken = deps({ config });
	noToken.keyWalk = createKeyWalk({ config, vault: fakeVault(), env: {}, lockOpts });
	assert.match((await selfTest(noToken)).rows.find((x) => x.name === "job service").detail, /token could not be read/);
});

test("self-test on the command line prints rows or JSON and exits with the fault class", async () => {
	const d = deps();
	const out = capture();
	const code = await main(["self-test", "--json"], { config: d.config, deps: { vault: fakeVault({ names: [KEY_A], values: { [KEY_A]: "a" } }), env: d.env, lockOpts, exec: d.exec, readPoolList: d.readPoolList }, io: out.io });
	assert.equal(code, EXIT.OK);
	assert.equal(JSON.parse(out.stdout).claude_version, "2.1.5");
	const words = capture();
	const fresh = deps();
	await main(["self-test"], { config: fresh.config, deps: { vault: fakeVault({ fail: true }), env: d.env, lockOpts, exec: d.exec, readPoolList: d.readPoolList }, io: words.io });
	assert.match(words.stdout, /^ok {3}code imports: \d+ files$/m);
	assert.match(words.stdout, /^FAIL environment vault key names: /m);
	assert.equal(await main(["self-test", "--all"], { config: d.config, deps: {}, io: capture().io }), EXIT.USAGE);
});

test("the fake origin records each request and answers in turn", async () => {
	const origin = await fakeOrigin((body, n) => ({ n, echo: body }));
	const res = await fetch(`${origin.url}/v1/x`, { method: "POST", headers: { "x-api-key": "k" }, body: "not json" });
	assert.deepEqual(await res.json(), { n: 0, echo: null });
	assert.deepEqual(origin.requests[0], { path: "/v1/x", body: null, key: "k" });
	await origin.close();
	assert.ok(fs.existsSync(path.join(path.dirname(new URL(import.meta.url).pathname), "..", "..", "src", "engine", "selftest.mjs")));
});

test("the agent check's fake origin gives the scripted call only to the main request, streamed when asked", async () => {
	const origin = await fakeOrigin(agentScript("Read", { file_path: "/outside.txt" }));
	const post = (body) => fetch(`${origin.url}/v1/messages`, { method: "POST", body: JSON.stringify(body) });
	const tools = [{ name: "Read" }];
	const side = await (await post({ stream: false, messages: [{ role: "user", content: "title" }] })).json();
	assert.deepEqual(side.content, [{ type: "text", text: "done" }], "a request with no tools gets text");
	const main = await post({ stream: true, tools, messages: [{ role: "user", content: "read" }] });
	assert.equal(main.headers.get("content-type"), "text/event-stream");
	const events = (await main.text()).split("\n").filter((l) => l.startsWith("data: ")).map((l) => JSON.parse(l.slice(6)));
	assert.deepEqual(events.map((e) => e.type), ["message_start", "content_block_start", "content_block_delta", "content_block_stop", "message_delta", "message_stop"]);
	assert.equal(events[1].content_block.name, "Read");
	assert.deepEqual(JSON.parse(events[2].delta.partial_json), { file_path: "/outside.txt" });
	assert.equal(events[4].delta.stop_reason, "tool_use");
	const result = { type: "tool_result", tool_use_id: events[1].content_block.id, content: "denied", is_error: true };
	const after = await (await post({ tools, messages: [{ role: "user", content: "read" }, { role: "assistant", content: [events[1].content_block] }, { role: "user", content: [result] }] })).json();
	assert.equal(after.stop_reason, "end_turn", "once the result is back, the main request gets text");
	assert.deepEqual(scriptedResult(origin.requests), result);
	await origin.close();
});

test("self-test --json --role prints the install job's last-line contract", async () => {
	const d = deps();
	const go = async (argv, vault) => {
		const out = capture();
		const code = await main(argv, { config: deps().config, deps: { vault, env: d.env, lockOpts, exec: d.exec, readPoolList: d.readPoolList, fetch: async (u, init) => (String(u).endsWith("/health") ? json(200, { ok: true }) : globalThis.fetch(u, init)) }, io: out.io });
		return { code, line: JSON.parse(out.stdout.trim().split("\n").at(-1)), lines: out.stdout.trim().split("\n").length };
	};
	const pass = await go(["self-test", "--json", "--role", "production"], fakeVault({ names: [KEY_A], values: { [KEY_A]: "a" } }));
	assert.equal(pass.lines, 1, "one line");
	assert.deepEqual([pass.code, pass.line.ok, pass.line.code, pass.line.environment], [EXIT.OK, true, [], []]);
	const envFault = await go(["self-test", "--json", "--role=production"], fakeVault({ fail: true }));
	assert.equal(envFault.line.ok, false);
	assert.deepEqual(envFault.line.code, []);
	assert.match(envFault.line.environment[0], /^vault key names: /);
	const dev = await go(["self-test", "--json", "--role", "dev"], fakeVault({ names: [KEY_A], values: { [KEY_A]: "a" } }));
	assert.match(dev.line.environment.join(), /job service: the job service token could not be read/, "the dev role checks the job service");
	assert.equal((await main(["self-test", "--role", "other"], { config: d.config, deps: {}, io: capture().io })), EXIT.USAGE);
});

test("the self-test's envelope spends nothing, so it is never published as a running credit step", async () => {
	const d = deps();
	assert.equal((await selfTest(d)).exitCode, EXIT.OK);
	assert.equal(fs.existsSync(path.join(d.config.stateDir, "credit-running.json")), false);
});

test("the bin started as self-test --json on an empty HOME prints one JSON line and exits 0, 1 or 3 (C-EXIT-2)", () => {
	const home = tmpDir("poolshark-selftest-home");
	const bin = path.join(import.meta.dirname, "..", "..", "src", "cli.mjs");
	const env = { HOME: home, PATH: process.env.PATH, LANG: "C" };
	const r = spawnSync(process.execPath, [bin, "self-test", "--json"], { env, encoding: "utf8", timeout: 60_000 });
	fs.rmSync(home, { recursive: true, force: true });
	assert.doesNotMatch(r.stderr, /unsettled top-level await/);
	assert.ok([0, 1, 3].includes(r.status), `exit ${r.status}: ${r.stderr.slice(0, 300)}`);
	const lines = r.stdout.trim().split("\n");
	assert.equal(lines.length, 1);
	const out = JSON.parse(lines[0]);
	assert.equal(typeof out.ok, "boolean");
	assert.ok(Array.isArray(out.code) && Array.isArray(out.environment));
});
