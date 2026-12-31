// The other-Mac-cut drill: ok when the job ran here alone, not ok when the same job id is on both Macs, and the route is
// restored when the job fails. Every step is made up; nothing real is cut.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { drillFault, runDrill } from "../../src/drill/index.mjs";
import { tmpDir } from "../support/tmp.mjs";

const AT = Date.UTC(2031, 5, 1, 12);

function rig({ job = async () => true, find = async () => false } = {}) {
	const calls = [];
	const file = path.join(tmpDir("drill"), "out", "drills.jsonl");
	const steps = {
		cutRoute: async () => calls.push("cut"),
		restoreRoute: async () => calls.push("restore"),
		runJob: async (id) => (calls.push(`run ${id}`), job(id)),
		findJob: async (id) => (calls.push(`find ${id}`), find(id)),
	};
	const go = () => runDrill({ steps, file, now: () => AT, newJob: () => "0123456789ab" });
	const lines = () => fs.readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
	return { calls, go, lines };
}

test("a job that ran here alone, with the other Mac cut off, writes an ok line", async () => {
	const r = rig();
	await r.go();
	assert.deepEqual(r.lines(), [{ drill: "other-mac-cut", ok: true, job: "0123456789ab", made: new Date(AT).toISOString() }]);
	assert.deepEqual(r.calls, ["cut", "run 0123456789ab", "restore", "find 0123456789ab"]);
});

test("the same job id on both Macs writes ok:false", async () => {
	const r = rig({ find: async () => true });
	const line = await r.go();
	assert.equal(line.ok, false);
	assert.equal(r.lines()[0].ok, false);
	assert.match(r.lines()[0].reason, /other Mac/);
});

test("the route is restored when the job fails or throws, and the line is not ok", async () => {
	for (const job of [async () => false, async () => { throw new Error("boom"); }]) {
		const r = rig({ job });
		await r.go();
		assert.deepEqual(r.calls.filter((c) => c === "cut" || c === "restore"), ["cut", "restore"]);
		assert.equal(r.lines()[0].ok, false);
		assert.ok(!r.calls.some((c) => c.startsWith("find")));
	}
});

test("a route that cannot be restored, or an other Mac that cannot be asked, is not ok", async () => {
	const r = rig({ find: async () => { throw new Error("no answer"); } });
	assert.equal((await r.go()).ok, false);
});

test("the settings block is checked", () => {
	const ok = { cutRoute: ["a"], restoreRoute: ["b"], runJob: ["c", "{job}"], findJob: ["d"] };
	assert.equal(drillFault(undefined), null);
	assert.equal(drillFault(ok), null);
	assert.match(drillFault({ ...ok, runJob: [] }), /runJob/);
	assert.match(drillFault({ ...ok, file: "relative" }), /absolute/);
});

test("the command writes the line and exits by it", async () => {
	const { run } = await import("../../src/cli.mjs");
	const dir = tmpDir("drill-cli");
	const file = path.join(dir, "drills.jsonl");
	fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ drill: { cutRoute: ["x"], restoreRoute: ["y"], runJob: ["z"], findJob: ["w"], file } }));
	for (const [find, code, ok] of [[false, 0, true], [true, 1, false]]) {
		const env = { POOLSHARK_STATE_DIR: dir };
		const p = { argv: ["node", "poolshark", "drill", "other-mac-cut", "--json"], env, out: "", err: "", exitCode: undefined, stdin: { isTTY: false }, once() {}, removeListener() {} };
		p.stdout = { write: (t, cb) => ((p.out += t), cb?.()) };
		p.stderr = { write: (t) => (p.err += t) };
		const code2 = await run(p, { env, drillSteps: { cutRoute: async () => {}, restoreRoute: async () => {}, runJob: async () => true, findJob: async () => find } });
		assert.equal(code2, code, p.err);
		assert.equal(JSON.parse(p.out).ok, ok);
	}
	assert.equal(fs.readFileSync(file, "utf8").trim().split("\n").length, 2);
});
