import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { claimColumnDry, claimReset, evaluate, listText, makeContext, pickRule1, readRow, resetsRows, rule2Due, tick, withClaimLock } from "../../src/resets/index.mjs";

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

test("rule 2 is due two ticks before the end, so one late tick loses no reset, or before the weekly reset when that comes first", () => {
	const row = { weekly: { resetsAt: at(60 * H) } };
	assert.equal(rule2Due(row, grant({ ends_at: at(31 * 60_000) }), NOW), false, "more than two ticks away");
	assert.equal(rule2Due(row, grant({ ends_at: at(30 * 60_000) }), NOW), true, "exactly two ticks away");
	assert.equal(rule2Due(row, grant({ ends_at: at(16 * 60_000) }), NOW), true, "one tick plus a minute away");
	assert.equal(rule2Due(row, grant({ ends_at: at(14 * 60_000) }), NOW), true);
	const early = { weekly: { resetsAt: at(10 * 60_000) } };
	assert.equal(rule2Due(early, grant({ ends_at: at(5 * H) }), NOW), true);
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
	fs.writeFileSync(path.join(dir, "claims", "account-1.lock"), JSON.stringify({ pid: process.pid, at: NOW }));
	const res = await claimReset(ctx, acct(1), { grant: "g1", rule: 1 });
	assert.equal(res.outcome, "skipped");
	assert.equal(api.calls.length, 0);
});

test("a lock left by a dead process is taken over", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "resets-lock-"));
	const file = path.join(dir, "a.lock");
	fs.writeFileSync(file, JSON.stringify({ pid: 2 ** 22 + 12345, at: NOW }));
	assert.equal(await withClaimLock(file, async () => "ran", () => NOW), "ran");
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

test("tick leaves an account a running job uses unless it is out of room", async () => {
	const api = fakeApi({ tok1: usage(10, 60, [grant({ ends_at: at(10 * 60_000) })]), tok2: usage(97, 60, [grant({ id: "g2", ends_at: at(10 * 60_000) })]) });
	const { ctx } = ctxFor(api.fetch, { busy: new Set([1, 2]) });
	const out = await tick(ctx, [acct(1), acct(2)]);
	assert.deepEqual(out.claimed.map((c) => c.account), [2]);
});

test("a time under 2 hours is said in minutes, from 2 hours in hours, from 48 hours in days", () => {
	const hold = (ms) => evaluate({ weekly: { pct: 99, resetsAt: at(ms) }, grants: [grant()] }, NOW).hold;
	assert.equal(hold(45 * 60_000), "the weekly limit refills by itself in 45 minutes");
	assert.equal(hold(60_000), "the weekly limit refills by itself in 1 minute");
	assert.equal(hold(119 * 60_000), "the weekly limit refills by itself in 119 minutes");
	assert.equal(hold(2 * H), "the weekly limit refills by itself in 2 hours");
});
