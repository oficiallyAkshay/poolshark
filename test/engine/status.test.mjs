import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { main } from "../../src/engine/cli.mjs";
import { setNotCovered } from "../../src/runners/agent.mjs";
import { runLogFile } from "../../src/engine/router.mjs";
import { EXIT } from "../../src/engine/settings.mjs";
import { keyAnswerLabel, renderStatus, runsToday, timeLeft } from "../../src/engine/status.mjs";
import { BROWSER, KEY_A, apiError, capture, fakeFetch, fakeVault, json, lockOpts, readEventsSync, testConfig } from "./fixtures/helpers.mjs";

const NOW = Date.parse("2026-11-16T10:00:00Z");
const list = { activeAccountNumber: 2, accounts: [{ number: 2, email: "person@example.com", usageStatus: "ok", usage: { fiveHour: { pct: 10 }, sevenDay: { pct: 40, resetsAt: "2026-11-20" } } }] };

function setup({ config = testConfig(), fetch = fakeFetch(() => json(200, {})), poolList = list } = {}) {
	const out = capture();
	const vault = fakeVault({ names: [KEY_A], values: { [KEY_A]: "value-a", [BROWSER]: "browser" } });
	const poolReads = { n: 0 };
	const deps = { vault, env: {}, lockOpts, fetch, now: () => NOW, readPoolList: async () => (poolReads.n++, poolList) };
	return { out, config, vault, poolReads, fetch, run: (argv) => main(argv, { config, deps, io: out.io }) };
}

test("status --json keeps the old shape with every field its readers use, and holds no address", async () => {
	const s = setup();
	assert.equal(await s.run(["status", "--json"]), EXIT.OK);
	const st = JSON.parse(s.out.stdout);
	assert.deepEqual(Object.keys(st), ["credit_source", "credit", "browser_key", "pool", "remote", "active_login", "open_batches", "decisions_today", "recent_jobs", "date_utc", "agent", "last_tick_at", "head", "credit_orgs", "next_run_at", "resets", "reset_requests", "warnings"]);
	assert.deepEqual([st.last_tick_at, st.head, st.next_run_at, st.credit_orgs, st.resets, st.warnings], [null, null, null, [], [], ["tick has never run"]]);
	assert.deepEqual(st.active_login, { number: 2, email: "p…@….com" });
	assert.deepEqual(st.pool[0], { number: 2, email: "p…@….com", room: true, headroom: 60, resets_at: "2026-11-20", usage_status: "ok" });
	assert.deepEqual(st.credit, [{ id: KEY_A, answer: "answers", until: null, status: null, detail: null }]);
	assert.equal(st.browser_key.id, BROWSER);
	assert.equal(s.out.stdout.includes("person"), false);
	assert.deepEqual(readEventsSync(s.config), [], "status writes no event");
});

test("status reports the last tick, the credit per org and the resets, and warns when the tick is over an hour old", async () => {
	const s = setup();
	const statusWith = async (extra) => {
		const out = capture();
		await main(["status", "--json"], { config: s.config, deps: { vault: fakeVault({ names: [KEY_A], values: { [KEY_A]: "v" } }), env: {}, lockOpts, fetch: s.fetch, now: () => NOW, readPoolList: async () => list, ...extra }, io: out.io });
		return JSON.parse(out.stdout);
	};
	fs.mkdirSync(s.config.stateDir, { recursive: true });
	const orgs = [{ org: "org-a", left_usd: 12.5, state: "ok", next_grant_at: "2026-12-01" }, { org: "org-b", state: "ok", next_grant_at: "2026-11-25" }, { org: "org-c", state: "not read" }];
	fs.writeFileSync(path.join(s.config.stateDir, "credit-left.json"), JSON.stringify({ at: "2026-11-16T09:00:00Z", orgs }));
	const rows = [{ account: 1, grant: "g1", kind: "weekly", ends_at: "2026-11-20T00:00:00Z", usable: true }];
	const tickAt = (ms) => fs.writeFileSync(path.join(s.config.stateDir, "last-tick.json"), JSON.stringify({ at: new Date(NOW - ms).toISOString() }));
	tickAt(10 * 60_000);
	let st = await statusWith({ readResets: async () => rows });
	assert.deepEqual([st.last_tick_at, st.head, st.next_run_at, st.credit_orgs, st.resets, st.warnings], ["2026-11-16T09:50:00.000Z", "2026-11-16T09:50:00.000Z", "2026-11-25", orgs, rows, ["credit not read: org-c"]]);
	tickAt(61 * 60_000);
	st = await statusWith({
		readResets: async () => {
			throw new Error("usage read refused");
		},
	});
	assert.deepEqual(st.warnings, ["tick has not run since 2026-11-16T08:59:00.000Z", "credit not read: org-c", "resets not read: usage read refused"]);
	assert.deepEqual(st.resets, []);
});

test("status --pool-only reads no key and asks nothing live", async () => {
	const s = setup();
	assert.equal(await s.run(["status", "--pool-only", "--json"]), EXIT.OK);
	const st = JSON.parse(s.out.stdout);
	assert.equal(st.credit_source, "skipped");
	assert.deepEqual(st.credit, []);
	assert.equal(st.browser_key, null);
	assert.equal(s.vault.calls.list, 0);
	assert.deepEqual(s.vault.calls.read, []);
	assert.equal(s.fetch.calls.length, 0);
	assert.equal(st.active_login.number, 2);
});

test("status reads only this month's file", async () => {
	const config = testConfig();
	fs.mkdirSync(config.stateDir, { recursive: true });
	const line = (ts, lane) => `${JSON.stringify({ ts, lane })}\n`;
	fs.writeFileSync(runLogFile(config, NOW), `${line("2026-11-16T01:00:00Z", "credit")}${line("2026-11-16T02:00:00Z", "credit")}${line("2026-11-15T02:00:00Z", "pool")}bad\n`);
	fs.writeFileSync(path.join(config.stateDir, "runs-2026-10.jsonl"), line("2026-11-16T03:00:00Z", "pool"));
	assert.deepEqual(await runsToday(config, NOW), { credit: 2 });
	assert.deepEqual(await runsToday(testConfig(), NOW), {});
});

test("status names, for each recorded recent job, its lane and its credit key or pool account", async () => {
	const s = setup();
	fs.mkdirSync(s.config.stateDir, { recursive: true });
	const line = (over) => `${JSON.stringify({ ts: "2026-11-16T01:00:00Z", kind: "mechanical", caller: "c1", account: null, key_item_id: null, ...over })}\n`;
	const old = Array.from({ length: 12 }, () => line({ lane: "none" })).join("");
	fs.writeFileSync(runLogFile(s.config, NOW), `${old}${line({ ts: "2026-11-16T02:00:00Z", lane: "credit", key_item_id: KEY_A })}bad\nnull\n${line({ ts: "2026-11-16T03:00:00Z", lane: "pool", account: 2, caller: null })}`);
	await s.run(["status", "--json"]);
	const jobs = JSON.parse(s.out.stdout).recent_jobs;
	assert.equal(jobs.length, 10, "the newest ten");
	assert.deepEqual(jobs.slice(-2), [
		{ ts: "2026-11-16T02:00:00Z", caller: "c1", lane: "credit", used: KEY_A },
		{ ts: "2026-11-16T03:00:00Z", caller: null, lane: "pool", used: "account 2" },
	]);
	const t = setup({ config: s.config });
	await t.run(["status"]);
	assert.match(t.out.stdout, /2026-11-16T02:00:00Z +credit +TEST_CREDIT_KEY_A +c1/);
	assert.match(t.out.stdout, /2026-11-16T03:00:00Z +pool +account 2/);
	assert.match(t.out.stdout, /2026-11-16T01:00:00Z +none +- +c1/);
});

test("the status table names each lane in words, with the install job's rows", async () => {
	const s = setup({ fetch: fakeFetch((_u, init) => (init.headers["x-api-key"] === "browser" ? apiError(429, "rate_limit_error", "reached your specified API usage limits; regain access on 2026-12-01") : json(200, {}))) });
	await setNotCovered(s.config, NOW);
	fs.writeFileSync(path.join(s.config.stateDir, "status-rows.json"), JSON.stringify([{ name: "self-test", state: "passed 2 hours ago" }, {}]));
	await s.run(["status"]);
	assert.match(s.out.stdout, /credit +TEST_CREDIT_KEY_A +answers/);
	assert.match(s.out.stdout, /browser +TEST_BROWSER_KEY +usage limit until 2026-12-01/);
	assert.match(s.out.stdout, /agent +- +not covered since 2026-11-16/);
	assert.match(s.out.stdout, /pool +2 p…@….com +room, headroom 60%, resets in 3d \(2026-11-20/);
	assert.match(s.out.stdout, /self-test: passed 2 hours ago\nrow: $/m);
	const off = setup({ poolList: null });
	await off.run(["status", "--pool-only"]);
	assert.match(off.out.stdout, /credit +- +not asked \(--pool-only\)/);
	assert.match(off.out.stdout, /pool +- +no logins are set up: the config names no cswapPath/);
	assert.match(off.out.stdout, /active login: unknown/);
	assert.equal(await off.run(["status", "--all"]), EXIT.USAGE);
});

test("status shows the off switch and the remote service", async () => {
	const config = testConfig({ role: "dev", remote: { url: "http://service:1", tokenField: "TEST_TOKEN" } });
	const remote = setup({ config, fetch: fakeFetch((u) => (u.endsWith("/health") ? json(200, { ok: true }) : json(200, {}))) });
	await remote.run(["status", "--json"]);
	const st = JSON.parse(remote.out.stdout);
	assert.deepEqual(st.remote, { reachable: true });
	assert.equal(st.pool, null);
	assert.equal(remote.poolReads.n, 0, "the dev role reads no local pool");
	const down = setup({ config, fetch: fakeFetch(() => { throw new Error("down"); }) });
	await down.run(["status"]);
	assert.match(down.out.stdout, /remote job service: unreachable/);
	assert.equal(keyAnswerLabel({ answer: "credit-too-low" }), "credit too low");
	assert.equal(keyAnswerLabel({ answer: "usage-limit" }), "usage limit");
	assert.equal(keyAnswerLabel({ answer: "rejected", status: 401 }), "rejected (401)");
	assert.equal(keyAnswerLabel({ answer: "error" }), "no answer (error)");
	const offSwitch = renderStatus({ credit: [], credit_source: "disabled", agent: { spent_today_usd: 0 }, pool: [{ number: 1, room: false, headroom: null, usage_status: "signed-out" }], decisions_today: { credit: 1 }, open_batches: 0, date_utc: "d", active_login: null }, testConfig());
	assert.match(offSwitch, /switched off/);
	assert.match(offSwitch, /no room \(usage signed-out\)/);
	assert.match(offSwitch, /spent today \$0\.00/);
	assert.match(offSwitch, /runs today \(d UTC\): credit 1/);
	const noLane = renderStatus({ credit: [], credit_source: "vault", agent: { spent_today_usd: 0 }, pool: [], decisions_today: { none: 1 }, open_batches: 0, date_utc: "d", active_login: null }, testConfig());
	assert.match(noLane, /runs today \(d UTC\): no lane 1$/m, "a job that found no lane is not read as no runs");
	assert.match(renderStatus({ credit: [], credit_source: "vault", agent: { spent_today_usd: 0 }, pool: [], decisions_today: {}, open_batches: 0, date_utc: "d", active_login: null }, testConfig()), /no credit key found/);
});

test("timeLeft words the time to a reset and status --json keeps the exact timestamp", () => {
	const n = Date.parse("2026-12-27T00:00:00Z");
	assert.equal(timeLeft("2026-12-31T09:00:00+00:00", n), "in 4d");
	assert.equal(timeLeft("2026-12-27T03:05:30Z", n), "in 3h 5m");
	assert.equal(timeLeft("2026-12-27T00:12:00Z", n), "in 12m");
	assert.equal(timeLeft("2026-12-26T00:00:00Z", n), "now");
	assert.equal(timeLeft("nonsense", n), null);
	const st = { credit: [], credit_source: "vault", agent: { spent_today_usd: 0 }, pool: [{ number: 1, room: true, headroom: 5, resets_at: "2026-12-31T09:00:00+00:00" }, { number: 2, room: true, headroom: 5, resets_at: "junk" }], decisions_today: {}, open_batches: 0, date_utc: "d", active_login: null };
	const text = renderStatus(st, testConfig(), n);
	assert.match(text, /resets in 4d \(2026-12-31T09:00:00\+00:00\)/);
	assert.match(text, /resets at \(junk\)/);
	assert.equal(JSON.parse(JSON.stringify(st)).pool[0].resets_at, "2026-12-31T09:00:00+00:00");
});
