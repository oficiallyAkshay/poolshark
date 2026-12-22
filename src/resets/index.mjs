/**
 * src/resets: free limit resets for the Claude accounts (plan section 5.3, contract C-RST-1 to C-RST-5).
 *
 * The logins come from the caller (the claude-accounts source owns them): `accounts` is a list of
 * {number, email, organizationUuid, accessToken, expiresAt, expired}. This module never refreshes a login, and never calls
 * an expired one. Every read and claim sends Claude Code's own `User-Agent`: the usage read answers only to it.
 *
 * Rule 1 (column dry) is `claimColumnDry`: the engine calls it when a column has no room. Rule 2 (before it is lost) is
 * `tick`. `tick({dryRun: true})` is what `status` calls: it reports what a tick would claim and sends no POST.
 * The 5-hour reset is read and shown, never claimed.
 *
 * With `ctx.mode` "ask" a rule claims nothing by itself: it makes one request (requests.mjs), and `claimReset` sends a claim
 * only for a request whose stored state is `approved`. Every claim goes through `claimReset`, so that check is the one gate.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { maskEmail } from "../engine/room.mjs";
import { pidAlive } from "../engine/running.mjs";
import { appendState, writeState } from "../engine/state-file.mjs";
import { claimRequestId, closeRequest, listRequests, proposeRequest, readRequest, saveRequest, whyNot } from "./requests.mjs";

const H = 3_600_000;
export const API = "https://api.anthropic.com";
/** The weekly use at or above which a usable reset is worth claiming (rule 1). */
export const FULL_PCT = 95;
/** The window that counts as "soon": a reset that ends inside it is claimed before it is lost (rule 2), and a weekly reset inside it makes rule 1 hold. */
export const SOON_MS = 24 * H;
/** How often `poolshark tick` runs; rule 2 claims when the reset ends within two ticks. */
export const TICK_MS = 15 * 60_000;
/** A claim whose answer was lost blocks the same grant for this long. */
export const MAYBE_SPENT_MS = 24 * H;
const LOCK_STALE_MS = 5 * 60_000;

/** A time in UTC: "Thu Dec 10, 22:00 UTC". Null stays "—". */
export function utc(iso) {
	const t = Date.parse(iso ?? "");
	if (!Number.isFinite(t)) return "—";
	const f = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
	const p = Object.fromEntries(f.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
	return `${p.weekday} ${p.month} ${p.day}, ${p.hour}:${p.minute} UTC`;
}

/** A length of time in words: days from 48 hours, minutes under 2 hours, else hours. */
const span = (ms) => {
	if (ms >= 48 * H) return `${Math.round(ms / (24 * H))} days`;
	if (ms >= 2 * H) return `${Math.round(ms / H)} hours`;
	const m = Math.max(0, Math.round(ms / 60_000));
	return `${m} minute${m === 1 ? "" : "s"}`;
};
const endOf = (g) => (Number.isFinite(Date.parse(g.ends_at ?? "")) ? Date.parse(g.ends_at) : Infinity);
const isUsable = (g) => g.usable_now === true && g.paused !== true && Number(g.resets_left) > 0;
/** "weekly" when the reset refills the weekly limit (or names nothing it clears); "five-hour" when it clears only the shorter window. */
const kindOf = (g) => ((g.clears ?? []).length && !g.clears.includes("seven_day") ? "five-hour" : "weekly");
const expired = (a, now) => a.expired === true || !a.accessToken || (typeof a.expiresAt === "number" && a.expiresAt <= now);

/**
 * One account's answer from its weekly use and its resets. `weekly` is {pct, resetsAt}; `grants` are the usage endpoint's
 * grants. Returns {rule1, rule2, hold}: rule1 and rule2 are the grant a rule would claim (or null); `hold` says why not.
 * Only a reset that refills the weekly limit is a candidate; a 5-hour reset is never one.
 */
export function evaluate({ weekly, grants }, now) {
	const live = (grants ?? []).filter((g) => Number(g.resets_left) > 0 && endOf(g) > now).sort((a, b) => endOf(a) - endOf(b));
	if (!live.length) return { rule1: null, rule2: null, hold: "no reset left" };
	const usable = live.filter((g) => isUsable(g) && kindOf(g) === "weekly");
	if (!usable.length) {
		const g = live[0];
		const why = kindOf(g) === "five-hour" ? "the 5-hour reset is shown, never claimed" : g.paused ? "paused" : g.unavailable_reason ? `not usable now (${g.unavailable_reason})` : g.use_requires_limit ? "usable only at the limit" : "not usable now";
		return { rule1: null, rule2: null, hold: why };
	}
	const first = usable[0];
	const rule2 = endOf(first) - now <= SOON_MS ? first : null;
	const pct = weekly?.pct;
	const toReset = Date.parse(weekly?.resetsAt ?? "") - now;
	let rule1 = null;
	let hold = null;
	if (typeof pct !== "number") hold = "weekly use not read";
	else if (pct < FULL_PCT) hold = `weekly use ${Math.round(pct)}% is below ${FULL_PCT}%`;
	else if (!(toReset > SOON_MS)) hold = `the weekly limit refills by itself in ${Number.isFinite(toReset) ? span(toReset) : "an unknown time"}`;
	else rule1 = first;
	return { rule1, rule2, hold };
}

/**
 * Rule 2 is due when the reset's end, or the account's own weekly reset if that comes first, is no more than two ticks away:
 * one late or missed tick still leaves a check before the reset is lost.
 */
export function rule2Due(row, grant, now, tickMs = TICK_MS) {
	const weeklyAt = Date.parse(row.weekly?.resetsAt ?? "");
	const last = Math.min(endOf(grant), Number.isFinite(weeklyAt) && weeklyAt > now ? weeklyAt : Infinity);
	return last - now <= 2 * tickMs;
}

/** Rule 1 for the pool: among the rows whose rule 1 holds, the account whose weekly reset is furthest away. Null when none. */
export function pickRule1(rows) {
	const cands = rows.filter((r) => r.rule1);
	if (!cands.length) return null;
	return cands.sort((a, b) => Date.parse(b.weekly.resetsAt) - Date.parse(a.weekly.resetsAt))[0];
}

/** Writes one event line to <eventsDir>/<UTC day>.jsonl. A failed write never loses the answer. */
export function appendEvent(eventsDir, event) {
	try {
		appendState(path.join(eventsDir, `${event.at.slice(0, 10)}.jsonl`), `${JSON.stringify(event)}\n`);
	} catch {
		// the log is secondary
	}
}

/** One claim lock per account: a file made with the exclusive flag, holding the owner's process id. A dead or old owner's lock is taken over once. */
export async function withClaimLock(file, fn, now = Date.now) {
	for (let attempt = 0; ; attempt++) {
		try {
			writeState(file, JSON.stringify({ pid: process.pid, at: now() }), { exclusive: true });
			break;
		} catch (e) {
			if (e?.code !== "EEXIST") throw e;
			let owner = null;
			try {
				owner = JSON.parse(fs.readFileSync(file, "utf8"));
			} catch {}
			const dead = !owner || !pidAlive(owner.pid) || now() - owner.at > LOCK_STALE_MS;
			if (!dead || attempt >= 1) throw Object.assign(new Error(`claim lock ${path.basename(file)} is held`), { name: "LockBusy" });
			fs.rmSync(file, { force: true });
		}
	}
	try {
		return await fn();
	} finally {
		fs.rmSync(file, { force: true });
	}
}

async function call(ctx, a, method, route, body) {
	const res = await ctx.fetch(`${ctx.api ?? API}${route}`, {
		method,
		headers: { authorization: `Bearer ${a.accessToken}`, "anthropic-beta": ctx.beta, "user-agent": `claude-cli/${ctx.claudeVersion} (external, cli)`, ...(body ? { "content-type": "application/json" } : {}) },
		...(body ? { body: JSON.stringify(body) } : {}),
		signal: AbortSignal.timeout(30_000),
	});
	const text = await res.text();
	let json = null;
	try {
		json = JSON.parse(text);
	} catch {}
	// An answer with an error status is a known refusal; a throw before it (no `status`) leaves a POST's outcome unknown.
	if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}${json?.error?.message ? `: ${json.error.message}` : ""}`), { status: res.status });
	return json;
}

const USAGE_ROUTE = "/api/oauth/usage?cedar_ember=1&skip_spend=1";

function parseUsage(u) {
	const ce = u?.cedar_ember ?? {};
	const weekly = { pct: u?.seven_day?.utilization ?? null, resetsAt: u?.seven_day?.resets_at ?? null };
	const grants = (ce.grants ?? []).map((g) => ({ id: g.id, label: g.label ?? null, resets_left: g.resets_left ?? 0, resets_total: g.resets_total ?? null, ends_at: g.ends_at ?? null, usable_now: g.usable_now === true, paused: g.paused === true, use_requires_limit: g.use_requires_limit === true, unavailable_reason: g.unavailable_reason ?? null, clears: g.clears ?? [] }));
	return { weekly, grants, ce };
}

/** One account's row: weekly use, resets, and what each rule would claim. An expired login is never called. */
export async function readRow(ctx, a) {
	const now = ctx.now();
	const row = { number: a.number, email: maskEmail(a.email), status: "ok", weekly: null, grants: [], rule1: null, rule2: null, hold: null };
	if (expired(a, now)) return { ...row, status: "login expired", hold: "login expired" };
	let parsed;
	try {
		parsed = parseUsage(await call(ctx, a, "GET", USAGE_ROUTE));
	} catch (e) {
		return { ...row, status: `read failed (${e.message})`, hold: "read failed" };
	}
	const { weekly, grants, ce } = parsed;
	const ev = evaluate({ weekly, grants }, now);
	const status = ce.eligible === false ? `ineligible (${ce.ineligible_reason ?? "no reason"})` : "ok";
	return { ...row, status, weekly, grants, cooldown_until: ce.cooldown_until ?? null, ...ev, hold: status === "ok" ? ev.hold : "ineligible", ...(status === "ok" ? {} : { rule1: null, rule2: null }) };
}

export const readRows = (ctx, accounts) => Promise.all(accounts.map((a) => readRow(ctx, a)));

/** The status JSON `resets` array: one entry per reset held. */
export function resetsRows(rows) {
	return rows.flatMap((r) => r.grants.map((g) => ({ account: r.number, grant: g.id, kind: kindOf(g), ends_at: g.ends_at, usable: isUsable(g) })));
}

/**
 * Claims one reset on one account, under the account's claim lock. The reading is fresh (read inside the lock), the request id is
 * written to <stateDir>/claims/account-<n>.json before the send, and a grant whose last claim may have spent a reset is not
 * claimed again. `rule` 1 or 2 checks that rule on the fresh reading; null is a claim by hand. Returns
 * {outcome, grant, request_id, response?, reason?}; outcome is `reset`, `refused`, `unknown` (the send may have spent it),
 * `skipped` (nothing was sent) or `error` (nothing was sent).
 *
 * `request` is the id of a reset request. In ask mode a claim without one sends nothing, and with one it sends only when the
 * stored request is `approved` for this rule, account and reset: the request is marked `sent` before the send, so it claims once.
 */
export async function claimReset(ctx, a, { grant = null, rule = null, request = null } = {}) {
	const now = ctx.now();
	if (ctx.mode === "ask" && !request) return { outcome: "skipped", grant, reason: "claims.mode is ask: a claim needs an approved request (poolshark resets requests)" };
	if (expired(a, now)) return { outcome: "skipped", grant, reason: "login expired" };
	const file = path.join(ctx.stateDir, "claims", `account-${a.number}.json`);
	let result;
	try {
		result = await withClaimLock(path.join(ctx.stateDir, "claims", `account-${a.number}.lock`), async () => {
			// The stored yes is read inside the lock: a second process that comes after the send finds the request `sent` or closed.
			const req = request ? readRequest(ctx.stateDir, request) : null;
			if (request && !(req?.state === "approved" && req.rule === rule && req.account === a.number && Date.parse(req.expires_at) > ctx.now())) {
				return { outcome: "skipped", grant: req?.grant ?? grant, reason: `request ${request} has no stored yes (${req ? `it is ${req.state}` : "no such request"})` };
			}
			const fresh = parseUsage(await call(ctx, a, "GET", USAGE_ROUTE));
			const ev = evaluate(fresh, ctx.now());
			let g;
			if (rule === 1) g = ev.rule1;
			else if (rule === 2) g = ev.rule2;
			else if (grant) g = fresh.grants.find((x) => x.id === grant && isUsable(x) && endOf(x) > ctx.now()) ?? null;
			else g = fresh.grants.filter((x) => isUsable(x) && kindOf(x) === "weekly" && endOf(x) > ctx.now()).sort((x, y) => endOf(x) - endOf(y))[0] ?? null;
			if (req) {
				const why = whyNot(req, fresh, g, ctx.now());
				if (why) {
					closeRequest(ctx.stateDir, req, "not-claimed", why, ctx.now());
					return { outcome: "skipped", grant: req.grant, reason: why };
				}
			}
			if (!g || (grant && rule && g.id !== grant)) return { outcome: "skipped", grant: g?.id ?? grant, reason: `rule ${rule ?? "by hand"} does not hold on a fresh reading` };
			let prior = null;
			try {
				prior = JSON.parse(fs.readFileSync(file, "utf8"));
			} catch {}
			if (prior && prior.grant === g.id && prior.outcome !== "reset" && prior.outcome !== "refused" && ctx.now() - Date.parse(prior.at) < MAYBE_SPENT_MS) {
				return { outcome: "skipped", grant: g.id, reason: `an earlier claim (request ${prior.request_id}) may have spent this reset; check the account, then delete ${file}` };
			}
			let org = a.organizationUuid;
			if (!org) org = (await call(ctx, a, "GET", "/api/oauth/profile"))?.organization?.uuid;
			if (!org) return { outcome: "skipped", grant: g.id, reason: "no organization uuid" };
			const request_id = req ? claimRequestId(req.id) : randomUUID();
			const record = { request_id, grant: g.id, rule, at: new Date(ctx.now()).toISOString(), outcome: null };
			writeState(file, `${JSON.stringify(record)}\n`);
			const sent = req ? saveRequest(ctx.stateDir, { ...req, state: "sent", claim_request_id: request_id }) : null;
			let r;
			try {
				r = await call(ctx, a, "POST", `/api/organizations/${org}/reset_rate_limits`, { program: "cedar_ember", grant_id: g.id, request_id });
			} catch (e) {
				const outcome = e.status ? "refused" : "unknown";
				writeState(file, `${JSON.stringify({ ...record, outcome })}\n`);
				if (sent) closeRequest(ctx.stateDir, sent, "failed", outcome === "unknown" ? "the claim's answer was lost; it may have spent the reset" : `the claim was refused (${e.message})`, ctx.now());
				return { outcome, grant: g.id, request_id, reason: e.message };
			}
			const outcome = r?.result === "reset" ? "reset" : "refused";
			writeState(file, `${JSON.stringify({ ...record, outcome })}\n`);
			if (sent) closeRequest(ctx.stateDir, sent, outcome === "reset" ? "claimed" : "failed", outcome === "reset" ? null : "the claim was refused", ctx.now());
			return { outcome, grant: g.id, request_id, response: r };
		}, ctx.now);
	} catch (e) {
		result = e.name === "LockBusy" ? { outcome: "skipped", grant, reason: e.message } : { outcome: "error", grant, reason: e.message };
	}
	if (result.request_id) appendEvent(ctx.eventsDir, { at: new Date(ctx.now()).toISOString(), type: "claim", account: a.number, grant: result.grant, rule, outcome: result.outcome, request_id: result.request_id });
	return result;
}

/** Rule 1: the engine found the column dry. Claims one reset on the best account, or says why none. */
export async function claimColumnDry(ctx, accounts) {
	const rows = await readRows(ctx, accounts);
	if (ctx.mode === "ask") settleRequests(ctx, rows);
	// A busy account is still a candidate: rule 1 only holds at 95% weekly use, so it is the account out of room.
	const best = pickRule1(rows);
	if (!best) return { claimed: null, reason: "no account is at 95% weekly use with a usable weekly reset and a far weekly reset", rows };
	const a = accounts.find((x) => x.number === best.number);
	let request = null;
	if (ctx.mode === "ask") {
		const toReset = Date.parse(best.weekly.resetsAt) - ctx.now();
		request = requestFor(ctx, { rule: 1, account: a, row: best, grant: best.rule1, reason: `every credit key and account is out of room; account #${best.number} is at ${Math.round(best.weekly.pct)}% weekly use and refills by itself in ${span(toReset)}` }).request;
		if (request.state !== "approved") return { claimed: null, account: best.number, reason: `reset request ${request.id} ${stateWords(request)}`, request: request.id, rows };
	}
	const res = await claimReset(ctx, a, { grant: best.rule1.id, rule: 1, request: request?.id ?? null });
	return { claimed: res.outcome === "reset" ? res : null, account: best.number, result: res, rows };
}

const stateWords = (q) => (q.state === "open" ? `waits for an answer (poolshark resets approve ${q.id})` : q.state === "rejected" ? "was rejected" : `is ${q.state}${q.why ? ` (${q.why})` : ""}`);

/** The request for a rule's reset, made when there is none, with its one `reset-request` event. A dry run makes none. */
function requestFor(ctx, want, { write = true } = {}) {
	const out = proposeRequest(ctx.stateDir, want, ctx.now(), { write });
	const q = out.request;
	if (out.created) appendEvent(ctx.eventsDir, { at: q.created_at, type: "reset-request", id: q.id, account: q.account, grant: q.grant, rule: q.rule, reason: q.reason, weekly_pct: q.weekly_pct, weekly_resets_at: q.weekly_resets_at, reset_ends_at: q.reset_ends_at, expires_at: q.expires_at });
	return out;
}

/** Closes each waiting request whose rule no longer holds on these rows, with the reason. A row that was not read closes none. */
export function settleRequests(ctx, rows) {
	const now = ctx.now();
	for (const q of listRequests(ctx.stateDir, now)) {
		if (q.state !== "open" && q.state !== "approved") continue;
		const row = rows.find((r) => r.number === q.account);
		if (!row || row.status !== "ok" || !row.weekly) continue;
		const why = whyNot(q, row, q.rule === 1 ? row.rule1 : row.rule2, now);
		if (why) closeRequest(ctx.stateDir, q, "not-claimed", why, now);
	}
}

/**
 * `poolshark tick`, the resets part: rule 2 and the expiry warnings. With `dryRun` nothing is claimed (the `status` path) and
 * `planned` lists what would be. Returns {claimed, planned, warnings, rows}.
 *
 * In ask mode a reset with 24 hours left becomes a request (`requested` lists the new ids), and only an approved one is
 * claimed, still in the last two ticks.
 */
export async function tick(ctx, accounts, { dryRun = false } = {}) {
	const now = ctx.now();
	const rows = await readRows(ctx, accounts);
	const claimed = [];
	const planned = [];
	const warnings = [];
	const requested = [];
	const ask = ctx.mode === "ask";
	if (ask && !dryRun) settleRequests(ctx, rows);
	for (const r of rows) {
		for (const g of r.grants) {
			const left = endOf(g) - now;
			if (Number(g.resets_left) > 0 && left > 0 && left <= SOON_MS && !(isUsable(g) && kindOf(g) === "weekly")) {
				warnings.push({ kind: "reset-expiry", detail: `#${r.number}: reset ${g.id} (${g.resets_left} left) ends in ${span(left)} and is not claimable: ${r.hold ?? "not usable now"}` });
			}
		}
		if (!r.rule2) continue;
		const a = accounts.find((x) => x.number === r.number);
		let q = null;
		if (ask) {
			const made = requestFor(ctx, { rule: 2, account: a, row: r, grant: r.rule2, reason: `the reset ends in ${span(endOf(r.rule2) - now)} and is lost if it is not claimed; a yes claims it in its last 30 minutes` }, { write: !dryRun });
			q = made.request;
			if (made.created) requested.push(q.id);
		}
		if (!rule2Due(r, r.rule2, now, ctx.tickMs ?? TICK_MS)) {
			warnings.push({ kind: "reset-expiry", detail: `#${r.number}: reset ${r.rule2.id} ends in ${span(endOf(r.rule2) - now)}; it is claimed when it ends within two ticks${q ? `; request ${q.id} ${stateWords(q)}` : ""}` });
			continue;
		}
		if (ctx.busy?.has(r.number) && !(r.weekly?.pct >= FULL_PCT)) continue;
		if (ask && q?.state !== "approved") {
			if (q) warnings.push({ kind: "claim-not-made", detail: `#${r.number}: reset ${r.rule2.id} ends in ${span(endOf(r.rule2) - now)} and is not claimed: request ${q.id} ${stateWords(q)}` });
			continue;
		}
		if (dryRun) {
			planned.push({ account: r.number, grant: r.rule2.id, rule: 2, ...(q ? { request: q.id } : {}) });
			continue;
		}
		const res = await claimReset(ctx, a, { grant: r.rule2.id, rule: 2, request: q?.id ?? null });
		if (res.outcome === "reset") claimed.push({ account: r.number, grant: res.grant, rule: 2, request_id: res.request_id });
		else warnings.push({ kind: "claim-not-made", detail: `#${r.number}: ${res.outcome}${res.reason ? ` (${res.reason})` : ""}` });
	}
	return { claimed, planned, warnings, rows, ...(ask ? { requested } : {}) };
}

/** Text for `resets requests`. */
export function requestsText(requests) {
	if (!requests.length) return "no reset request";
	const lines = [];
	for (const q of requests) {
		lines.push(`${q.id}  ${q.state}  rule ${q.rule}  account #${q.account} ${q.email ?? "—"}  weekly ${q.weekly_pct == null ? "?" : `${Math.round(q.weekly_pct)}%`}, resets by itself ${utc(q.weekly_resets_at)}  reset ${q.grant} ends ${utc(q.reset_ends_at)}`);
		lines.push(`   ${q.reason}`);
		if (q.state === "open") lines.push(`   answer before ${utc(q.expires_at)}: poolshark resets approve ${q.id} | poolshark resets reject ${q.id}  (no answer is a no)`);
		else if (q.why) lines.push(`   ${q.why}`);
	}
	return lines.join("\n");
}

/** Text for `resets list`. */
export function listText(rows) {
	const lines = [];
	for (const r of rows) {
		const w = r.weekly ? `weekly ${r.weekly.pct == null ? "?" : `${Math.round(r.weekly.pct)}%`}, resets ${utc(r.weekly.resetsAt)}` : r.status;
		lines.push(`#${r.number} ${r.email ?? "—"}  ${w}${r.weekly && r.status !== "ok" ? `  (${r.status})` : ""}`);
		const act = r.rule1 ? `rule 1 would claim ${r.rule1.id}` : r.rule2 ? `rule 2 would claim ${r.rule2.id} at the last check` : `hold: ${r.hold}`;
		lines.push(`   ${act}`);
		for (const g of r.grants) lines.push(`   - ${g.id}  ${kindOf(g)}  ${g.resets_left} left  use by ${utc(g.ends_at)}  ${isUsable(g) ? "usable now" : "not usable now"}`);
	}
	return lines.join("\n");
}

/** The context a caller builds: its logins' beta header, Claude Code's version, the state and events folders. */
export function makeContext({ beta, claudeVersion, stateDir = path.join(os.homedir(), ".poolshark"), eventsDir = path.join(stateDir, "events"), fetch: fetchFn = fetch, now = Date.now, api = API, busy, tickMs, mode = "auto" } = {}) {
	return { beta, claudeVersion, stateDir, eventsDir, fetch: fetchFn, now, api, busy, tickMs, mode };
}
