import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { ALARM_OUTCOMES, alarmOutcome, appendEvent, EVENT_OUTCOMES, eventFile, makeEvent, readEvents } from "../../src/engine/events.mjs";
import { tmpDir } from "./fixtures/helpers.mjs";

const NOW = Date.parse("2026-11-16T23:59:59Z");

test("an event is typed, names its caller and lands in the UTC day's file", async () => {
	const dir = path.join(tmpDir("events"), "e");
	assert.equal(await appendEvent(dir, { caller: "book-pass", lane: "batch", outcome: "pending", tokens: { input_tokens: 4, output_tokens: 1 }, costUsd: 0.01, status: 200, detail: "x".repeat(300) }, NOW), true);
	assert.equal(eventFile(dir, NOW), path.join(dir, "2026-11-16.jsonl"));
	const [e] = await readEvents(dir, NOW);
	assert.deepEqual(
		{ ...e, detail: e.detail.length },
		{ at: "2026-11-16T23:59:59.000Z", type: "credit", caller: "book-pass", lane: "batch", outcome: "pending", result: "pending", status: 200, key: null, key_source: null, input_tokens: 4, output_tokens: 1, reported_cost_usd: 0.01, detail: 200 },
	);
});

test("no record carries an estimated cost", () => {
	const e = makeEvent({ caller: "c", lane: "credit", outcome: "ok", costUsd: 0.5 }, NOW);
	assert.equal(Object.keys(e).some((k) => /estimat/.test(k)), false);
	assert.equal(e.reported_cost_usd, 0.5);
});

test("a bad lane or outcome is refused; a bad caller becomes unknown", async () => {
	assert.throws(() => makeEvent({ lane: "pool", outcome: "ok" }, NOW), /lane pool/);
	assert.throws(() => makeEvent({ lane: "credit", outcome: "fine" }, NOW), /outcome fine/);
	assert.equal(makeEvent({ caller: "has space", lane: "agent", outcome: "ok" }, NOW).caller, "unknown");
	const dir = tmpDir("events");
	assert.equal(await appendEvent(dir, { lane: "pool", outcome: "ok" }, NOW), false, "a bad event is not written and does not throw");
	assert.deepEqual(fs.readdirSync(dir), []);
});

test("reading skips bad lines and a missing day", async () => {
	const dir = tmpDir("events");
	fs.writeFileSync(eventFile(dir, NOW), `{bad\n${JSON.stringify({ v: 1 })}\n\n`);
	assert.deepEqual(await readEvents(dir, NOW), [{ v: 1 }]);
	assert.deepEqual(await readEvents(dir, NOW + 86_400_000), []);
});

test("the event line follows the install job's credit-event contract", () => {
	const e = makeEvent({ caller: "c", lane: "agent", outcome: "rejected", key: "K" }, NOW);
	assert.deepEqual([e.at, e.type, e.caller, e.lane, e.outcome, e.result], ["2026-11-16T23:59:59.000Z", "credit", "c", "agent", "key-refused", "rejected"]);
	const words = { ok: "ok", rejected: "key-refused", crash: "crash", transient: "rate-limited", unknown: "network", spent: "spent", pending: "pending", "not-covered": "not-covered", settled: "job-failed", error: "job-failed", "bad-envelope": "job-failed" };
	for (const [mine, theirs] of Object.entries(words)) assert.equal(alarmOutcome({ outcome: mine }), theirs, mine);
	assert.equal(alarmOutcome({ outcome: "refused" }), "network", "a refusal before the send, or a deadline");
	assert.equal(alarmOutcome({ outcome: "refused", status: 404 }), "job-failed", "the API refused the request itself");
	assert.equal(alarmOutcome({ outcome: "ok", caller: "collect" }), "collect", "collect polls never count");
	for (const mine of EVENT_OUTCOMES) assert.ok(ALARM_OUTCOMES.includes(alarmOutcome({ outcome: mine })), mine);
});

test("appendEvent is the one checked writer: each type goes through its maker, an unknown or bad one writes nothing", async () => {
	const dir = tmpDir();
	assert.equal(await appendEvent(dir, { type: "claim", account: 2, grant: "g", rule: 1, outcome: "reset", requestId: "r1" }, NOW), true);
	assert.equal(await appendEvent(dir, { type: "warning", kind: "secret-not-read", detail: "x".repeat(300) }, NOW), true);
	assert.equal(await appendEvent(dir, { type: "reset-request", id: "q1", account: 2, weeklyPct: 90 }, NOW), true);
	assert.equal(await appendEvent(dir, { type: "warning", kind: "Bad Kind" }, NOW), false);
	assert.equal(await appendEvent(dir, { type: "claim", account: 2 }, NOW), false);
	assert.equal(await appendEvent(dir, { type: "mystery" }, NOW), false);
	const ev = await readEvents(dir, NOW);
	assert.deepEqual(ev.map((e) => e.type), ["claim", "warning", "reset-request"]);
	assert.equal(ev[0].account, 2);
	assert.equal(ev[1].detail.length, 200);
	assert.equal(ev[2].weekly_pct, 90);
});
