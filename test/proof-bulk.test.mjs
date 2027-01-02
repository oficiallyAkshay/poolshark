import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { run } from "../src/cli.mjs";
import { bulkBody, judgeBulk, parseBulk, writeProofBulk } from "../src/proof-bulk.mjs";
import { tmpDir } from "./support/tmp.mjs";

const T0 = Date.parse("2027-01-01T00:00:00Z");
const rec = (i, extra = {}) => JSON.stringify({ ts: new Date(T0 + i * 1000).toISOString(), batchable: true, lane: "batch", batch_id: `b${i}`, exit_code: 0, is_error: false, ...extra });
const fill = (n, from = 0) => Array.from({ length: n }, (_, i) => rec(from + i));
const place = (root, name, lines) => {
	const dir = path.join(root, name);
	fs.mkdirSync(dir, { recursive: true });
	if (lines) fs.writeFileSync(path.join(dir, "runs-2027-01.jsonl"), `${lines.join("\n")}\n`);
	return { name, dir };
};

test("a bulk job sent to the normal API counts as not ok; a pending or uncollected one too", () => {
	assert.equal(parseBulk(rec(1)).ok, true);
	assert.equal(parseBulk(rec(1, { lane: "credit", batch_id: null })).ok, false);
	assert.equal(parseBulk(rec(1, { lane: "agent" })).ok, false);
	assert.equal(parseBulk(rec(1, { exit_code: 4 })).ok, false);
	assert.equal(parseBulk(rec(1, { batchable: false })), null);
	const { value, items } = judgeBulk([...fill(9), rec(50, { lane: "credit", batch_id: null })].map(parseBulk));
	assert.equal(value, 9);
	assert.deepEqual(items.filter((i) => !i.ok), [{ name: "bulk-1", ok: false }]);
});

test("only the newest 10 bulk jobs are judged, across places", () => {
	const root = tmpDir("bulk");
	const a = place(root, "a", [rec(1, { lane: "credit", batch_id: null }), ...fill(5, 10)]);
	const b = place(root, "b", fill(5, 20));
	const body = bulkBody([a, b], T0);
	assert.equal(body.value, 10);
	assert.equal(body.waiting, null);
});

test("a source that cannot be read writes no number and says why; too few jobs also give none", () => {
	const root = tmpDir("bulk");
	const a = place(root, "a", fill(10));
	const bad = bulkBody([a, { name: "gone", dir: path.join(root, "missing") }], T0);
	assert.equal(bad.value, null);
	assert.match(bad.waiting, /gone: ENOENT/);
	const few = bulkBody([place(root, "c", fill(3))], T0);
	assert.equal(few.value, null);
	assert.match(few.waiting, /3 of 10/);
});

test("the tick writes proof-bulk.json on the machine with an .outcome-factory folder, and nowhere else", async () => {
	const home = tmpDir("home");
	const state = path.join(home, "state");
	place(home, "state", fill(10));
	assert.equal(writeProofBulk({ home, stateDir: state }), null);
	fs.mkdirSync(path.join(home, ".outcome-factory"));
	const env = { POOLSHARK_STATE_DIR: state, PATH: process.env.PATH };
	const proc = { argv: ["node", "poolshark", "tick", "--json"], env, out: "", err: "", exitCode: undefined, stdin: { isTTY: true }, once() {}, removeListener() {} };
	proc.stdout = { write: (t, cb) => ((proc.out += t), cb?.()) };
	proc.stderr = { write: (t) => (proc.err += t) };
	await run(proc, { env, home, updateExec: async () => ({ code: 0, stdout: "[]", stderr: "" }) });
	const j = JSON.parse(fs.readFileSync(path.join(home, ".outcome-factory", "poolshark", "proof-bulk.json"), "utf8"));
	assert.equal(j.value, 10);
	assert.equal(j.items.length, 10);
	assert.equal(j.waiting, null);
});

test("too few bulk jobs says how many run records were read and none were sent with --batchable", () => {
	const root = tmpDir("bulk");
	const none = place(root, "n", [rec(1, { batchable: false }), rec(2, { batchable: false })]);
	assert.match(bulkBody([none], T0).waiting, /^too few bulk jobs recorded: 0 of 10 \(2 run records in 1 files, 2 not sent with --batchable\)$/);
	assert.match(bulkBody([place(root, "e", [])], T0).waiting, /0 of 10 \(0 run records in 1 files/);
});

test("a bulk place written with ~/ is read under the home folder", () => {
	const home = tmpDir("home");
	fs.mkdirSync(path.join(home, ".outcome-factory"));
	const state = path.join(home, "state");
	fs.mkdirSync(state);
	place(home, "x", fill(10));
	assert.equal(writeProofBulk({ home, stateDir: state, extra: ["~/x"] }).value, 10);
	assert.match(writeProofBulk({ home, stateDir: state, extra: ["~/missing"] }).waiting, /~\/missing: ENOENT/);
});
