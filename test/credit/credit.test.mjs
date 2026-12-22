import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { allocate, computeOrg, creditLeft, grantsFor, keyHasBalance, keyRows, nextGrantAt, readAnalyticsSpend, readSpend, tick } from "../../src/credit/index.mjs";

const NOW = Date.parse("2026-12-20T10:00:00Z");
const DAY = 86_400_000;
const org = { name: "org-a", adminKey: "ADMIN_A", planUsd: 200, grantDay: 12, keys: ["KEY_A1", "KEY_A2"] };
const day = (d) => ({ day: d, usd: 0 });

test("grants are added on the grant day and expire 33 days later; the next grant day is the expiry minus 3 days", () => {
	const gs = grantsFor(org, NOW);
	assert.deepEqual(gs.map((g) => new Date(g.at).toISOString().slice(0, 10)), ["2026-10-12", "2026-11-12", "2026-12-12"]);
	assert.equal(new Date(gs[2].expiresAt).toISOString().slice(0, 10), "2027-01-14");
	assert.equal(nextGrantAt(gs), "2027-01-11");
});

test("a grant day past a short month falls on its last day, and the grant length is a setting", () => {
	const gs = grantsFor({ ...org, grantDay: 31 }, Date.parse("2026-03-05T00:00:00Z"), { grantDays: 10, nextGrantBeforeExpiryDays: 3 });
	assert.deepEqual(gs.map((g) => new Date(g.at).toISOString().slice(0, 10)), ["2026-01-31", "2026-02-28"]);
	assert.equal(gs[0].expiresAt - gs[0].at, 10 * DAY);
});

test("spend is taken from the grant that expires first", () => {
	const gs = grantsFor(org, NOW);
	const out = allocate(gs, [{ day: "2026-11-13", usd: 50 }]);
	const nov = out.find((g) => new Date(g.at).toISOString().startsWith("2026-11"));
	const oct = out.find((g) => new Date(g.at).toISOString().startsWith("2026-10"));
	assert.equal(oct.left, 20000 - 5000);
	assert.equal(nov.left, 20000);
});

test("spend that outruns the older grant spills into the next one, and a grant not yet added is not touched", () => {
	const gs = grantsFor(org, NOW);
	const out = allocate(gs, [{ day: "2026-11-13", usd: 230 }]);
	const nov = out.find((g) => new Date(g.at).toISOString().startsWith("2026-11"));
	const dec = out.find((g) => new Date(g.at).toISOString().startsWith("2026-12"));
	assert.equal(nov.left, 20000 - 3000);
	assert.equal(dec.left, 20000);
});

test("credit left is the live grants minus spend; one figure per org and a second key shares it, never 0", () => {
	const spend = { buckets: [{ day: "2026-12-13", usd: 25.5 }], readTo: Date.parse("2026-12-20T00:00:00Z") };
	const row = computeOrg({ org, spend, now: NOW });
	assert.equal(row.state, "ok");
	assert.equal(row.spend_read_to, "2026-12-20");
	assert.equal(row.next_grant_at, "2027-01-11");
	assert.equal(row.shared_with, "KEY_A1");
	const live = row.grants.reduce((t, g) => t + g.usd, 0);
	assert.equal(row.left_usd, live);
	const keys = keyRows([row]);
	assert.deepEqual(keys[0], { name: "KEY_A1", org: "org-a", left_usd: row.left_usd, state: "ok" });
	assert.equal(keys[1].shared_with, "KEY_A1");
	assert.equal(keys[1].left_usd, null);
});

test("a key paused by the spend limit is 'paused by limit', apart from 'spent'", () => {
	const spend = { buckets: [], readTo: NOW };
	const paused = computeOrg({ org, spend, now: NOW, refusals: { KEY_A2: "You have reached your specified API usage limits. You will regain access on 2027-01-01" } });
	assert.equal(paused.state, "paused by limit");
	assert.ok(paused.left_usd > 0);
	const spent = computeOrg({ org, spend: { buckets: [{ day: "2026-12-13", usd: 1000 }], readTo: NOW }, now: NOW });
	assert.equal(spent.state, "spent");
	assert.equal(spent.left_usd, 0);
	const text = computeOrg({ org, spend, now: NOW, refusals: { KEY_A1: "limit words" }, settings: { pausedText: "limit words" } });
	assert.equal(text.state, "paused by limit");
});

test("an org whose spend was not read says so, with no figure", () => {
	assert.equal(computeOrg({ org, spend: null, problem: "individual", now: NOW }).state, "spend not read");
	const unread = computeOrg({ org, spend: null, problem: "unread", now: NOW });
	assert.equal(unread.state, "not read");
	assert.equal(unread.left_usd, null);
});

test("it warns when the spend limit is below the credit that expires before the limit resets", () => {
	const spend = { buckets: [], readTo: NOW };
	const w = computeOrg({ org: { ...org, spendLimitUsd: 50 }, spend, now: Date.parse("2027-01-05T10:00:00Z") });
	assert.match(w.warning, /spend limit lets \$50\.00 more be spent this month, but \$200\.00 of credit expires before the limit resets/);
	assert.equal(computeOrg({ org: { ...org, spendLimitUsd: 500 }, spend, now: Date.parse("2027-01-05T10:00:00Z") }).warning, null);
	// Nothing expires before the limit resets on 2026-12-20: no warning.
	assert.equal(computeOrg({ org: { ...org, spendLimitUsd: 50 }, spend, now: NOW }).warning, null);
});

test("it warns of a grant that will expire with value left, with the dollars", () => {
	const row = computeOrg({ org, spend: { buckets: [], readTo: NOW }, now: Date.parse("2026-12-15T10:00:00Z") });
	assert.equal(row.warning, null);
	const late = computeOrg({ org, spend: { buckets: [], readTo: NOW }, now: Date.parse("2027-01-10T10:00:00Z") });
	assert.match(late.warning, /\$200\.00 of the grant that expires 2027-01-14 will be lost unused/);
});

function fakeAdmin({ individual = false, failFor } = {}) {
	const calls = [];
	const fetch = async (url, opts) => {
		const u = new URL(url);
		calls.push({ url: String(url), key: opts.headers["x-api-key"], params: Object.fromEntries(u.searchParams) });
		const res = (status, body) => ({ ok: status < 400, status, json: async () => body });
		if (failFor && opts.headers["x-api-key"] === failFor) return res(500, { error: { message: "boom" } });
		if (individual) return res(403, { error: { message: "This is not available for an Individual organization" } });
		if (u.searchParams.get("page")) return res(200, { data: [{ starting_at: "2026-12-14T00:00:00Z", results: [{ amount: "1000" }] }], has_more: false });
		return res(200, { data: [{ starting_at: "2026-12-13T00:00:00Z", results: [{ amount: "2500.5" }, { amount: "499.5" }] }], has_more: true, next_page: "p2" });
	};
	return { fetch, calls };
}

test("spend is read from the cost report in whole days, following pages, and an amount is in cents", async () => {
	const api = fakeAdmin();
	const buckets = await readSpend(api.fetch, "ak", Date.parse("2026-10-12T00:00:00Z"), Date.parse("2026-12-20T00:00:00Z"));
	assert.deepEqual(buckets, [{ day: "2026-12-13", usd: 30 }, { day: "2026-12-14", usd: 10 }]);
	assert.equal(api.calls[0].params.bucket_width, "1d");
	assert.equal(api.calls[0].params.starting_at, "2026-10-12T00:00:00.000Z");
	assert.equal(api.calls[0].key, "ak");
	assert.equal(api.calls[1].params.page, "p2");
});

test("creditLeft reads every org with its own admin key and turns a failure into a state, never a throw", async () => {
	const api = fakeAdmin({ failFor: "SECRET_B" });
	const orgs = [org, { ...org, name: "org-b", adminKey: "ADMIN_B", keys: ["KEY_B1"] }, { ...org, name: "org-c", adminKey: "ADMIN_C", keys: [] }];
	const secrets = { ADMIN_A: "SECRET_A", ADMIN_B: "SECRET_B" };
	const out = await creditLeft({ orgs, readSecret: (n) => { if (!secrets[n]) throw new Error("no such secret"); return secrets[n]; }, fetch: api.fetch, now: () => NOW });
	assert.deepEqual(out.orgs.map((o) => [o.org, o.state]), [["org-a", "ok"], ["org-b", "not read"], ["org-c", "not read"]]);
	assert.match(out.orgs[1].detail, /HTTP 500: boom/);
	assert.equal(out.orgs[2].detail, "admin key not available");
	assert.equal(out.orgs[0].spend_usd, 40);
	assert.match(out.note, /Not seen: credit bought or granted outside the plan/);
	assert.ok(!JSON.stringify(out).includes("SECRET_A"));
});

test("an Individual org shows 'spend not read'", async () => {
	const out = await creditLeft({ orgs: [org], readSecret: () => "k", fetch: fakeAdmin({ individual: true }).fetch, now: () => NOW });
	assert.equal(out.orgs[0].state, "spend not read");
	assert.equal(out.orgs[0].left_usd, null);
});

test("tick reads spend once an hour and once just after a grant expires, and writes the figure file with mode 600", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "credit-test-"));
	const api = fakeAdmin();
	let now = NOW;
	const base = { stateDir: dir, orgs: [org], readSecret: () => "k", fetch: api.fetch, now: () => now };
	const first = await tick(base);
	assert.equal(first.read, true);
	assert.equal((fs.statSync(path.join(dir, "credit-left.json")).mode & 0o777), 0o600);
	const callsAfterFirst = api.calls.length;
	now += 30 * 60_000;
	const second = await tick(base);
	assert.equal(second.read, false);
	assert.equal(api.calls.length, callsAfterFirst);
	now += 31 * 60_000;
	assert.equal((await tick(base)).read, true);
	// A grant that expired since the last reading is read at once, inside the hour.
	const justBefore = Date.parse("2026-12-14T23:50:00Z");
	const justAfter = Date.parse("2026-12-15T00:05:00Z");
	const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), "credit-test-"));
	now = justBefore;
	await tick({ ...base, stateDir: dir2, orgs: [{ ...org, grantDay: 12 }] });
	now = justAfter;
	const expiredRead = await tick({ ...base, stateDir: dir2, orgs: [{ ...org, grantDay: 12 }] });
	assert.equal(expiredRead.read, true);
});

test("after a failed read, each tick inside the hour repeats the credit-not-read warning from the stored reading", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "credit-test-"));
	const api = fakeAdmin({ failFor: "k" });
	let now = NOW;
	const base = { stateDir: dir, orgs: [org], readSecret: () => "k", fetch: api.fetch, now: () => now };
	const first = await tick(base);
	assert.equal(first.read, true);
	assert.deepEqual(first.warnings.map((w) => w.kind), ["credit-not-read"]);
	now += 15 * 60_000;
	const second = await tick(base);
	assert.equal(second.read, false);
	assert.deepEqual(second.warnings, first.warnings);
});

/** An Individual org: the cost report refuses it, the analytics endpoint answers, and the token count gives the balance. */
function fakeIndividual({ low = false, refreshed = "2026-12-19T14:59:00Z" } = {}) {
	const calls = [];
	const res = (status, body) => ({ ok: status < 400, status, json: async () => body });
	const fetch = async (url, opts) => {
		const u = new URL(url);
		calls.push({ path: u.pathname, key: opts.headers["x-api-key"], params: Object.fromEntries(u.searchParams) });
		if (u.pathname.endsWith("/cost_report")) return res(403, { error: { message: "This is not available for an Individual organization" } });
		if (u.pathname.endsWith("/count_tokens")) return low ? res(400, { error: { message: "Your credit balance is too low to access the Anthropic API." } }) : res(200, { input_tokens: 8 });
		const { starting_at, ending_at, page } = Object.fromEntries(u.searchParams);
		const rows = [["2026-12-13T03:00:00Z", "1000"], ["2026-12-13T09:00:00Z", "500"], ["2026-12-18T01:00:00Z", "250"]].filter(([t]) => ending_at && Date.parse(t) >= Date.parse(starting_at) && Date.parse(t) < Date.parse(ending_at));
		const data = rows.map(([t, amount]) => ({ starting_at: t, cost: { amount } }));
		if (data.length > 1 && !page) return res(200, { data: data.slice(0, 1), has_more: true, next_page: "p2", data_refreshed_at: refreshed });
		return res(200, { data: page ? data.slice(1) : data, has_more: false, data_refreshed_at: refreshed });
	};
	return { fetch, calls };
}

test("an Individual org's spend is read from the analytics endpoint, by day, in spans of 30 days, to its last whole day", async () => {
	const api = fakeIndividual();
	const out = await readAnalyticsSpend(api.fetch, "ak", Date.parse("2026-10-12T00:00:00Z"), Date.parse("2026-12-20T00:00:00Z"));
	assert.deepEqual(out, { buckets: [{ day: "2026-12-13", usd: 15 }, { day: "2026-12-18", usd: 2.5 }], readTo: Date.parse("2026-12-19T00:00:00Z") });
	for (const c of api.calls.filter((x) => x.params.ending_at)) assert.ok(Date.parse(c.params.ending_at) - Date.parse(c.params.starting_at) <= 30 * DAY);
});

test("an Individual org gets a figure, with the monthly grant that is due counted in", async () => {
	const secrets = { ADMIN_A: "admin", KEY_A1: "job" };
	const api = fakeIndividual();
	const { orgs: [row], warnings } = await creditLeft({ orgs: [org], readSecret: (n) => secrets[n], fetch: api.fetch, now: () => NOW });
	assert.deepEqual([row.state, row.spend_usd, row.left_usd, row.spend_read_to], ["ok", 17.5, 197.5, "2026-12-19"]);
	assert.deepEqual(warnings, []);
	assert.equal(api.calls.find((c) => c.path.endsWith("/count_tokens")).key, "job", "the balance check uses the job key, never the admin key");
});

test("a key refused for a low balance shows 0; a working key with no credit counted is not known, never 0", async () => {
	const readSecret = () => "k";
	const low = await creditLeft({ orgs: [org], readSecret, fetch: fakeIndividual({ low: true }).fetch, now: () => NOW });
	assert.deepEqual([low.orgs[0].state, low.orgs[0].left_usd], ["spent", 0]);
	const works = await creditLeft({ orgs: [{ ...org, planUsd: 0 }], readSecret, fetch: fakeIndividual().fetch, now: () => NOW });
	assert.deepEqual([works.orgs[0].state, works.orgs[0].left_usd], ["not known", null]);
	assert.deepEqual(works.warnings.map((w) => w.kind), ["credit-not-read"]);
	assert.equal(await keyHasBalance(async () => { throw new Error("offline"); }, "k"), null);
});
