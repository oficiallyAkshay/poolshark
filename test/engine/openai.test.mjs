// A job runs on an OpenAI key only when it asks (C-OAI-1 to C-OAI-6): the config, the flags, the plan, the run, the money
// rules, the cost on the run line, the event line and Codex jobs on a key.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { parseRunArgs } from "../../src/engine/args.mjs";
import { report } from "../../src/engine/cli.mjs";
import { createKeyWalk } from "../../src/engine/keys.mjs";
import { gatherPlan, runJob, runLogFile } from "../../src/engine/router.mjs";
import { columnProvider, EXIT, OPENAI_ORIGIN } from "../../src/engine/settings.mjs";
import { classifyOpenAI, openaiCost, openaiVerdict } from "../../src/runners/openai.mjs";
import { bodyError } from "../../src/service/index.mjs";
import { fakeFetch, fakeVault, json, lockOpts, readEventsSync, testConfig, tmpDir } from "./fixtures/helpers.mjs";

const NOW = Date.parse("2026-11-16T10:00:00Z");
const CODEX = "/bin/codex-test";
const CLAUDE = "/bin/claude-test";
const KEY_ONE = "TEST_OPENAI_KEY_ONE";
const KEY_TWO = "TEST_OPENAI_KEY_TWO";
const URL = `${OPENAI_ORIGIN}/v1/responses`;
const full = { accounts: [{ number: 1, usageStatus: "ok", usage: { fiveHour: { pct: 100 }, sevenDay: { pct: 100 } } }] };
const answer = (text, extra = {}) => ({ id: "resp_made_up", status: "completed", model: "gpt-made-up-2026", output: [{ type: "message", content: [{ type: "output_text", text }] }], usage: { input_tokens: 1000, output_tokens: 500, input_tokens_details: { cached_tokens: 0 } }, ...extra });
const refusal = (status, code) => json(status, { error: { message: `made-up refusal ${code}`, type: code, code } });
const codexOk = [{ type: "item.completed", item: { id: "i1", type: "agent_message", text: "from codex" } }, { type: "turn.completed", usage: { input_tokens: 5, output_tokens: 3 } }].map((e) => JSON.stringify(e)).join("\n");

function setup({ source = {}, fetch, exec, turn = 0, env } = {}) {
	const dir = tmpDir("oai");
	const config = testConfig({ claudePath: CLAUDE, codexPath: CODEX, sources: { paid: { type: "openai-keys", keys: [KEY_ONE, KEY_TWO], model: "gpt-made-up", price: { input: 2, output: 8 }, ...source } } }, dir);
	const execCalls = [];
	const keyWalk = createKeyWalk({ config, vault: fakeVault(), env: {}, now: () => NOW, lockOpts });
	const d = {
		config,
		keyWalk: { ...keyWalk, nextTurn: async () => turn },
		fetch: fetch ?? fakeFetch(() => json(200, answer("from openai"))),
		exec: async (cmd, args, opts) => {
			execCalls.push({ cmd, args, opts });
			return exec ? exec(cmd, args, opts) : { code: 0, stdout: codexOk, stderr: "" };
		},
		env: env ?? { PATH: "/bin", [KEY_ONE]: "made-up-value-one", [KEY_TWO]: "made-up-value-two", TEST_CREDIT_KEY_A: "made-up" },
		now: () => NOW,
		sleep: async () => {},
		marker: () => {},
		readPoolList: async () => full,
		execCalls,
	};
	const job = (words, kind = "mechanical") => parseRunArgs(["--kind", kind, ...words, "--", "p"], config);
	const sent = () => d.fetch.calls.filter((c) => c.url.startsWith(OPENAI_ORIGIN));
	return { config, d, job, dir, sent };
}
const run = (s, words, kind) => runJob({ ...s.job(words, kind), prompt: "p" }, s.d);
const bearer = (call) => call.headers.authorization;
/** The status lines `report` writes for one result. */
async function statusLines(res, s, args) {
	let err = "";
	await report(res, { config: s.config, args, io: { stderr: (t) => (err += t), stdout: async () => {} } });
	return err;
}

test("a text job that asks for OpenAI is answered with a key, and its cost is on the run line", async () => {
	const s = setup();
	const args = s.job(["--provider", "openai", "--caller", "nightly", "--system", "be short"]);
	const res = await runJob({ ...args, system: "be short", prompt: "p" }, s.d);
	assert.equal(res.exitCode, EXIT.OK);
	assert.equal(res.result, "from openai");
	assert.deepEqual([res.record.lane, res.record.key_item_id, res.record.account, res.record.model, res.record.model_run], ["openai", KEY_ONE, null, "gpt-made-up", "gpt-made-up-2026"]);
	// 1000 input tokens at $2 and 500 output tokens at $8 for each million.
	assert.equal(res.record.total_cost_usd, 0.006);
	assert.deepEqual(s.sent().map((c) => [c.url, bearer(c), c.body]), [[URL, "Bearer made-up-value-one", { model: "gpt-made-up", input: "p", instructions: "be short", max_output_tokens: 8192, store: false }]]);
	assert.equal(s.d.execCalls.length, 0, "no program started");
	assert.match(await statusLines(res, s, args), new RegExp(`lane=openai key=${KEY_ONE} model=gpt-made-up cost=0\\.006 provider=openai asked=flag`));
	// The event line and the run line name the provider, the key by name and that the job asked for it.
	const events = readEventsSync(s.config).filter((e) => e.type === "provider");
	assert.deepEqual(events.map((e) => [e.provider, e.asked, e.lane, e.key, e.login, e.caller, e.alarm, e.exit_code]), [["openai", "flag", "openai", KEY_ONE, null, "nightly", "ok", 0]]);
	const text = fs.readFileSync(runLogFile(s.config, NOW), "utf8");
	const line = JSON.parse(text.trim());
	assert.deepEqual([line.lane, line.key_item_id, line.provider, line.provider_asked], ["openai", KEY_ONE, "openai", "flag"]);
	assert.equal(/made-up-value/.test(text + JSON.stringify(events)), false, "no key value is written");
	const byColumn = await run(s, ["--column", "openai", "--model", "gpt-other"]);
	assert.equal(byColumn.exitCode, EXIT.OK);
	assert.equal(readEventsSync(s.config).filter((e) => e.type === "provider").at(-1).asked, "column");
	assert.equal(s.sent().at(-1).body.model, "gpt-other");
});

test("with no price in the config the cost is not reported, never a guess", async () => {
	const s = setup({ source: { price: undefined } });
	const args = s.job(["--provider", "openai"]);
	const res = await runJob({ ...args, prompt: "p" }, s.d);
	assert.equal(res.record.total_cost_usd, null);
	assert.match(await statusLines(res, s, args), /cost=not reported provider=openai asked=flag/);
	assert.equal(openaiCost({ input_tokens: 1000, output_tokens: 0, cache_read_input_tokens: 400 }, { input: 2, output: 8, cachedInput: 1 }), 0.0016);
	assert.equal(openaiCost({ input_tokens: null, output_tokens: 5 }, { input: 2, output: 8 }), null);
});

test("a refused key is skipped and the next key answers; keys take turns", async () => {
	for (const [status, code] of [[401, "invalid_api_key"], [403, "forbidden"], [429, "insufficient_quota"], [429, "rate_limit_exceeded"]]) {
		const s = setup({ fetch: fakeFetch((_url, init) => (init.headers.authorization === "Bearer made-up-value-one" ? refusal(status, code) : json(200, answer("from the second key")))) });
		const res = await run(s, ["--provider", "openai"]);
		assert.equal(res.exitCode, EXIT.OK, `${status} ${code}`);
		assert.equal(res.result, "from the second key");
		assert.equal(res.record.key_item_id, KEY_TWO);
		assert.deepEqual(s.sent().map(bearer), ["Bearer made-up-value-one", "Bearer made-up-value-two"]);
	}
	// The next job's turn starts on the other key.
	const turned = setup({ turn: 1 });
	assert.equal((await run(turned, ["--provider", "openai"])).record.key_item_id, KEY_TWO);
	// Every key refused: no lane, not billed, and nothing goes to Claude.
	const none = setup({ fetch: fakeFetch(() => refusal(401, "invalid_api_key")) });
	const res = await run(none, ["--provider", "openai"]);
	assert.equal(res.exitCode, EXIT.NO_LANE);
	assert.match(res.reason, new RegExp(`${KEY_ONE} was refused \\(401\\), ${KEY_TWO} was refused \\(401\\)`));
	assert.equal(none.d.execCalls.length, 0);
	// A name with no value is left out; a request OpenAI refuses for itself (400) ends the run on the first key.
	const bare = setup({ env: { PATH: "/bin", [KEY_TWO]: "made-up-value-two" } });
	assert.equal((await run(bare, ["--provider", "openai"])).record.key_item_id, KEY_TWO);
	const bad = setup({ fetch: fakeFetch(() => refusal(400, "invalid_request_error")) });
	const failed = await run(bad, ["--provider", "openai"]);
	assert.equal(failed.exitCode, EXIT.FAILED);
	assert.equal(bad.sent().length, 1);
	assert.deepEqual([classifyOpenAI(401), classifyOpenAI(429, "insufficient_quota"), classifyOpenAI(429, "slow down"), classifyOpenAI(503), classifyOpenAI(400)], ["rejected", "spent", "limited", "down", "error"]);
});

test("a cut answer is not sent again: not to the next key, and not by an identical request", async () => {
	const cut = () => new Response(new ReadableStream({ start: (c) => (c.enqueue(new TextEncoder().encode('{"id":"resp_made_up","status":"comp')), c.error(new Error("socket closed"))) }), { status: 200 });
	const s = setup({ fetch: fakeFetch(() => cut()) });
	const res = await run(s, ["--provider", "openai"]);
	assert.equal(res.exitCode, EXIT.SETTLED);
	assert.match(res.reason, /the answer was cut off .*it may be billed/);
	assert.deepEqual(s.sent().map(bearer), ["Bearer made-up-value-one"], "the second key never got the job");
	const again = await run(s, ["--provider", "openai"]);
	assert.equal(again.exitCode, EXIT.SETTLED);
	assert.match(again.reason, /an identical request settled/);
	assert.equal(s.sent().length, 1, "the identical request sent nothing");
	// A connection that breaks after the send is the same; one that never opened is not billed and settles nothing.
	const reset = setup({ fetch: fakeFetch(() => Promise.reject(Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } }))) });
	assert.equal((await run(reset, ["--provider", "openai"])).exitCode, EXIT.SETTLED);
	assert.equal(reset.sent().length, 1);
	// An answer cut at the token limit before any text was billed: settled.
	assert.deepEqual([openaiVerdict({ status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [] }, KEY_ONE).outcome, openaiVerdict({ status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [] }, KEY_ONE).settled], ["unknown", true]);
	assert.equal(openaiVerdict(answer("part", { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } }), KEY_ONE).stopReason, "max_tokens");
});

test("a job that did not ask never reaches an OpenAI key, also with every Claude account and key full", async () => {
	const s = setup();
	for (const [words, kind] of [[[], "mechanical"], [["--text-only"], "judgment"], [[], "judgment"], [["--column", "claude-text"], "mechanical"], [["--provider", "claude"], "mechanical"], [["--model", "gpt-made-up"], "mechanical"]]) {
		const res = await run(s, words, kind);
		assert.equal(res.exitCode, EXIT.NO_LANE, `${kind} ${words.join(" ")}`);
		assert.equal(res.record.attempts.some((a) => a.lane === "openai"), false);
		assert.equal((await gatherPlan(s.job(words, kind), s.d)).steps.some((x) => x.lane === "openai"), false);
	}
	assert.equal(s.d.fetch.calls.length, 0, "no request left this machine");
	assert.equal(readEventsSync(s.config).some((e) => e.type === "provider"), false);
	// An OpenAI job's plan holds the OpenAI step and nothing of Claude or Codex.
	assert.deepEqual((await gatherPlan(s.job(["--provider", "openai"]), s.d)).steps, [{ lane: "openai", account: "keys", keys: [KEY_ONE, KEY_TWO] }]);
});

test("the config and the flags keep a paid key behind the job's own ask", () => {
	const s = setup();
	assert.deepEqual([columnProvider(s.config, "openai"), columnProvider(s.config, "claude-text")], ["openai", "claude"]);
	const paid = { type: "openai-keys", keys: [KEY_ONE] };
	assert.throws(() => testConfig({ sources: { paid }, kindColumns: { mechanical: "openai" } }), /a job goes to a paid OpenAI key only when the job asks/);
	assert.throws(() => testConfig({ sources: { paid }, columns: { mixed: { tiers: [{ kind: "credit-keys", source: "paid" }, { kind: "pool" }] } } }), /never mixes providers/);
	assert.throws(() => testConfig({ sources: { paid, more: paid } }), /one source holds them all/);
	assert.throws(() => testConfig({ sources: { paid: { type: "openai-keys", keys: ["not a name"] } } }), /key name/);
	assert.throws(() => testConfig({ sources: { paid: { ...paid, api: "https://elsewhere.example" } } }), /sources\.paid\.api/);
	assert.throws(() => testConfig({ sources: { paid: { ...paid, price: { input: 1 } } } }), /sources\.paid\.price/);
	assert.match(s.job(["--provider", "openai", "--column", "claude-text"]).error, /does not go with --column claude-text/);
	assert.match(s.job(["--provider", "openai"], "judgment").error, /only a text job runs on an OpenAI key/);
	assert.match(s.job(["--provider", "openai", "--batchable"]).error, /--batchable/);
	assert.match(parseRunArgs(["--kind", "mechanical", "--provider", "openai", "--", "p"], testConfig()).error, /needs an openai-keys source/);
	assert.match(parseRunArgs(["--kind", "mechanical", "--provider", "openai", "--", "p"], testConfig({ sources: { paid } })).error, /names no model/);
	// The job service runs no OpenAI job: a body that names it is refused.
	assert.equal(bodyError({ jobId: "0123456789ab", kind: "mechanical", prompt: "p", provider: "openai" }, {}, ["claude", "codex"]).status, 422);
});

test("a Codex job runs on a key only when the config allows keys for Codex jobs, after every login", async () => {
	const home = (dir) => {
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, "auth.json"), "{}");
		return dir;
	};
	const limit = { code: 1, stdout: `${JSON.stringify({ type: "error", message: "You've hit your usage limit." })}\n`, stderr: "" };
	const withLogin = (source) => {
		const dir = tmpDir("oai-codex");
		const s = setup({ source, exec: async (_cmd, _args, opts) => (opts.env.CODEX_API_KEY ? { code: 0, stdout: codexOk, stderr: "" } : limit) });
		const config = testConfig({ claudePath: CLAUDE, codexPath: CODEX, sources: { paid: { type: "openai-keys", keys: [KEY_ONE, KEY_TWO], ...source }, codex: { type: "codex-logins", logins: [{ name: "one", home: home(path.join(dir, "one")) }] } } }, dir);
		return { ...s, config, d: { ...s.d, config }, job: (words) => parseRunArgs(["--kind", "judgment", ...words, "--", "p"], config) };
	};
	// Not allowed: the full login ends the job with no lane, and no key is used.
	const off = withLogin({});
	const none = await runJob({ ...off.job(["--provider", "codex"]), prompt: "p" }, off.d);
	assert.equal(none.exitCode, EXIT.NO_LANE);
	assert.equal(off.d.execCalls.some((c) => "CODEX_API_KEY" in c.opts.env), false);
	// Allowed: the login first, then the first key, in a home that holds no login.
	const on = withLogin({ codexJobs: true });
	assert.deepEqual((await gatherPlan(on.job(["--provider", "codex"]), on.d)).steps, [{ lane: "codex", account: "one" }, { lane: "codex", account: KEY_ONE, key: true }, { lane: "codex", account: KEY_TWO, key: true }]);
	const res = await runJob({ ...on.job(["--provider", "codex"]), prompt: "p" }, on.d);
	assert.equal(res.exitCode, EXIT.OK);
	assert.deepEqual([res.record.lane, res.record.account], ["codex", KEY_ONE]);
	const calls = on.d.execCalls.map((c) => [c.opts.env.CODEX_API_KEY ?? null, path.basename(c.opts.env.CODEX_HOME)]);
	assert.deepEqual(calls, [[null, "one"], ["made-up-value-one", "codex-key-home"]]);
	const event = readEventsSync(on.config).filter((e) => e.type === "provider").at(-1);
	assert.deepEqual([event.provider, event.lane, event.login, event.key], ["codex", "codex", null, KEY_ONE]);
	// A Claude job never reaches a key through Codex either.
	assert.equal((await gatherPlan(parseRunArgs(["--kind", "judgment", "--", "p"], on.config), on.d)).steps.some((x) => x.lane === "codex" || x.lane === "openai"), false);
});
