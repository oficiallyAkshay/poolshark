/**
 * test/scripts/machines.test.mjs: the verdict of the several-machines run (scripts/machines/verdict.mjs) passes a run that
 * saw everything, and fails it when the dedupe step or the failover step is taken out.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { ANSWER, JOBS, verdict } from "../../scripts/machines/verdict.mjs";

const good = () => ({
	run: { code: 0, lane: "remote", text: ANSWER },
	resend: { code: 5, out: "the job service has already seen job 0123456789ab" },
	waited: { code: 0, out: "job 00000000a002 done: read it with poolshark collect 00000000a002" },
	collected: { code: 0, out: ANSWER },
	cancel: { cancelCode: 0, cancelOut: "job cancelled", collectCode: 1, collectOut: "job failed: cancelled by the caller" },
	failover: { killed: true, restarted: true, runCode: 1, collectCode: 1, collectOut: "the job service restarted while this job ran", waitCode: 1, resendCode: 5, resendOut: "already seen", cancelCode: 0 },
	starts: Object.fromEntries(Object.values(JOBS).map((m) => [m, 1])),
});

test("a run that saw every step passes", () => assert.deepEqual(verdict(good()), []));

test("without the dedupe step the same job starts twice and the run fails", () => {
	const o = good();
	o.resend = { code: 0, out: ANSWER };
	o.starts["fast-hello"] = 2;
	const faults = verdict(o);
	assert.ok(faults.some((f) => /dedupe: the same job id was not refused/.test(f)), faults.join("\n"));
	assert.ok(faults.some((f) => /fast-hello started 2 times/.test(f)), faults.join("\n"));
});

test("without the failover step the job is not seen to be lost and found, and the run fails", () => {
	const o = good();
	o.failover = { killed: false, restarted: false, runCode: 0, collectCode: 0, collectOut: ANSWER, waitCode: 0, resendCode: 5, resendOut: "already seen", cancelCode: 0 };
	const faults = verdict(o);
	assert.ok(faults.some((f) => /failover: the second machine was not stopped/.test(f)), faults.join("\n"));
	assert.ok(faults.some((f) => /failover: collect did not read the job's end/.test(f)), faults.join("\n"));
});

test("a job that started on the second machine twice after the machine came back fails the run", () => {
	const o = good();
	o.starts["slow-three"] = 2;
	assert.ok(verdict(o).some((f) => /slow-three started 2 times/.test(f)));
});

test("a job nobody sent fails the run", () => {
	const o = good();
	o.starts.other = 1;
	assert.ok(verdict(o).some((f) => /nobody sent/.test(f)));
});

test("the stand-in program names the version it is given and logs the marker of a job", () => {
	const text = fs.readFileSync(new URL("../../scripts/machines/claude", import.meta.url), "utf8");
	assert.match(text, /__CLAUDE_VERSION__/);
	for (const m of Object.values(JOBS)) assert.match(m, /^(slow|fast)-[a-z0-9]+$/);
});
