import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { run } from "../src/cli.mjs";
import { judgeAsks, parseAsk, proofBody, writeProofTokens } from "../src/proof-tokens.mjs";
import { tmpDir } from "./support/tmp.mjs";

const T0 = Date.parse("2027-01-01T00:00:00Z");
const line = (i, group, event = "lend", extra = {}) => JSON.stringify({ at: new Date(T0 + i * 1000).toISOString(), event, group, ...extra });
const fill = (group, n, from = 0) => Array.from({ length: n }, (_, i) => line(from + i, group));

function place(root, name, lines) {
	const dir = path.join(root, name);
	fs.mkdirSync(dir, { recursive: true });
	if (lines) fs.writeFileSync(path.join(dir, "lend-log.jsonl"), `${lines.join("\n")}\n`);
	return { name, dir };
}

test("a fallback to a single login while a pool had room counts as not ok; one with no room is ok", () => {
	assert.equal(parseAsk(line(1, "github-reads", "fallback", { room: true })).ok, false);
	assert.equal(parseAsk(line(1, "github-reads", "fallback", { room: false })).ok, true);
	assert.equal(parseAsk(line(1, "pages")).ok, true);
	assert.equal(parseAsk(line(1, "github-merges", "lend", { repositories: ["a/b"] })), null, "a write lend is no read ask");
	const lines = [...fill("pages", 10), ...fill("github-reads", 9, 100), line(200, "github-reads", "fallback", { room: true })];
	const { value, items } = judgeAsks(lines.map(parseAsk));
	assert.equal(value, 19);
	assert.equal(items.length, 20);
	assert.deepEqual(items.filter((i) => !i.ok), [{ name: "github-1", ok: false }]);
});

test("only the newest 10 of each service are judged, across all places", () => {
	const root = tmpDir("proof");
	const a = place(root, "a", [line(1, "github-reads", "fallback", { room: true }), ...fill("github-reads", 5, 10), ...fill("pages", 10, 50)]);
	const b = place(root, "b", fill("github-reads", 5, 20));
	const body = proofBody([a, b], T0);
	assert.equal(body.value, 20, "the old fallback is older than the newest 10");
	assert.equal(body.waiting, null);
	assert.equal(body.items.length, 20);
});

test("a source that cannot be read writes no number and says why; too few asks also give none", () => {
	const root = tmpDir("proof");
	const a = place(root, "a", [...fill("pages", 10), ...fill("github-reads", 10)]);
	const gone = { name: "gone", dir: path.join(root, "missing") };
	const bad = proofBody([a, gone], T0);
	assert.equal(bad.value, null);
	assert.match(bad.waiting, /gone: ENOENT/);
	const few = proofBody([place(root, "c", fill("pages", 3))], T0);
	assert.equal(few.value, null);
	assert.match(few.waiting, /github has 0 of 10/);
});

test("the tick writes proof-tokens.json on the machine with an .outcome-factory folder, and nowhere else", async () => {
	const home = tmpDir("home");
	const state = path.join(home, "state");
	fs.mkdirSync(state);
	fs.writeFileSync(path.join(state, "lend-log.jsonl"), `${[...fill("pages", 10), ...fill("github-reads", 10)].join("\n")}\n`);
	assert.equal(writeProofTokens({ home, stateDir: state }), null, "no .outcome-factory folder, no file");
	fs.mkdirSync(path.join(home, ".outcome-factory"));
	const env = { POOLSHARK_STATE_DIR: state, PATH: process.env.PATH };
	const proc = { argv: ["node", "poolshark", "tick", "--json"], env, out: "", err: "", exitCode: undefined, stdin: { isTTY: true }, once() {}, removeListener() {} };
	proc.stdout = { write: (t, cb) => ((proc.out += t), cb?.()) };
	proc.stderr = { write: (t) => (proc.err += t) };
	await run(proc, { env, home, updateExec: async () => ({ code: 0, stdout: "[]", stderr: "" }) });
	const file = path.join(home, ".outcome-factory", "poolshark", "proof-tokens.json");
	const j = JSON.parse(fs.readFileSync(file, "utf8"));
	assert.equal(j.value, 20);
	assert.equal(j.items.length, 20);
	assert.ok(Number.isFinite(Date.parse(j.writtenAt)));
	assert.equal(j.waiting, null);
});

test("lend records a pool lend, a fallback with no room, and a fallback while a pool had room", async () => {
	const { lend } = await import("../src/sources/lend.mjs");
	const { createLinearGroups } = await import("../src/sources/linear-groups.mjs");
	const { standInSecrets } = await import("./support/env-secrets.mjs");
	const dir = tmpDir("lend");
	const records = [];
	const base = { groups: createLinearGroups({ file: "", fallback: { groups: { pages: ["APPONE"] }, default: "pages" } }), secrets: standInSecrets({}), stateFile: path.join(dir, "s.json"), now: () => T0, record: (r) => records.push(r) };
	await lend(undefined, { ...base, mint: async () => ({ token: "t", expiresInMs: 1000 }) });
	await assert.rejects(lend(undefined, { ...base, mint: async () => { throw new Error("refused"); } }));
	assert.deepEqual(records.map((r) => [r.event, r.room]), [["lend", undefined], ["fallback", true]]);
	fs.writeFileSync(base.stateFile, JSON.stringify({ leases: {}, budgets: { APPONE: { remaining: 0, resetAt: T0 + 60000 } } }));
	await assert.rejects(lend(undefined, { ...base, mint: async () => ({ token: "t" }) }));
	assert.equal(records[2].event, "fallback");
	assert.equal(records[2].room, false);
});

test("a place written with ~/ is read under the home folder; an unreadable one is named as written", () => {
	const home = tmpDir("home");
	fs.mkdirSync(path.join(home, ".outcome-factory"));
	const state = path.join(home, "state");
	fs.mkdirSync(state);
	place(home, "x", [...fill("pages", 10), ...fill("github-reads", 10)]);
	const ok = writeProofTokens({ home, stateDir: state, extra: ["~/x"] });
	assert.equal(ok.value, 20);
	assert.equal(ok.waiting, null);
	const bad = writeProofTokens({ home, stateDir: state, extra: ["~/missing"] });
	assert.equal(bad.value, null);
	assert.match(bad.waiting, /~\/missing: ENOENT/);
});

test("every proof writer called without home throws and writes nothing", async () => {
	const { writeProofBulk } = await import("../src/proof-bulk.mjs");
	const { writeProofCredit } = await import("../src/proof-credit.mjs");
	const { writeProofKeys } = await import("../src/proof-keys.mjs");
	const { writeProofTokens, writeProofFile } = await import("../src/proof-tokens.mjs");
	const secrets = { names: () => [], get: async () => null };
	assert.throws(() => writeProofTokens({ stateDir: "/x" }), /needs `home`/);
	assert.throws(() => writeProofBulk({ stateDir: "/x" }), /needs `home`/);
	assert.throws(() => writeProofCredit({ stateDir: "/x" }), /needs `home`/);
	assert.throws(() => writeProofFile(undefined, "f.json", {}), /needs `home`/);
	await assert.rejects(() => writeProofKeys({ secrets }), /needs `home`/);
});

test("a whole tick with a temporary home leaves the real home's .outcome-factory/poolshark folder as it was", async () => {
	const real = path.join(os.homedir(), ".outcome-factory", "poolshark");
	const look = () => {
		try {
			return fs.readdirSync(real).sort().map((n) => { const st = fs.statSync(path.join(real, n)); return [n, st.mtimeMs, st.size]; });
		} catch {
			return null;
		}
	};
	const before = look();
	const home = tmpDir("home");
	fs.mkdirSync(path.join(home, ".outcome-factory"));
	const state = tmpDir("state");
	const env = { POOLSHARK_STATE_DIR: state };
	const proc = { argv: ["node", "poolshark", "tick", "--json"], env, stdout: { write: (t, cb) => cb?.() }, stderr: { write() {} }, exitCode: undefined };
	await run(proc, { env, home, updateExec: async () => ({ code: 0, stdout: "[]", stderr: "" }) });
	assert.ok(fs.existsSync(path.join(home, ".outcome-factory", "poolshark", "proof-tokens.json")), "the tick wrote into the temporary home");
	assert.deepEqual(look(), before, "nothing under the real home changed");
});
