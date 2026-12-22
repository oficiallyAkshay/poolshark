import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { guardRoots, refusal, within } from "../../src/engine/guard.mjs";
import { createKeyWalk } from "../../src/engine/keys.mjs";
import { agentState, canUseToolFor, clearNotCovered, compareVersions, preToolUseHook, readNotCovered, runAgent, setNotCovered, systemPromptFor } from "../../src/runners/agent.mjs";
import { ledgerFile, readLedger, reserve, settle, spentToday } from "../../src/engine/ledger.mjs";
import { runJob } from "../../src/engine/router.mjs";
import { EXIT } from "../../src/engine/settings.mjs";
import { KEY_A, KEY_B, apiError, fakeFetch, fakeVault, json, lockOpts, readEventsSync, testConfig, tmpDir } from "../engine/fixtures/helpers.mjs";

const NOW = Date.parse("2026-11-16T10:00:00Z");
const roomy = { activeAccountNumber: 1, accounts: [{ number: 1, usageStatus: "ok", usage: { fiveHour: { pct: 1 }, sevenDay: { pct: 1 } } }] };
const success = (text = "review done", cost = 0.12) => ({ type: "result", subtype: "success", is_error: false, result: text, total_cost_usd: cost, usage: { input_tokens: 10, output_tokens: 5 } });
const toolUse = (name, input = {}) => ({ type: "assistant", message: { content: [{ type: "tool_use", name, input }] } });

/** A stand-in for the SDK: `script(options, call)` returns the messages one query yields (or throws). */
function fakeSdk(script) {
	const calls = [];
	return {
		calls,
		load: async () => ({
			query: ({ prompt, options }) => {
				calls.push({ prompt, options });
				const n = calls.length - 1;
				return (async function* () {
					const messages = await script(options, n);
					// The real SDK starts with an init message naming which key paid; a script may give its own.
					if (messages[0]?.type !== "system") yield { type: "system", subtype: "init", apiKeySource: "ANTHROPIC_API_KEY" };
					for (const m of messages) yield m;
				})();
			},
		}),
	};
}

function setup({ script = () => [success()], kinds, fetch = fakeFetch(() => json(200, {})), daily = 5, home } = {}) {
	const dir = tmpDir("agent");
	const repo = path.join(dir, "repo");
	fs.mkdirSync(repo, { recursive: true });
	const config = testConfig({ claudePath: "/opt/tools/bin/claude", sdkPath: "/opt/deps/sdk.mjs", dailyAgentUsd: daily, laneKeys: { agent: [KEY_A, KEY_B] }, kinds: kinds ?? { review: { tools: [], maxTurns: 8, maxUsd: 1 }, edit: { tools: ["Read", "Edit"], maxTurns: 8, maxUsd: 1 } }, agentReadyKinds: ["review", "edit"] }, dir);
	const sdk = fakeSdk(script);
	const vault = fakeVault({ names: [KEY_A, KEY_B], values: { [KEY_A]: "value-a", [KEY_B]: "value-b" } });
	const execCalls = [];
	const d = {
		config,
		keyWalk: createKeyWalk({ config, vault, env: {}, lockOpts }),
		fetch,
		env: { PATH: "/bin", HOME: home ?? path.join(dir, "home-of-user"), GH_TOKEN: "gh", OTHER: "x" },
		now: () => NOW,
		marker: () => {},
		lockOpts,
		loadSdk: sdk.load,
		agentState: async () => ({ ready: true }),
		readPoolList: async () => roomy,
		exec: async (...a) => (execCalls.push(a), { code: 0, stdout: JSON.stringify([{ type: "system", subtype: "init", model: "m" }, { type: "result", result: "from pool", modelUsage: { m: {} } }]), stderr: "" }),
	};
	return { config, repo, sdk, d, execCalls, dir };
}

test("a listed review kind runs on the agent lane", async () => {
	const s = setup();
	const r = await runJob({ kind: "review", prompt: "review this", cwd: s.repo, model: "model-main" }, s.d);
	assert.equal(r.exitCode, EXIT.OK);
	assert.equal(r.result, "review done");
	assert.equal(r.record.lane, "agent");
	assert.equal(r.record.key_item_id, KEY_A);
	assert.equal(s.execCalls.length, 0);
	assert.equal(readEventsSync(s.config).at(-1).reported_cost_usd, 0.12);
});

test("a refusal on the agent lane settles and names itself, as a success or an error result; no other lane gets the job", async () => {
	for (const over of [{}, { subtype: "error_during_execution", is_error: true }]) {
		const s = setup({ script: () => [{ ...success("I cannot help"), stop_reason: "refusal", ...over }] });
		const r = await runJob({ kind: "review", prompt: "refused review", cwd: s.repo }, s.d);
		assert.equal(r.exitCode, EXIT.SETTLED);
		assert.equal(r.reason, "the model refused (stop reason refusal)");
		assert.equal(s.sdk.calls.length, 1, "no other key");
		assert.equal(s.execCalls.length, 0, "no pool run");
	}
});

test("only the allowed tools are offered and none is approved in advance; extra folders reach the SDK options; the child runs with a scratch home and no auto-update", async () => {
	const s = setup();
	const extra = path.join(s.dir, "export");
	fs.mkdirSync(extra);
	await runJob({ kind: "review", prompt: "p", cwd: s.repo, addDir: extra, allowedTools: "Read,Grep", disallowedTools: "Write", envAllow: ["GH_TOKEN"] }, s.d);
	const o = s.sdk.calls[0].options;
	assert.deepEqual(o.tools, ["Read", "Grep"], "only the kind's tools, narrowed by the job's list, are offered");
	assert.deepEqual(o.allowedTools, [], "no tool is approved in advance, so canUseTool is always consulted");
	assert.deepEqual(o.additionalDirectories, [extra]);
	assert.equal(o.cwd, s.repo);
	assert.ok(o.disallowedTools.includes("Bash") && o.disallowedTools.includes("Write"));
	assert.deepEqual(o.settingSources, []);
	assert.equal(o.pathToClaudeCodeExecutable, "/opt/tools/bin/claude");
	assert.equal(o.maxTurns, 8);
	assert.equal(o.maxBudgetUsd, 1);
	assert.equal(o.env.DISABLE_AUTOUPDATER, "1");
	assert.equal(o.env.ANTHROPIC_API_KEY, "value-a");
	assert.equal(o.env.GH_TOKEN, "gh");
	assert.equal(o.env.OTHER, undefined, "only --env-allow names reach the child");
	assert.ok(o.env.HOME.startsWith(path.join(s.config.stateDir, "agent-runs")), "a scratch HOME inside the job");
	assert.equal(o.env.CLAUDE_CONFIG_DIR, path.join(o.env.HOME, ".claude"));
	assert.equal(fs.existsSync(path.join(s.d.env.HOME, ".claude")), false, "nothing under the user's ~/.claude");
});

test("a review job sees the repository's CLAUDE.md", async () => {
	const s = setup();
	fs.writeFileSync(path.join(s.repo, "CLAUDE.md"), "Repository rule: be exact.");
	await runJob({ kind: "review", prompt: "p", cwd: s.repo, system: "You review plans." }, s.d);
	const sp = s.sdk.calls[0].options.systemPrompt;
	assert.equal(sp.type, "preset");
	assert.equal(sp.preset, "claude_code");
	assert.match(sp.append, /You review plans\.[\s\S]*Repository rule: be exact\./);
	assert.equal(await systemPromptFor({ kind: "edit", cwd: s.repo }), undefined, "only the review kind gets it");
});

test("a review job runs no project hook", async () => {
	const s = setup();
	fs.mkdirSync(path.join(s.repo, ".claude"));
	fs.writeFileSync(path.join(s.repo, ".claude", "settings.json"), JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "touch hooked" }] }] } }));
	await runJob({ kind: "review", prompt: "p", cwd: s.repo }, s.d);
	const o = s.sdk.calls[0].options;
	assert.deepEqual(o.settingSources, [], "no settings file is loaded, so no project hook");
	assert.equal(o.settings, undefined);
	assert.deepEqual(Object.keys(o.hooks), ["PreToolUse"]);
	assert.equal(typeof o.hooks.PreToolUse[0].hooks[0], "function", "the only hook is the in-process path check");
});

test("a review job cannot read outside its folders, nor through a symlink in an export", async () => {
	const s = setup();
	const outside = path.join(s.dir, "secret.txt");
	fs.writeFileSync(outside, "key");
	fs.symlinkSync(outside, path.join(s.repo, "link.txt"));
	fs.writeFileSync(path.join(s.repo, "in.txt"), "fine");
	await runJob({ kind: "review", prompt: "p", cwd: s.repo }, s.d);
	const o = s.sdk.calls[0].options;
	const hook = o.hooks.PreToolUse[0].hooks[0];
	const decision = async (tool, input) => (await hook({ tool_name: tool, tool_input: input })).hookSpecificOutput.permissionDecision;
	assert.equal(await decision("Read", { file_path: path.join(s.repo, "in.txt") }), "allow");
	assert.equal(await decision("Read", { file_path: outside }), "deny");
	assert.equal(await decision("Read", { file_path: path.join(s.repo, "link.txt") }), "deny", "a link inside the folder that points outside is refused");
	assert.equal(await decision("Read", { file_path: path.join(s.repo, "..", "secret.txt") }), "deny");
	assert.equal((await o.canUseTool("Read", { file_path: outside })).behavior, "deny");
	assert.equal((await o.canUseTool("Read", { file_path: path.join(s.repo, "in.txt") })).behavior, "allow");
});

test("an absolute Glob pattern is refused; a .. Grep glob is refused", () => {
	const roots = [fs.realpathSync(tmpDir("g"))];
	const cwd = roots[0];
	assert.match(refusal("Glob", { pattern: "/etc/*" }, { roots, cwd }), /absolute Glob pattern/);
	assert.match(refusal("Glob", { pattern: "~/x" }, { roots, cwd }), /absolute Glob/);
	assert.match(refusal("Glob", { pattern: "../**/*.md" }, { roots, cwd }), /Glob pattern with \.\./);
	assert.match(refusal("Grep", { pattern: "x", glob: "../*.env" }, { roots, cwd }), /Grep pattern with \.\./);
	assert.equal(refusal("Grep", { pattern: "x", glob: "**/*.md" }, { roots, cwd }), null);
	assert.equal(refusal("Glob", { pattern: "**/*.md", path: cwd }, { roots, cwd }), null);
	assert.match(refusal("Grep", { pattern: "x", path: "/etc" }, { roots, cwd }), /outside/);
	assert.match(refusal("Edit", {}, { roots, cwd }), /not one of the read-only tools/);
	assert.match(refusal("Read", { file_path: { toString: () => { throw new Error("bad"); } } }, { roots, cwd }), /path check failed/);
	assert.equal(refusal("Read", { file_path: path.join(cwd, "not-yet", "x.md") }, { roots, cwd }), null, "a missing file inside is allowed");
});

test("an agent-lane job cannot run Bash", async () => {
	const s = setup();
	await runJob({ kind: "review", prompt: "p", cwd: s.repo }, s.d);
	const o = s.sdk.calls[0].options;
	assert.ok(o.disallowedTools.includes("Bash"));
	assert.equal(o.allowedTools.includes("Bash"), false);
	assert.equal((await o.canUseTool("Bash", { command: "env" })).behavior, "deny");
	const hook = o.hooks.PreToolUse[0].hooks[0];
	assert.equal((await hook({ tool_name: "Bash", tool_input: { command: "env" } })).hookSpecificOutput.permissionDecision, "deny");
	const planned = await runJob({ kind: "review", prompt: "p", cwd: s.repo, allowedTools: "Bash" }, s.d);
	assert.equal(planned.record.lane, "pool", "a grant that names Bash never reaches the agent lane");
});

test("the hook and the permission callback deny on an exception or a timeout", async () => {
	const throws = preToolUseHook(() => {
		throw new Error("boom");
	});
	assert.equal((await throws({ tool_name: "Read", tool_input: {} })).hookSpecificOutput.permissionDecision, "deny");
	const slow = preToolUseHook(() => new Promise(() => {}), 10);
	assert.match((await slow({ tool_name: "Read", tool_input: {} })).hookSpecificOutput.permissionDecisionReason, /timed out/);
	const cb = canUseToolFor(["Read"], () => {
		throw new Error("boom");
	});
	assert.equal((await cb("Read", {})).behavior, "deny");
});

test("a home folder or above it is refused as a folder", async () => {
	const s = setup({ home: tmpDir("home") });
	const r = await runJob({ kind: "review", prompt: "p", cwd: s.d.env.HOME }, s.d);
	assert.equal(r.record.attempts[0].outcome, "unavailable");
	assert.match(r.record.attempts[0].detail, /home folder or above it/);
	assert.equal(s.sdk.calls.length, 0);
	assert.throws(() => guardRoots({ cwd: "/", home: s.d.env.HOME }), /home folder or above/);
	assert.throws(() => guardRoots({ cwd: "relative", home: s.d.env.HOME }), /not absolute/);
	assert.equal(within("/a/b", "/a/bc"), false);
	assert.equal(within("/a/b/", "/a/b/c"), true);
});

test("a credit-low failure after a tool ran starts no other key and no pool run", async () => {
	const s = setup({ script: () => [toolUse("Edit", { file_path: "x" }), { type: "result", subtype: "error_during_execution", is_error: true, result: "Credit balance is too low" }] });
	const r = await runJob({ kind: "edit", prompt: "p", cwd: s.repo }, s.d);
	assert.equal(r.exitCode, EXIT.SETTLED);
	assert.equal(s.sdk.calls.length, 1, "no other key");
	assert.equal(s.execCalls.length, 0, "no pool run");
});

test("a refused reply after a tool ran starts no other lane", async () => {
	const s = setup({ script: () => [toolUse("Edit"), { type: "result", subtype: "error_max_turns", is_error: true, result: "" }] });
	const r = await runJob({ kind: "edit", prompt: "p", cwd: s.repo }, s.d);
	assert.equal(r.exitCode, EXIT.SETTLED);
	assert.equal(s.execCalls.length, 0);
});

test("a read-only job that hits a cap moves only to the pool, never to another key", async () => {
	const s = setup({ script: () => [toolUse("Read"), { type: "result", subtype: "error_max_budget_usd", is_error: true, total_cost_usd: 1 }] });
	const r = await runJob({ kind: "review", prompt: "p", cwd: s.repo }, s.d);
	assert.equal(r.exitCode, EXIT.OK);
	assert.equal(r.record.lane, "pool");
	assert.equal(s.sdk.calls.length, 1);
	const thrown = setup({
		script: () => {
			throw new Error("process exited");
		},
	});
	const t = await runJob({ kind: "review", prompt: "p", cwd: thrown.repo }, thrown.d);
	assert.equal(t.record.lane, "pool");
	assert.equal(thrown.sdk.calls.length, 1);
});

test("a spent or refused key before any tool moves to the next key", async () => {
	const s = setup({ script: (o) => (o.env.ANTHROPIC_API_KEY === "value-a" ? [{ type: "result", subtype: "error_during_execution", is_error: true, result: "Invalid API key · authentication_error" }] : [success("second key")]) });
	const r = await runJob({ kind: "review", prompt: "p", cwd: s.repo }, s.d);
	assert.equal(r.result, "second key");
	const spent = setup({ fetch: fakeFetch(() => apiError(402, "billing_error", "credit balance is too low")), script: () => [{ type: "result", subtype: "error_during_execution", is_error: true, result: "Credit balance is too low" }] });
	const all = await runJob({ kind: "review", prompt: "p", cwd: spent.repo }, spent.d);
	assert.equal(all.record.lane, "pool", "every key spent: the pool");
	assert.equal(spent.sdk.calls.length, 2);
	assert.equal(await readNotCovered(spent.config), null, "a key spent for text too is not the not-covered case");
});

test("credit too low while the key still answers text marks the lane not covered, with no key name", async () => {
	const s = setup({ script: () => [{ type: "result", subtype: "error_during_execution", is_error: true, result: "Credit balance is too low" }] });
	const r = await runJob({ kind: "review", prompt: "p", cwd: s.repo }, s.d);
	assert.equal(r.record.lane, "pool");
	const mark = await readNotCovered(s.config);
	assert.equal(mark.at, "2026-11-16T10:00:00.000Z");
	assert.equal(JSON.stringify(mark).includes(KEY_A), false);
	const ev = readEventsSync(s.config).find((e) => e.outcome === "not-covered");
	assert.equal(ev.key, null);
	await clearNotCovered(s.config);
	assert.equal(await readNotCovered(s.config), null);
});

test("the agent lane plans the pool while marked, below the floor, or before the self-test passed this claude", async () => {
	const s = setup();
	const config = testConfig({ claudePath: "/opt/tools/bin/claude", sdkPath: "/x/sdk.mjs", claudeVersionFloor: "2.1.0" }, s.dir);
	const exec = (v) => async () => ({ code: 0, stdout: `${v} (Claude Code)\n` });
	const writeTest = (v) => fs.writeFileSync(path.join(config.stateDir, "self-test.json"), JSON.stringify({ claudeVersion: v }));
	fs.mkdirSync(config.stateDir, { recursive: true });
	assert.match((await agentState({ config, exec: exec("2.0.9") })).reason, /below the floor 2\.1\.0/);
	assert.match((await agentState({ config, exec: exec("2.1.5") })).reason, /has not passed the self-test \(last none\)/);
	writeTest("2.1.4");
	assert.match((await agentState({ config, exec: exec("2.1.5") })).reason, /last 2\.1\.4/);
	writeTest("2.1.5");
	assert.deepEqual(await agentState({ config, exec: exec("2.1.5") }), { ready: true, reason: null });
	assert.match((await agentState({ config, exec: async () => ({ code: 1, stdout: "" }) })).reason, /could not be read/);
	await setNotCovered(config, NOW);
	assert.match((await agentState({ config, exec: exec("2.1.5") })).reason, /did not pay for an agent run/);
	assert.match((await agentState({ config: testConfig(), exec: exec("2.1.5") })).reason, /no claude program on PATH: .*name it as claudePath/);
	assert.equal(compareVersions("2.1.10", "2.1.9"), 1);
	assert.equal(compareVersions("1.0.0", "1.0.0"), 0);
	const real = setup();
	real.d.agentState = undefined;
	const r = await runJob({ kind: "review", prompt: "p", cwd: real.repo }, real.d);
	assert.equal(r.record.lane, "pool", "the default check runs claude --version through exec");
});

test("100 parallel jobs never reserve past the daily cap", async () => {
	const config = testConfig({ dailyAgentUsd: 10 });
	const owner = { pid: process.pid, start: "s1", boot: "b1" };
	const results = await Promise.all(Array.from({ length: 100 }, () => reserve(config, { usd: 1, owner, now: () => NOW, lockOpts: { ...lockOpts, waitMs: 60_000 } })));
	assert.equal(results.filter((r) => r.id).length, 10);
	assert.equal(results.filter((r) => r.refused).length, 90);
	assert.equal(spentToday(await readLedger(config, NOW)), 10);
	assert.match((await reserve(testConfig(), { usd: 1, owner })).refused, /no daily agent cap/);
});

test("a settled job frees the unspent reservation; a timed-out job's reservation stays spent", async () => {
	const config = testConfig({ dailyAgentUsd: 2 });
	const owner = { pid: process.pid, start: "s1", boot: "b1" };
	const a = await reserve(config, { usd: 1, owner, now: () => NOW, lockOpts });
	const b = await reserve(config, { usd: 1, owner, now: () => NOW, lockOpts });
	assert.ok((await reserve(config, { usd: 1, owner, now: () => NOW, lockOpts })).refused);
	assert.equal(await settle({ ...a, reportedUsd: 0.25, lockOpts }), 0.25);
	assert.equal(await settle({ ...b, reportedUsd: null, lockOpts }), 1, "no reported cost: the full reservation");
	assert.equal(spentToday(await readLedger(config, NOW)), 1.25);
	assert.ok((await reserve(config, { usd: 0.75, owner, now: () => NOW, lockOpts })).id, "the freed 0.75 can be reserved again");
	assert.equal(await settle({ id: "missing", file: ledgerFile(config, NOW), reportedUsd: 1, lockOpts }), null);
	fs.writeFileSync(ledgerFile(config, NOW + 86_400_000), "{bad");
	assert.equal(spentToday(await readLedger(config, NOW + 86_400_000)), 0);
});

test("an agent job is charged what it reported, or its full cap when it reported nothing", async () => {
	const s = setup();
	await runJob({ kind: "review", prompt: "p1", cwd: s.repo }, s.d);
	assert.equal(spentToday(await readLedger(s.config, NOW)), 0.12);
	const hung = setup({ script: () => [toolUse("Read"), { type: "result", subtype: "error_during_execution", is_error: true }] });
	await runJob({ kind: "review", prompt: "p2", cwd: hung.repo }, hung.d);
	assert.equal(spentToday(await readLedger(hung.config, NOW)), 1);
	const capped = setup({ daily: 0.5 });
	const r = await runJob({ kind: "review", prompt: "p3", cwd: capped.repo }, capped.d);
	assert.match(r.record.attempts[0].detail, /daily agent cap/);
	assert.equal(capped.sdk.calls.length, 0);
	const noSdk = setup();
	noSdk.d.loadSdk = async () => {
		throw new Error("missing");
	};
	const n = await runJob({ kind: "review", prompt: "p4", cwd: noSdk.repo }, noSdk.d);
	assert.match(n.record.attempts[0].detail, /SDK did not load/);
	assert.equal(spentToday(await readLedger(noSdk.config, NOW)), 0, "nothing sent, nothing charged");
});

test("an agent job with no folder runs in an empty work folder; SIGTERM stops the query", async () => {
	const ac = new AbortController();
	const s = setup({
		script: async (o) => {
			ac.abort();
			assert.equal(o.abortController.signal.aborted, true);
			return [{ type: "result", subtype: "error_during_execution", is_error: true, total_cost_usd: 0.01 }];
		},
	});
	s.d.signal = ac.signal;
	const r = await runJob({ kind: "review", prompt: "p" }, s.d);
	assert.match(s.sdk.calls[0].options.cwd, /agent-runs\/[^/]+\/work$/);
	assert.deepEqual(fs.readdirSync(path.join(s.config.stateDir, "agent-runs")), [], "the run folder is removed at the end");
	assert.equal(r.exitCode, EXIT.SETTLED, "after a send, SIGTERM settles");
});

test("with no usable key the agent lane hands the job to the pool", async () => {
	const s = setup({ script: () => [{ type: "result", subtype: "error_during_execution", is_error: true, result: "authentication_error" }] });
	const r = await runAgent({ step: { keys: [KEY_A] }, job: { kind: "review", prompt: "p", cwd: s.repo }, d: s.d, event: async () => {} });
	assert.equal(r.outcome, "unavailable");
});

test("a success paid by a login instead of the credit key marks the lane and keeps the settle rule", async () => {
	const login = [{ type: "system", subtype: "init", apiKeySource: "none" }, success()];
	const s = setup({ script: () => login });
	const r = await runJob({ kind: "review", prompt: "p", cwd: s.repo }, s.d);
	assert.equal(r.record.lane, "pool", "read-only work goes on to the pool");
	assert.ok(await readNotCovered(s.config));
	const wrote = setup({ script: () => [{ type: "system", subtype: "init", apiKeySource: "user" }, toolUse("Edit"), success()] });
	const w = await runJob({ kind: "edit", prompt: "p", cwd: wrote.repo }, wrote.d);
	assert.equal(w.exitCode, EXIT.SETTLED);
	assert.match(w.reason, /paid by user, not the credit key/);
});

test("a usage limit or an unauthorized key before any tool moves to the next key; the failure text includes the result's errors", async () => {
	for (const failing of [{ errors: ["You have reached your specified API usage limits"] }, { result: "401 unauthorized" }]) {
		const s = setup({ script: (o) => (o.env.ANTHROPIC_API_KEY === "value-a" ? [{ type: "result", subtype: "error_during_execution", is_error: true, ...failing }] : [success("second key")]) });
		const r = await runJob({ kind: "review", prompt: "p", cwd: s.repo }, s.d);
		assert.equal(r.result, "second key");
		assert.equal(await readNotCovered(s.config), null);
	}
});
