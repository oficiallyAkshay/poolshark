import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "../../src/engine/cli.mjs";
import { buildDecisionPrompt, buildDecisionSpec, buildProviderQuestion, normalizeRemote, parseDecideArgs, parseDecisionReply, readProviderAnswer } from "../../src/engine/decide.mjs";
import { EXIT } from "../../src/engine/settings.mjs";
import { KEY_A, apiError, capture, fakeFetch, fakeVault, json, lockOpts, sseBody, testConfig } from "./fixtures/helpers.mjs";

const config = testConfig({ decisionRepos: ["Owner/Allowed"], decisionModel: "model-small", decisionSourceName: "prov" });
const reply = (text) => new Response(sseBody([{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }, { type: "message_delta", delta: { stop_reason: "end_turn" } }]), { status: 200 });

function setup({ remote = "git@github.com:owner/allowed.git", answer = { type: "noul", noul: 0.97 }, handed = true, fetch = fakeFetch(() => reply('{"answer":"no"}')), providerFails = false } = {}) {
	const out = capture();
	const asked = [];
	const provider = {
		redact: (t) => t.replace(/secret/g, "[x]"),
		ask: async (q) => {
			asked.push(q);
			if (providerFails) throw new Error("down");
			return { ok: true, answers: { decision: answer }, ms: 5 };
		},
	};
	const vault = fakeVault({ names: [KEY_A], values: { [KEY_A]: "value-a", TEST_DECIDE_KEY: "from-vault" } });
	const gitCalls = [];
	const deps = {
		vault,
		env: { PWD: "/work/repo", ...(handed ? { TEST_DECIDE_KEY: "handed-key" } : {}) },
		lockOpts,
		fetch,
		provider,
		sleep: async () => {},
		readPoolList: async () => null,
		exec: async (cmd, args) => (gitCalls.push(args), remote === null ? { code: 128, stdout: "" } : { code: 0, stdout: `${remote}\n` }),
	};
	const run = (argv) => main(argv, { config, deps, io: out.io });
	return { out, run, asked, vault, gitCalls, fetch, deps };
}

test("a decide in an allowed repository is answered by the provider; with a handed key it makes no vault read", async () => {
	const s = setup();
	assert.equal(await s.run(["decide", "--type", "noul", "--question", "is it secret?", "--", "the state"]), EXIT.OK);
	assert.deepEqual(Object.keys(JSON.parse(s.out.stdout)), ["lane", "answer", "confidence", "latency_ms", "source"]);
	const out = JSON.parse(s.out.stdout);
	assert.equal(out.answer, "yes");
	assert.equal(out.source, "prov");
	assert.equal(s.asked[0].apiKey, "handed-key");
	assert.equal(s.asked[0].questions.decision.instructions, "is it [x]?");
	assert.equal(s.vault.calls.list, 0);
	assert.deepEqual(s.vault.calls.read, []);
	assert.equal(s.fetch.calls.length, 0);
	assert.deepEqual(s.gitCalls[0], ["-C", "/work/repo", "remote", "get-url", "origin"]);
});

test("a decide in an allowed checkout with no handed key reads the key from the vault and asks the provider", async () => {
	const s = setup({ handed: false });
	await s.run(["decide", "--type", "noul", "--question", "q", "--state", "s"]);
	assert.equal(s.asked[0].apiKey, "from-vault");
	assert.deepEqual(s.vault.calls.read, ["TEST_DECIDE_KEY"]);
});

test("decide in a repository not on the list never calls the provider and still answers, in no folder", async () => {
	const s = setup({ remote: "https://github.com/someone/else" });
	assert.equal(await s.run(["decide", "--type", "noul", "--question", "q", "--cwd", "/elsewhere", "--", "s"]), EXIT.OK);
	assert.equal(s.asked.length, 0);
	const out = JSON.parse(s.out.stdout);
	assert.deepEqual({ answer: out.answer, source: out.source, lane: out.lane }, { answer: "no", source: "claude", lane: "credit" });
	assert.equal(s.gitCalls[0][1], "/elsewhere", "--cwd decides the repository");
	assert.equal(s.fetch.calls[0].body.model, "model-small");
	assert.equal(s.fetch.calls[0].body.max_tokens, 512);
});

test("a decide outside the list exits 3 when no credit is left and no pool account has room", async () => {
	const s = setup({ remote: null, fetch: fakeFetch(() => apiError(402, "billing_error", "credit balance is too low")) });
	assert.equal(await s.run(["decide", "--type", "noul", "--question", "q", "--", "s"]), EXIT.NO_LANE);
	assert.match(s.out.stderr, /decide failed lane=none/);
});

test("a decide outside the list with the credit spent is answered by the pool with tools off", async () => {
	const s = setup({ remote: null, fetch: fakeFetch(() => apiError(402, "billing_error", "credit balance is too low")) });
	const claudeRuns = [];
	const stdout = JSON.stringify([{ type: "system", subtype: "init", model: "model-small" }, { type: "result", result: '{"answer":"yes"}', usage: {}, modelUsage: { "model-small": {} } }]);
	s.deps.readPoolList = async () => ({ activeAccountNumber: 1, accounts: [{ number: 1, usageStatus: "ok", usage: { fiveHour: { pct: 10, resetsAt: "r5" }, sevenDay: { pct: 20, resetsAt: "r7" } } }] });
	s.deps.exec = async (cmd, args) => (args[0] === "-p" ? (claudeRuns.push(args), { code: 0, stdout, stderr: "" }) : { code: 128, stdout: "" });
	assert.equal(await s.run(["decide", "--type", "noul", "--question", "q", "--", "s"]), EXIT.OK);
	const out = JSON.parse(s.out.stdout);
	assert.deepEqual({ answer: out.answer, source: out.source, lane: out.lane }, { answer: "yes", source: "claude", lane: "pool" });
	assert.equal(s.fetch.calls.length, 1, "credit is asked before the pool");
	assert.equal(claudeRuns.length, 1);
	assert.deepEqual(claudeRuns[0].slice(claudeRuns[0].indexOf("--tools"), claudeRuns[0].indexOf("--tools") + 2), ["--tools", ""]);
});

test("a low-confidence, failed or wrong-shaped provider answer falls to Claude on the credit", async () => {
	for (const over of [{ answer: { type: "noul", noul: 0.6 } }, { providerFails: true }, { answer: { type: "choice", choice: "z", confidence: 0.99 } }]) {
		const s = setup(over);
		await s.run(["decide", "--type", "noul", "--question", "q", "--", "s"]);
		assert.equal(JSON.parse(s.out.stdout).source, "claude");
	}
});

test("decide --json reads one JSON object on stdin, and run --kind decision is the same path", async () => {
	const s = setup({ answer: { type: "choice", choice: "b", confidence: 0.95 } });
	s.out.stdinText = JSON.stringify({ type: "choice", question: "pick", state: { x: 1 }, options: { a: "first", b: "second" } });
	assert.equal(await s.run(["decide", "--json"]), EXIT.OK);
	assert.equal(JSON.parse(s.out.stdout).answer, "b");
	const r = setup();
	assert.equal(await r.run(["run", "--kind", "decision", "--type", "noul", "--question", "q", "--", "s"]), EXIT.OK);
	const eq = setup();
	assert.equal(await eq.run(["run", "--kind=decision", "--type", "noul", "--question", "q", "--", "s"]), EXIT.OK);
});

test("decide usage errors and a reply that is not an allowed answer", async () => {
	const s = setup();
	assert.equal(await s.run(["decide"]), EXIT.USAGE);
	s.out.stdinText = "not json";
	assert.equal(await s.run(["decide"]), EXIT.USAGE);
	assert.equal(await s.run(["decide", "--type", "maybe", "--question", "q", "--", "s"]), EXIT.USAGE);
	assert.equal(await s.run(["decide", "--wat"]), EXIT.USAGE);
	const bad = setup({ remote: null, fetch: fakeFetch(() => reply("perhaps")) });
	assert.equal(await bad.run(["decide", "--type", "noul", "--question", "q", "--", "s"]), EXIT.FAILED, "a billed reply that is never an allowed answer is a rejected reply, not a missing lane");
	const stdinState = setup({ remote: null });
	stdinState.out.stdinText = "state from stdin";
	await stdinState.run(["decide", "--type", "noul", "--question", "q"]);
	assert.match(stdinState.fetch.calls[0].body.messages[0].content, /state from stdin/);
	const reset = setup({
		remote: null,
		fetch: fakeFetch(() => {
			throw Object.assign(new Error("reset"), { cause: { code: "ECONNRESET" } });
		}),
	});
	assert.equal(await reset.run(["decide", "--type", "noul", "--question", "q", "--", "s"]), EXIT.SETTLED);
	assert.match(reset.out.stderr, /do not re-run/);
});

test("the decide dry run names the provider check and the credit step", async () => {
	const s = setup();
	assert.equal(await s.run(["decide", "--dry-run", "--type", "noul", "--question", "q", "--", "s"]), EXIT.OK);
	const plan = JSON.parse(s.out.stdout);
	assert.deepEqual(plan.prov, { allowed: true, reason: null }, "keyed by the provider's name");
	assert.equal(plan.steps[0].lane, "credit");
	const none = setup({ remote: null });
	none.deps = undefined;
	const out = capture();
	const code = await main(["decide", "--dry-run", "--type", "noul", "--question", "q", "--", "s"], { config: testConfig({ keyPattern: "^NONE_[A-Z]+$" }), deps: { vault: fakeVault(), env: {}, lockOpts, exec: async () => ({ code: 1 }) }, io: out.io });
	assert.equal(code, EXIT.NO_LANE);
	assert.match(JSON.parse(out.stdout).provider.reason, /no decision provider/, "the default name");
	const bad = setup();
	assert.equal(await bad.run(["decide", "--dry-run", "--type", "noul", "--question", "", "--", "s"]), EXIT.USAGE);
});

test("remotes normalize to owner/name in lower case", () => {
	assert.equal(normalizeRemote("git@github.com:Owner/Repo.git"), "owner/repo");
	assert.equal(normalizeRemote("https://github.com/Owner/Repo"), "owner/repo");
	assert.equal(normalizeRemote("https://token@github.com/owner/repo.git/"), "owner/repo");
	assert.equal(normalizeRemote("ssh://git@github.com/owner/repo.git"), "owner/repo");
	assert.equal(normalizeRemote("/local/path"), null);
	assert.equal(normalizeRemote(undefined), null);
});

test("decision specs, questions and answers", () => {
	assert.match(buildDecisionSpec(null).error, /JSON object/);
	assert.match(buildDecisionSpec({ type: "noul" }).error, /question/);
	assert.match(buildDecisionSpec({ type: "noul", question: "x".repeat(4001), state: "s" }).error, /longer/);
	assert.match(buildDecisionSpec({ type: "noul", question: "q", state: {} }).error, /non-empty state/);
	assert.match(buildDecisionSpec({ type: "noul", question: "q", state: "s", minConfidence: " " }).error, /minConfidence/);
	assert.match(buildDecisionSpec({ type: "noul", question: "q", state: "s", minConfidence: 2 }).error, /minConfidence/);
	assert.equal(buildDecisionSpec({ type: "noul", question: "q", state: "s", minConfidence: "0.5" }).spec.minConfidence, 0.5);
	assert.match(buildDecisionSpec({ type: "noul", question: "q", state: "s", model: "bad model" }).error, /model/);
	assert.match(buildDecisionSpec({ type: "choice", question: "q", state: "s", options: "a" }).error, /needs options/);
	assert.match(buildDecisionSpec({ type: "choice", question: "q", state: "s", options: ["a"] }).error, /2 to 255/);
	assert.match(buildDecisionSpec({ type: "choice", question: "q", state: "s", options: ["a", ""] }).error, /non-empty/);
	assert.match(buildDecisionSpec({ type: "choice", question: "q", state: "s", options: { a: "", b: null } }).error, /description/);
	assert.match(buildDecisionSpec({ type: "choice", question: "q", state: "s", options: ["a", "a"] }).error, /unique/);
	assert.match(buildDecisionSpec({ type: "score", question: "q", state: "s", criteria: ["one"] }).error, /2 to 10/);
	assert.match(buildDecisionSpec({ type: "score", question: "q", state: "s", criteria: ["one", " "] }).error, /non-empty/);
	const score = buildDecisionSpec({ type: "score", question: "q", state: "s", options: ["low", "mid", "high"] }).spec;
	assert.deepEqual(score.allowed, [0, 1, 2]);
	assert.deepEqual(buildProviderQuestion(score).question.criteria, ["low", "mid", "high"]);
	assert.deepEqual(readProviderAnswer(score, { type: "score", score: 7, confidence: 0.95 }), { answer: 2, confidence: 0.95 });
	assert.equal(readProviderAnswer(score, { type: "score", score: "x", confidence: 0.95 }), null);
	assert.equal(readProviderAnswer(score, { type: "score", score: 1, confidence: 0.5 }), null);
	const noul = buildDecisionSpec({ type: "noul", question: "q", state: "s" }).spec;
	assert.deepEqual(readProviderAnswer(noul, { noul: 0.02 }), { answer: "no", confidence: 0.98 });
	assert.equal(readProviderAnswer(noul, { noul: 0.5 }), null);
	assert.equal(readProviderAnswer(noul, { noul: 2 }), null);
	const choice = buildDecisionSpec({ type: "choice", question: "q", state: "s", options: { "has secret": "d1", plain: null } }).spec;
	const { question, keys } = buildProviderQuestion(choice, (t) => t.replace("secret", "[x]"));
	assert.deepEqual(keys, ["option_0", "plain"]);
	assert.deepEqual(question.criteria, { option_0: "has [x]: d1", plain: null });
	const clash = buildDecisionSpec({ type: "choice", question: "q", state: "s", options: ["option_1", "x secret"] }).spec;
	assert.deepEqual(buildProviderQuestion(clash, (t) => t.replace("secret", "")).keys, ["option_0", "option_1"]);
	assert.match(buildDecisionPrompt(choice), /- "has secret": d1/);
	assert.match(buildDecisionPrompt(score), /0 to 2/);
	assert.match(buildDecisionPrompt({ ...noul, state: { a: "</state>" } }), /<\\\/state>/);
	assert.deepEqual(parseDecisionReply('```json\n{"answer":"yes"}\n```', noul), { answer: "yes" });
	assert.match(parseDecisionReply("{bad}", noul).error, /valid JSON/);
	assert.match(parseDecisionReply('{"answer":"maybe"}', noul).error, /allowed/);
	assert.deepEqual(parseDecisionReply('{"answer":1}', score), { answer: 1 });
	assert.match(parseDecideArgs(["--kind", "judgment"]).error, /only kind/);
	assert.match(parseDecideArgs(["--type"]).error, /needs a value/);
	assert.deepEqual(parseDecideArgs(["--option=a", "--option", "b", "--level", "l"]).options, ["a", "b"]);
});

test("in an allowed repository an unsure provider falls to the credit, then the pool with no tools; a refused pool reply is asked once more", async () => {
	const s = setup({ answer: { type: "noul", noul: 0.6 }, fetch: fakeFetch(() => reply("perhaps")) });
	const runs = [];
	const poolRun = (result) => JSON.stringify([{ type: "system", subtype: "init", model: "model-small" }, { type: "result", result, is_error: false, modelUsage: { "model-small": {} } }]);
	const out = capture();
	const code = await main(["decide", "--type", "noul", "--question", "is the pool asked?", "--", "pool state"], {
		config,
		deps: {
			vault: fakeVault({ names: [KEY_A], values: { [KEY_A]: "value-a" } }),
			env: { PWD: "/work/repo", TEST_DECIDE_KEY: "k" },
			lockOpts,
			fetch: s.fetch,
			provider: { ask: async () => ({ ok: true, answers: { decision: { type: "noul", noul: 0.6 } } }) },
			readPoolList: async () => ({ activeAccountNumber: 1, accounts: [{ number: 1, usageStatus: "ok", usage: { fiveHour: { pct: 1 }, sevenDay: { pct: 1 } } }] }),
			exec: async (cmd, args) => {
				if (cmd === "git") return { code: 0, stdout: "git@github.com:owner/allowed.git\n" };
				runs.push(args);
				return { code: 0, stdout: poolRun(runs.length === 1 ? "not json" : '{"answer":"yes"}') };
			},
		},
		io: out.io,
	});
	assert.equal(code, EXIT.OK, out.stderr);
	assert.deepEqual(JSON.parse(out.stdout).lane, "pool");
	assert.equal(runs.length, 2, "the pool asks once more after a reply that is not an allowed answer");
	assert.ok(runs[0].includes("--strict-mcp-config") && runs[0].includes("--disable-slash-commands"));
	assert.equal(runs[0][runs[0].indexOf("--tools") + 1], "");
	assert.equal(runs[0][runs[0].indexOf("--model") + 1], "model-small", "the config's decision model");
	assert.equal(s.fetch.calls.length, 1, "credit is asked first, and its refused reply goes to the pool");
});

const toolReply = (input) =>
	new Response(
		sseBody([
			{ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t1", name: "answer", input: {} } },
			{ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(input).slice(0, 5) } },
			{ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(input).slice(5) } },
			{ type: "message_delta", delta: { stop_reason: "tool_use" } },
		]),
		{ status: 200 },
	);

test("the credit request forces the answer shape and the tool input is the answer", async () => {
	const s = setup({ remote: null, fetch: fakeFetch(() => toolReply({ answer: "yes" })) });
	assert.equal(await s.run(["decide", "--type", "noul", "--question", "forced shape?", "--", "s"]), EXIT.OK);
	const body = s.fetch.calls[0].body;
	assert.deepEqual(body.tool_choice, { type: "tool", name: "answer" });
	assert.deepEqual(body.tools[0].input_schema.properties.answer.enum, ["yes", "no"]);
	assert.equal(JSON.parse(s.out.stdout).answer, "yes");
	const score = setup({ remote: null, fetch: fakeFetch(() => toolReply({ answer: 1 })) });
	assert.equal(await score.run(["decide", "--type", "score", "--question", "forced score?", "--level", "low", "--level", "high", "--", "s"]), EXIT.OK);
	assert.deepEqual(score.fetch.calls[0].body.tools[0].input_schema.properties.answer, { type: "integer", enum: [0, 1] });
});

test("a billed reply that fails the check is recorded as billed with its cause and exits 1, not 3", async () => {
	const s = setup({ remote: null, fetch: fakeFetch(() => reply("perhaps")) });
	assert.equal(await s.run(["decide", "--type", "noul", "--question", "billed bad reply?", "--", "s"]), EXIT.FAILED);
	assert.match(s.out.stderr, /reply rejected/);
	assert.doesNotMatch(s.out.stderr, /refused/);
	const fs = await import("node:fs");
	const { runLogFile } = await import("../../src/engine/router.mjs");
	const line = JSON.parse(fs.readFileSync(runLogFile(config, Date.now()), "utf8").trim().split("\n").at(-1));
	assert.equal(line.attempts[0].outcome, "billed");
	assert.equal(line.lane, "credit");
	assert.equal(line.exit_code, EXIT.FAILED);
});

test("a provider answer is one line in the run log, so status counts it", async () => {
	const s = setup();
	await s.run(["decide", "--type", "noul", "--question", "q", "--", "s"]);
	const fs = await import("node:fs");
	const { runLogFile } = await import("../../src/engine/router.mjs");
	const line = JSON.parse(fs.readFileSync(runLogFile(config, Date.now()), "utf8").trim().split("\n").at(-1));
	assert.equal(line.lane, "prov");
	assert.equal(line.kind, "decision");
	assert.equal(JSON.stringify(line).includes("is it"), false);
});

test("the decide fallback has a 2-minute deadline", async () => {
	let asked = null;
	const out = capture();
	await main(["decide", "--type", "noul", "--question", "deadline?", "--", "s"], {
		config,
		deps: { vault: fakeVault({ names: [KEY_A], values: { [KEY_A]: "value-a" } }), env: { PWD: "/x" }, lockOpts, fetch: fakeFetch(() => reply('{"answer":"no"}')), exec: async () => ({ code: 1 }), deadlineSignal: (ms) => ((asked = ms), new AbortController().signal) },
		io: out.io,
	});
	assert.equal(asked, 2 * 60 * 1000);
});

test("a dev-Mac decision from an allowed repository reaches the pool step on the service", async () => {
	const { DECISION_REMOTE_WAIT_MS } = await import("../../src/engine/remote.mjs");
	assert.equal(DECISION_REMOTE_WAIT_MS, 5 * 60 * 1000, "the service's 3 minutes plus the 2-minute grace");
	const devConfig = testConfig({ role: "dev", remote: { url: "http://service:8000", tokenField: "TEST_SERVICE_TOKEN" }, decisionRepos: ["Owner/Allowed"], decisionModel: "model-small", decisionSourceName: "prov" });
	const posted = [];
	const fetch = fakeFetch((url, init) => {
		if (url.endsWith("/run")) {
			posted.push(JSON.parse(init.body));
			// The service runs it credit then pool, because the source repository is allowed.
			return json(200, { jobId: "0123456789ab", lane: "pool", exitCode: 0, result: '{"answer":"yes"}' });
		}
		return apiError(402, "billing_error", "credit balance is too low");
	});
	const out = capture();
	const code = await main(["decide", "--type", "noul", "--question", "remote allowed?", "--", "s"], {
		config: devConfig,
		deps: {
			vault: fakeVault({ names: [KEY_A], values: { [KEY_A]: "value-a", TEST_SERVICE_TOKEN: "t" } }),
			env: { PWD: "/work/repo" },
			lockOpts,
			fetch,
			provider: { ask: async () => ({ ok: true, answers: { decision: { type: "noul", noul: 0.5 } } }) },
			exec: async () => ({ code: 0, stdout: "git@github.com:owner/allowed.git\n" }),
		},
		io: out.io,
	});
	assert.equal(code, EXIT.OK, out.stderr);
	assert.equal(JSON.parse(out.stdout).answer, "yes");
	assert.equal(posted[0].kind, "decision");
	assert.equal(posted[0].sourceRepo, "owner/allowed");
	assert.equal(posted[0].detach, undefined, "a decision waits on its one request");
	const elsewhere = [];
	const out2 = capture();
	await main(["decide", "--type", "noul", "--question", "remote elsewhere?", "--", "s"], {
		config: devConfig,
		deps: { vault: fakeVault({ names: [KEY_A], values: { [KEY_A]: "value-a", TEST_SERVICE_TOKEN: "t" } }), env: { PWD: "/x" }, lockOpts, fetch: fakeFetch((u, init) => (u.endsWith("/run") ? (elsewhere.push(1), json(200, {})) : apiError(402, "billing_error", "credit balance is too low"))), exec: async () => ({ code: 1, stdout: "" }) },
		io: out2.io,
	});
	assert.equal(elsewhere.length, 0, "a decision from a repository not on the list never goes to the service");
});
