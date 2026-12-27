import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { batchHash, collectIntent, collectOldBatch, DONE_KEEP_MS, intentId, listIntents, pruneIntents, readIntent, runBatch, SETTLE_AFTER_MS, WINDOW_MS } from "../../src/runners/batch.mjs";
import { createKeyWalk } from "../../src/engine/keys.mjs";
import { runJob } from "../../src/engine/router.mjs";
import { EXIT } from "../../src/engine/settings.mjs";
import { KEY_A, KEY_B, apiError, fakeFetch, fakeVault, json, lockOpts, message, preSocket, testConfig } from "../engine/fixtures/helpers.mjs";

const T0 = Date.parse("2026-11-16T10:00:00Z");
const JOB = { model: "model-main", prompt: "classify these", maxTokens: 100 };
const KEYS = [
	{ id: KEY_A, value: "value-a" },
	{ id: KEY_B, value: "value-b" },
];

/** A fake batch API. Listed batches carry no custom_id, as the real list does; results do. */
function batchApi(clock) {
	const api = { batches: [], submits: 0, end: true, resultType: "succeeded", text: "answer", onSubmit: null, failList: false, failRead: false, resultsHost: "https://api.anthropic.com" };
	api.add = ({ customId, created = clock.t, ended = true, type = "succeeded", key = "value-a", text = "answer", stop = "end_turn", counts = 1 }) => {
		const id = `msgbatch_${api.batches.length + 1}`;
		api.batches.unshift({ id, key, customId, created_at: new Date(created).toISOString(), processing_status: ended ? "ended" : "in_progress", request_counts: { processing: ended ? 0 : counts, succeeded: ended ? counts : 0, errored: 0, canceled: 0, expired: 0 }, type, text, stop });
		return id;
	};
	const view = (b) => ({ id: b.id, type: "message_batch", created_at: b.created_at, processing_status: b.processing_status, request_counts: b.request_counts, results_url: `${api.resultsHost}/v1/messages/batches/${b.id}/results` });
	api.fetch = fakeFetch((url, init) => {
		const u = new URL(url);
		const key = init.headers["x-api-key"];
		if (init.method === "POST" && u.pathname === "/v1/messages/batches") {
			api.submits++;
			if (api.onSubmit) return api.onSubmit(init);
			const body = JSON.parse(init.body);
			const id = api.add({ customId: body.requests[0].custom_id, ended: api.end, type: api.resultType, key, text: api.text });
			return json(200, view(api.batches.find((b) => b.id === id)));
		}
		if (u.pathname === "/v1/messages/batches") {
			if (api.failList) return apiError(500, "api_error", "list broke");
			const data = api.batches.filter((b) => b.key === key).map(view);
			return json(200, { data, has_more: false, first_id: data[0]?.id ?? null, last_id: data.at(-1)?.id ?? null });
		}
		const m = /^\/v1\/messages\/batches\/([^/]+)(\/results)?$/.exec(u.pathname);
		const b = api.batches.find((x) => x.id === m?.[1]);
		if (!b) return apiError(404, "not_found_error", "no batch");
		if (api.failRead) return apiError(500, "api_error", "read broke");
		if (!m[2]) return json(200, view(b));
		const result = b.type === "succeeded" ? { type: "succeeded", message: { ...message(b.text), stop_reason: b.stop, content: b.text ? [{ type: "text", text: b.text }] : [] } } : { type: b.type };
		return new Response(`${JSON.stringify({ custom_id: b.customId, result })}\n`, { status: 200 });
	});
	return api;
}

function setup(over = {}) {
	const config = over.config ?? testConfig({ macId: "mac-one" });
	const clock = { t: T0 };
	const api = batchApi(clock);
	const events = [];
	const run = (job = JOB, extra = {}) =>
		runBatch({ config, keys: extra.keys ?? KEYS, job, fetch: api.fetch, marker: () => {}, event: async (e) => events.push(e), now: () => clock.t, sleep: async (ms) => (clock.t += ms), batchTimeoutMs: extra.timeoutMs ?? 60_000, lockOpts });
	const collect = (id, extra = {}) => collectIntent({ config, id, keys: extra.keys ?? KEYS, fetch: api.fetch, marker: () => {}, event: async (e) => events.push(e), now: () => clock.t, sleep: async (ms) => (clock.t += ms), timeoutMs: extra.timeoutMs ?? 0, lockOpts });
	const id = intentId(config, batchHash(JOB));
	const writeIntent = (fields) => {
		fs.mkdirSync(path.join(config.stateDir, "batch-intents"), { recursive: true });
		fs.writeFileSync(path.join(config.stateDir, "batch-intents", `${id}.json`), JSON.stringify({ v: 1, id, hash: batchHash(JOB), model: JOB.model, mac: config.macId, key: KEY_A, at: T0, batchId: null, resubmits: 0, state: "open", ...fields }));
	};
	return { config, clock, api, events, run, collect, id, writeIntent };
}

test("the custom_id is the Mac id and the first 40 hex of the request hash", () => {
	const { id, config } = setup();
	assert.match(id, /^mac-one-[0-9a-f]{40}$/);
	assert.equal(intentId(testConfig({ macId: "a".repeat(23) }), "f".repeat(64)).length, 64);
	assert.notEqual(batchHash(JOB), batchHash({ ...JOB, prompt: "other" }));
	assert.equal(config.macId, "mac-one");
});

test("a batch job submits once, reads its result and keeps it for the caller's next run", async () => {
	const s = setup();
	const v = await s.run();
	assert.equal(v.outcome, "ok");
	assert.equal(v.text, "answer");
	assert.equal(v.intentId, s.id);
	const body = s.api.fetch.calls.find((c) => c.body?.requests).body;
	assert.equal(body.requests[0].custom_id, s.id);
	assert.deepEqual(body.requests[0].params.cache_control, { type: "ephemeral", ttl: "1h" });
	const again = await s.run();
	assert.equal(again.text, "answer");
	assert.equal(s.api.submits, 1, "the kept result answers without a send");
	assert.equal((await readIntent(s.config, s.id)).state, "done");
	s.clock.t += 25 * 60 * 60 * 1000;
	await s.run();
	assert.equal(s.api.submits, 2, "after 24 hours the request runs again");
});

test("a batch submit timeout starts no credit run", async () => {
	const s = setup();
	s.api.onSubmit = () => {
		throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
	};
	const vault = fakeVault({ names: [KEY_A], values: { [KEY_A]: "value-a" } });
	const r = await runJob(
		{ kind: "mechanical", prompt: JOB.prompt, model: JOB.model, maxTokens: 100, batchable: true },
		{ config: s.config, keyWalk: createKeyWalk({ config: s.config, vault, env: {}, lockOpts }), fetch: s.api.fetch, env: {}, now: () => s.clock.t, sleep: async () => {}, marker: () => {}, lockOpts, readPoolList: async () => ({ activeAccountNumber: 1, accounts: [{ number: 1, usageStatus: "ok", usage: { fiveHour: { pct: 99 }, sevenDay: { pct: 1 } } }] }), exec: async () => assert.fail("no pool run") },
	);
	assert.equal(r.exitCode, EXIT.PENDING);
	assert.equal(r.intentId, s.id);
	assert.equal(s.api.fetch.calls.filter((c) => c.url.endsWith("/v1/messages")).length, 0, "no credit call");
	assert.equal((await readIntent(s.config, s.id)).batchId, null, "the intent stays");
});

test("a crash after submit never pays twice", async () => {
	const s = setup();
	s.writeIntent({});
	s.api.add({ customId: s.id, created: T0 + 1000 });
	s.clock.t = T0 + 30_000;
	const v = await s.run();
	assert.equal(v.outcome, "ok");
	assert.equal(s.api.submits, 0);
	assert.equal((await readIntent(s.config, s.id)).batchId, "msgbatch_1");
});

test("a caller restart collects instead of submitting again", async () => {
	const s = setup();
	s.api.end = false;
	const first = await s.run(JOB, { timeoutMs: 0 });
	assert.equal(first.outcome, "pending");
	s.api.batches[0].processing_status = "ended";
	const second = await s.run();
	assert.equal(second.outcome, "ok");
	assert.equal(s.api.submits, 1);
});

test("a candidate still in progress keeps the intent pending", async () => {
	const s = setup();
	s.writeIntent({});
	s.api.add({ customId: s.id, created: T0 + 1000, ended: false });
	assert.equal((await s.run()).outcome, "pending");
	assert.equal(s.api.submits, 0);
});

test("an errored batch is not adopted; it is resubmitted once after the window", async () => {
	const s = setup();
	s.writeIntent({});
	s.api.add({ customId: s.id, created: T0 + 1000, type: "errored" });
	s.clock.t = T0 + 30_000;
	assert.equal((await s.run()).outcome, "pending", "inside the window nothing is resubmitted");
	assert.equal(s.api.submits, 0);
	s.clock.t = T0 + 60_000 + WINDOW_MS + 1;
	const v = await s.run();
	assert.equal(v.outcome, "ok");
	assert.equal(s.api.submits, 1);
	assert.equal((await readIntent(s.config, s.id)).resubmits, 1);
});

test("another Mac's batch is not adopted", async () => {
	const s = setup();
	s.writeIntent({});
	s.api.add({ customId: `mac-two-${batchHash(JOB).slice(0, 40)}`, created: T0 + 1000 });
	s.clock.t = T0 + 60_000 + WINDOW_MS + 1;
	await s.run();
	assert.equal(s.api.submits, 1, "no match: one resubmit");
	assert.equal(s.api.batches[0].customId, s.id);
});

test("a Mac clock 2 seconds ahead still adopts its batch", async () => {
	const s = setup();
	s.writeIntent({ at: T0 + 2000 });
	s.api.add({ customId: s.id, created: T0 });
	s.clock.t = T0 + 10_000;
	assert.equal((await s.run()).outcome, "ok");
	assert.equal(s.api.submits, 0);
});

test("no candidate after the window resubmits exactly once", async () => {
	const s = setup();
	s.writeIntent({});
	s.api.add({ customId: "older", created: T0 - WINDOW_MS - 1 });
	s.api.add({ customId: "two-requests", created: T0 + 1000, counts: 2 });
	s.clock.t = T0 + 10_000;
	assert.equal((await s.run()).outcome, "pending");
	s.clock.t = T0 + 60_000 + WINDOW_MS + 1;
	s.api.onSubmit = () => {
		throw Object.assign(new Error("reset"), { cause: { code: "ECONNRESET" } });
	};
	assert.equal((await s.run()).outcome, "pending");
	assert.equal(s.api.submits, 1);
	s.clock.t += 60_000 + WINDOW_MS + 1;
	const third = await s.run();
	assert.equal(third.outcome, "error");
	assert.equal(s.api.submits, 1, "never a second resubmit");
	assert.equal((await readIntent(s.config, s.id)).state, "failed");
});

test("a list error never resubmits", async () => {
	const s = setup();
	s.writeIntent({});
	s.api.failList = true;
	s.clock.t = T0 + 60 * 60_000;
	const v = await s.run();
	assert.equal(v.outcome, "pending");
	assert.match(v.detail, /nothing was resubmitted/);
	assert.equal(s.api.submits, 0);
});

test("adoption leaves out a batch another intent already names", async () => {
	const s = setup();
	s.writeIntent({});
	const taken = s.api.add({ customId: s.id, created: T0 + 1000 });
	fs.writeFileSync(path.join(s.config.stateDir, "batch-intents", "mac-one-other.json"), JSON.stringify({ id: "mac-one-other", batchId: taken, state: "open" }));
	fs.writeFileSync(path.join(s.config.stateDir, "batch-intents", "broken.json"), "{bad");
	s.clock.t = T0 + 30_000;
	assert.equal((await s.run()).outcome, "pending");
	assert.equal(s.api.submits, 0);
	assert.equal((await listIntents(s.config)).length, 2);
});

test("two runs never resubmit it twice", async () => {
	const s = setup();
	const [a, b] = await Promise.all([s.run(), s.run()]);
	assert.equal(a.outcome, "ok");
	assert.equal(b.outcome, "ok");
	assert.equal(s.api.submits, 1);
});

test("a spent key moves to the next; all refused is unavailable; a plain 400 is an error", async () => {
	const s = setup();
	s.api.onSubmit = (init) => (init.headers["x-api-key"] === "value-a" ? apiError(402, "billing_error", "credit balance is too low") : apiError(401, "authentication_error", "bad"));
	assert.deepEqual(await s.run(), { outcome: "unavailable", detail: "batch: rejected" });
	assert.equal(s.api.submits, 2);
	assert.equal(await readIntent(s.config, s.id), null, "a refused submit leaves no intent");
	s.api.onSubmit = () => apiError(400, "invalid_request_error", "bad");
	assert.equal((await s.run()).outcome, "error");
	s.api.onSubmit = () => {
		throw preSocket();
	};
	assert.deepEqual(await s.run(), { outcome: "unavailable", detail: "batch: no connection" });
	assert.deepEqual(await s.run(JOB, { keys: [] }), { outcome: "unavailable", detail: "batch: no usable key" });
	s.api.onSubmit = () => json(200, { id: "has space" });
	assert.equal((await s.run()).outcome, "pending", "an accepted submit with no id keeps the intent for adoption");
});

test("a request that ended errored is not billed and leaves the job to the next lane", async () => {
	const s = setup();
	s.api.resultType = "expired";
	const v = await s.run();
	assert.equal(v.outcome, "error");
	assert.match(v.detail, /ended expired \(not billed\)/);
	assert.equal(await readIntent(s.config, s.id), null);
});

test("a settled batch is not re-sent on the stage's next run", async () => {
	const s = setup();
	s.api.text = "";
	s.api.onSubmit = null;
	const orig = s.api.add;
	s.api.add = (o) => orig({ ...o, stop: "max_tokens" });
	const first = await s.run();
	assert.equal(first.settled, true);
	const second = await s.run();
	assert.equal(second.settled, true);
	assert.equal(s.api.submits, 1);
});

test("unreadable batches and results stay pending; a foreign results host is refused", async () => {
	const s = setup();
	s.api.end = false;
	await s.run(JOB, { timeoutMs: 0 });
	s.api.failRead = true;
	assert.equal((await s.run()).outcome, "pending");
	s.api.failRead = false;
	s.api.batches[0].processing_status = "ended";
	s.api.resultsHost = "https://elsewhere.example";
	assert.match((await s.run()).detail, /not on the API host/);
	const t = setup();
	t.writeIntent({});
	t.api.add({ customId: t.id, created: T0 + 1000 });
	t.api.resultsHost = "https://elsewhere.example";
	t.clock.t = T0 + 10_000;
	assert.match((await t.run()).detail, /results could not be read/);
	const u = setup();
	u.writeIntent({ batchId: "msgbatch_9", key: "GONE_KEY" });
	assert.match((await u.run()).detail, /key GONE_KEY is not listed/);
	const w = setup();
	w.writeIntent({ key: "GONE_KEY" });
	assert.match((await w.run()).detail, /key GONE_KEY is not listed/);
});

test("a held request lock is pending, not a second submit", async () => {
	const s = setup();
	fs.mkdirSync(path.join(s.config.stateDir, "batch-intents"), { recursive: true });
	fs.writeFileSync(path.join(s.config.stateDir, "batch-intents", `${s.id}.lock`), JSON.stringify({ pid: process.pid, start: "s1", boot: "b1" }));
	const v = await runBatch({ config: s.config, keys: KEYS, job: JOB, fetch: s.api.fetch, marker: () => {}, event: async () => {}, now: () => s.clock.t, lockOpts: { ...lockOpts, waitMs: 10 } });
	assert.equal(v.outcome, "pending");
	assert.equal(s.api.submits, 0);
});

test("collect reads a kept result, a known batch, or settles an old intent with a reason", async () => {
	const s = setup();
	assert.equal((await s.collect("mac-one-0000000000000000000000000000000000000000")).outcome, "unknown-id");
	s.api.end = false;
	await s.run(JOB, { timeoutMs: 0 });
	assert.equal((await s.collect(s.id)).outcome, "pending");
	s.api.batches[0].processing_status = "ended";
	assert.equal((await s.collect(s.id)).text, "answer");
	assert.equal((await s.collect(s.id)).text, "answer", "a done intent answers again");
	const gone = setup();
	gone.writeIntent({ key: "GONE_KEY", batchId: "msgbatch_1" });
	assert.equal((await gone.collect(gone.id)).outcome, "pending");
	gone.clock.t = T0 + SETTLE_AFTER_MS + 1;
	assert.match((await gone.collect(gone.id)).detail, /gone from the vault/);
	assert.match((await gone.collect(gone.id)).detail, /gone from the vault/, "a failed intent keeps its reason");
	const lost = setup();
	lost.writeIntent({});
	lost.api.failList = true;
	lost.clock.t = T0 + SETTLE_AFTER_MS + 1;
	assert.match((await lost.collect(lost.id)).detail, /past batch expiry/);
	const known = setup();
	known.writeIntent({});
	known.api.add({ customId: known.id, created: T0 + 1000 });
	known.clock.t = T0 + 5000;
	assert.equal((await known.collect(known.id)).outcome, "ok");
});

test("an old batch is collected from the old state file, which is never written", async () => {
	const s = setup();
	const oldFile = path.join(s.config.stateDir, "..", "old-state.json");
	fs.writeFileSync(oldFile, JSON.stringify({ version: 1, batches: { msgbatch_1: { key_item: { id: KEY_A } } } }));
	const config = testConfig({ macId: "mac-one", oldStateFile: path.resolve(oldFile), oldBatchCustomId: "old-1", stateDir: s.config.stateDir, eventsDir: s.config.eventsDir });
	s.api.add({ customId: "old-1", created: T0, ended: false });
	const before = fs.statSync(oldFile).mtimeMs;
	const ask = (batchId, extra = {}) => collectOldBatch({ config, batchId, keys: extra.keys ?? KEYS, fetch: s.api.fetch, marker: () => {}, event: async () => {}, now: () => s.clock.t, sleep: async (ms) => (s.clock.t += ms), timeoutMs: extra.timeoutMs ?? 0 });
	assert.equal((await ask("msgbatch_1")).outcome, "pending");
	s.api.batches[0].processing_status = "ended";
	assert.equal((await ask("msgbatch_1")).text, "answer");
	assert.equal(fs.statSync(oldFile).mtimeMs, before);
	assert.equal((await ask("msgbatch_404")).outcome, "unknown-id");
	assert.match((await ask("msgbatch_1", { keys: [] })).detail, /not listed now/);
	s.api.batches[0].type = "errored";
	assert.match((await ask("msgbatch_1")).detail, /ended errored/);
	s.api.failRead = true;
	assert.match((await ask("msgbatch_1")).detail, /could not be read/);
	assert.equal((await collectOldBatch({ config: s.config, batchId: "msgbatch_1", keys: KEYS })).outcome, "unknown-id", "no old state file configured");
	const missing = testConfig({ oldStateFile: path.join(s.config.stateDir, "absent.json"), oldBatchCustomId: "old-1" });
	assert.equal((await collectOldBatch({ config: missing, batchId: "msgbatch_1", keys: KEYS })).outcome, "unknown-id");
	s.api.failRead = false;
	s.api.batches[0].processing_status = "in_progress";
	assert.equal((await ask("msgbatch_1", { timeoutMs: 30_000 })).outcome, "pending", "waits up to the timeout");
});

test("a run waits for its batch up to the batch timeout, and no intents folder lists none", async () => {
	const s = setup();
	assert.deepEqual(await listIntents(s.config), []);
	s.api.end = false;
	const v = await s.run(JOB, { timeoutMs: 30_000 });
	assert.equal(v.outcome, "pending");
	assert.equal(s.clock.t, T0 + 30_000, "polled until the timeout");
	assert.ok(s.api.fetch.calls.filter((c) => /batches\/msgbatch_1$/.test(c.url)).length >= 2);
});

test("pruneIntents deletes a done, failed, malformed or empty intent file older than DONE_KEEP_MS; listIntents deletes nothing", async () => {
	const { config } = setup();
	const dir = path.join(config.stateDir, "batch-intents");
	fs.mkdirSync(dir, { recursive: true });
	const old = (Date.now() - DONE_KEEP_MS - 60_000) / 1000;
	const put = (id, state, aged, text = JSON.stringify({ v: 1, id, state, at: T0, doneAt: T0 })) => {
		const file = path.join(dir, `${id}.json`);
		fs.writeFileSync(file, text);
		if (aged) fs.utimesSync(file, old, old);
	};
	put("mac-one-old-done", "done", true);
	put("mac-one-old-failed", "failed", true);
	put("mac-one-old-open", "open", true);
	put("mac-one-new-done", "done", false);
	put("mac-one-new-failed", "failed", false);
	put("mac-one-old-broken", null, true, "{not json");
	put("mac-one-old-empty", null, true, "");
	put("mac-one-new-broken", null, false, "{not json");
	const all = fs.readdirSync(dir).sort();
	assert.equal((await listIntents(config)).length, 5, "the unreadable files are not listed");
	assert.deepEqual(fs.readdirSync(dir).sort(), all, "listing deletes nothing");
	assert.equal(await pruneIntents(config), 4);
	assert.deepEqual(fs.readdirSync(dir).sort(), ["mac-one-new-broken.json", "mac-one-new-done.json", "mac-one-new-failed.json", "mac-one-old-open.json"]);
	const { config: empty } = setup();
	assert.equal(await pruneIntents(empty), 0, "no intents folder prunes nothing");
});

test("collect on an open intent with no batch past its window sends no request and keeps the intent", async () => {
	const s = setup();
	s.writeIntent({});
	s.clock.t = T0 + WINDOW_MS * 3;
	const r = await s.collect(s.id);
	assert.equal(r.outcome, "pending");
	assert.equal(s.api.submits, 0);
	assert.equal((await readIntent(s.config, s.id)).state, "open");
});
