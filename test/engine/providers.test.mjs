// A job runs on a Codex login only when it asks (C-PRV-1 to C-PRV-6): the config, the flags, the plan, the run, the limits
// Codex reports, the event line and the job service.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { parseRunArgs } from "../../src/engine/args.mjs";
import { makeProviderEvent } from "../../src/engine/events.mjs";
import { createKeyWalk } from "../../src/engine/keys.mjs";
import { planLanes } from "../../src/engine/planner.mjs";
import { serviceHealth } from "../../src/engine/remote.mjs";
import { gatherPlan, jobModel, requestHash, runJob, runLogFile } from "../../src/engine/router.mjs";
import { columnProvider, EXIT } from "../../src/engine/settings.mjs";
import { collectStatus, renderStatus } from "../../src/engine/status.mjs";
import { classifyCodex, codexArgs, codexEnv } from "../../src/runners/codex.mjs";
import { loginRow, NO_LOGIN, NOT_READ, orderLogins, readCodexLogins } from "../../src/sources/codex-logins.mjs";
import { bodyError, runArgs } from "../../src/service/index.mjs";
import { fakeFetch, fakeVault, json, lockOpts, readEventsSync, testConfig, tmpDir } from "./fixtures/helpers.mjs";

const NOW = Date.parse("2026-11-16T10:00:00Z");
const CODEX = "/bin/codex-test";
const CLAUDE = "/bin/claude-test";
const later = (hours) => Math.floor((NOW + hours * 3_600_000) / 1000);
const full = { accounts: [{ number: 1, usageStatus: "ok", usage: { fiveHour: { pct: 100 }, sevenDay: { pct: 100 } } }] };
const roomy = { activeAccountNumber: 1, accounts: [{ number: 1, usageStatus: "ok", usage: { fiveHour: { pct: 1 }, sevenDay: { pct: 1 } } }] };
const claudeOk = JSON.stringify([
	{ type: "system", subtype: "init", model: "model-main" },
	{ type: "result", result: "from claude", is_error: false, modelUsage: { "model-main": {} } },
]);
const codexOk = (text) => [{ type: "thread.started", thread_id: "t1" }, { type: "item.completed", item: { id: "i1", type: "agent_message", text } }, { type: "turn.completed", usage: { input_tokens: 5, cached_input_tokens: 2, output_tokens: 3 } }].map((e) => JSON.stringify(e)).join("\n");
const codexLimit = `${JSON.stringify({ type: "error", message: "You've hit your usage limit. Try again later." })}\n`;

/** A Codex home with a login file and, with `limits`, the record Codex writes after a turn. */
function home(dir, name, { login = true, limits = null } = {}) {
	const h = path.join(dir, name);
	fs.mkdirSync(path.join(h, "sessions", "2026", "11", "16"), { recursive: true });
	if (login) fs.writeFileSync(path.join(h, "auth.json"), "{}");
	if (limits) fs.writeFileSync(path.join(h, "sessions", "2026", "11", "16", "rollout-2026-11-16T09-00-00-made-up.jsonl"), `${JSON.stringify({ timestamp: "2026-11-16T09:00:00.000Z", type: "event_msg", payload: { type: "token_count", info: null, rate_limits: limits } })}\n`);
	return h;
}
const window = (used, hours, minutes = 300) => ({ used_percent: used, window_minutes: minutes, resets_at: later(hours) });

function setup({ logins = [["one", { limits: { primary: window(10, 2), secondary: window(20, 90, 10080) } }]], poolList = roomy, exec, overrides = {}, fetch } = {}) {
	const dir = tmpDir("prov");
	const config = testConfig({ claudePath: CLAUDE, codexPath: CODEX, sources: { codex: { type: "codex-logins", logins: logins.map(([name, o]) => ({ name, home: home(dir, name, o) })) } }, ...overrides }, dir);
	const execCalls = [];
	const d = {
		config,
		keyWalk: createKeyWalk({ config, vault: fakeVault(), env: {}, now: () => NOW, lockOpts }),
		fetch: fetch ?? fakeFetch(() => json(500, {})),
		exec: async (cmd, args, opts) => {
			execCalls.push({ cmd, args, opts });
			if (exec) return exec(cmd, args, opts);
			return cmd === CODEX ? { code: 0, stdout: codexOk(`from codex ${path.basename(opts.env.CODEX_HOME)}`), stderr: "" } : { code: 0, stdout: claudeOk, stderr: "" };
		},
		env: { PATH: "/bin", OPENAI_API_KEY: "made-up", TEST_CREDIT_KEY_A: "made-up" },
		now: () => NOW,
		sleep: async () => {},
		marker: () => {},
		readPoolList: async () => poolList,
		execCalls,
	};
	const ran = (cmd) => execCalls.filter((c) => c.cmd === cmd).length;
	const job = (words, kind = "judgment") => parseRunArgs(["--kind", kind, ...words, "--", "p"], config);
	return { config, d, ran, job, dir };
}
const run = (s, words, kind) => runJob({ ...s.job(words, kind), prompt: "p" }, s.d);

test("with every Claude account full, a job that did not ask never reaches Codex", async () => {
	const s = setup({ poolList: full });
	for (const [words, kind] of [[[], "judgment"], [["--cwd", s.dir, "--permission-mode", "acceptEdits"], "judgment"], [[], "mechanical"], [["--column", "claude-text"], "judgment"], [["--provider", "claude"], "judgment"]]) {
		const res = await run(s, words, kind);
		assert.equal(res.exitCode, EXIT.NO_LANE, `${kind} ${words.join(" ")}`);
		assert.equal(res.record.lane, "none");
		assert.equal(res.record.attempts.some((a) => a.lane === "codex"), false);
	}
	assert.equal(s.ran(CODEX), 0, "the codex program never started");
	assert.equal(readEventsSync(s.config).some((e) => e.type === "provider"), false, "a Claude job writes no provider event");
});

test("a Claude job with room runs on Claude; its plan holds no Codex step", async () => {
	const s = setup();
	const res = await run(s, []);
	assert.equal(res.exitCode, EXIT.OK);
	assert.equal(res.result, "from claude");
	assert.deepEqual([s.ran(CLAUDE), s.ran(CODEX)], [1, 0]);
	assert.deepEqual((await gatherPlan(s.job([]), s.d)).steps.map((x) => x.lane), ["pool"]);
});

test("a job that asks for Codex runs there, by flag or by column, and never on Claude", async () => {
	const s = setup();
	const res = await run(s, ["--provider", "codex", "--caller", "nightly"]);
	assert.equal(res.exitCode, EXIT.OK);
	assert.equal(res.result, "from codex one");
	assert.deepEqual([res.record.lane, res.record.account, res.record.model], ["codex", "one", null]);
	assert.deepEqual([s.ran(CODEX), s.ran(CLAUDE)], [1, 0]);
	const call = s.d.execCalls[0];
	assert.deepEqual(call.args, ["exec", "--json", "--skip-git-repo-check", "--sandbox", "read-only", "--cd", path.join(s.config.stateDir, "scratch"), "-"]);
	assert.equal(call.opts.input, "p");
	assert.equal(call.opts.env.CODEX_HOME, path.join(s.dir, "one"));
	assert.equal("OPENAI_API_KEY" in call.opts.env || "TEST_CREDIT_KEY_A" in call.opts.env, false, "no key of either provider reaches the child");
	// The event line and the run line name the provider and that the job asked for it.
	const events = readEventsSync(s.config).filter((e) => e.type === "provider");
	assert.deepEqual(events.map((e) => [e.provider, e.asked, e.lane, e.login, e.caller, e.alarm, e.exit_code]), [["codex", "flag", "codex", "one", "nightly", "ok", 0]]);
	const line = JSON.parse(fs.readFileSync(runLogFile(s.config, NOW), "utf8").trim());
	assert.deepEqual([line.lane, line.account, line.provider, line.provider_asked, line.permission_mode], ["codex", "one", "codex", "flag", "default"]);
	const byColumn = await run(s, ["--column", "codex", "--model", "gpt-made-up"]);
	assert.equal(byColumn.exitCode, EXIT.OK);
	assert.equal(readEventsSync(s.config).filter((e) => e.type === "provider").at(-1).asked, "column");
	assert.deepEqual(s.d.execCalls.at(-1).args.slice(7, 9), ["--model", "gpt-made-up"]);
	assert.equal(s.ran(CLAUDE), 0);
});

test("no login: a Codex job ends with no lane and never goes to Claude", async () => {
	for (const logins of [[], [["one", { login: false }]]]) {
		const s = setup({ logins });
		const res = await run(s, ["--provider", "codex"]);
		assert.equal(res.exitCode, EXIT.NO_LANE);
		assert.match(res.reason, /codex( one)?: no login/);
		assert.deepEqual([s.ran(CODEX), s.ran(CLAUDE)], [0, 0], "Claude has room and is never used");
		assert.equal(readEventsSync(s.config).filter((e) => e.type === "provider")[0].alarm, "no-lane");
	}
	const noProgram = setup({ overrides: { codexPath: undefined } });
	assert.match((await run(noProgram, ["--provider", "codex"])).reason, /codex: the config names no codexPath/);
});

test("a full login is left out and a second login takes over", async () => {
	// Full by Codex's own record: the job starts on the second login.
	const s = setup({ logins: [["one", { limits: { primary: window(100, 2), secondary: window(40, 90, 10080) } }], ["two", { limits: { primary: window(30, 2) } }]] });
	const res = await run(s, ["--provider", "codex"]);
	assert.equal(res.exitCode, EXIT.OK);
	assert.equal(res.record.account, "two");
	assert.equal(s.ran(CODEX), 1);
	assert.match((await gatherPlan(s.job(["--provider", "codex"]), s.d)).skipped.join(";"), /codex one: full until 2026-11-16T12:00:00.000Z/);
	// Full only when it runs (Codex had reported room): the next login gets the same job.
	const t = setup({ logins: [["one", { limits: { primary: window(10, 2) } }], ["two", { limits: { primary: window(50, 2) } }]], exec: async (cmd, args, opts) => (opts.env.CODEX_HOME.endsWith("one") ? { code: 1, stdout: codexLimit, stderr: "" } : { code: 0, stdout: codexOk("from two"), stderr: "" }) });
	const took = await run(t, ["--provider", "codex"]);
	assert.equal(took.exitCode, EXIT.OK);
	assert.equal(took.result, "from two");
	assert.deepEqual(took.record.attempts.map((a) => [a.lane, a.account, a.outcome]), [["codex", "one", "usage_limit"], ["codex", "two", "ok"]]);
	// Every login full: no lane, and Claude (which has room) is never used.
	const u = setup({ logins: [["one", { limits: { primary: window(100, 2) } }], ["two", { limits: { secondary: window(120, 30, 10080) } }]] });
	assert.equal((await run(u, ["--provider", "codex"])).exitCode, EXIT.NO_LANE);
	assert.deepEqual([u.ran(CODEX), u.ran(CLAUDE)], [0, 0]);
});

test("a failed Codex run ends the job: it never runs twice and never on Claude", async () => {
	const s = setup({ logins: [["one", {}], ["two", {}]], exec: async () => ({ code: 1, stdout: `${JSON.stringify({ type: "turn.failed", error: { message: "stream error" } })}\n`, stderr: "" }) });
	const res = await run(s, ["--provider", "codex"]);
	assert.equal(res.exitCode, EXIT.FAILED);
	assert.equal(res.reason, "stream error");
	assert.deepEqual([s.ran(CODEX), s.ran(CLAUDE)], [1, 0]);
});

test("room is what Codex reported; with nothing reported it is not read, never a guess", () => {
	const dir = tmpDir("lim");
	const row = (name, o) => loginRow({ name, home: home(dir, name, o) }, NOW);
	assert.deepEqual(row("a", { limits: { primary: window(12.5, 2), secondary: window(40, 90, 10080) } }), { login: "a", state: "room", headroom: 60, resets_at: null, read_at: "2026-11-16T09:00:00.000Z", primary: { used_pct: 12.5, window_minutes: 300, resets_at: "2026-11-16T12:00:00.000Z" }, secondary: { used_pct: 40, window_minutes: 10080, resets_at: "2026-11-20T04:00:00.000Z" } });
	assert.deepEqual([row("b", {}).state, row("b", {}).headroom], [NOT_READ, null], "a login Codex wrote no limits for");
	assert.equal(row("c", { login: false }).state, NO_LOGIN);
	// A window that has ended says nothing about now: 100% used an hour before its reset passed is not "full".
	assert.equal(row("d", { limits: { primary: window(100, -1) } }).state, NOT_READ);
	assert.equal(row("e", { limits: { primary: { used_percent: 100, window_minutes: 300 } } }).state, NOT_READ, "no reset time reported");
	// The older record shape: seconds from the record's own time.
	assert.equal(row("f", { limits: { primary: { used_percent: 100, window_minutes: 300, resets_in_seconds: 7200 } } }).resets_at, "2026-11-16T11:00:00.000Z");
	assert.deepEqual(orderLogins([row("b", {}), row("a", {}), { login: "x", state: "room", headroom: 90 }, { login: "y", state: "full" }]).map((r) => r.login), ["x", "a", "b"]);
});

test("status shows each Codex login, and only when the config has them", async () => {
	const s = setup({ logins: [["one", { limits: { primary: window(10, 2) } }], ["two", {}], ["three", { login: false }]] });
	const st = await collectStatus(s.d, { poolOnly: true });
	assert.deepEqual(st.codex.map((c) => [c.login, c.state, c.headroom]), [["one", "room", 90], ["two", "not read", null], ["three", "no login", null]]);
	const text = renderStatus(st, s.config);
	assert.match(text, /codex\s+one\s+room, headroom 90%, 300-minute window 10% used/);
	assert.match(text, /codex\s+two\s+not read \(Codex has reported no limits here\)/);
	assert.match(text, /codex\s+three\s+no login/);
	const plain = testConfig();
	assert.equal("codex" in (await collectStatus({ ...s.d, config: plain }, { poolOnly: true })), false);
	assert.deepEqual(readCodexLogins(plain, NOW), []);
});

test("the config keeps the providers apart", () => {
	const s = setup();
	assert.deepEqual(Object.keys(s.config.columns).at(-1), "codex");
	assert.deepEqual([columnProvider(s.config, "codex"), columnProvider(s.config, "claude-text"), columnProvider(testConfig(), "claude-text")], ["codex", "claude", "claude"]);
	const src = { codex: { type: "codex-logins", logins: [{ name: "one", home: "/made/up/one" }] } };
	const bad = (overrides, re) => assert.throws(() => testConfig({ sources: src, ...overrides }), re);
	bad({ columns: { mixed: { tiers: [{ kind: "credit-keys" }, { kind: "pool", source: "codex" }] } } }, /columns\.mixed: a Codex column holds one pool tier and nothing else/);
	bad({ kindColumns: { judgment: "codex" } }, /kindColumns\.judgment: column codex is a Codex column: a job goes to Codex only when the job asks/);
	bad({ sources: { ...src, more: { type: "codex-logins", logins: [] } } }, /sources\.more: the Codex logins are already in sources\.codex/);
	bad({ sources: { codex: { type: "codex-logins", logins: [{ name: "one", home: "relative" }] } } }, /sources\.codex\.logins/);
	bad({ sources: { codex: { type: "codex-logins", logins: [{ name: "one", home: "/a" }, { name: "one", home: "/b" }] } } }, /the login name one is used twice/);
	bad({ codexPath: "codex" }, /codexPath: must be an absolute path/);
});

test("the flags: a job asks by --provider or by a Codex column, and limits Codex cannot honour are refused", () => {
	const { config, job } = setup();
	assert.deepEqual([job(["--provider", "codex"]).column, job(["--provider", "codex"]).providerAsked], ["codex", "flag"]);
	assert.deepEqual([job(["--column", "codex"]).provider, job(["--column", "codex"]).providerAsked], ["codex", "column"]);
	assert.equal(job([]).provider, undefined);
	assert.equal(job(["--provider", "claude"]).provider, undefined);
	assert.match(job(["--provider", "gpt"]).error, /--provider must be one of claude, codex/);
	assert.match(job(["--provider", "codex", "--column", "claude-text"]).error, /--provider codex does not go with --column claude-text, a claude column/);
	assert.match(job(["--provider", "claude", "--column", "codex"]).error, /--provider claude does not go with --column codex, a codex column/);
	assert.match(parseRunArgs(["--kind", "judgment", "--provider", "codex", "--", "p"], testConfig()).error, /--provider codex needs a codex-logins source in the config/);
	for (const words of [["--allowed-tools", "Read"], ["--disallowed-tools", "Bash"], ["--deny-settings", "/made/up.json"], ["--batchable"], ["--permission-mode", "dontAsk"]]) assert.match(job(["--provider", "codex", ...words]).error, /--provider codex does not take this job: /, words[0]);
	assert.match(parseRunArgs(["--kind", "mechanical", "--provider", "codex", "--credit-only", "--", "p"], config).error, /--credit-only is the API credit/);
	// The permission limit is the job's own, as a sandbox.
	const modes = ["default", "plan", "acceptEdits", "bypassPermissions"].map((m) => codexArgs({ permissionMode: m, addDir: "/x,/y" }, "/w"));
	assert.deepEqual(modes.map((a) => a[4]), ["read-only", "read-only", "workspace-write", "danger-full-access"]);
	assert.deepEqual(modes[0].slice(5), ["--cd", "/w", "--add-dir", "/x", "--add-dir", "/y", "-"]);
	assert.deepEqual(codexEnv(config, { PATH: "/bin", CODEX_API_KEY: "made-up", ANTHROPIC_API_KEY: "made-up" }, "/h"), { PATH: "/bin", CODEX_HOME: "/h" });
});

test("a job and its column name one provider, or the plan is empty", () => {
	const { config } = setup();
	const logins = [{ login: "one", state: "room", headroom: 50 }];
	assert.deepEqual(planLanes({ config, job: { kind: "judgment", provider: "codex", column: "claude-text" }, poolList: roomy, codexLogins: logins }).steps, []);
	assert.deepEqual(planLanes({ config, job: { kind: "judgment", provider: "claude", column: "codex" }, poolList: roomy, codexLogins: logins }).steps, []);
	assert.deepEqual(planLanes({ config, job: { kind: "judgment", column: "codex" }, poolList: roomy, codexLogins: logins }).steps, [{ lane: "codex", account: "one" }]);
	// A Codex job never takes the Claude default model, and is another request than the same words on Claude.
	assert.equal(jobModel({ kind: "mechanical", column: "codex" }, config), undefined);
	assert.equal(jobModel({ kind: "mechanical" }, config), "model-main");
	assert.notEqual(requestHash({ kind: "judgment", prompt: "p", provider: "codex" }), requestHash({ kind: "judgment", prompt: "p" }));
});

test("a Codex verdict: ok, a full login, a signed-out login, a failure", () => {
	assert.deepEqual(classifyCodex({ code: 0, stdout: codexOk("hi") }), { outcome: "ok", text: "hi", usage: { input_tokens: 5, output_tokens: 3, cache_read_input_tokens: 2 }, costUsd: null });
	assert.equal(classifyCodex({ code: 1, stdout: codexLimit }).outcome, "usage_limit");
	assert.equal(classifyCodex({ code: 1, stdout: "", stderr: "Not logged in. Run codex login.\n" }).outcome, "unavailable");
	assert.deepEqual(classifyCodex({ code: 1, stdout: "", stderr: "", timedOut: true }), { outcome: "error", detail: "timed out" });
	assert.deepEqual(classifyCodex({ code: 2, stdout: "", stderr: "" }), { outcome: "error", detail: "codex exit 2" });
	assert.throws(() => makeProviderEvent({ provider: "claude", asked: "flag", lane: "pool", exitCode: 0 }, NOW), /writes no provider event/);
});

test("the job service: only a body that names Codex becomes a Codex job, and only a service that says so gets one", async () => {
	const body = { jobId: "0123456789ab", kind: "judgment", prompt: "p" };
	assert.deepEqual(runArgs({ ...body, provider: "codex" }), ["run", "--kind", "judgment", "--json", "--caller", "service", "--provider", "codex", "--timeout", "15"]);
	assert.equal(runArgs(body).includes("--provider"), false);
	assert.equal(bodyError({ ...body, provider: "codex" }, {}, ["claude", "codex"]), null);
	assert.deepEqual(bodyError({ ...body, provider: "codex" }, {}), { status: 422, error: "this service runs no codex jobs" });
	assert.equal(bodyError({ ...body, provider: "gpt" }, {}, ["claude", "codex"]).status, 400);
	const remote = { role: "dev", remote: { url: "http://service.invalid", tokenField: "SERVICE_TOKEN" } };
	const health = (providers) => fakeFetch(() => json(200, { ok: true, draining: false, ...(providers ? { providers } : {}) }));
	assert.deepEqual((await serviceHealth("http://service.invalid", health())).providers, ["claude"]);
	// A service that does not say it runs Codex never gets the job: it would run it on Claude.
	const old = setup({ overrides: remote, fetch: health() });
	const planOld = await gatherPlan(old.job(["--provider", "codex"]), old.d);
	assert.deepEqual(planOld.steps, [{ lane: "codex", account: "one" }]);
	assert.match(planOld.skipped[0], /remote: the job service does not run Codex jobs/);
	const neu = setup({ overrides: remote, fetch: health(["claude", "codex"]) });
	assert.deepEqual((await gatherPlan(neu.job(["--provider", "codex"]), neu.d)).steps.map((x) => x.lane), ["remote", "codex"]);
});
