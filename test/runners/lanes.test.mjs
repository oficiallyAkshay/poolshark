import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { creditDeadlineMs, messageParams, messageVerdict, runCredit } from "../../src/runners/credit.mjs";
import { readRefusals } from "../../src/engine/marks.mjs";
import { DEFAULT_DISALLOWED_TOOLS } from "../../src/engine/settings.mjs";
import { codexEnv } from "../../src/runners/codex.mjs";
import { childEnv, classifyRun, parseClaudeJson, PROBE_RULE, jobInput, pluginsOff, poolArgs, runModel, runPool, sessionLost } from "../../src/runners/pool.mjs";
import { KEY_A, KEY_B, apiError, fakeFetch, preSocket, sseBody, testConfig, tmpDir } from "../engine/fixtures/helpers.mjs";

const textEvents = (text, stop = "end_turn") => [
	{ type: "message_start", message: { id: "m", model: "model-main", usage: { input_tokens: 4 } } },
	{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
	{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
	{ type: "message_delta", delta: { stop_reason: stop }, usage: { output_tokens: 2 } },
	{ type: "message_stop" },
];
const streamRes = (events, opts) => new Response(sseBody(events, opts), { status: 200, headers: { "content-type": "text/event-stream" } });
const keysAB = [
	{ id: KEY_A, value: "value-a", handed: false },
	{ id: KEY_B, value: "value-b", handed: false },
];

function credit(fetch, over = {}) {
	const marks = [];
	const events = [];
	const config = over.config ?? testConfig({ creditIdleMs: 50 });
	const run = runCredit({
		config,
		keys: over.keys ?? keysAB,
		keyWalk: over.keyWalk ?? { vaultValue: async () => null },
		job: { model: "model-main", prompt: "hi", maxTokens: over.maxTokens ?? 100, system: over.system },
		fetch,
		marker: (t) => marks.push(t),
		event: async (e) => events.push(e),
		sleep: async () => {},
		...(over.deadlineSignal ? { deadlineSignal: over.deadlineSignal } : {}),
		signal: over.signal,
	});
	return { run, marks, events };
}

test("a credit job streams its reply with caching on and the system text marked", async () => {
	const fetch = fakeFetch(() => streamRes(textEvents("hello")));
	const { run, marks, events } = credit(fetch, { system: "be brief" });
	const v = await run;
	assert.deepEqual({ outcome: v.outcome, text: v.text, key: v.key, stop: v.stopReason }, { outcome: "ok", text: "hello", key: KEY_A, stop: "end_turn" });
	assert.equal(fetch.calls[0].body.stream, true);
	assert.deepEqual(fetch.calls[0].body.cache_control, { type: "ephemeral" });
	assert.equal(fetch.calls[0].body.system[0].text, "be brief");
	assert.deepEqual(marks, ["[lanes] sending\n"]);
	assert.deepEqual(
		events.map((e) => [e.lane, e.outcome, e.key]),
		[["credit", "ok", KEY_A]],
	);
	assert.deepEqual(messageParams({ model: "m", maxTokens: 1, prompt: "p", ttl: "1h" }).cache_control, { type: "ephemeral", ttl: "1h" });
});

test("a 64000 max-tokens credit job that streams past 10 minutes completes", async () => {
	const config = testConfig();
	assert.ok(creditDeadlineMs(config, 64_000) > 30 * 60 * 1000, "the deadline grows with --max-tokens");
	assert.equal(creditDeadlineMs(config, 100), 10 * 60 * 1000 + 2000);
	let asked = null;
	const fetch = fakeFetch(() => streamRes(textEvents("long answer")));
	const { run } = credit(fetch, { config, maxTokens: 64_000, deadlineSignal: (ms) => ((asked = ms), new AbortController().signal) });
	assert.equal((await run).outcome, "ok");
	assert.equal(asked, creditDeadlineMs(config, 64_000));
});

test("an idle stream after the send is an unknown outcome, never another key", async () => {
	const fetch = fakeFetch(() => streamRes(textEvents("x"), { hangAfter: 1 }));
	const { run, events } = credit(fetch);
	const v = await run;
	assert.equal(v.outcome, "unknown");
	assert.match(v.detail, /IdleError.*may be billed/);
	assert.equal(fetch.calls.length, 1);
	assert.equal(events.at(-1).outcome, "unknown");
});

test("a credit timeout starts no other key", async () => {
	const fetch = fakeFetch(() => {
		throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
	});
	const v = await credit(fetch).run;
	assert.equal(v.outcome, "unknown");
	assert.equal(fetch.calls.length, 1);
});

test("spent and refused keys move on; all spent is unavailable, not billed", async () => {
	const fetch = fakeFetch((_u, init) => (init.headers["x-api-key"] === "value-a" ? apiError(402, "billing_error", "credit balance is too low") : apiError(403, "permission_error", "no")));
	const { run, marks, events } = credit(fetch);
	const v = await run;
	assert.deepEqual(v, { outcome: "unavailable", detail: "credit: a key was refused" });
	assert.equal(fetch.calls.length, 2);
	assert.match(marks.at(-1), /refused, not billed/);
	assert.deepEqual(
		events.map((e) => e.outcome),
		["spent", "rejected"],
	);
	assert.deepEqual(await credit(fakeFetch(() => null), { keys: [] }).run, { outcome: "unavailable", detail: "credit: no usable key" });
});

test("a stale handed key is retried once with the vault's value", async () => {
	const fetch = fakeFetch((_u, init) => (init.headers["x-api-key"] === "fresh" ? streamRes(textEvents("ok")) : apiError(401, "authentication_error", "bad")));
	const v = await credit(fetch, { keys: [{ id: KEY_A, value: "stale", handed: true }], keyWalk: { vaultValue: async () => "fresh" } }).run;
	assert.equal(v.outcome, "ok");
	assert.deepEqual(fetch.calls.map((c) => c.key), ["stale", "fresh"]);
});

test("a failure before the send, a missing model and a plain 400 are not billed", async () => {
	const down = await credit(
		fakeFetch(() => {
			throw preSocket("ENOTFOUND");
		}),
	).run;
	assert.equal(down.outcome, "unavailable");
	const missing = await credit(fakeFetch(() => apiError(404, "not_found_error", "model: x"))).run;
	assert.equal(missing.outcome, "unavailable");
	const long = [{ id: KEY_A, value: "value-of-key-a", handed: false }];
	const plain = await credit(fakeFetch(() => apiError(400, "invalid_request_error", "messages: bad value-of-key-a")), { keys: long }).run;
	assert.equal(plain.outcome, "error");
	assert.equal(plain.detail.includes("value-of-key-a"), false, "a key value is scrubbed from the detail");
	const busy = credit(fakeFetch(() => apiError(529, "overloaded_error", "busy")));
	assert.equal((await busy.run).outcome, "unavailable");
	assert.equal(busy.events.at(-1).outcome, "transient");
});

test("a reply cut at max_tokens with no text is settled", () => {
	assert.equal(messageVerdict({ content: [], stop_reason: "max_tokens" }, KEY_A).settled, true);
	assert.equal(messageVerdict({ content: [{ type: "text", text: "part" }], stop_reason: "max_tokens" }, KEY_A).outcome, "ok");
	assert.deepEqual(messageVerdict(null, KEY_A), { outcome: "ok", text: "", usage: {}, stopReason: null, key: KEY_A });
});

test("a max_tokens stream with no text is recorded as settled", async () => {
	const { run, events } = credit(fakeFetch(() => streamRes([{ type: "message_delta", delta: { stop_reason: "max_tokens" } }])));
	assert.equal((await run).settled, true);
	assert.equal(events.at(-1).outcome, "settled");
});

// ─── pool ───────────────────────────────────────────────────────────────────

const poolConfig = (over = {}) => testConfig({ claudePath: "/opt/tools/bin/claude", cswapPath: "/opt/tools/bin/cswap", handedKeyNames: ["OWN_PAID_KEY"], remote: null, disallowedTools: ["mcp__panel", "mcp__ccd_session_mgmt", "mcp__ccd_pr"], pluginsOff: ["panel"], ...over });
const okRun = (result = "done", model = "model-main") =>
	JSON.stringify([
		{ type: "system", subtype: "init", model, claude_code_version: "2.1.5" },
		{ type: "result", result, is_error: false, usage: { input_tokens: 9 }, total_cost_usd: 0.02, modelUsage: { [model]: {} } },
	]);

test("pool children have every key name stripped", () => {
	const config = poolConfig({ remote: { url: "http://h:1", tokenField: "TEST_SERVICE_TOKEN" }, role: "dev" });
	const env = childEnv(config, { PATH: "/bin", TEST_CREDIT_KEY_A: "a", TEST_BROWSER_KEY: "b", OWN_PAID_KEY: "o", TEST_SERVICE_TOKEN: "t", ANTHROPIC_API_KEY: "k", CLAUDE_CONFIG_DIR: "/p", CLAUDE_CODE_OAUTH_TOKEN: "x", KEEP: "1" }, { EXTRA: "2" });
	assert.deepEqual(env, { PATH: "/bin", KEEP: "1", CLAUDE_CODE_PROMPT_CACHE_TTL: "5m", EXTRA: "2" });
});

const DEFAULT_LIST = "mcp__panel,mcp__ccd_session_mgmt,mcp__ccd_pr";

test("pool children never hold the vault token names", () => {
	const config = testConfig(tmpDir("vault"));
	const env = childEnv(config, { PATH: "/bin", OP_SERVICE_ACCOUNT_TOKEN: "s", OP_CONNECT_TOKEN: "c", GH_TOKEN: "g", GITHUB_TOKEN: "h" });
	assert.equal(env.OP_SERVICE_ACCOUNT_TOKEN, undefined);
	assert.equal(env.OP_CONNECT_TOKEN, undefined);
	assert.equal(env.GH_TOKEN, "g");
	assert.equal(env.GITHUB_TOKEN, "h");
});

test("pool and Codex children never hold a custom vault token name", () => {
	const config = testConfig({ secrets: { adapter: "1password", onePassword: { mode: "service-account", tokenEnv: "MY_OP_TOKEN", refs: {} } } });
	const base = { PATH: "/bin", MY_OP_TOKEN: "m", OP_SERVICE_ACCOUNT_TOKEN: "s", OP_CONNECT_TOKEN: "c", GH_TOKEN: "g" };
	for (const env of [childEnv(config, base), codexEnv(config, base, "/h")]) {
		for (const name of ["MY_OP_TOKEN", "OP_SERVICE_ACCOUNT_TOKEN", "OP_CONNECT_TOKEN"]) assert.equal(env[name], undefined, name);
		assert.equal(env.GH_TOKEN, "g");
	}
});

test("the default blocked tool list is pinned (the session manager and the pull-request server) and names no private tool; no plugin is off by default", () => {
	assert.deepEqual([...DEFAULT_DISALLOWED_TOOLS], ["mcp__ccd_session_mgmt", "mcp__ccd_pr"]);
	const plain = testConfig();
	assert.deepEqual([...plain.disallowedTools], [...DEFAULT_DISALLOWED_TOOLS]);
	assert.deepEqual([...plain.pluginsOff], []);
	assert.deepEqual(poolArgs(plain, { kind: "mechanical" }), ["-p", "--output-format", "json", "--verbose", "--disallowedTools", "mcp__ccd_session_mgmt,mcp__ccd_pr"]);
	assert.throws(() => testConfig({ disallowedTools: "Bash" }), /disallowedTools/);
	assert.throws(() => testConfig({ pluginsOff: [1] }), /pluginsOff/);
});

test("allowed tools and extra folders reach the claude arguments; every job also blocks the default list", () => {
	const deny = path.join(tmpDir("deny"), "d.json");
	fs.writeFileSync(deny, JSON.stringify({ permissions: { deny: ["Write"] } }));
	const args = poolArgs(poolConfig(), { kind: "judgment", model: "m", permissionMode: "dontAsk", allowedTools: "Read,Edit", addDir: "/a,/b", disallowedTools: "Bash", denySettings: deny });
	assert.deepEqual(args, ["-p", "--output-format", "json", "--verbose", "--model", "m", "--permission-mode", "dontAsk", "--allowedTools", "Read,Edit", "--add-dir", "/a", "--add-dir", "/b", "--disallowedTools", `${DEFAULT_LIST},Bash`, "--settings", '{"permissions":{"deny":["Write"]}}']);
	assert.deepEqual(poolArgs(poolConfig(), { kind: "review" }).slice(4), ["--allowedTools", "Read,Grep,Glob", "--disallowedTools", DEFAULT_LIST]);
	assert.deepEqual(poolArgs(poolConfig(), { kind: "mechanical" }), ["-p", "--output-format", "json", "--verbose", "--disallowedTools", DEFAULT_LIST]);
});

test("pool-plugins-off: the helper lane's arguments turn off each installed plugin named on the list, under any marketplace name, and keep every other plugin", () => {
	const home = tmpDir("plugins-home");
	const write = (file, value) => (fs.mkdirSync(path.dirname(file), { recursive: true }), fs.writeFileSync(file, JSON.stringify(value)));
	write(path.join(home, ".claude", "plugins", "installed_plugins.json"), { version: 2, plugins: { "panel@one-market": [{ scope: "user" }], "voice@market": [{ scope: "user" }] } });
	write(path.join(home, ".claude", "settings.json"), { enabledPlugins: { "guard@market": true, "panel-extra@x": true, "panel@another-market": true } });
	const deny = path.join(home, "deny.json");
	const channel = path.join(home, "channel.json");
	write(deny, { permissions: { deny: ["Bash"] } });
	write(channel, { hooks: { PostToolUse: [{ hooks: [{ type: "command", command: "inbox" }] }] }, permissions: { deny: ["Write"] } });
	const config = poolConfig({ settingsChannelEnv: "TEST_CHANNEL" });
	const args = poolArgs(config, { kind: "mechanical", denySettings: deny }, { HOME: home, TEST_CHANNEL: channel });
	assert.equal(args.filter((a) => a === "--settings").length, 1, "the program keeps only the last --settings value, so there is one");
	assert.deepEqual(JSON.parse(args[args.indexOf("--settings") + 1]), {
		permissions: { deny: ["Bash", "Write"] },
		enabledPlugins: { "panel@another-market": false, "panel@one-market": false },
		hooks: { PostToolUse: [{ hooks: [{ type: "command", command: "inbox" }] }] },
	});
	assert.deepEqual(pluginsOff(path.join(home, "none"), ["panel"]), null, "a home with no plugin files turns nothing off");
	assert.ok(!poolArgs(config, { kind: "mechanical" }, {}).includes("--settings"), "no home and no settings: no settings value");
});

test("pool-settings-unreadable: a pool job whose deny settings file cannot be read does not run", async () => {
	let ran = false;
	const v = await runPool({ config: poolConfig(), job: { kind: "mechanical", prompt: "p", cwd: tmpDir("unreadable"), denySettings: path.join(tmpDir("unreadable"), "none.json") }, step: { account: 2 }, exec: async () => ((ran = true), { code: 0, stdout: okRun(), stderr: "" }), env: {} });
	assert.equal(ran, false);
	assert.deepEqual([v.outcome, v.account], ["error", 2]);
	assert.match(v.detail, /^cannot read the settings file .*none\.json/);
});

test("a pool job on the active login runs claude in a scratch folder with instruction files off", async () => {
	const config = poolConfig();
	let seen;
	const exec = async (cmd, args, opts) => ((seen = { cmd, args, opts }), { code: 0, stdout: okRun("answer"), stderr: "" });
	const v = await runPool({ config, job: { kind: "mechanical", prompt: "p", system: "s", model: "model-main" }, step: { account: 1 }, exec, env: { TEST_CREDIT_KEY_A: "a", PATH: "/bin" } });
	assert.deepEqual({ outcome: v.outcome, text: v.text, cost: v.costUsd, account: v.account }, { outcome: "ok", text: "answer", cost: 0.02, account: 1 });
	assert.equal(seen.cmd, "/opt/tools/bin/claude");
	assert.equal(seen.opts.cwd, path.join(config.stateDir, "scratch"));
	assert.ok(fs.existsSync(seen.opts.cwd));
	assert.equal(seen.opts.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS, "1");
	assert.equal(seen.opts.env.TEST_CREDIT_KEY_A, undefined);
	assert.equal(seen.opts.input, `s\n\n${PROBE_RULE}\n\np`);
	assert.equal(seen.opts.timeoutMs, 15 * 60 * 1000);
});

test("a credit key's refusal text is recorded, and cleared when the key answers again", async () => {
	const config = testConfig({ creditIdleMs: 50 });
	const limit = "You have reached your specified API usage limits.";
	const refuse = fakeFetch(() => new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: limit } }), { status: 400 }));
	const first = await credit(refuse, { config, keys: [keysAB[0]] }).run;
	assert.equal(first.outcome, "unavailable");
	assert.match(readRefusals(config.stateDir)[KEY_A], /specified API usage limits/);
	const ok = await credit(fakeFetch(() => streamRes(textEvents("hi"))), { config, keys: [keysAB[0]] }).run;
	assert.equal(ok.outcome, "ok");
	assert.deepEqual(readRefusals(config.stateDir), {});
});

test("a full active login runs the job on another account with room, with --share-history", async () => {
	const config = poolConfig();
	let seen;
	const exec = async (cmd, args, opts) => ((seen = { cmd, args, opts }), { code: 0, stdout: okRun(), stderr: "" });
	const cwd = tmpDir("pool");
	await runPool({ config, job: { kind: "judgment", prompt: "p", cwd, timeoutMs: 1000 }, step: { account: 3, switch: true }, exec, env: { PATH: "/usr/bin:/opt/tools/bin" } });
	assert.equal(seen.cmd, "/opt/tools/bin/cswap");
	assert.deepEqual(seen.args.slice(0, 6), ["run", "--require-session", "--share-history", "3", "--", "-p"]);
	assert.equal(seen.opts.env.PATH, "/opt/tools/bin:/usr/bin");
	assert.equal(seen.opts.cwd, cwd);
	assert.equal(seen.opts.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS, undefined);
	const noTool = await runPool({ config: poolConfig({ cswapPath: undefined }), job: { kind: "judgment", prompt: "p", cwd }, step: { account: 3, switch: true }, exec, env: {} });
	assert.match(noTool.detail, /needs cswapPath/);
	const bare = await runPool({ config: poolConfig({ claudePath: undefined }), job: { kind: "judgment", prompt: "p", cwd }, step: { account: 3, switch: true }, exec, env: {} });
	assert.equal(bare.outcome, "ok");
	assert.equal(seen.opts.env.PATH, undefined, "a bare claude name leaves PATH as it was");
});

test("a pool verdict carries the last stop reason, the first file a tool was given, and the blocked-stop report with its warning", () => {
	const run = (events, over = {}) => classifyRun({ code: 0, stderr: "", stdout: JSON.stringify([{ type: "system", subtype: "init", model: "model-main" }, ...events, { type: "result", result: "last", is_error: false, modelUsage: { "model-main": {} } }]), ...over });
	const turn = (id, blocks, stop) => ({ type: "assistant", message: { id, content: blocks, stop_reason: stop } });
	const refused = run([turn("a", [{ type: "text", text: "no" }], "refusal")]);
	assert.equal(refused.stopReason, "refusal");
	const answer = (id, over = {}) => ({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "answer", ...over }] } });
	const calls = turn("a", [{ type: "tool_use", id: "t0", name: "Read", input: { file_path: "/r" } }, { type: "tool_use", id: "t1", name: "Write", input: { file_path: "/tmp/x/report.md" } }, { type: "tool_use", id: "t2", name: "NotebookEdit", input: { notebook_path: "/n.ipynb" } }], "tool_use");
	const wrote = run([calls, answer("t0"), answer("t2"), answer("t1")]);
	assert.equal(wrote.wrotePath, "/tmp/x/report.md", "a read-only tool's path does not count; the first other call that worked wins");
	// A call is only what the run asked for: a file is named only when its result is no error and no record says it was denied.
	assert.equal(run([calls, answer("t0")]).wrotePath, undefined, "a write with no result");
	assert.equal(run([calls, answer("t1", { is_error: true })]).wrotePath, undefined, "a write that failed or was denied");
	assert.equal(run([calls, answer("t1", { is_error: true }), answer("t2")]).wrotePath, "/n.ipynb", "the next write that worked is named");
	assert.equal(run([calls, { ...answer("t1"), parent_tool_use_id: "sub" }]).wrotePath, undefined, "a sub-agent's result does not answer the run's call");
	assert.equal(run([calls, { type: "system", subtype: "permission_denied", tool_name: "Write", tool_use_id: "t1" }, answer("t1")]).wrotePath, undefined, "a denial in its own event");
	const denials = [{ type: "system", subtype: "init", model: "m" }, calls, answer("t1"), { type: "result", result: "", is_error: false, modelUsage: { m: {} }, permission_denials: [{ tool_name: "Write", tool_use_id: "t1", tool_input: {} }] }];
	assert.equal(classifyRun({ code: 0, stderr: "", stdout: JSON.stringify(denials) }).wrotePath, undefined, "a denial on the result message");
	const subagent = run([{ type: "assistant", parent_tool_use_id: "t1", message: { id: "s", content: [{ type: "tool_use", name: "Write", input: { file_path: "/sub" } }], stop_reason: "refusal" } }]);
	assert.deepEqual([subagent.stopReason, subagent.wrotePath], [undefined, undefined], "a sub-agent's records are not the run's");
	const fixture = JSON.parse(fs.readFileSync(new URL("../engine/fixtures/stop-hook-blocked.json", import.meta.url), "utf8"));
	const blocked = classifyRun({ code: 0, stderr: "", stdout: JSON.stringify(fixture) });
	assert.equal(blocked.text, "REPORT: all three checks pass; no file needs a change.");
	assert.match(blocked.warning, /a Stop hook blocked the stop and the run took another turn after the report; the report is returned/);
	// The documented stream: each assistant message holds one block with a null stop reason, and the result message holds the turn's stop reason.
	const [init, first, ...rest] = fixture;
	const part = (id, block) => ({ type: "assistant", message: { id, content: [block], stop_reason: null } });
	const nullStops = (events, stop = "end_turn") => events.map((e) => (e.type === "assistant" ? { ...e, message: { ...e.message, stop_reason: null } } : e.type === "result" ? { ...e, stop_reason: stop } : e));
	const read = (events) => classifyRun({ code: 0, stderr: "", stdout: JSON.stringify(events) });
	for (const [label, v] of [
		["null stop reasons", read(nullStops(fixture))],
		["one block per message", read(nullStops([init, part("msg_1", { type: "thinking", thinking: "t" }), part("msg_1", first.message.content[0]), ...rest]))],
		["a refusal on the extra turn's result", read(nullStops(fixture, "refusal"))],
	]) {
		assert.equal(v.text, "REPORT: all three checks pass; no file needs a change.", label);
		assert.equal(v.stopReason, "end_turn", label);
		assert.ok(v.warning, label);
	}
	const toolTurn = read(nullStops([init, first, part("msg_1", { type: "tool_use", name: "Read", input: {} }), ...rest]));
	assert.equal(toolTurn.text, "Noted.", "a message that calls a tool is not a final reply");
	const refusedAfter = fixture.map((e) => (e.message?.id === "msg_2" ? { ...e, message: { ...e.message, stop_reason: "refusal" } } : e));
	assert.equal(classifyRun({ code: 0, stderr: "", stdout: JSON.stringify(refusedAfter) }).stopReason, "end_turn", "a refusal in the extra turn does not undo the report");
	const plain = classifyRun({ code: 0, stderr: "", stdout: JSON.stringify(fixture.filter((e) => e.type !== "system" || e.subtype === "init").filter((e) => e.type !== "user")) });
	assert.equal(plain.text, "Noted.", "without a blocked-stop record the result event stays the answer");
	assert.equal(plain.warning, undefined);
	const sigterm = classifyRun({ code: 143, stdout: "", stderr: "" }, undefined, () => Date.parse("2026-11-16T10:00:00Z"));
	assert.equal(sigterm.detail, "claude exit 143 (a SIGTERM, likely from outside this command) at 2026-11-16T10:00:00.000Z");
	assert.match(classifyRun({ code: 137, stdout: "", stderr: "" }).detail, /^claude exit 137 \(a SIGKILL, likely from outside this command\) at \d{4}-/);
});

test("pool runs are sorted into ok, usage limit and error", () => {
	assert.equal(classifyRun({ code: 0, stdout: okRun("x", "model-other") }, "model-main").outcome, "error", "a run on another model is a failure");
	assert.equal(classifyRun({ code: 1, stdout: "", stderr: "", timedOut: true }).detail, "timed out");
	assert.equal(classifyRun({ code: 1, stdout: "", stderr: "", aborted: true }).detail, "stopped");
	assert.equal(classifyRun({ code: 1, stdout: JSON.stringify({ type: "result", is_error: true, result: "Claude usage limit reached" }), stderr: "" }).outcome, "usage_limit");
	assert.equal(classifyRun({ code: 1, stdout: "plain failure", stderr: "" }).detail, "plain failure");
	assert.equal(classifyRun({ code: 2, stdout: "", stderr: "" }).detail, "exit 2");
	assert.equal(classifyRun({ code: 0, stdout: JSON.stringify({ type: "result", is_error: false }) }).outcome, "error", "no init event: no model reported");
	assert.equal(classifyRun({ code: 0, stdout: okRun() }).text, "done");
	assert.equal(parseClaudeJson("[1]"), null);
	assert.equal(parseClaudeJson("bad"), null);
	assert.equal(parseClaudeJson("3"), null);
	assert.deepEqual(runModel("bad", undefined), { main: null, ok: false, cliVersion: null });
	assert.equal(runModel(okRun("x", "model-main[1m]"), "model-main").ok, true);
	const noText = classifyRun({ code: 0, stdout: JSON.stringify([{ type: "system", subtype: "init", model: "m" }, { type: "result", is_error: false, modelUsage: { m: {} } }]) });
	assert.deepEqual({ text: noText.text, usage: noText.usage, cost: noText.costUsd }, { text: "", usage: {}, cost: null });
});

test("limit-wording-session-limit-detected", () => {
	const words = "You've hit your session limit · resets 3pm (America/New_York)";
	const init = { type: "system", subtype: "init", model: "model-main" };
	// The limit reply as an error result, as a result with no error flag (with and without the model's use), and on stderr alone.
	for (const r of [
		{ code: 1, stdout: JSON.stringify([init, { type: "result", is_error: true, result: words }]), stderr: "" },
		{ code: 0, stdout: JSON.stringify([init, { type: "result", is_error: false, result: words }]), stderr: "" },
		{ code: 0, stdout: JSON.stringify([init, { type: "result", is_error: false, result: words, modelUsage: { "model-main": {} } }]), stderr: "" },
		{ code: 0, stdout: JSON.stringify({ type: "result", is_error: false, result: words.replace("'", "’") }), stderr: "" },
		{ code: 1, stdout: "", stderr: words },
	])
		assert.equal(classifyRun(r, "model-main").outcome, "usage_limit", r.stdout || r.stderr);
	// An answer that only mentions a session limit is still an answer.
	const answer = "The doc says: when you've hit your session limit, wait for the reset. Then rerun the job and compare the outputs line by line.";
	assert.equal(classifyRun({ code: 0, stdout: JSON.stringify([init, { type: "result", is_error: false, result: answer, modelUsage: { "model-main": {} } }]) }, "model-main").outcome, "ok");
});

test("a pool job with no tool allowance carries the probe rule that names the missing tool; a text-only job does not", () => {
	const input = jobInput({ kind: "judgment", system: "sys", prompt: "read the live log" });
	assert.equal(input, `sys\n\n${PROBE_RULE}\n\nread the live log`);
	assert.match(input, /names the tool you lack \(Bash\)/);
	assert.equal(jobInput({ kind: "mechanical", textOnly: true, prompt: "p" }), "p");
});

test("a text-only job on the pool gets no tools, no tool servers and no slash commands", () => {
	const off = ["--tools", "", "--strict-mcp-config", "--disable-slash-commands"];
	for (const kind of ["mechanical", "judgment"]) assert.deepEqual(poolArgs(poolConfig(), { kind, textOnly: true }).slice(-4), off, kind);
	assert.ok(!poolArgs(poolConfig(), { kind: "judgment", textOnly: true, autoText: true }).includes("--tools"), "a job the runner marked as text itself keeps its tools");
	assert.ok(!poolArgs(poolConfig(), { kind: "judgment" }).includes("--tools"));
});

const SESSION = "11111111-1111-4111-8111-111111111111";

test("a job with --resume goes on in its session: the program gets the id and the prompt alone, and the verdict gives the session", async () => {
	let seen;
	const said = JSON.stringify([
		{ type: "system", subtype: "init", model: "model-main", session_id: SESSION },
		{ type: "result", result: "done", is_error: false, session_id: SESSION, modelUsage: { "model-main": {} } },
	]);
	const exec = async (cmd, args, opts) => ((seen = { args, opts }), { code: 0, stdout: said, stderr: "" });
	const v = await runPool({ config: poolConfig(), job: { kind: "judgment", prompt: "fix the two faults", cwd: tmpDir("resume"), resume: SESSION }, step: { account: 3, switch: true }, exec, env: {} });
	assert.equal(seen.args[seen.args.indexOf("--resume") + 1], SESSION);
	assert.ok(seen.args.indexOf("--resume") > seen.args.indexOf("--"), "the program's own flag, not the account-switch tool's");
	assert.equal(seen.opts.input, "fix the two faults");
	assert.deepEqual([v.outcome, v.sessionId, v.sessionLost], ["ok", SESSION, undefined]);
});

test("a session that cannot go on is told apart from a limit, a lost login, an outage and a stop", async () => {
	const go = async (r, resume = SESSION) => runPool({ config: poolConfig(), job: { kind: "judgment", prompt: "p", cwd: tmpDir("gone"), resume }, step: { account: 1 }, exec: async () => ({ code: 1, stdout: "", stderr: "", ...r }), env: {} });
	const result = (over) => JSON.stringify([{ type: "system", subtype: "init", model: "m", session_id: SESSION }, { type: "result", is_error: true, num_turns: 0, ...over }]);
	const gone = { stderr: `No conversation found with session ID: ${SESSION}` };
	assert.equal((await go(gone)).sessionLost, true);
	assert.equal((await go(gone, null)).sessionLost, undefined, "a job that named no session never says it");
	assert.equal((await go({ stdout: result({ result: "Prompt is too long", api_error_status: 400, num_turns: 4 }) })).sessionLost, true);
	assert.equal((await go({ stdout: result({ result: "it broke at the start" }) })).sessionLost, true);
	for (const r of [
		{ ...gone, timedOut: true },
		{ ...gone, aborted: true },
		{ ...gone, code: 143 },
		{ stdout: result({ result: "You've hit your session limit" }) },
		{ stdout: result({ result: "overloaded", api_error_status: 529 }) },
		{ stdout: result({ result: "Not logged in" }) },
		{ stdout: result({ result: "it broke later", num_turns: 3 }) },
	]) assert.equal((await go(r)).sessionLost, undefined, JSON.stringify(r));
	assert.equal(sessionLost({ code: 0 }, { outcome: "ok" }), false);
});
