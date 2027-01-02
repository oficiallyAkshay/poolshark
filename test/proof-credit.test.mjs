import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { run } from "../src/cli.mjs";
import { faults, judgeRuns, parseRun, proofBody, writeProofCredit } from "../src/proof-credit.mjs";
import { tmpDir } from "./support/tmp.mjs";

const T0 = Date.parse("2027-01-01T00:00:00Z");
const a = (lane, outcome, account = "k1") => ({ lane, account, outcome });
const rec = (i, over = {}) => ({ ts: new Date(T0 + i * 1000).toISOString(), text: true, lane: "credit", credit_keys: 1, login_order: ["l1", "l2"], attempts: [a("credit", "ok")], ...over });
const job = (over) => parseRun(JSON.stringify(rec(1, over)));
const onLogin = { lane: "pool", attempts: [a("credit", "unavailable"), a("pool", "ok", "l1")] };

function place(root, name, records) {
	const dir = path.join(root, name);
	fs.mkdirSync(dir, { recursive: true });
	if (records) fs.writeFileSync(path.join(dir, "text-jobs-2027-01.jsonl"), `${records.map((r) => JSON.stringify(r)).join("\n")}\n`);
	return { name, dir };
}

test("a job on credit, or on a login after credit ran out, is ok", () => {
	assert.deepEqual(faults(job({})), []);
	assert.deepEqual(faults(job(onLogin)), []);
});

test("each fault makes the job count as not ok", () => {
	assert.deepEqual(faults(job({ lane: "pool", attempts: [a("pool", "ok", "l1")] })), ["login-over-credit"]);
	assert.deepEqual(faults(job({ lane: "codex", credit_keys: 0, attempts: [a("codex", "ok", "l1")] })), ["unasked-provider"]);
	assert.deepEqual(faults(job({ lane: "openai", credit_keys: 0, attempts: [a("openai", "ok", "key")] })), ["unasked-provider"]);
	assert.deepEqual(faults(job({ lane: "codex", provider: "codex", provider_asked: "flag", credit_keys: 0, attempts: [a("codex", "ok", "l1")] })), []);
	assert.deepEqual(faults(job({ lane: "pool", attempts: [a("credit", "unavailable"), a("pool", "usage_limit", "l2"), a("pool", "ok", "l1")] })), ["login-order"]);
	assert.deepEqual(faults(job({ lane: "pool", attempts: [a("reset", "claimed", "l1"), a("pool", "ok", "l1")] })), ["login-over-credit", "reset-rule"], "a reset before any credit key was tried");
	assert.deepEqual(faults(job({ lane: "pool", attempts: [a("credit", "unavailable"), a("pool", "ok", "l1"), a("reset", "claimed", "l2")] })), ["reset-rule"], "a reset after a job was answered");
	assert.deepEqual(faults(job({ lane: "pool", attempts: [a("credit", "unavailable"), a("pool", "usage_limit", "l1"), a("pool", "usage_limit", "l2"), a("reset", "claimed", "l1"), a("reset", "claimed", "l2")] })), ["reset-rule"], "two resets");
	assert.deepEqual(faults(job({ lane: "pool", attempts: [a("credit", "unavailable"), a("pool", "usage_limit", "l1"), a("pool", "usage_limit", "l2"), a("reset", "claimed", "l1"), a("pool", "ok", "l1")] })), []);
});

test("a line that is no text job of the rewrite is not judged", () => {
	assert.equal(parseRun("not json"), null);
	assert.equal(parseRun(JSON.stringify({ ts: rec(1).ts, lane: "pool", attempts: [] })), null, "an old line holds no text mark");
});

test("the newest 50 are judged; a run with no credit job or no move to a login gives no number", () => {
	const jobs = Array.from({ length: 60 }, (_, i) => parseRun(JSON.stringify(rec(i, i === 59 ? { lane: "pool", attempts: [a("pool", "ok", "l1")] } : i % 2 ? onLogin : {}))));
	const all = judgeRuns(jobs);
	assert.equal(all.items.length, 50);
	assert.equal(all.value, 49, "the newest job broke a rule");
	assert.equal(all.waiting, null);
	assert.deepEqual(all.items[0], { name: "job-1", ok: false });
	const noLogin = judgeRuns(Array.from({ length: 50 }, (_, i) => job({})).map((j, i) => ({ ...j, at: i })));
	assert.equal(noLogin.value, null);
	assert.match(noLogin.waiting, /no job moved to a login/);
	assert.match(judgeRuns([job({})]).waiting, /1 of 50/);
});

test("a source that cannot be read writes no number and says why", () => {
	const root = tmpDir("proof");
	const good = place(root, "a", Array.from({ length: 50 }, (_, i) => rec(i, i % 2 ? onLogin : {})));
	assert.equal(proofBody([good], T0).value, 50);
	const bad = proofBody([good, { name: "gone", dir: path.join(root, "missing") }], T0);
	assert.equal(bad.value, null);
	assert.match(bad.waiting, /gone: ENOENT/);
	assert.deepEqual(bad.items, []);
});

test("the tick writes proof-credit-first.json on the machine with an .outcome-factory folder, and nowhere else", async () => {
	const home = tmpDir("home");
	const state = path.join(home, "state");
	place(home, "state", Array.from({ length: 50 }, (_, i) => rec(i, i % 2 ? onLogin : {})));
	assert.equal(writeProofCredit({ home, stateDir: state }), null, "no .outcome-factory folder, no file");
	fs.mkdirSync(path.join(home, ".outcome-factory"));
	const env = { POOLSHARK_STATE_DIR: state, PATH: process.env.PATH };
	const proc = { argv: ["node", "poolshark", "tick", "--json"], env, out: "", err: "", exitCode: undefined, stdin: { isTTY: true }, once() {}, removeListener() {} };
	proc.stdout = { write: (t, cb) => ((proc.out += t), cb?.()) };
	proc.stderr = { write: (t) => (proc.err += t) };
	await run(proc, { env, home, updateExec: async () => ({ code: 0, stdout: "[]", stderr: "" }) });
	const j = JSON.parse(fs.readFileSync(path.join(home, ".outcome-factory", "poolshark", "proof-credit-first.json"), "utf8"));
	assert.ok(Number.isFinite(Date.parse(j.writtenAt)));
	assert.equal(j.items.length, 50);
	assert.equal(j.value, 50);
});

test("a credit place written with ~/ is read under the home folder", () => {
	const home = tmpDir("home");
	fs.mkdirSync(path.join(home, ".outcome-factory"));
	const state = path.join(home, "state");
	fs.mkdirSync(state);
	place(home, "x", Array.from({ length: 50 }, (_, i) => rec(i, i % 2 ? onLogin : {})));
	assert.equal(writeProofCredit({ home, stateDir: state, extra: ["~/x"] }).value, 50);
	assert.match(writeProofCredit({ home, stateDir: state, extra: ["~/missing"] }).waiting, /~\/missing: ENOENT/);
});
