import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { run } from "../../src/cli.mjs";
import { runJob } from "../../src/engine/router.mjs";
import { EXIT } from "../../src/engine/settings.mjs";
import { accountNames, applyMarks, dropMark, markFull, readMarks } from "../../src/engine/stand-in.mjs";
import { createKeyWalk } from "../../src/engine/keys.mjs";
import { fakeFetch, fakeVault, json, lockOpts, testConfig } from "./fixtures/helpers.mjs";
import { tmpDir } from "../support/tmp.mjs";

const NOW = Date.parse("2026-12-01T10:00:00Z");
const acct = (number, active = false) => ({ number, active, usageStatus: "ok", usageAgeSeconds: 0, usage: { fiveHour: { pct: 1 }, sevenDay: { pct: 1 } } });
const list = { activeAccountNumber: 1, accounts: [acct(1, true), acct(2), acct(3)] };

function poolRun(config, now) {
	const picked = [];
	const t = { now };
	const d = {
		config,
		keyWalk: createKeyWalk({ config, vault: fakeVault({ names: [], values: {} }), env: {}, now: () => t.now, lockOpts }),
		fetch: fakeFetch(() => json(200, {})),
		exec: async (cmd, args) => {
			if (cmd === config.cswapPath) return { code: 0, stdout: "", stderr: "" };
			picked.push(args.join(" "));
			return { code: 0, stdout: JSON.stringify({ type: "result", is_error: false, result: "ok" }), stderr: "" };
		},
		env: { PATH: "/bin" },
		now: () => t.now,
		sleep: async () => {},
		marker: () => {},
		lanes: { pool: async ({ step }) => (picked.push(step.account), { outcome: "ok", text: "ok", account: step.account }) },
		readPoolList: async () => list,
	};
	return { d, picked, t };
}
const job = { kind: "judgment", prompt: "p" };

test("a mark makes a run pick another account; the real list is not changed", async () => {
	const config = testConfig();
	const { d, picked } = poolRun(config, NOW);
	assert.equal((await runJob(job, d)).exitCode, EXIT.OK);
	assert.deepEqual(picked, [1]);
	markFull(config.stateDir, "1", 60_000, NOW);
	picked.length = 0;
	assert.equal((await runJob(job, d)).exitCode, EXIT.OK);
	assert.deepEqual(picked, [2]);
	assert.equal(list.accounts[0].usage.fiveHour.pct, 1);
	assert.equal(applyMarks(list, config.stateDir, NOW).accounts[0].usage.sevenDay.pct, 100);
});

test("clearing the mark makes the account picked again", async () => {
	const config = testConfig();
	const { d, picked } = poolRun(config, NOW);
	markFull(config.stateDir, "1", 60_000, NOW);
	await runJob(job, d);
	assert.equal(dropMark(config.stateDir, "1", NOW), true);
	assert.equal(dropMark(config.stateDir, "1", NOW), false);
	picked.length = 0;
	await runJob(job, d);
	assert.deepEqual(picked, [1]);
});

test("the mark clears by itself after its time limit", async () => {
	const config = testConfig();
	const { d, picked, t } = poolRun(config, NOW);
	markFull(config.stateDir, "1", 60_000, NOW);
	t.now = NOW + 59_000;
	await runJob(job, d);
	assert.deepEqual(picked, [2]);
	t.now = NOW + 60_000;
	picked.length = 0;
	await runJob(job, d);
	assert.deepEqual(picked, [1]);
	assert.deepEqual(readMarks(config.stateDir, t.now), {});
});

test("every account marked leaves no lane", async () => {
	const config = testConfig();
	const { d } = poolRun(config, NOW);
	for (const n of ["1", "2", "3"]) markFull(config.stateDir, n, 60_000, NOW);
	assert.equal((await runJob(job, d)).exitCode, EXIT.NO_LANE);
});

test("account names print as a JSON list, by name else number", () => {
	assert.deepEqual(accountNames(list), ["1", "2", "3"]);
	assert.deepEqual(accountNames({ accounts: [{ number: 4, name: "spare" }] }), ["spare"]);
	assert.deepEqual(accountNames(null), []);
});

function cli(argv, dir, deps = {}) {
	let out = "";
	let err = "";
	const proc = { argv: ["node", "poolshark", ...argv], env: { POOLSHARK_STATE_DIR: dir }, stdout: { write: (s, cb) => ((out += s), cb?.()) }, stderr: { write: (s) => (err += s) }, exitCode: undefined };
	return run(proc, { env: proc.env, home: dir, now: () => NOW, ...deps }).then(() => ({ code: proc.exitCode, out, err }));
}

test("the standin commands mark, clear and list names", async () => {
	const dir = tmpDir();
	fs.writeFileSync(path.join(dir, "config.json"), "{}\n");
	const full = await cli(["standin", "full", "2", "--for", "5m"], dir);
	assert.equal(full.code, 0, full.err);
	assert.deepEqual(readMarks(dir, NOW), { 2: NOW + 300_000 });
	const names = await cli(["standin", "names"], dir, { readPoolList: async () => list });
	assert.equal(names.out, '["1","2","3"]\n');
	const cleared = await cli(["standin", "clear", "2"], dir);
	assert.equal(cleared.code, 0, cleared.err);
	assert.deepEqual(readMarks(dir, NOW), {});
	assert.equal((await cli(["standin", "full", "2", "--for", "9h"], dir)).code, 2);
	assert.equal((await cli(["standin", "full"], dir)).code, 2);
});
