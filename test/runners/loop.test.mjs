import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { refusal } from "../../src/engine/guard.mjs";
import { createKeyWalk } from "../../src/engine/keys.mjs";
import { LOOP_TOOLS, runLoop, runTool } from "../../src/runners/loop.mjs";
import { readLedger, spentToday } from "../../src/engine/ledger.mjs";
import { runJob } from "../../src/engine/router.mjs";
import { EXIT } from "../../src/engine/settings.mjs";
import { KEY_A, KEY_B, apiError, fakeFetch, fakeVault, json, lockOpts, preSocket, testConfig, tmpDir } from "../engine/fixtures/helpers.mjs";

const NOW = Date.parse("2026-11-16T10:00:00Z");
const loopConfig = (dir, over = {}) =>
	testConfig({ claudePath: "/x/claude", sdkPath: "/x/sdk.mjs", dailyAgentUsd: 5, laneKeys: { agent: [KEY_A, KEY_B] }, reviewLoop: { enabled: true, model: "model-loop", price: { input: 1, output: 5 }, tokenCap: 10_000 }, kinds: { review: { tools: [], maxTurns: 4, maxUsd: 1 } }, ...over }, dir);
const turn = (content, stop, usage = { input_tokens: 100, output_tokens: 20 }) => json(200, { type: "message", content, stop_reason: stop, usage });
const tool = (id, name, input) => ({ type: "tool_use", id, name, input });

function setup(handler, over) {
	const dir = tmpDir("loop");
	const repo = fs.realpathSync(fs.mkdtempSync(path.join(dir, "repo-")));
	fs.writeFileSync(path.join(repo, "plan.md"), "line one\nNEEDLE here\nline three\n");
	fs.mkdirSync(path.join(repo, "sub"));
	fs.writeFileSync(path.join(repo, "sub", "notes.txt"), "another NEEDLE\n");
	fs.writeFileSync(path.join(dir, "outside.txt"), "secret");
	const config = loopConfig(dir, over);
	const fetch = fakeFetch(handler);
	const vault = fakeVault({ names: [KEY_A, KEY_B], values: { [KEY_A]: "value-a", [KEY_B]: "value-b" } });
	const d = { config, keyWalk: createKeyWalk({ config, vault, env: {}, lockOpts }), fetch, env: { PATH: "/bin", HOME: path.join(dir, "home") }, now: () => NOW, marker: () => {}, lockOpts, agentState: async () => ({ ready: true }), readPoolList: async () => null, sleep: async () => {} };
	return { dir, repo, config, fetch, d };
}

test("the review loop runs Read, Grep and Glob itself and is charged tokens times the configured price", async () => {
	const s = setup((_u, init, n) => {
		if (n === 0) return turn([tool("t1", "Read", { file_path: "plan.md", offset: 2, limit: 1 }), tool("t2", "Grep", { pattern: "NEEDLE", glob: "*.txt" }), tool("t3", "Glob", { pattern: "**/*.md" })], "tool_use");
		if (n === 1) return turn([tool("t4", "Read", { file_path: path.join(s.dir, "outside.txt") }), tool("t5", "Read", { file_path: "missing.md" })], "tool_use");
		return turn([{ type: "text", text: "no findings" }], "end_turn");
	});
	const r = await runJob({ kind: "review", prompt: "review the plan", cwd: s.repo, system: "be exact" }, s.d);
	assert.equal(r.exitCode, EXIT.OK);
	assert.equal(r.result, "no findings");
	const second = s.fetch.calls[1].body;
	assert.equal(second.model, "model-loop");
	assert.equal(second.system, "be exact");
	assert.deepEqual(second.tools.map((t) => t.name), ["Read", "Grep", "Glob"]);
	const results = second.messages[2].content;
	assert.equal(results[0].content, "2\tNEEDLE here");
	assert.match(results[1].content, /notes\.txt:1:another NEEDLE/);
	assert.doesNotMatch(results[1].content, /plan\.md/);
	assert.match(results[2].content, /plan\.md/);
	const third = s.fetch.calls[2].body.messages[4].content;
	assert.equal(third[0].is_error, true);
	assert.match(third[0].content, /refused: .*outside the allowed folders/);
	assert.match(third[1].content, /^error: /);
	// 3 turns of 100 in and 20 out at $1 and $5 per million.
	assert.equal(spentToday(await readLedger(s.config, NOW)), (300 * 1 + 60 * 5) / 1e6);
});

test("a refusal in the review loop settles and names itself", async () => {
	const s = setup(() => turn([{ type: "text", text: "I cannot help" }], "refusal"));
	const r = await runJob({ kind: "review", prompt: "refused review", cwd: s.repo }, s.d);
	assert.equal(r.exitCode, EXIT.SETTLED);
	assert.equal(r.reason, "the model refused (stop reason refusal)");
});

test("the token cap is checked after every turn; a cap hit moves only to the pool", async () => {
	const s = setup(() => turn([tool("t", "Glob", { pattern: "*" })], "tool_use", { input_tokens: 6000, output_tokens: 10 }));
	const v = await runLoop({ config: s.config, job: { prompt: "p" }, spec: s.config.kinds.review, keys: [{ id: KEY_A, value: "value-a" }], check: () => null, cwd: s.repo, d: s.d, event: async () => {} });
	assert.equal(v.outcome, "unknown");
	assert.equal(v.readOnly, true);
	assert.match(v.detail, /token cap of 10000/);
	assert.equal(s.fetch.calls.length, 2);
	const turns = setup(() => turn([tool("t", "Glob", { pattern: "*" })], "tool_use", { input_tokens: 1, output_tokens: 1 }));
	const t = await runLoop({ config: turns.config, job: { prompt: "p" }, spec: turns.config.kinds.review, keys: [{ id: KEY_A, value: "value-a" }], check: () => null, cwd: turns.repo, d: turns.d, event: async () => {} });
	assert.match(t.detail, /stopped at 4 turns/);
});

test("before the first answer a spent key moves to the next; after it, a failure is unknown", async () => {
	const s = setup((_u, init) => (init.headers["x-api-key"] === "value-a" ? apiError(402, "billing_error", "credit balance is too low") : turn([{ type: "text", text: "from b" }], "end_turn")));
	const keys = [
		{ id: KEY_A, value: "value-a" },
		{ id: KEY_B, value: "value-b" },
	];
	const run = (st) => runLoop({ config: st.config, job: { prompt: "p" }, spec: st.config.kinds.review, keys, check: () => null, cwd: st.repo, d: st.d, event: async () => {} });
	assert.equal((await run(s)).text, "from b");
	const all = setup(() => apiError(401, "authentication_error", "bad"));
	assert.equal((await run(all)).outcome, "unavailable");
	const bad = setup(() => apiError(400, "invalid_request_error", "bad tools"));
	assert.equal((await run(bad)).outcome, "unavailable");
	const down = setup(() => {
		throw preSocket();
	});
	assert.equal((await run(down)).outcome, "unavailable");
	const later = setup((_u, _i, n) => (n === 0 ? turn([tool("t", "Glob", { pattern: "*" })], "tool_use") : apiError(400, "invalid_request_error", "x")));
	assert.equal((await run(later)).outcome, "unknown");
	const reset = setup((_u, _i, n) => {
		if (n === 0) return turn([tool("t", "Glob", { pattern: "*" })], "tool_use");
		throw Object.assign(new Error("reset"), { cause: { code: "ECONNRESET" } });
	});
	assert.equal((await run(reset)).outcome, "unknown");
	const noUsage = setup(() => json(200, { type: "message", content: [{ type: "text", text: "x" }], stop_reason: "end_turn" }));
	assert.equal((await run(noUsage)).costUsd, 0);
	const empty = setup(() => json(200, null));
	assert.equal((await run(empty)).outcome, "ok");
});

test("the loop's tools stay inside their folder and read whole files when no range is given", async () => {
	const s = setup(() => null);
	assert.equal(await runTool("Read", { file_path: "plan.md" }, { cwd: s.repo }), "1\tline one\n2\tNEEDLE here\n3\tline three\n4\t");
	assert.equal(await runTool("Glob", { pattern: "*.none" }, { cwd: s.repo }), "no files match");
	assert.equal(await runTool("Grep", { pattern: "absent" }, { cwd: s.repo }), "no matches");
	assert.match(await runTool("Grep", { pattern: "NEEDLE", path: "sub" }, { cwd: s.repo }), /notes\.txt/);
	assert.equal(await runTool("Glob", { pattern: "*", path: "no-such-folder" }, { cwd: s.repo }), "no files match");
	fs.mkdirSync(path.join(s.repo, ".git"));
	fs.writeFileSync(path.join(s.repo, ".git", "HEAD"), "NEEDLE");
	assert.doesNotMatch(await runTool("Grep", { pattern: "NEEDLE" }, { cwd: s.repo }), /\.git/);
	assert.equal(LOOP_TOOLS.length, 3);
	assert.match(refusal("Glob", { pattern: "/abs" }, { roots: [s.repo], cwd: s.repo }), /absolute/);
});
