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
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const H = 3_600_000;
export const API = "https://api.anthropic.com";
/** The weekly use at or above which a usable reset is worth claiming (rule 1). */
export const FULL_PCT = 95;
/** The window that counts as "soon": a reset that ends inside it is claimed before it is lost (rule 2), and a weekly reset inside it makes rule 1 hold. */
export const SOON_MS = 24 * H;
/** How often `poolshark tick` runs; rule 2 claims at the last check before the reset ends. */
export const TICK_MS = 15 * 60_000;
/** A claim whose answer was lost blocks the same grant for this long. */
export const MAYBE_SPENT_MS = 24 * H;
const LOCK_STALE_MS = 5 * 60_000;

/** An address shown as its first letter and its domain's last part: "a…@….com". */
export function maskEmail(email) {
	if (typeof email !== "string" || !email.includes("@")) return email ? "…" : null;
	const [user, domain] = email.split("@");
	const tld = domain.includes(".") ? domain.slice(domain.lastIndexOf(".")) : "";
	return `${user.slice(0, 1)}…@…${tld}`;
}

/** A time in UTC: "Thu Dec 10, 22:00 UTC". Null stays "—". */
export function utc(iso) {
	const t = Date.parse(iso ?? "");
	if (!Number.isFinite(t)) return "—";
	const f = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
	const p = Object.fromEntries(f.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
	return `${p.weekday} ${p.month} ${p.day}, ${p.hour}:${p.minute} UTC`;
}

const span = (ms) => (ms >= 48 * H ? `${Math.round(ms / (24 * H))} days` : `${Math.max(0, Math.round(ms / H))} hours`);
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
		fs.mkdirSync(eventsDir, { recursive: true });
		fs.appendFileSync(path.join(eventsDir, `${event.at.slice(0, 10)}.jsonl`), `${JSON.stringify(event)}\n`);
	} catch {
		// the log is secondary
	}
}

function writeAtomic(file, value) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const tmp = `${file}.tmp-${process.pid}`;
	fs.writeFileSync(tmp, `${JSON.stringify(value)}\n`, { mode: 0o600 });
	fs.renameSync(tmp, file);
}

const alive = (pid) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return e?.code === "EPERM";
	}
};

/** One claim lock per account: a file made with the exclusive flag, holding the owner's process id. A dead or old owner's lock is taken over once. */
export async function withClaimLock(file, fn, now = Date.now) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	for (let attempt = 0; ; attempt++) {
		try {
			fs.writeFileSync(file, JSON.stringify({ pid: process.pid, at: now() }), { flag: "wx", mode: 0o600 });
			break;
		} catch (e) {
			if (e?.code !== "EEXIST") throw e;
			let owner = null;
			try {
				owner = JSON.parse(fs.readFileSync(file, "utf8"));
			} catch {}
			const dead = !owner || !alive(owner.pid) || now() - owner.at > LOCK_STALE_MS;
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
 */
export async function claimReset(ctx, a, { grant = null, rule = null } = {}) {
	const now = ctx.now();
	if (expired(a, now)) return { outcome: "skipped", grant, reason: "login expired" };
	const file = path.join(ctx.stateDir, "claims", `account-${a.number}.json`);
	let result;
	try {
		result = await withClaimLock(path.join(ctx.stateDir, "claims", `account-${a.number}.lock`), async () => {
			const fresh = parseUsage(await call(ctx, a, "GET", USAGE_ROUTE));
			const ev = evaluate(fresh, ctx.now());
			let g;
			if (rule === 1) g = ev.rule1;
			else if (rule === 2) g = ev.rule2;
			else if (grant) g = fresh.grants.find((x) => x.id === grant && isUsable(x) && endOf(x) > ctx.now()) ?? null;
			else g = fresh.grants.filter((x) => isUsable(x) && kindOf(x) === "weekly" && endOf(x) > ctx.now()).sort((x, y) => endOf(x) - endOf(y))[0] ?? null;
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
			const request_id = randomUUID();
			const record = { request_id, grant: g.id, rule, at: new Date(ctx.now()).toISOString(), outcome: null };
			writeAtomic(file, record);
			let r;
			try {
				r = await call(ctx, a, "POST", `/api/organizations/${org}/reset_rate_limits`, { program: "cedar_ember", grant_id: g.id, request_id });
			} catch (e) {
				const outcome = e.status ? "refused" : "unknown";
				writeAtomic(file, { ...record, outcome });
				return { outcome, grant: g.id, request_id, reason: e.message };
			}
			const outcome = r?.result === "reset" ? "reset" : "refused";
			writeAtomic(file, { ...record, outcome });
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
	// A busy account is still a candidate: rule 1 only holds at 95% weekly use, so it is the account out of room.
	const best = pickRule1(rows);
	if (!best) return { claimed: null, reason: "no account is at 95% weekly use with a usable weekly reset and a far weekly reset", rows };
	const a = accounts.find((x) => x.number === best.number);
	const res = await claimReset(ctx, a, { grant: best.rule1.id, rule: 1 });
	return { claimed: res.outcome === "reset" ? res : null, account: best.number, result: res, rows };
}

/**
 * `poolshark tick`, the resets part: rule 2 and the expiry warnings. With `dryRun` nothing is claimed (the `status` path) and
 * `planned` lists what would be. Returns {claimed, planned, warnings, rows}.
 */
export async function tick(ctx, accounts, { dryRun = false } = {}) {
	const now = ctx.now();
	const rows = await readRows(ctx, accounts);
	const claimed = [];
	const planned = [];
	const warnings = [];
	for (const r of rows) {
		for (const g of r.grants) {
			const left = endOf(g) - now;
			if (Number(g.resets_left) > 0 && left > 0 && left <= SOON_MS && !(isUsable(g) && kindOf(g) === "weekly")) {
				warnings.push({ kind: "reset-expiry", detail: `#${r.number}: reset ${g.id} (${g.resets_left} left) ends in ${span(left)} and is not claimable: ${r.hold ?? "not usable now"}` });
			}
		}
		if (!r.rule2) continue;
		if (!rule2Due(r, r.rule2, now, ctx.tickMs ?? TICK_MS)) {
			warnings.push({ kind: "reset-expiry", detail: `#${r.number}: reset ${r.rule2.id} ends in ${span(endOf(r.rule2) - now)}; it is claimed at the last check before it ends` });
			continue;
		}
		if (ctx.busy?.has(r.number) && !(r.weekly?.pct >= FULL_PCT)) continue;
		if (dryRun) {
			planned.push({ account: r.number, grant: r.rule2.id, rule: 2 });
			continue;
		}
		const a = accounts.find((x) => x.number === r.number);
		const res = await claimReset(ctx, a, { grant: r.rule2.id, rule: 2 });
		if (res.outcome === "reset") claimed.push({ account: r.number, grant: res.grant, rule: 2, request_id: res.request_id });
		else warnings.push({ kind: "claim-not-made", detail: `#${r.number}: ${res.outcome}${res.reason ? ` (${res.reason})` : ""}` });
	}
	return { claimed, planned, warnings, rows };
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
export function makeContext({ beta, claudeVersion, stateDir = path.join(os.homedir(), ".poolshark"), eventsDir = path.join(stateDir, "events"), fetch: fetchFn = fetch, now = Date.now, api = API, busy, tickMs } = {}) {
	return { beta, claudeVersion, stateDir, eventsDir, fetch: fetchFn, now, api, busy, tickMs };
}
