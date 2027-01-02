import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { createKeyWalk } from "../../src/engine/keys.mjs";
import { requestHash, runJob, runLogFile } from "../../src/engine/router.mjs";
import { EXIT } from "../../src/engine/settings.mjs";
import { KEY_A, KEY_B, apiError, fakeFetch, fakeVault, lockOpts, readEventsSync, sseBody, testConfig, tmpDir } from "./fixtures/helpers.mjs";

const NOW = Date.parse("2026-11-16T10:00:00Z");
const roomy = { activeAccountNumber: 1, accounts: [{ number: 1, usageStatus: "ok", usage: { fiveHour: { pct: 1 }, sevenDay: { pct: 1 } } }] };
const okRun = (result) =>
	JSON.stringify([
		{ type: "system", subtype: "init", model: "model-main" },
		{ type: "result", result, is_error: false, total_cost_usd: 0.03, modelUsage: { "model-main": {} } },
	]);
const textStream = (text) =>
	new Response(
		sseBody([
			{ type: "message_start", message: { usage: { input_tokens: 3 } } },
			{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
			{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
		]),
		{ status: 200 },
	);

function deps({ fetch, exec, poolList = roomy, config = testConfig({ claudePath: "/bin/claude-test", creditIdleMs: 30 }), signal, lanes } = {}) {
	const vault = fakeVault({ names: [KEY_A, KEY_B], values: { [KEY_A]: "value-a", [KEY_B]: "value-b" } });
	const execCalls = [];
	const poolReads = { n: 0 };
	const t = { now: NOW };
	return {
		config,
		keyWalk: createKeyWalk({ config, vault, env: {}, now: () => t.now, lockOpts }),
		fetch: fetch ?? fakeFetch(() => textStream("from credit")),
		exec: async (cmd, args, opts) => {
			execCalls.push({ cmd, args, opts });
			return exec ? exec(cmd, args, opts) : { code: 0, stdout: okRun("from pool"), stderr: "" };
		},
		env: { PATH: "/bin" },
		now: () => t.now,
		sleep: async () => {},
		marker: () => {},
		signal,
		lanes,
		readPoolList: async () => (poolReads.n++, poolList),
		execCalls,
		poolReads,
		t,
	};
}

const noRoom = { accounts: [] };
const reset = () =>
	fakeFetch(() => {
		throw Object.assign(new Error("reset"), { cause: { code: "ECONNRESET" } });
	});
const agentReady = async () => ({ ready: true });
const idleAgent = { agent: async () => ({ outcome: "unknown", readOnly: true, detail: "idle stream" }) };

test("a text job is answered on the credit first, and the pool is not run", async () => {
	const d = deps();
	const r = await runJob({ kind: "mechanical", prompt: "p" }, d);
	assert.equal(r.exitCode, EXIT.OK);
	assert.equal(r.result, "from credit");
	assert.equal(r.record.lane, "credit");
	assert.equal(d.execCalls.length, 0, "no pool run while a credit key serves the job");
});

test("every credit key refuses as spent and the pool has room: the job ends on the pool", async () => {
	const spent = fakeFetch(() => apiError(402, "billing_error", "credit balance is too low"));
	const r = await runJob({ kind: "mechanical", prompt: "p" }, deps({ fetch: spent }));
	assert.equal(spent.calls.length, 2, "both keys are asked live");
	assert.equal(r.exitCode, EXIT.OK);
	assert.equal(r.record.lane, "pool");
	assert.equal(r.record.account, 1);
});

test("a run asks the credit keys soonest expiry first", async () => {
	const spent = fakeFetch(() => apiError(402, "billing_error", "credit balance is too low"));
	const config = testConfig({ claudePath: "/bin/claude-test", keyExpiry: { [KEY_B]: NOW + 1000 } });
	await runJob({ kind: "mechanical", prompt: "p" }, deps({ fetch: spent, config }));
	assert.deepEqual(spent.calls.map((c) => c.key), ["value-b", "value-a"]);
});

test("a text job is answered on the credit when no pool account has room, and logged in this month's run file", async () => {
	const d = deps({ poolList: noRoom });
	const r = await runJob({ kind: "mechanical", prompt: "p", caller: "test-caller" }, d);
	assert.equal(r.exitCode, EXIT.OK);
	assert.equal(r.result, "from credit");
	assert.equal(r.record.lane, "credit");
	assert.equal(r.record.key_item_id, KEY_A);
	assert.equal(r.record.model, "model-main");
	assert.equal(d.execCalls.length, 0);
	const log = fs.readFileSync(runLogFile(d.config, NOW), "utf8");
	assert.ok(runLogFile(d.config, NOW).endsWith("runs-2026-11.jsonl"));
	assert.equal(JSON.parse(log).prompt_sha256.length, 64);
	assert.equal(log.includes('"p"'), false, "never the prompt");
	assert.equal(readEventsSync(d.config)[0].caller, "test-caller");
});

test("a credit timeout starts no other key and no fallback to the caller's own key, and settles when no pool step is left", async () => {
	const fetch = reset();
	const r = await runJob({ kind: "mechanical", prompt: "p" }, deps({ fetch, poolList: noRoom }));
	assert.equal(fetch.calls.length, 1, "no second key");
	assert.equal(r.exitCode, EXIT.SETTLED);
	assert.deepEqual(
		r.record.attempts.map((a) => [a.lane, a.outcome]),
		[["credit", "unknown"]],
	);
});

test("a read-only agent job that may have been billed finishes on the pool", async () => {
	const d = { ...deps({ lanes: idleAgent }), agentState: agentReady };
	const r = await runJob({ kind: "review", prompt: "p" }, d);
	assert.equal(r.exitCode, EXIT.OK);
	assert.equal(r.record.lane, "pool");
	assert.deepEqual(
		r.record.attempts.map((a) => [a.lane, a.outcome]),
		[
			["agent", "unknown"],
			["pool", "ok"],
		],
	);
});

test("an idle stream after the send on the credit settles when no pool step is left", async () => {
	const fetch = fakeFetch(() => new Response(sseBody([{ type: "message_start", message: {} }], { hangAfter: 1 }), { status: 200 }));
	const r = await runJob({ kind: "mechanical", prompt: "p" }, deps({ fetch, poolList: noRoom }));
	assert.equal(fetch.calls.length, 1);
	assert.equal(r.exitCode, EXIT.SETTLED);
});

test("a may-be-billed credit call with no pool step left settles with exit 5, and is not re-sent within 24 hours", async () => {
	const fetch = fakeFetch(() => {
		throw Object.assign(new Error("reset"), { cause: { code: "ECONNRESET" } });
	});
	const d = deps({ fetch });
	const job = { kind: "mechanical", prompt: "same", creditOnly: true };
	const first = await runJob(job, d);
	assert.equal(first.exitCode, EXIT.SETTLED);
	assert.equal(first.record.settled, true);
	const again = await runJob(job, d);
	assert.equal(again.exitCode, EXIT.SETTLED);
	assert.match(again.reason, /^an identical request settled at /);
	assert.equal(fetch.calls.length, 1, "the identical request is not sent again");
	d.t.now += 24 * 60 * 60 * 1000;
	await runJob(job, d);
	assert.equal(fetch.calls.length, 2, "after 24 hours it may run again");
});

test("a pool failure after a may-be-billed call settles; a plain pool failure is exit 1, and a text job's pool failure after spent credit ends it", async () => {
	const failing = async () => ({ code: 1, stdout: "", stderr: "broke" });
	const settled = await runJob({ kind: "review", prompt: "a" }, { ...deps({ lanes: idleAgent, exec: failing }), agentState: agentReady });
	assert.equal(settled.exitCode, EXIT.SETTLED);
	assert.match(settled.reason, /idle stream; then broke/);
	const plain = await runJob({ kind: "judgment", prompt: "b", cwd: "/tmp" }, deps({ exec: failing }));
	assert.equal(plain.exitCode, EXIT.FAILED);
	assert.equal(plain.reason, "broke");
	const fetch = fakeFetch(() => apiError(402, "billing_error", "credit balance is too low"));
	const text = await runJob({ kind: "mechanical", prompt: "c" }, deps({ fetch, exec: failing }));
	assert.equal(text.exitCode, EXIT.FAILED);
	assert.equal(text.reason, "broke");
});

test("a reply cut at max_tokens with no text settles at once", async () => {
	const fetch = fakeFetch(() => new Response(sseBody([{ type: "message_delta", delta: { stop_reason: "max_tokens" } }]), { status: 200 }));
	const d = deps({ fetch, poolList: noRoom });
	const r = await runJob({ kind: "mechanical", prompt: "p" }, d);
	assert.equal(r.exitCode, EXIT.SETTLED);
	assert.equal(d.execCalls.length, 0);
});

test("spent keys and a usage-limited pool leave no lane", async () => {
	const spent = fakeFetch(() => apiError(402, "billing_error", "credit balance is too low"));
	const limited = async () => ({ code: 1, stdout: JSON.stringify({ type: "result", is_error: true, result: "usage limit reached" }), stderr: "" });
	const none = await runJob({ kind: "mechanical", prompt: "p" }, deps({ fetch: spent, exec: limited }));
	assert.equal(none.exitCode, EXIT.NO_LANE);
	assert.match(none.reason, /credit credit: unavailable.*pool 1: usage_limit/);
	const creditOnly = await runJob({ kind: "mechanical", prompt: "p", creditOnly: true }, deps({ fetch: spent }));
	assert.equal(creditOnly.exitCode, EXIT.FAILED);
	const empty = await runJob({ kind: "judgment", prompt: "p", creditOnly: true }, deps());
	assert.equal(empty.reason, "credit: a judgment job without --text-only keeps its pool tools");
	const nothing = await runJob({ kind: "judgment", prompt: "p" }, deps({ poolList: { accounts: [] } }));
	assert.equal(nothing.exitCode, EXIT.NO_LANE);
	const blank = await runJob({ kind: "judgment", prompt: "p", creditOnly: true }, { ...deps(), config: testConfig({ claudePath: "/bin/claude-test" }) });
	assert.equal(blank.exitCode, EXIT.FAILED);
});

test("a credit-only job runs no cswap", async () => {
	const d = deps();
	await runJob({ kind: "mechanical", prompt: "p", creditOnly: true }, d);
	assert.equal(d.poolReads.n, 0);
	await runJob({ kind: "judgment", prompt: "p", cwd: "/tmp" }, d);
	assert.equal(d.poolReads.n, 2, "one reading plans the job, one after the pool job measures its use");
});

test("SIGTERM before any send exits 10; after a send it settles", async () => {
	const ac = new AbortController();
	ac.abort();
	const before = await runJob({ kind: "mechanical", prompt: "p" }, deps({ signal: ac.signal }));
	assert.equal(before.exitCode, EXIT.REFUSED);
	const mid = new AbortController();
	const fetch = fakeFetch(() => {
		mid.abort();
		throw new DOMException("aborted", "AbortError");
	});
	const after = await runJob({ kind: "mechanical", prompt: "q" }, deps({ fetch, signal: mid.signal, poolList: noRoom }));
	assert.equal(after.exitCode, EXIT.SETTLED);
});

test("a lane this copy does not have is skipped; a pending lane exits 4", async () => {
	const r = await runJob({ kind: "review", prompt: "p" }, { ...deps(), agentState: async () => ({ ready: true }), lanes: { agent: undefined } });
	assert.deepEqual(
		r.record.attempts.map((a) => [a.lane, a.outcome]),
		[
			["agent", "unavailable"],
			["pool", "ok"],
		],
	);
	const pending = await runJob({ kind: "mechanical", prompt: "p", batchable: true }, deps({ poolList: noRoom, lanes: { batch: async () => ({ outcome: "pending", intentId: "testmac-abc", detail: "waiting" }) } }));
	assert.equal(pending.exitCode, EXIT.PENDING);
	assert.equal(pending.intentId, "testmac-abc");
	const agentSettles = await runJob({ kind: "review", prompt: "p" }, { ...deps({ lanes: { agent: async () => ({ outcome: "unknown", detail: "a write ran" }) } }), agentState: async () => ({ ready: true }) });
	assert.equal(agentSettles.exitCode, EXIT.SETTLED, "an unknown outcome on a job with tools settles at once");
});

const turnRun = (blocks, { stop = "end_turn", result = "" } = {}) => ({
	code: 0,
	stderr: "",
	stdout: JSON.stringify([
		{ type: "system", subtype: "init", model: "model-main" },
		{ type: "assistant", message: { id: "m1", content: blocks, stop_reason: stop } },
		...blocks.filter((b) => b.type === "tool_use").map((b) => ({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: b.id, content: "answer" }] } })),
		{ type: "result", result, is_error: false, modelUsage: { "model-main": {} } },
	]),
});

test("the result check: an empty answer fails the run at exit 1 and no later lane gets the job; a credit lane's empty answer settles", async () => {
	const fetch = fakeFetch(() => textStream("from credit"));
	const d = deps({ fetch, exec: async () => ({ code: 0, stdout: okRun("  \n"), stderr: "" }) });
	const r = await runJob({ kind: "judgment", prompt: "empty-pool" }, d);
	assert.equal(r.exitCode, EXIT.FAILED);
	assert.equal(r.reason, "the answer field is empty");
	const roomyPool = deps({ fetch: fakeFetch(() => textStream("")) });
	const credit = await runJob({ kind: "mechanical", prompt: "empty-credit" }, roomyPool);
	assert.equal(roomyPool.execCalls.length, 0, "the pool is not asked after the credit's failed check");
	assert.equal(credit.exitCode, EXIT.SETTLED);
	assert.equal(credit.record.settled, true);
	assert.equal(credit.reason, "the answer field is empty");
	const billed = await runJob({ kind: "review", prompt: "empty-after-agent" }, { ...deps({ lanes: idleAgent, exec: async () => ({ code: 0, stdout: okRun(""), stderr: "" }) }), agentState: agentReady });
	assert.equal(billed.exitCode, EXIT.SETTLED);
	assert.equal(billed.reason, "idle stream; then the answer field is empty");
});

test("the result check: a refusal stop reason fails the run even with text, and the file a run wrote is named", async () => {
	const refused = await runJob({ kind: "judgment", prompt: "refusal" }, deps({ exec: async () => turnRun([{ type: "text", text: "I cannot help" }], { stop: "refusal", result: "I cannot help" }) }));
	assert.equal(refused.exitCode, EXIT.FAILED);
	assert.equal(refused.reason, "the model refused (stop reason refusal)");
	const wrote = await runJob({ kind: "judgment", prompt: "wrote" }, deps({ exec: async () => turnRun([{ type: "tool_use", id: "t1", name: "Write", input: { file_path: "/tmp/x/report.md" } }], { stop: "tool_use" }) }));
	assert.equal(wrote.exitCode, EXIT.FAILED);
	assert.equal(wrote.reason, "the answer field is empty; the run wrote /tmp/x/report.md");
});

test("the result check: a grant that allows a write, or an edit permission mode, may leave the answer empty", async () => {
	const empty = async () => ({ code: 0, stdout: okRun(""), stderr: "" });
	for (const [label, job] of [
		["Edit with a pattern", { allowedTools: "Read,Edit(/x/**)" }],
		["Write", { allowedTools: "Write" }],
		["NotebookEdit", { allowedTools: "NotebookEdit" }],
		["acceptEdits", { permissionMode: "acceptEdits" }],
		["bypassPermissions", { permissionMode: "bypassPermissions" }],
	]) {
		const r = await runJob({ kind: "judgment", prompt: `grant ${label}`, ...job }, deps({ exec: empty }));
		assert.equal(r.exitCode, EXIT.OK, label);
	}
	const readOnly = await runJob({ kind: "judgment", prompt: "grant read", allowedTools: "Read,Grep" }, deps({ exec: empty }));
	assert.equal(readOnly.exitCode, EXIT.FAILED, "a read-only grant does not excuse an empty answer");
});

test("a blocked Stop hook run returns the report and the warning on the run result", async () => {
	const events = JSON.parse(fs.readFileSync(new URL("./fixtures/stop-hook-blocked.json", import.meta.url), "utf8"));
	const r = await runJob({ kind: "judgment", prompt: "stop hook" }, deps({ exec: async () => ({ code: 0, stdout: JSON.stringify(events), stderr: "" }) }));
	assert.equal(r.exitCode, EXIT.OK);
	assert.match(r.result, /^REPORT: all three checks pass/);
	assert.match(r.warning, /a Stop hook blocked the stop and the run took another turn/);
});

test("a run a SIGTERM ended has line 1 as its reason: the time from the abort reason, the clock when it has none", async () => {
	const at = "2026-11-16T09:59:58.000Z";
	const ac = new AbortController();
	const killed = async () => (ac.abort(Object.assign(new Error("SIGTERM"), { at })), { code: 1, stdout: "", stderr: "", aborted: true });
	const r = await runJob({ kind: "judgment", prompt: "killed" }, deps({ signal: ac.signal, exec: killed }));
	assert.equal(r.exitCode, EXIT.FAILED);
	assert.equal(r.reason, `lanes got SIGTERM at ${at} (a host restart or its caller)`);
	const before = new AbortController();
	before.abort(new Error("SIGTERM"));
	const refused = await runJob({ kind: "mechanical", prompt: "killed before" }, deps({ signal: before.signal }));
	assert.equal(refused.exitCode, EXIT.REFUSED);
	assert.match(refused.reason, /^lanes got SIGTERM at 2026-11-16T10:00:00\.000Z \(a host restart or its caller\); stopped before any billable send/);
	const remote = new AbortController();
	const stopped = await runJob({ kind: "judgment", prompt: "killed remote" }, deps({ signal: remote.signal, lanes: { pool: async () => (remote.abort(Object.assign(new Error("SIGTERM"), { at })), { outcome: "unknown", settled: true, detail: "stopped" }) } }));
	assert.equal(stopped.exitCode, EXIT.SETTLED);
	assert.equal(stopped.reason, `lanes got SIGTERM at ${at} (a host restart or its caller)`);
});

test("a claude exit 143 on the pool names its time from the router's clock", async () => {
	const r = await runJob({ kind: "judgment", prompt: "exit 143" }, deps({ exec: async () => ({ code: 143, stdout: "", stderr: "" }) }));
	assert.equal(r.exitCode, EXIT.FAILED);
	assert.equal(r.reason, "claude exit 143 (a SIGTERM, likely from outside this command) at 2026-11-16T10:00:00.000Z");
});

test("the request hash covers what would be sent", () => {
	assert.notEqual(requestHash({ kind: "mechanical", prompt: "a" }), requestHash({ kind: "mechanical", prompt: "b" }));
	assert.equal(requestHash({ kind: "mechanical", prompt: "a" }), requestHash({ kind: "mechanical", prompt: "a", caller: "x" }));
});

test("an unwritable state folder does not lose the answer", async () => {
	const file = path.join(tmpDir("router"), "a-file");
	fs.writeFileSync(file, "");
	const config = testConfig({ claudePath: "/bin/claude-test", stateDir: path.join(file, "state") });
	const d = deps({ config, poolList: noRoom });
	d.keyWalk = { creditKeys: async () => ({ source: "handed", keys: [{ id: KEY_A, value: "value-a", handed: true }] }) };
	const r = await runJob({ kind: "mechanical", prompt: "p" }, d);
	assert.equal(r.exitCode, EXIT.OK);
});

test("credit and batch jobs take the keys in turn: each new job's first request uses the next key", async () => {
	const d = deps({ poolList: noRoom });
	const first = await runJob({ kind: "mechanical", prompt: "p" }, d);
	const second = await runJob({ kind: "mechanical", prompt: "p" }, d);
	assert.deepEqual([first.record.key_item_id, second.record.key_item_id], [KEY_A, KEY_B]);
	const refuse = fakeFetch(() => new Response(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "no" } }), { status: 401 }));
	const b = deps({ poolList: noRoom, fetch: refuse, config: testConfig({ claudePath: "/bin/claude-test", creditIdleMs: 30, laneKeys: { batch: [KEY_A, KEY_B] } }) });
	await b.keyWalk.nextTurn();
	await runJob({ kind: "mechanical", prompt: "p", batchable: true }, b);
	assert.equal(refuse.calls[0]?.key, "value-b");
});

test("a credit step is listed in credit-running.json while it runs, on the key it starts on, and gone when it ends", async () => {
	const seen = [];
	const d = deps({ poolList: noRoom });
	d.lockOpts = lockOpts;
	const file = path.join(d.config.stateDir, "credit-running.json");
	d.fetch = fakeFetch(() => {
		seen.push(JSON.parse(fs.readFileSync(file, "utf8")).jobs);
		return textStream("from credit");
	});
	await d.keyWalk.nextTurn();
	const r = await runJob({ kind: "mechanical", prompt: "p" }, d);
	assert.equal(r.exitCode, EXIT.OK);
	assert.equal(r.record.key_item_id, KEY_B);
	assert.equal(seen[0].length, 1);
	const j = seen[0][0];
	assert.deepEqual({ lane: j.lane, key: j.key, host: j.host, pid: j.pid, started_at: j.started_at }, { lane: "credit", key: KEY_B, host: "production", pid: process.pid, started_at: new Date(NOW).toISOString() });
	assert.match(j.id, /^[0-9a-f]{12}$/);
	assert.ok(Date.parse(j.deadline_at) > NOW);
	assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).jobs, []);
	const pool = deps();
	await runJob({ kind: "judgment", prompt: "p" }, pool);
	assert.equal(fs.existsSync(path.join(pool.config.stateDir, "credit-running.json")), false);
});

test("board-job-gets-a-model: a board session's judgment job with no --model runs on the config's default model, never on the account's own; any other caller keeps the account's", async () => {
	// 2026-12-04 hunt: a triage's reviewers passed no --model and each took the model of the pool account it landed on.
	const modelArg = (d) => {
		const args = d.execCalls.at(-1).args;
		const i = args.indexOf("--model");
		return i < 0 ? null : args[i + 1];
	};
	const board = deps();
	const r = await runJob({ kind: "judgment", prompt: "review", caller: "run:T-1-triage-3" }, board);
	assert.equal(r.exitCode, EXIT.OK);
	assert.equal(modelArg(board), "model-main", "the pool job is started with the default model");
	assert.equal(r.record.model, "model-main", "the run record names the model");
	const own = deps();
	await runJob({ kind: "judgment", prompt: "review", caller: "run:T-1-triage-3", model: "model-asked" }, own);
	assert.equal(modelArg(own), "model-asked", "a named model still wins");
	const owner = deps();
	await runJob({ kind: "judgment", prompt: "review", caller: "plan:T-1" }, owner);
	assert.equal(modelArg(owner), null, "a caller that is no board session is unchanged");
});

test("each text job writes exactly one record: credit first, then a login once credit ran out; it holds no key and no prompt", async () => {
	const { textJobFile } = await import("../../src/engine/router.mjs");
	const readAll = (d) => fs.readFileSync(textJobFile(d.config, NOW), "utf8").trim().split("\n").map((l) => JSON.parse(l));
	const withCredit = deps();
	await runJob({ kind: "mechanical", prompt: "secret prompt words" }, withCredit);
	const [first] = readAll(withCredit);
	assert.equal(readAll(withCredit).length, 1);
	assert.deepEqual([first.job_kind, first.spent_credit, first.served_by, first.credit_room], ["mechanical", true, KEY_A, true]);
	assert.equal(first.attempts[0].lane, "credit");

	const spent = deps({ fetch: fakeFetch(() => apiError(402, "billing_error", "credit balance is too low")) });
	const r = await runJob({ kind: "mechanical", prompt: "secret prompt words" }, spent);
	assert.equal(r.record.lane, "pool");
	const lines = readAll(spent);
	assert.equal(lines.length, 1);
	assert.equal(lines[0].spent_credit, false);
	assert.equal(lines[0].credit_room, true);
	assert.equal(lines[0].lane, "pool");
	assert.equal(lines[0].served_by, r.record.account);
	assert.deepEqual(lines[0].attempts.map((a) => a.lane).slice(0, 2), ["credit", "pool"]);
	const raw = fs.readFileSync(textJobFile(spent.config, NOW), "utf8");
	assert.equal(raw.includes("value-a") || raw.includes("secret prompt"), false, "no key, no prompt");

	const tools = deps();
	await runJob({ kind: "judgment", prompt: "p", cwd: "/tmp" }, tools);
	assert.equal(fs.existsSync(textJobFile(tools.config, NOW)), false, "a job with tools is no text job");
});
