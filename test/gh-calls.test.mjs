// `poolshark gh calls`: the totals of the wrapper's call log, the login's share and the window that is longer than the log.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseLine, readCalls, summarize, summaryText } from "../src/gh-calls.mjs";
import { tmpDir } from "./support/tmp.mjs";

const NOW = 1_900_000_000_000;
const S = NOW / 1000;

function logDir(files) {
	const dir = tmpDir("poolshark-calls");
	for (const [name, lines] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), lines.join("\n") + "\n");
	return dir;
}

test("a line is read by its fields and a line of another shape is skipped", () => {
	assert.deepEqual(parseLine("1900000000 rest app:reader-1 -"), { at: 1900000000, kind: "rest", token: "app:reader-1", why: "" });
	assert.deepEqual(parseLine("1900000000 rest login ratelimit"), { at: 1900000000, kind: "rest", token: "login", why: "ratelimit" });
	for (const bad of ["", "x", "1900000000 nope login -", "1900000000 rest ghp_abc -", "1900000000 rest login why-not-listed"]) assert.equal(parseLine(bad), null, bad);
});

test("the totals by kind and token, the login's share, and the first line", () => {
	const dir = logDir({ "20300101": [`${S - 1000} rest login -`, `${S - 100} rest app:r1 -`, `${S - 90} rest login refused`, `${S - 80} merge merge -`, `${S - 70} update-branch login -`, `${S - 60} write own -`, "junk line", `${S - 50} pr-read app:r1 -`] });
	const s = summarize(readCalls(dir), { windowMs: 600_000, now: NOW });
	assert.equal(s.total, 6);
	assert.deepEqual(s.byKind, { rest: 2, merge: 1, "update-branch": 1, write: 1, "pr-read": 1 });
	assert.deepEqual(s.byToken, { "app:r1": 2, login: 2, merge: 1, own: 1 });
	assert.deepEqual(s.byWhy, { refused: 1 });
	assert.equal(s.loginPercent, 33.3);
	assert.equal(s.first, new Date((S - 1000) * 1000).toISOString());
	assert.equal(s.complete, true);
	assert.match(summaryText(s, "10m"), /login share: 33.3%/);
});

test("a window that starts before the first line is reported as incomplete", () => {
	const dir = logDir({ "20300101": [`${S - 600} rest login -`, `${S - 10} rest app:r1 -`] });
	const calls = readCalls(dir);
	const s = summarize(calls, { windowMs: 24 * 3_600_000, now: NOW });
	assert.equal(s.complete, false);
	assert.equal(s.total, 2);
	assert.match(summaryText(s, "24h"), /this window is incomplete/);
	assert.match(summaryText(s, "24h"), /first line is at 20/);
	assert.equal(summarize(calls, { windowMs: 300_000, now: NOW }).complete, true, "a window that starts after the first line is complete");
});

test("an empty or missing log is incomplete and holds no line", () => {
	const s = summarize(readCalls(path.join(os.tmpdir(), "poolshark-no-such-folder")), { windowMs: 60_000, now: NOW });
	assert.deepEqual([s.total, s.complete, s.first, s.loginPercent], [0, false, null, null]);
	assert.match(summaryText(s, "1m"), /the log holds no line/);
});
