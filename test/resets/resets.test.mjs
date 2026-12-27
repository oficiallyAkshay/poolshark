import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { acquireLock } from "../../src/engine/lock.mjs";
import { answerRequest, claimRequestId, listRequests, readRequest } from "../../src/resets/requests.mjs";
import * as resets from "../../src/resets/index.mjs";
import { claimColumnDry, claimReset, evaluate, listText, makeContext, pickRule1, readRow, resetsRows, rule2Due, tick } from "../../src/resets/index.mjs";

const NOW = Date.parse("2026-12-06T12:00:00Z");
const H = 3_600_000;
const at = (ms) => new Date(NOW + ms).toISOString();
const grant = (over = {}) => ({ id: "g1", resets_left: 1, ends_at: at(10 * 24 * H), usable_now: true, clears: ["seven_day"], ...over });

/** A fake usage and claim API. `accounts` maps a token to its usage body. Every call is recorded. */
function fakeApi(accounts, { post } = {}) {
	const calls = [];
	const fetch = async (url, opts = {}) => {
		const u = new URL(url);
		const token = String(opts.headers.authorization).replace("Bearer ", "");
		calls.push({ method: opts.method, route: u.pathname, ua: opts.headers["user-agent"], token, body: opts.body ? JSON.parse(opts.body) : null });
		const reply = (status, body) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
		if (opts.method === "POST") return post ? post(calls.at(-1), reply) : reply(200, { result: "reset", resets_left: 0 });
		return reply(200, accounts[token]);
	};
	return { fetch, calls };
}
test("listText prints every time in UTC, whatever the local zone", () => {
	const rows = [{ number: 1, email: "a…@….com", status: "ok", weekly: { pct: 50, resetsAt: "2026-12-10T22:00:00Z" }, grants: [{ id: "g1", resets_left: 1, ends_at: "2026-12-20T05:30:00Z", usable_now: true, clears: ["seven_day"] }], rule1: null, rule2: null, hold: "x" }];
	const text = listText(rows);
	assert.match(text, /resets Thu Dec 10, 22:00 UTC/);
	assert.match(text, /use by Sun Dec 20, 05:30 UTC/);
	assert.doesNotMatch(text, /EST|EDT|PM|AM/);
});

const usage = (pct, weeklyInH, grants) => ({ seven_day: { utilization: pct, resets_at: at(weeklyInH * H) }, cedar_ember: { eligible: true, grants } });
const acct = (number, extra = {}) => ({ number, email: `person${number}@example.com`, organizationUuid: `org-${number}`, accessToken: `tok${number}`, expiresAt: NOW + 5 * H, ...extra });
function ctxFor(fetch, over = {}) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "resets-test-"));
	return { ctx: makeContext({ beta: "oauth-test", claudeVersion: "9.9.9", stateDir: dir, fetch, now: () => NOW, ...over }), dir };
}

test("rule 1 holds at 95% weekly use with the weekly reset over 24 hours off and a weekly reset usable", () => {
	const g = grant();
	assert.equal(evaluate({ weekly: { pct: 95, resetsAt: at(30 * H) }, grants: [g] }, NOW).rule1.id, "g1");
	assert.match(evaluate({ weekly: { pct: 94, resetsAt: at(30 * H) }, grants: [g] }, NOW).hold, /below 95%/);
	assert.match(evaluate({ weekly: { pct: 99, resetsAt: at(20 * H) }, grants: [g] }, NOW).hold, /refills by itself/);
	assert.match(evaluate({ weekly: { pct: null, resetsAt: null }, grants: [g] }, NOW).hold, /not read/);
});

test("the 5-hour reset is shown and never a candidate for either rule", () => {
	const five = grant({ id: "f1", clears: ["five_hour"], ends_at: at(2 * H) });
	const ev = evaluate({ weekly: { pct: 99, resetsAt: at(60 * H) }, grants: [five] }, NOW);
	assert.equal(ev.rule1, null);
	assert.equal(ev.rule2, null);
	assert.match(ev.hold, /5-hour/);
	assert.deepEqual(resetsRows([{ number: 1, grants: [five] }]), [{ account: 1, grant: "f1", kind: "five-hour", ends_at: five.ends_at, usable: true }]);
});

test("rule 2 holds for a weekly reset that ends within 24 hours, and a held or paused one is not a candidate", () => {
	const soon = grant({ ends_at: at(20 * H) });
	assert.equal(evaluate({ weekly: { pct: 10, resetsAt: at(60 * H) }, grants: [soon] }, NOW).rule2.id, "g1");
	assert.equal(evaluate({ weekly: { pct: 10, resetsAt: at(60 * H) }, grants: [grant({ ends_at: at(30 * H) })] }, NOW).rule2, null);
	assert.equal(evaluate({ weekly: { pct: 10, resetsAt: at(60 * H) }, grants: [{ ...soon, paused: true }] }, NOW).rule2, null);
});

test("rule 2 is due two ticks before the reset's own end, so one late tick loses no reset", () => {
	assert.equal(rule2Due(grant({ ends_at: at(31 * 60_000) }), NOW), false, "more than two ticks away");
	assert.equal(rule2Due(grant({ ends_at: at(30 * 60_000) }), NOW), true, "exactly two ticks away");
	assert.equal(rule2Due(grant({ ends_at: at(16 * 60_000) }), NOW), true, "one tick plus a minute away");
	assert.equal(rule2Due(grant({ ends_at: at(14 * 60_000) }), NOW), true);
});

test("rule 1 picks the account whose weekly reset is furthest away", () => {
	const mk = (number, hours) => ({ number, rule1: grant(), weekly: { resetsAt: at(hours * H) } });
	assert.equal(pickRule1([mk(1, 30), mk(2, 90), mk(3, 50)]).number, 2);
	assert.equal(pickRule1([{ number: 1, rule1: null }]), null);
});

test("a read sends Claude Code's User-Agent and never calls an expired login", async () => {
	const api = fakeApi({ tok1: usage(50, 60, [grant()]) });
	const { ctx } = ctxFor(api.fetch);
	const row = await readRow(ctx, acct(1));
	assert.equal(row.status, "ok");
	assert.equal(row.email, "p…@….com");
	assert.equal(api.calls[0].ua, "claude-cli/9.9.9 (external, cli)");
	const dead = await readRow(ctx, acct(2, { expired: true }));
	assert.equal(dead.status, "login expired");
	assert.equal(api.calls.length, 1);
});

test("a claim writes its request id before the send, under the account's lock, and logs an event", async () => {
	let seenBeforeSend = null;
	let lockedDuringSend = false;
	const holder = {};
	const api = fakeApi({ tok1: usage(97, 60, [grant()]) }, {
		post: (call, reply) => {
			const dir = holder.dir;
			seenBeforeSend = JSON.parse(fs.readFileSync(path.join(dir, "claims", "account-1.json"), "utf8"));
			lockedDuringSend = fs.existsSync(path.join(dir, "claims", "account-1.lock"));
			return reply(200, { result: "reset", resets_left: 0 });
		},
	});
	const { ctx, dir } = ctxFor(api.fetch);
	holder.dir = dir;
	const res = await claimReset(ctx, acct(1), { grant: "g1", rule: 1 });
	assert.equal(res.outcome, "reset");
	const post = api.calls.find((c) => c.method === "POST");
	assert.equal(post.route, "/api/organizations/org-1/reset_rate_limits");
	assert.equal(post.ua, "claude-cli/9.9.9 (external, cli)");
	assert.equal(seenBeforeSend.request_id, post.body.request_id);
	assert.equal(seenBeforeSend.outcome, null);
	assert.equal(lockedDuringSend, true);
	assert.equal(fs.existsSync(path.join(dir, "claims", "account-1.lock")), false);
	assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "claims", "account-1.json"), "utf8")).outcome, "reset");
	const events = fs.readFileSync(path.join(ctx.eventsDir, `${new Date(NOW).toISOString().slice(0, 10)}.jsonl`), "utf8").trim().split("\n").map((l) => JSON.parse(l));
	assert.deepEqual(events.map((e) => [e.type, e.account, e.rule, e.outcome, e.request_id]), [["claim", 1, 1, "reset", post.body.request_id]]);
});

test("a claim never repeats after a reply that may have spent the reset", async () => {
	const api = fakeApi({ tok1: usage(97, 60, [grant()]) }, { post: () => { throw new Error("socket hang up"); } });
	const { ctx } = ctxFor(api.fetch);
	const first = await claimReset(ctx, acct(1), { grant: "g1", rule: 1 });
	assert.equal(first.outcome, "unknown");
	const second = await claimReset(ctx, acct(1), { grant: "g1", rule: 1 });
	assert.equal(second.outcome, "skipped");
	assert.match(second.reason, /may have spent/);
	assert.equal(api.calls.filter((c) => c.method === "POST").length, 1);
});

test("a refused claim (an error status) is reported and does not block a later one", async () => {
	let n = 0;
	const api = fakeApi({ tok1: usage(97, 60, [grant()]) }, { post: (c, reply) => (++n === 1 ? reply(409, { error: { message: "cooldown" } }) : reply(200, { result: "reset" })) });
	const { ctx } = ctxFor(api.fetch);
	const first = await claimReset(ctx, acct(1), { grant: "g1", rule: 1 });
	assert.equal(first.outcome, "refused");
	assert.match(first.reason, /cooldown/);
	assert.equal((await claimReset(ctx, acct(1), { grant: "g1", rule: 1 })).outcome, "reset");
});

test("a claim is skipped, with nothing sent, while another process holds the account's lock", async () => {
	const api = fakeApi({ tok1: usage(97, 60, [grant()]) });
	const { ctx, dir } = ctxFor(api.fetch);
	fs.mkdirSync(path.join(dir, "claims"), { recursive: true });
	const held = await acquireLock(path.join(dir, "claims", "account-1.lock"));
	assert.ok(held);
	const res = await claimReset(ctx, acct(1), { grant: "g1", rule: 1 });
	await held();
	assert.equal(res.outcome, "skipped");
	assert.equal(api.calls.length, 0);
});

test("the reset claim has no lock of its own and a dead owner's claim lock is taken over by the shared lock", async () => {
	assert.equal(resets.withClaimLock, undefined);
	const api = fakeApi({ tok1: usage(97, 60, [grant()]) }, { post: (c, reply) => reply(200, { result: "reset" }) });
	const { ctx, dir } = ctxFor(api.fetch);
	fs.mkdirSync(path.join(dir, "claims"), { recursive: true });
	fs.writeFileSync(path.join(dir, "claims", "account-1.lock"), JSON.stringify({ pid: 2 ** 22 + 12345, at: NOW }));
	assert.equal((await claimReset(ctx, acct(1), { grant: "g1", rule: 1 })).outcome, "reset");
});

test("a claim whose fresh reading no longer shows the rule sends nothing", async () => {
	const api = fakeApi({ tok1: usage(50, 60, [grant()]) });
	const { ctx } = ctxFor(api.fetch);
	const res = await claimReset(ctx, acct(1), { grant: "g1", rule: 1 });
	assert.equal(res.outcome, "skipped");
	assert.equal(api.calls.filter((c) => c.method === "POST").length, 0);
});

test("rule 1 claims on the full account whose weekly reset is furthest, once", async () => {
	const api = fakeApi({ tok1: usage(96, 40, [grant({ id: "a" })]), tok2: usage(99, 100, [grant({ id: "b" })]), tok3: usage(40, 150, [grant({ id: "c" })]) });
	const { ctx } = ctxFor(api.fetch);
	const out = await claimColumnDry(ctx, [acct(1), acct(2), acct(3)]);
	assert.equal(out.claimed.grant, "b");
	const posts = api.calls.filter((c) => c.method === "POST");
	assert.equal(posts.length, 1);
	assert.equal(posts[0].route, "/api/organizations/org-2/reset_rate_limits");
});

test("rule 1 claims nothing when no account qualifies", async () => {
	const api = fakeApi({ tok1: usage(60, 100, [grant()]) });
	const { ctx } = ctxFor(api.fetch);
	const out = await claimColumnDry(ctx, [acct(1)]);
	assert.equal(out.claimed, null);
	assert.equal(api.calls.filter((c) => c.method === "POST").length, 0);
});

test("tick claims a reset at its last check, warns before it, and never claims the 5-hour reset", async () => {
	const due = grant({ id: "due", ends_at: at(10 * 60_000) });
	const later = grant({ id: "later", ends_at: at(6 * H) });
	const five = grant({ id: "five", clears: ["five_hour"], ends_at: at(10 * 60_000) });
	const api = fakeApi({ tok1: usage(10, 60, [due]), tok2: usage(10, 60, [later]), tok3: usage(10, 60, [five]) });
	const { ctx } = ctxFor(api.fetch);
	const out = await tick(ctx, [acct(1), acct(2), acct(3)]);
	assert.deepEqual(out.claimed.map((c) => [c.account, c.grant, c.rule]), [[1, "due", 2]]);
	assert.equal(api.calls.filter((c) => c.method === "POST").length, 1);
	assert.ok(out.warnings.some((w) => w.kind === "reset-expiry" && /#2/.test(w.detail)));
	assert.ok(out.warnings.some((w) => w.kind === "reset-expiry" && /#3/.test(w.detail)));
});

test("status's dry run reports what tick would claim and sends no claim", async () => {
	const api = fakeApi({ tok1: usage(10, 60, [grant({ id: "due", ends_at: at(10 * 60_000) })]) });
	const { ctx, dir } = ctxFor(api.fetch);
	const out = await tick(ctx, [acct(1)], { dryRun: true });
	assert.deepEqual(out.planned, [{ account: 1, grant: "due", rule: 2 }]);
	assert.deepEqual(out.claimed, []);
	assert.equal(api.calls.filter((c) => c.method === "POST").length, 0);
	assert.equal(fs.existsSync(path.join(dir, "claims")), false);
});

test("tick claims an expiring reset on every account, whatever its weekly use", async () => {
	const api = fakeApi({ tok1: usage(10, 60, [grant({ ends_at: at(10 * 60_000) })]), tok2: usage(97, 60, [grant({ id: "g2", ends_at: at(10 * 60_000) })]) });
	const { ctx } = ctxFor(api.fetch);
	const out = await tick(ctx, [acct(1), acct(2)]);
	assert.deepEqual(out.claimed.map((c) => c.account).sort(), [1, 2]);
});

test("a time under 2 hours is said in minutes, from 2 hours in hours, from 48 hours in days", () => {
	const hold = (ms) => evaluate({ weekly: { pct: 99, resetsAt: at(ms) }, grants: [grant()] }, NOW).hold;
	assert.equal(hold(45 * 60_000), "the weekly limit refills by itself in 45 minutes");
	assert.equal(hold(60_000), "the weekly limit refills by itself in 1 minute");
	assert.equal(hold(119 * 60_000), "the weekly limit refills by itself in 119 minutes");
	assert.equal(hold(2 * H), "the weekly limit refills by itself in 2 hours");
});

// claims.mode "ask": a rule makes a request, and a claim is sent only for a request with a stored yes.
const posts = (api) => api.calls.filter((c) => c.method === "POST");
const askCtx = (api, over = {}) => ctxFor(api.fetch, { mode: "ask", ...over });

test("a reset near its end is claimed in its own last 30 minutes, not before the account's weekly reset, in auto and ask mode", async () => {
	for (const mode of ["auto", "ask"]) {
		// The account refills by itself in 30 minutes; the reset ends 23 hours after that.
		const ends = 30 * 60_000 + 23 * H;
		const api = fakeApi({ tok1: usage(10, 0.5, [grant({ ends_at: at(ends) })]) });
		let now = NOW;
		const { ctx, dir } = ctxFor(api.fetch, { mode, now: () => now });
		const login = acct(1, { expiresAt: NOW + 48 * H });
		const early = await tick(ctx, [login]);
		if (mode === "ask") assert.equal(answerRequest(dir, early.requested[0], true, now).ok, true);
		const waits = await tick(ctx, [login]);
		assert.deepEqual(waits.claimed, [], mode);
		assert.equal(posts(api).length, 0, `${mode}: nothing is claimed before the weekly reset`);
		assert.ok(waits.warnings.some((w) => w.kind === "reset-expiry" && /claimed when it ends within two ticks/.test(w.detail)), mode);
		now = NOW + ends - 20 * 60_000;
		const late = await tick(ctx, [login]);
		assert.deepEqual(late.claimed.map((c) => [c.account, c.grant, c.rule]), [[1, "g1", 2]], mode);
		assert.equal(posts(api).length, 1, mode);
	}
});
const eventsOf = (ctx) => {
	try {
		return fs.readFileSync(path.join(ctx.eventsDir, `${new Date(NOW).toISOString().slice(0, 10)}.jsonl`), "utf8").trim().split("\n").map((l) => JSON.parse(l));
	} catch {
		return [];
	}
};

test("ask mode, rule 1: a dry column makes one request and one event and sends no claim; after approve it claims once, and a second approve sends nothing", async () => {
	const api = fakeApi({ tok1: usage(96, 40, [grant({ id: "a" })]), tok2: usage(99, 100, [grant({ id: "b" })]) });
	const { ctx, dir } = askCtx(api);
	const first = await claimColumnDry(ctx, [acct(1), acct(2)]);
	assert.equal(first.claimed, null);
	assert.match(first.reason, /waits for an answer/);
	await claimColumnDry(ctx, [acct(1), acct(2)]);
	assert.equal(posts(api).length, 0, "no yes, no claim");
	const [q] = listRequests(dir, NOW);
	assert.deepEqual([q.state, q.rule, q.account, q.grant, q.weekly_pct, q.weekly_resets_at, q.reset_ends_at], ["open", 1, 2, "b", 99, at(100 * H), at(10 * 24 * H)]);
	assert.match(q.reason, /out of room/);
	assert.deepEqual(eventsOf(ctx).map((e) => [e.type, e.id, e.account, e.rule]), [["reset-request", q.id, 2, 1]], "one request, one event");
	assert.equal(answerRequest(dir, q.id, true, NOW).ok, true);
	const out = await claimColumnDry(ctx, [acct(1), acct(2)]);
	assert.equal(out.claimed.grant, "b");
	assert.equal(posts(api).length, 1);
	assert.equal(posts(api)[0].body.request_id, claimRequestId(q.id));
	assert.equal(readRequest(dir, q.id).state, "claimed");
	const again = answerRequest(dir, q.id, true, NOW);
	assert.equal(again.ok, false);
	assert.match(again.message, /is claimed; nothing is sent/);
	await claimColumnDry(ctx, [acct(1), acct(2)]);
	assert.equal(posts(api).length, 1, "one request is claimed once");
});

test("ask mode, rule 2: the request is made with 24 hours left, and an approved one is claimed only in the last 30 minutes", async () => {
	const accounts = { tok1: usage(10, 60, [grant({ ends_at: at(20 * H) })]) };
	const api = fakeApi(accounts);
	let now = NOW;
	const acct = (n) => ({ number: n, email: `person${n}@example.com`, organizationUuid: `org-${n}`, accessToken: `tok${n}`, expiresAt: NOW + 48 * H });
	const { ctx, dir } = askCtx(api, { now: () => now });
	const early = await tick(ctx, [acct(1)]);
	assert.equal(early.requested.length, 1);
	const id = early.requested[0];
	assert.deepEqual((await tick(ctx, [acct(1)])).requested, [], "the same reset makes no second request");
	assert.equal(answerRequest(dir, id, true, now).ok, true);
	await tick(ctx, [acct(1)]);
	assert.equal(posts(api).length, 0, "approved, and not yet in the last 30 minutes");
	now = NOW + 20 * H - 20 * 60_000;
	const late = await tick(ctx, [acct(1)]);
	assert.deepEqual(late.claimed.map((c) => [c.account, c.grant, c.rule]), [[1, "g1", 2]]);
	assert.equal(posts(api).length, 1);
	assert.equal(readRequest(dir, id).state, "claimed");
	await tick(ctx, [acct(1)]);
	assert.equal(posts(api).length, 1);
});

test("ask mode: a rejected request and a request with no answer claim nothing, and no answer ends as a no", async () => {
	for (const answer of ["reject", "none"]) {
		const api = fakeApi({ tok1: usage(10, 60, [grant({ ends_at: at(10 * 60_000) })]) });
		let now = NOW;
		const { ctx, dir } = askCtx(api, { now: () => now });
		const out = await tick(ctx, [acct(1)]);
		const id = out.requested[0];
		if (answer === "reject") assert.equal(answerRequest(dir, id, false, now).request.state, "rejected");
		const due = await tick(ctx, [acct(1)]);
		assert.deepEqual(due.claimed, []);
		assert.ok(due.warnings.some((w) => w.kind === "claim-not-made" && w.detail.includes(id)), answer);
		assert.equal(posts(api).length, 0, answer);
		now = NOW + 11 * 60_000;
		assert.equal(listRequests(dir, now)[0].state, answer === "reject" ? "rejected" : "expired");
		assert.equal(answerRequest(dir, id, true, now).ok, answer === "reject", "a yes after the time is over is refused");
	}
});

test("ask mode: a claim by hand, and a claim that names no approved request, send nothing", async () => {
	const api = fakeApi({ tok1: usage(97, 60, [grant()]) });
	const { ctx, dir } = askCtx(api);
	const hand = await claimReset(ctx, acct(1), { grant: "g1" });
	assert.equal(hand.outcome, "skipped");
	assert.match(hand.reason, /needs an approved request/);
	assert.equal(api.calls.length, 0);
	await claimColumnDry(ctx, [acct(1)]);
	const [q] = listRequests(dir, NOW);
	for (const request of [q.id, "0000000000", "../../x"]) {
		const res = await claimReset(ctx, acct(1), { grant: "g1", rule: 1, request });
		assert.equal(res.outcome, "skipped");
		assert.match(res.reason, /no stored yes/);
	}
	answerRequest(dir, q.id, true, NOW);
	assert.match((await claimReset(ctx, acct(1), { grant: "g1", rule: 2, request: q.id })).reason, /no stored yes/, "a yes for rule 1 is no yes for rule 2");
	assert.match((await claimReset(ctx, acct(2), { grant: "g1", rule: 1, request: q.id })).reason, /no stored yes/, "nor for another account");
	assert.equal(posts(api).length, 0);
});

test("ask mode: an approved request whose rule stopped holding claims nothing and says why", async () => {
	const cases = [
		[usage(50, 60, [grant()]), /has room again \(weekly use 50%\)/],
		[usage(2, 60 + 7 * 24, [grant()]), /reset by itself/],
		[usage(97, 60, [grant({ resets_left: 0 })]), /used or ended/],
	];
	for (const [later, why] of cases) {
		const accounts = { tok1: usage(97, 60, [grant()]) };
		const api = fakeApi(accounts);
		const { ctx, dir } = askCtx(api);
		await claimColumnDry(ctx, [acct(1)]);
		const [q] = listRequests(dir, NOW);
		answerRequest(dir, q.id, true, NOW);
		accounts.tok1 = later;
		const res = await claimReset(ctx, acct(1), { grant: "g1", rule: 1, request: q.id });
		assert.equal(res.outcome, "skipped");
		const closed = readRequest(dir, q.id);
		assert.equal(closed.state, "not-claimed");
		assert.match(closed.why, why);
		assert.equal(posts(api).length, 0);
	}
});

test("ask mode: a waiting request closes with the reason when a later reading shows its rule stopped holding", async () => {
	const accounts = { tok1: usage(97, 60, [grant()]) };
	const api = fakeApi(accounts);
	const { ctx, dir } = askCtx(api);
	await claimColumnDry(ctx, [acct(1)]);
	accounts.tok1 = usage(40, 60, [grant()]);
	await tick(ctx, [acct(1)]);
	const [q] = listRequests(dir, NOW);
	assert.deepEqual([q.state, q.why], ["not-claimed", "the account has room again (weekly use 40%)"]);
	assert.equal(answerRequest(dir, q.id, true, NOW).ok, false);
	accounts.tok1 = usage(97, 60, [grant()]);
	await claimColumnDry(ctx, [acct(1)]);
	assert.equal(readRequest(dir, q.id).state, "open", "the rule holds again: the request opens again");
	assert.equal(eventsOf(ctx).filter((e) => e.type === "reset-request").length, 2);
});

test("ask mode: two machines make the same request, and the reset is claimed once", async () => {
	const accounts = { tok1: usage(97, 60, [grant()]) };
	const api = fakeApi(accounts, {
		post: (call, reply) => {
			accounts.tok1 = usage(0, 7 * 24, [grant({ resets_left: 0 })]);
			return reply(200, { result: "reset", resets_left: 0 });
		},
	});
	const one = askCtx(api);
	const two = askCtx(api);
	for (const m of [one, two]) await claimColumnDry(m.ctx, [acct(1)]);
	const id = listRequests(one.dir, NOW)[0].id;
	assert.equal(listRequests(two.dir, NOW)[0].id, id);
	for (const m of [one, two]) answerRequest(m.dir, id, true, NOW);
	const results = [];
	for (const m of [one, two]) results.push(await claimReset(m.ctx, acct(1), { grant: "g1", rule: 1, request: id }));
	assert.deepEqual(results.map((r) => r.outcome), ["reset", "skipped"]);
	assert.equal(posts(api).length, 1);
	assert.deepEqual([readRequest(one.dir, id).state, readRequest(two.dir, id).state], ["claimed", "not-claimed"]);
});

test("ask mode: a dry run makes no request and plans only an approved, due claim; auto mode makes no request", async () => {
	const api = fakeApi({ tok1: usage(10, 60, [grant({ ends_at: at(10 * 60_000) })]) });
	const { ctx, dir } = askCtx(api);
	assert.deepEqual((await tick(ctx, [acct(1)], { dryRun: true })).planned, []);
	assert.deepEqual(listRequests(dir, NOW), []);
	const id = (await tick(ctx, [acct(1)])).requested[0];
	answerRequest(dir, id, true, NOW);
	assert.deepEqual((await tick(ctx, [acct(1)], { dryRun: true })).planned, [{ account: 1, grant: "g1", rule: 2, request: id }]);
	assert.equal(posts(api).length, 0);
	const auto = ctxFor(api.fetch);
	const out = await tick(auto.ctx, [acct(1)]);
	assert.equal(out.requested, undefined);
	assert.equal(out.claimed.length, 1);
	assert.deepEqual(listRequests(auto.dir, NOW), []);
});

test("listText with no login says so, never an empty line", () => {
	assert.match(listText([]), /no login/);
});

test("a refused answer to a reset request names the next command to run", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "resets-words-"));
	const none = answerRequest(dir, "missing-id", true, NOW);
	assert.equal(none.ok, false);
	assert.match(none.message, /poolshark resets requests/);
	assert.doesNotMatch(none.message, /^no request \S+$/);
});
