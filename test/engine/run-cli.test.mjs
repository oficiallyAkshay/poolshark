import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { remoteBlockReason } from "../../src/engine/remote.mjs";
import { requestHash } from "../../src/engine/router.mjs";
import { parseDuration, parseRunArgs } from "../../src/engine/args.mjs";
import { denySettingsError, main, readPoolList } from "../../src/engine/cli.mjs";
import { EXIT } from "../../src/engine/settings.mjs";
import { KEY_A, KEY_B, apiError, capture, fakeFetch, fakeVault, lockOpts, sseBody, testConfig, tmpDir } from "./fixtures/helpers.mjs";

const config = testConfig({ claudePath: "/bin/claude-test", cswapPath: "/bin/cswap-test", envAllow: ["GH_TOKEN"], disallowedTools: ["mcp__panel", "mcp__ccd_session_mgmt", "mcp__ccd_pr"], kinds: { review: { tools: [], maxTurns: 3, maxUsd: 1 } } });
const parse = (...words) => parseRunArgs(words, config);
const roomy = { activeAccountNumber: 1, accounts: [{ number: 1, usageStatus: "ok", usage: { fiveHour: { pct: 1 }, sevenDay: { pct: 1 } } }] };
const stream = (text) =>
	new Response(
		sseBody([
			{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
			{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
		]),
		{ status: 200 },
	);

test("--lane cloud is a usage error", () => {
	assert.match(parse("--lane", "cloud", "--kind", "mechanical").error, /--lane is gone/);
});

test("run flags are checked", () => {
	const ok = parse("--kind", "mechanical", "--model=m1", "--max-tokens", "64000", "--timeout", "30", "--batch-timeout", "2h", "--caller", "book-pass", "--batchable", "--json", "--", "the", "prompt");
	assert.deepEqual(ok, { batchable: true, creditOnly: false, textOnly: false, dryRun: false, json: true, prompt: "the prompt", kind: "mechanical", model: "m1", maxTokens: 64000, caller: "book-pass", timeoutMs: 1_800_000, batchTimeoutMs: 7_200_000 });
	assert.equal(parse("--kind", "review").kind, "review");
	assert.deepEqual(parse("--kind", "judgment", "--env-allow", "GH_TOKEN").envAllow, ["GH_TOKEN"]);
	const errors = [
		[["--kind", "x"], /--kind must be one of mechanical, judgment, review/],
		[["--kind"], /--kind needs a value/],
		[["--kind", "mechanical", "--wat"], /unknown argument --wat/],
		[["--kind", "mechanical", "--model", "bad model"], /model id/],
		[["--kind", "mechanical", "--caller", "has space"], /--caller/],
		[["--kind", "judgment", "--text-only", "--cwd", "/x"], /--text-only does not go with --cwd/],
		[["--kind", "judgment", "--credit-only"], /--credit-only does not apply to --kind judgment without --text-only/],
		[["--kind", "mechanical", "--credit-only", "--add-dir", "/x"], /--credit-only does not apply to --add-dir/],
		[["--kind", "mechanical", "--permission-mode", "bad mode"], /permission-mode/],
		[["--kind", "mechanical", "--repo", "r"], /go together/],
		[["--kind", "mechanical", "--repo", "bad/name", "--branch", "b"], /repository name/],
		[["--kind", "mechanical", "--repo", "r", "--branch", "a..b"], /branch name/],
		[["--kind", "mechanical", "--max-tokens", "0"], /max-tokens/],
		[["--kind", "mechanical", "--max-tokens", "x"], /max-tokens/],
		[["--kind", "mechanical", "--timeout", "721"], /--timeout/],
		[["--kind", "mechanical", "--timeout", "x"], /--timeout/],
		[["--kind", "mechanical", "--batch-timeout", "soon"], /30m, 90s or 2h/],
		[["--kind", "mechanical", "--batch-timeout", "13h"], /at most 12h/],
		[["--kind", "mechanical", "--env-allow", "SECRET"], /not on the config's list/],
	];
	for (const [words, re] of errors) assert.match(parse(...words).error ?? "", re, words.join(" "));
	assert.equal(parse("--kind", "judgment", "--text-only", "--credit-only").error, undefined);
	assert.equal(parse("--kind", "mechanical", "--repo", "r", "--branch", "feature/x").repo, "r");
	assert.equal(parseDuration("90"), 90_000);
	assert.equal(parseDuration("5m"), 300_000);
});

test("a value flag given twice is refused by name, so a second tool list never replaces the first", () => {
	assert.equal(parse("--kind", "mechanical", "--disallowed-tools", "Bash", "--disallowed-tools", "WebFetch", "--", "p").error, "--disallowed-tools is given twice; give it once");
	assert.equal(parse("--kind", "mechanical", "--model=m1", "--model", "m2", "--", "p").error, "--model is given twice; give it once");
	assert.equal(parse("--kind", "mechanical", "--json", "--json", "--", "p").json, true);
	assert.equal(parse("--kind", "mechanical", "--json=yes", "--", "p").error, "--json takes no value");
	assert.equal(parse("--kind", "mechanical", "stray", "--", "p").error, "unknown argument stray");
	assert.equal(parse("--kind", "mechanical", "--system", "-be brief", "--", "a", "--b").system, "-be brief");
	assert.equal(parse("--kind", "mechanical", "--", "a", "--b").prompt, "a --b");
});

test("a deny-settings file holds only a permissions block", () => {
	assert.equal(denySettingsError('{"permissions":{"deny":["Bash"]}}'), null);
	assert.match(denySettingsError("{bad"), /not JSON/);
	assert.match(denySettingsError("[]"), /one JSON object/);
	assert.match(denySettingsError('{"permissions":{},"hooks":{}}'), /only a permissions block/);
});

const noRoom = { accounts: [] };

function setup({ fetch = fakeFetch(() => stream("answer")), exec, stdin = "", piped = "", poolList = roomy } = {}) {
	const out = capture();
	out.stdinText = stdin;
	out.io.stdinOptional = async () => piped;
	const vault = fakeVault({ names: [KEY_A, KEY_B], values: { [KEY_A]: "value-a", [KEY_B]: "value-b" } });
	const deps = {
		vault,
		env: {},
		lockOpts,
		fetch,
		sleep: async () => {},
		exec: exec ?? (async () => ({ code: 0, stdout: "[]", stderr: "" })),
		readPoolList: async () => poolList,
	};
	return { out, run: (argv, c = config) => main(argv, { config: c, deps, io: out.io }) };
}

test("the dry run takes the same arguments; its JSON is frozen", async () => {
	const { out, run } = setup();
	assert.equal(await run(["run", "--kind", "mechanical", "--dry-run", "--json", "--", "p"]), EXIT.OK);
	assert.deepEqual(JSON.parse(out.stdout), {
		kind: "mechanical",
		lane: null,
		model: "model-main",
		steps: [
			{ lane: "credit", account: "credit", keys: [KEY_A, KEY_B] },
			{ lane: "pool", account: 1 },
		],
		skipped: [],
	});
	const full = setup({ poolList: noRoom });
	assert.equal(await full.run(["run", "--kind", "mechanical", "--dry-run", "--json", "--", "p"]), EXIT.OK);
	assert.deepEqual(JSON.parse(full.out.stdout), { kind: "mechanical", lane: null, model: "model-main", steps: [{ lane: "credit", account: "credit", keys: [KEY_A, KEY_B] }], skipped: ["pool: no account has room"] });
	const words = setup({ poolList: { activeAccountNumber: 1, accounts: [{ number: 1, usageStatus: "ok", usage: { fiveHour: { pct: 99 }, sevenDay: { pct: 1 } } }, { number: 2, usageStatus: "ok", usage: { fiveHour: { pct: 1 }, sevenDay: { pct: 1 } } }] } });
	await words.run(["run", "--kind", "judgment", "--model", "m", "--dry-run", "--", "p"]);
	assert.equal(words.out.stdout, "pool account 2 (account option)\nskipped credit: a judgment job without --text-only keeps its pool tools\n");
	const one = setup({ poolList: noRoom });
	const roomyDry = setup();
	assert.equal(await roomyDry.run(["run", "--kind", "mechanical", "--dry-run", "--", "p"]), EXIT.OK);
	assert.equal(roomyDry.out.stdout.split("\n")[0], "credit (2 keys)", "a text job plans the credit first");
	await one.run(["run", "--kind", "mechanical", "--batchable", "--dry-run", "--", "p"]);
	assert.equal(one.out.stdout.split("\n")[0], "batch (1 key)");
	const none = setup({ poolList: null });
	assert.equal(await none.run(["run", "--kind", "judgment", "--dry-run", "--", "p"]), EXIT.NO_LANE);
	assert.equal(await none.run(["run", "--kind", "judgment", "--text-only", "--credit-only", "--dry-run", "--", "p"], testConfig({ keyPattern: "^NONE_[A-Z]+$" })), EXIT.FAILED);
	assert.equal(none.out.order.length > 0, true);
});

test("run --json carries the record with the answer; the frozen field names", async () => {
	const { out, run } = setup({ poolList: noRoom });
	assert.equal(await run(["run", "--kind", "mechanical", "--caller", "c1", "--json", "--", "p"]), EXIT.OK);
	const rec = JSON.parse(out.stdout);
	assert.deepEqual(Object.keys(rec), [
		"ts",
		"kind",
		"caller",
		"model",
		"model_run",
		"lane",
		"account",
		"key_item_id",
		"duration_ms",
		"total_cost_usd",
		"is_error",
		"input_tokens",
		"output_tokens",
		"cache_read_input_tokens",
		"cache_creation_input_tokens",
		"stop_reason",
		"batchable",
		"batch_id",
		"intent_id",
		"cwd_kind",
		"settled",
		"exit_code",
		"attempts",
		"prompt_sha256",
		"result",
		"reason",
	]);
	assert.equal(rec.result, "answer");
	assert.equal(rec.lane, "credit");
	assert.match(out.stderr, /lane=credit key=TEST_CREDIT_KEY_A model=model-main cost=not reported/);
});

test("the answer alone goes to stdout; stdin is the prompt or follows it", async () => {
	const a = setup({ stdin: "from stdin\n", poolList: noRoom });
	assert.equal(await a.run(["run", "--kind", "mechanical"]), EXIT.OK);
	assert.equal(a.out.stdout, "answer\n");
	const fetch = fakeFetch(() => stream("x"));
	const b = setup({ fetch, piped: "piped text", poolList: noRoom });
	await b.run(["run", "--kind", "mechanical", "--", "first"]);
	assert.equal(fetch.calls[0].body.messages[0].content, "first\n\npiped text");
	const c = setup({ fetch, poolList: noRoom });
	c.out.io.stdinOptional = undefined;
	await c.run(["run", "--kind", "mechanical", "--", "only"]);
	assert.equal(fetch.calls[1].body.messages[0].content, "only");
	const empty = setup();
	assert.equal(await empty.run(["run", "--kind", "mechanical"]), EXIT.USAGE);
	assert.match(empty.out.stderr, /no prompt/);
	assert.equal(await empty.run(["run", "--kind", "nope", "--", "p"]), EXIT.USAGE);
});

test("the system file and the deny-settings file are read and checked", async () => {
	const dir = tmpDir("run");
	fs.writeFileSync(path.join(dir, "sys.txt"), "system words");
	fs.writeFileSync(path.join(dir, "deny.json"), '{"permissions":{"deny":["Write"]}}');
	fs.writeFileSync(path.join(dir, "bad.json"), '{"hooks":{}}');
	const fetch = fakeFetch(() => stream("x"));
	const s = setup({ fetch, poolList: noRoom });
	assert.equal(await s.run(["run", "--kind", "mechanical", "--system", path.join(dir, "sys.txt"), "--", "p"]), EXIT.OK);
	assert.equal(fetch.calls[0].body.system[0].text, "system words");
	assert.equal(await s.run(["run", "--kind", "mechanical", "--system", path.join(dir, "none.txt"), "--", "p"]), EXIT.USAGE);
	assert.equal(await s.run(["run", "--kind", "judgment", "--deny-settings", path.join(dir, "none.json"), "--", "p"]), EXIT.USAGE);
	assert.equal(await s.run(["run", "--kind", "judgment", "--deny-settings", path.join(dir, "bad.json"), "--", "p"]), EXIT.USAGE);
	let args;
	const pool = setup({ exec: async (_c, a) => ((args = a), { code: 0, stdout: JSON.stringify([{ type: "system", subtype: "init", model: "x" }, { type: "result", result: "ok", modelUsage: { x: {} } }]), stderr: "" }) });
	assert.equal(await pool.run(["run", "--kind", "judgment", "--deny-settings", path.join(dir, "deny.json"), "--", "p"]), EXIT.OK);
	assert.deepEqual(args.slice(-2), ["--settings", '{"permissions":{"deny":["Write"]}}']);
});

test("each exit code has its own stderr line", async () => {
	const spent = fakeFetch(() => apiError(402, "billing_error", "credit balance is too low"));
	const noLane = setup({ fetch: spent, poolList: null });
	assert.equal(await noLane.run(["run", "--kind", "mechanical", "--json", "--", "p"]), EXIT.NO_LANE);
	assert.equal(noLane.out.stderr, "[lanes] lane=none reason=accounts-full no account, login or key here can take this job (pool: account list unavailable; credit credit: unavailable (credit: every key is spent))\n");
	assert.equal(JSON.parse(noLane.out.stdout).result, null);
	const failed = setup({ exec: async () => ({ code: 1, stdout: "", stderr: "broke" }) });
	assert.equal(await failed.run(["run", "--kind", "judgment", "--", "p"]), EXIT.FAILED);
	assert.match(failed.out.stderr, /job failed: broke/);
	assert.equal(failed.out.stdout, "");
	const reset = fakeFetch(() => {
		throw Object.assign(new Error("reset"), { cause: { code: "ECONNRESET" } });
	});
	const settled = setup({ fetch: reset });
	assert.equal(await settled.run(["run", "--kind", "mechanical", "--credit-only", "--", "reset reply"]), EXIT.SETTLED);
	assert.match(settled.out.stderr, /settled: .*It may be billed; do not re-run/);
	const cut = setup({ poolList: noRoom, fetch: fakeFetch(() => new Response(sseBody([{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "part" } }, { type: "message_delta", delta: { stop_reason: "max_tokens" } }]), { status: 200 })) });
	await cut.run(["run", "--kind", "mechanical", "--", "cut reply"]);
	assert.match(cut.out.stderr, /cut off at --max-tokens/);
	const pending = setup();
	const res = await main(["run", "--kind", "mechanical", "--batchable", "--", "p"], {
		config,
		deps: { vault: fakeVault({ names: [KEY_A], values: { [KEY_A]: "a" } }), env: {}, lockOpts, readPoolList: async () => noRoom, lanes: { batch: async () => ({ outcome: "pending", intentId: "testmac-abc" }) } },
		io: pending.out.io,
	});
	assert.equal(res, EXIT.PENDING);
	assert.equal(pending.out.stdout, "testmac-abc\n");
	assert.match(pending.out.stderr, /collect with lanes collect testmac-abc/);
});

test("the account list is read with a key-free environment; failures give null", async () => {
	let seen;
	const exec = async (cmd, args, opts) => ((seen = { cmd, args, opts }), { code: 0, stdout: JSON.stringify(roomy), stderr: "" });
	assert.deepEqual(await readPoolList({ config, exec, env: { TEST_CREDIT_KEY_A: "a", PATH: "/bin" } }), roomy);
	assert.deepEqual(seen.args, ["list", "--json"]);
	assert.equal(seen.opts.env.TEST_CREDIT_KEY_A, undefined);
	assert.equal(await readPoolList({ config, exec: async () => ({ code: 1, stdout: "" }), env: {} }), null);
	assert.equal(await readPoolList({ config, exec: async () => ({ code: 0, stdout: "bad" }), env: {} }), null);
	assert.equal(await readPoolList({ config, exec: async () => ({ code: 0, stdout: "{}" }), env: {} }), null);
	assert.equal(await readPoolList({ config: testConfig(), exec, env: {} }), null, "no account-switch tool configured");
});

test("collect reads a pending batch by intent id, prints its answer, and checks its flags", async () => {
	const c = testConfig({ macId: "mac-one" });
	const id = `mac-one-${"a".repeat(40)}`;
	const dir = path.join(c.stateDir, "batch-intents");
	fs.mkdirSync(dir, { recursive: true });
	const write = (fields) => fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ v: 1, id, key: KEY_A, at: Date.now(), batchId: "msgbatch_1", state: "open", ...fields }));
	let status = "in_progress";
	let type = "succeeded";
	const fetch = fakeFetch((url) => {
		if (url.endsWith("/results")) return new Response(`${JSON.stringify({ custom_id: id, result: type === "succeeded" ? { type, message: { content: [{ type: "text", text: type === "succeeded" ? "the answer" : "" }], stop_reason: "end_turn", usage: { input_tokens: 2 } } } : { type } })}\n`);
		return new Response(JSON.stringify({ id: "msgbatch_1", processing_status: status, results_url: "https://api.anthropic.com/v1/messages/batches/msgbatch_1/results" }), { status: 200 });
	});
	const go = async (argv) => {
		const out = capture();
		const code = await main(argv, { config: c, deps: { vault: fakeVault({ names: [KEY_A], values: { [KEY_A]: "value-a" } }), env: {}, lockOpts, fetch, sleep: async () => {} }, io: out.io });
		return { code, out };
	};
	write({});
	const pending = await go(["collect", id]);
	assert.equal(pending.code, EXIT.PENDING);
	assert.equal(pending.out.stdout, `${id}\n`);
	assert.match(pending.out.stderr, /collect with lanes collect/);
	const pendingJson = await go(["collect", id, "--json"]);
	const rec = JSON.parse(pendingJson.out.stdout);
	assert.deepEqual([rec.exit_code, rec.collected, rec.lane, rec.intent_id, rec.batch_id], [4, true, "batch", id, "msgbatch_1"], "the full run record");
	assert.ok("attempts" in rec && "prompt_sha256" in rec && "messages" in rec);
	status = "ended";
	const done = await go(["collect", id, "--batch-timeout=1m"]);
	assert.equal(done.code, EXIT.OK);
	assert.equal(done.out.stdout, "the answer\n");
	const asJson = await go(["collect", "--json", id]);
	assert.equal(JSON.parse(asJson.out.stdout).result, "the answer");
	type = "errored";
	write({});
	const failed = await go(["collect", id]);
	assert.equal(failed.code, EXIT.FAILED);
	assert.match(failed.out.stderr, /collect failed: .*errored/);
	write({ state: "done", doneAt: Date.now(), result: { outcome: "unknown", text: "", detail: "cut off" } });
	const settled = await go(["collect", id]);
	assert.equal(settled.code, EXIT.SETTLED);
	assert.match(settled.out.stderr, /do not re-run/);
	assert.equal((await go(["collect"])).code, EXIT.USAGE);
	assert.equal((await go(["collect", id, "--batch-timeout", "13h"])).code, EXIT.USAGE);
	assert.equal((await go(["collect", id, "--wat"])).code, EXIT.USAGE);
	assert.equal((await go(["collect", "not-an-id"])).code, EXIT.USAGE);
	assert.equal((await go(["collect", "msgbatch_9"])).code, EXIT.USAGE, "no old state file: unknown batch");
});

test("--help or -h anywhere before -- is help, exit 0", async () => {
	for (const argv of [["run", "--kind", "mechanical", "--help"], ["decide", "-h"], ["status", "--json", "--help"]]) {
		const out = capture();
		assert.equal(await main(argv, { config, deps: {}, io: out.io }), EXIT.OK, argv.join(" "));
		assert.match(out.stdout, /^usage: lanes run/);
	}
	const prompt = setup({ poolList: noRoom });
	await prompt.run(["run", "--kind", "mechanical", "--", "explain --help please"]);
	assert.equal(prompt.out.stdout, "answer\n", "after -- it is part of the prompt");
});

test("every stderr line is scrubbed of walked key values and credential shapes", async () => {
	const { redactSecrets } = await import("../../src/engine/redact.mjs");
	const fake = (tail) => ["sk", "ant", tail].join("-");
	assert.equal(redactSecrets(`auth Bearer abcdefghijkl and ${fake("api03-abcdefgh")} and x-api-key: zzzzzzzz token=qqq`), "auth Bearer [redacted] and [redacted] and x-api-key: [redacted] token=[redacted]");
	const failing = setup({ exec: async () => ({ code: 1, stdout: "", stderr: `denied for value-a, key ${fake("xyz12345678")}` }) });
	await failing.run(["run", "--kind", "judgment", "--", "scrub me"]);
	assert.equal(failing.out.stderr.includes(fake("xyz")), false);
	const out = capture();
	await main(["run", "--kind", "mechanical", "--", "scrub walked"], {
		config,
		deps: {
			vault: fakeVault({ names: [KEY_A], values: { [KEY_A]: "credit-value-long-a" } }),
			env: {},
			lockOpts,
			fetch: fakeFetch(() => apiError(402, "billing_error", "credit balance is too low")),
			readPoolList: async () => roomy,
			exec: async () => ({ code: 1, stdout: "", stderr: "the child printed credit-value-long-a" }),
		},
		io: out.io,
	});
	assert.match(out.stderr, /the child printed \[redacted\]/, "a value the walk handed out is scrubbed");
});

test("the service channel's settings file reaches a pool child; kind tools are a grant only for agent-ready kinds or review", async () => {
	const { poolArgs } = await import("../../src/runners/pool.mjs");
	const c = testConfig({ settingsChannelEnv: "TEST_CHANNEL", kinds: { judgment: { tools: ["Read"], maxTurns: 1, maxUsd: 1 }, review: { tools: [], maxTurns: 1, maxUsd: 1 } }, agentReadyKinds: [] });
	const blocked = ["--disallowedTools", "mcp__ccd_session_mgmt,mcp__ccd_pr"];
	const files = { "/deny.json": { permissions: { deny: ["Bash"] } }, "/hook.json": { hooks: { PostToolUse: [] } } };
	const fakeFs = { readFileSync: (f) => JSON.stringify(files[f]) };
	assert.deepEqual(poolArgs(c, { kind: "judgment", denySettings: "/deny.json" }, { TEST_CHANNEL: "/hook.json" }, fakeFs).slice(4), [...blocked, "--settings", '{"permissions":{"deny":["Bash"]},"hooks":{"PostToolUse":[]}}']);
	assert.deepEqual(poolArgs(c, { kind: "review" }).slice(4), ["--allowedTools", "Read,Grep,Glob", ...blocked]);
	assert.deepEqual(poolArgs(testConfig({ kinds: { judgment: { tools: ["Read"], maxTurns: 1, maxUsd: 1 } }, agentReadyKinds: ["judgment"] }), { kind: "judgment" }).slice(4), ["--allowedTools", "Read", ...blocked]);
});

test("a batchable job tries the batch first; a batch that ends errored after the submit is not billed and leaves no lane", async () => {
	const { runJob } = await import("../../src/engine/router.mjs");
	const r = await runJob({ kind: "mechanical", prompt: "errored batch", batchable: true }, {
		config,
		keyWalk: { creditKeys: async () => ({ source: "vault", keys: [{ id: KEY_A, value: "value-a" }] }) },
		env: {},
		marker: () => {},
		readPoolList: async () => roomy,
		lanes: { batch: async () => ({ outcome: "error", detail: "the request ended errored (not billed)" }) },
		exec: async () => ({ code: 1, stdout: JSON.stringify({ type: "result", is_error: true, result: "usage limit reached" }), stderr: "" }),
	});
	assert.equal(r.exitCode, EXIT.NO_LANE);
	assert.deepEqual(r.record.attempts.map((a) => [a.lane, a.outcome]), [["batch", "error"], ["pool", "usage_limit"]]);
});

// ─── a job's result is true ───────────────────────────────────────────

const initEvent = { type: "system", subtype: "init", model: "x" };
const resultEvent = (result, over = {}) => ({ type: "result", result, is_error: false, modelUsage: { x: {} }, ...over });
const turnEvent = (blocks, stop = "end_turn", id = "m1") => ({ type: "assistant", message: { id, content: blocks, stop_reason: stop } });
const poolOut = (events, code = 0) => ({ code, stdout: JSON.stringify(events), stderr: "" });
const textBlock = (text) => [{ type: "text", text }];
const judgment = (...extra) => ["run", "--kind", "judgment", ...extra];

test("a helper that would call a tool the config blocks never gets it: the full report comes back, exit 0", async () => {
	const seen = [];
	// The stub stands for a claude whose Stop hook sends it to a panel tool: unblocked, its last turn is that call and the answer field stays empty.
	const exec = async (_cmd, args) => {
		const list = args[args.indexOf("--disallowedTools") + 1] ?? "";
		seen.push(list);
		if (list.split(",").includes("mcp__panel")) return poolOut([initEvent, turnEvent(textBlock("THE FULL REPORT")), resultEvent("THE FULL REPORT")]);
		return poolOut([initEvent, turnEvent([{ type: "tool_use", name: "mcp__panel__update", input: {} }], "tool_use"), resultEvent("")]);
	};
	const t = setup({ exec });
	assert.equal(await t.run(judgment("--", "report on the pane")), EXIT.OK);
	assert.equal(t.out.stdout, "THE FULL REPORT\n");
	assert.match(seen[0], /^mcp__panel,mcp__ccd_session_mgmt,mcp__ccd_pr/);
});

test("a blocked Stop hook run returns the report before the block on stdout and names the extra turn on stderr; a failed extra turn still returns it", async () => {
	// The fixture is not recorded from a -p run: built from https://code.claude.com/docs/en/headless and https://code.claude.com/docs/en/hooks.
	// The blocked-stop markers (stop_hook_summary with hookErrors, a user record starting "Stop hook feedback") are assumptions.
	const events = JSON.parse(fs.readFileSync(new URL("./fixtures/stop-hook-blocked.json", import.meta.url), "utf8"));
	const ok = setup({ exec: async () => poolOut(events) });
	assert.equal(await ok.run(judgment("--", "stop hook ok")), EXIT.OK);
	assert.equal(ok.out.stdout, "REPORT: all three checks pass; no file needs a change.\n");
	assert.match(ok.out.stderr, /\[lanes\] a Stop hook blocked the stop and the run took another turn after the report; the report is returned\n/);
	const failedTurn = events.map((e) => (e.type === "result" ? { ...e, is_error: true, result: "API Error: overloaded" } : e));
	const bad = setup({ exec: async () => poolOut(failedTurn, 1) });
	assert.equal(await bad.run(judgment("--", "stop hook failed turn")), EXIT.OK);
	assert.equal(bad.out.stdout, "REPORT: all three checks pass; no file needs a change.\n");
	assert.match(bad.out.stderr, /\[lanes\] a Stop hook blocked the stop and the run took another turn after the report; that turn failed; the report is returned\n/);
});

test("a run with no true answer exits non-zero with one named line: a refusal, an empty answer, an empty answer after a write", async () => {
	const refused = setup({ exec: async () => poolOut([initEvent, turnEvent(textBlock("I will not do that"), "refusal"), resultEvent("I will not do that")]) });
	assert.equal(await refused.run(judgment("--", "refusal run")), EXIT.FAILED);
	assert.match(refused.out.stderr, /\[lanes\] job failed: the model refused \(stop reason refusal\)\n/);
	assert.equal(refused.out.stdout, "");
	// The pinned Agent SDK's sdk.d.ts: streamed assistant messages carry a null stop_reason, and the turn's stop reason is on the result message.
	for (const [label, events, code] of [
		["on the result", [initEvent, turnEvent(textBlock("no"), null), resultEvent("no", { stop_reason: "refusal" })], 0],
		["on the result, with no text", [initEvent, resultEvent("", { stop_reason: "refusal" })], 0],
		["on the last assistant message only", [initEvent, turnEvent(textBlock("no"), "refusal"), resultEvent("no", { stop_reason: "stop_sequence" })], 0],
		["on an error result", [initEvent, turnEvent(textBlock("no"), null), resultEvent("API Error: blocked", { is_error: true, stop_reason: "refusal" })], 1],
	]) {
		const t = setup({ exec: async () => poolOut(events, code) });
		assert.equal(await t.run(judgment("--", `refusal ${label}`)), EXIT.FAILED, label);
		assert.match(t.out.stderr, /\[lanes\] job failed: the model refused \(stop reason refusal\)\n/, label);
		assert.equal(t.out.stdout, "", label);
	}
	const retried = setup({ exec: async () => poolOut([initEvent, turnEvent(textBlock("no"), "refusal"), turnEvent(textBlock("done"), null, "m2"), resultEvent("done", { stop_reason: "end_turn" })]) });
	assert.equal(await retried.run(judgment("--", "refusal then a good retry")), EXIT.OK, "a refused turn that a later turn replaced is no refusal");
	const empty = setup({ exec: async () => poolOut([initEvent, resultEvent("")]) });
	assert.equal(await empty.run(judgment("--", "empty run")), EXIT.FAILED);
	assert.match(empty.out.stderr, /\[lanes\] job failed: the answer field is empty\n/);
	assert.equal(empty.out.stdout, "");
	const writeRun = (denied) => poolOut([initEvent, turnEvent([{ type: "tool_use", id: "t1", name: "Write", input: { file_path: "/tmp/x/report.md", content: "r" } }], "tool_use"), { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", is_error: denied, content: "answer" }] } }, resultEvent("")]);
	const wrote = setup({ exec: async () => writeRun(false) });
	assert.equal(await wrote.run(judgment("--", "wrote run")), EXIT.FAILED);
	assert.match(wrote.out.stderr, /job failed: the answer field is empty; the run wrote \/tmp\/x\/report\.md\n/);
	const denied = setup({ exec: async () => writeRun(true) });
	assert.equal(await denied.run(judgment("--", "denied write run")), EXIT.FAILED);
	assert.match(denied.out.stderr, /job failed: the answer field is empty\n/, "a denied write is no written file");
	const granted = setup({ exec: async () => poolOut([initEvent, resultEvent("")]) });
	assert.equal(await granted.run(judgment("--allowed-tools", "Read,Edit(/x/**)", "--", "empty with a write grant")), EXIT.OK);
});

test("a credit lane's empty answer or refusal settles at exit 5 with the settled line", async () => {
	const emptyReply = setup({ poolList: noRoom, fetch: fakeFetch(() => stream("")) });
	assert.equal(await emptyReply.run(["run", "--kind", "mechanical", "--", "credit empty reply"]), EXIT.SETTLED);
	assert.match(emptyReply.out.stderr, /\[lanes\] settled: the answer field is empty\. It may be billed; do not re-run\n/);
	assert.equal(emptyReply.out.stdout, "");
	const refusal = new Response(sseBody([{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "no" } }, { type: "message_delta", delta: { stop_reason: "refusal" }, usage: { output_tokens: 1 } }]), { status: 200 });
	const refusedReply = setup({ poolList: noRoom, fetch: fakeFetch(() => refusal) });
	assert.equal(await refusedReply.run(["run", "--kind", "mechanical", "--", "credit refusal reply"]), EXIT.SETTLED);
	assert.match(refusedReply.out.stderr, /\[lanes\] settled: the model refused \(stop reason refusal\)\. It may be billed; do not re-run\n/);
});

test("the dry run lists a credit lane whose keys are spent as a skipped line, last, and a real run never probes", async () => {
	const spent = fakeFetch(() => apiError(402, "billing_error", "credit balance is too low"));
	const out = capture();
	const deps = { vault: fakeVault({ names: [KEY_A], values: { [KEY_A]: "value-a" } }), env: {}, lockOpts, fetch: spent, sleep: async () => {}, readPoolList: async () => roomy };
	assert.equal(await main(["run", "--kind", "mechanical", "--dry-run", "--", "p"], { config, deps, io: out.io }), EXIT.OK);
	assert.equal(out.stdout, "pool account 1\nskipped credit: no usable key\n");
	assert.equal(spent.calls.length, 1, "one probe for the one credit key");
	const json = capture();
	await main(["run", "--kind", "mechanical", "--dry-run", "--json", "--", "p"], { config, deps, io: json.io });
	const plan = JSON.parse(json.stdout);
	assert.deepEqual(plan.steps, [{ lane: "pool", account: 1 }]);
	assert.deepEqual(plan.skipped, ["credit: no usable key"]);
	const live = fakeFetch(() => stream("answer"));
	const real = capture();
	await main(["run", "--kind", "mechanical", "--", "real run never probes"], { config, deps: { ...deps, fetch: live, readPoolList: async () => noRoom }, io: real.io });
	assert.equal(live.calls.length, 1, "the one call is the job itself, not a probe");
	assert.equal(live.calls[0].body.messages[0].content, "real run never probes");
});

test("collect checks the answer as a run does: a billed batch refusal or empty answer settles at exit 5, and an empty remote answer fails", async () => {
	const id = `mac-two-${"b".repeat(40)}`;
	// A raw batch id is read only when the old copy's state file lists it.
	const oldStateFile = path.join(tmpDir("old-state"), "state.json");
	fs.writeFileSync(oldStateFile, JSON.stringify({ batches: { msgbatch_2: { key_item: { id: KEY_A } } } }));
	const c = testConfig({ macId: "mac-two", remote: { url: "http://svc.test", tokenField: "TEST_SERVICE_TOKEN" }, role: "dev", oldStateFile, oldBatchCustomId: id });
	const dir = path.join(c.stateDir, "batch-intents");
	fs.mkdirSync(dir, { recursive: true });
	const batchFetch = (content, stop) => fakeFetch((url) => (url.endsWith("/results") ? new Response(`${JSON.stringify({ custom_id: id, result: { type: "succeeded", message: { content, stop_reason: stop, usage: { input_tokens: 2 } } } })}\n`) : new Response(JSON.stringify({ id: "msgbatch_2", processing_status: "ended", results_url: "https://api.anthropic.com/v1/messages/batches/msgbatch_2/results" }), { status: 200 })));
	const go = async (argv, fetch) => {
		const out = capture();
		const code = await main(argv, { config: c, deps: { vault: fakeVault({ names: [KEY_A], values: { [KEY_A]: "value-a", TEST_SERVICE_TOKEN: "tok" } }), env: {}, lockOpts, fetch, sleep: async () => {} }, io: out.io });
		return { code, out };
	};
	for (const [label, content, stop, cause] of [
		["empty", textBlock(""), "end_turn", "the answer field is empty"],
		["refusal with text", textBlock("I can't help with that."), "refusal", "the model refused (stop reason refusal)"],
		["refusal with no text", [], "refusal", "the model refused (stop reason refusal)"],
	]) {
		fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ v: 1, id, key: KEY_A, at: Date.now(), batchId: "msgbatch_2", state: "open" }));
		const fetch = batchFetch(content, stop);
		// The second collect reads the stored answer, not the batch.
		for (const turn of ["first", "again"]) {
			const r = await go(["collect", id], fetch);
			assert.equal(r.code, EXIT.SETTLED, `${label}, ${turn}: the batch was billed`);
			assert.equal(r.out.stderr.includes(`[lanes] settled: ${cause}. It may be billed; do not re-run\n`), true, `${label}, ${turn}: ${r.out.stderr}`);
			assert.equal(r.out.stdout, "");
		}
		const old = await go(["collect", "msgbatch_2"], fetch);
		assert.equal(old.code, EXIT.SETTLED, `${label}, by batch id`);
	}
	const jobId = "c".repeat(12);
	const remoteFetch = fakeFetch(() => new Response(JSON.stringify({ jobId, exitCode: 0, result: "  " }), { status: 200 }));
	const remote = await go(["collect", jobId], remoteFetch);
	assert.equal(remote.code, EXIT.FAILED);
	assert.match(remote.out.stderr, /\[lanes\] job failed: the answer field is empty\n/);
	assert.equal(remote.out.stdout, "");
});

test("keys and status refuse an unknown or repeated flag through the flag reader", async () => {
	for (const argv of [["keys", "--bogus"], ["status", "--bogus"], ["keys", "--json=1"], ["status", "--pool-only=1"]]) {
		const { out, run } = setup();
		assert.equal(await run(argv), EXIT.USAGE, argv.join(" "));
		assert.match(out.stderr, /unknown argument|takes no value/, argv.join(" "));
	}
});

test("--resume takes a session id, for a judgment job on a Claude login of this machine only", () => {
	const id = "11111111-1111-4111-8111-111111111111";
	const go = (words, kind = "judgment") => parseRunArgs(["--kind", kind, "--resume", ...words, "--", "p"], testConfig());
	assert.equal(go([id, "--cwd", "/work", "--permission-mode", "acceptEdits"]).resume, id);
	for (const bad of ["last", "--model", `${id}x`]) assert.match(go([bad]).error, /--resume must be a Claude session id/);
	assert.match(go([id], "mechanical").error, /--resume does not go with --kind mechanical/);
	for (const words of [["--text-only"], ["--batchable"], ["--repo", "r", "--branch", "b"]]) assert.match(go([id, ...words]).error, new RegExp(`--resume does not go with ${words[0]}`));
	assert.match(remoteBlockReason({ kind: "judgment", resume: id }), /session on this machine/);
	const job = { kind: "judgment", prompt: "p" };
	assert.notEqual(requestHash({ ...job, resume: id }), requestHash(job), "the same words in a session are another request");
});
