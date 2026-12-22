/**
 * src/credit: API credit left per Console organization (plan section 5.4, contract C-CRD-1 to C-CRD-7).
 *
 * The source is the Admin API: spend per organization from the cost report, in whole UTC days. No Console sign-in, ever.
 * No API lists grants, so each organization's config names its plan amount and its grant day: a grant is added on its grant
 * day and expires `grantDays` (33) days later; the next grant day is the expiry minus `nextGrantBeforeExpiryDays` (3).
 * Credit left is the live grants minus the spend, the grant that expires first used first. Figures are for display: they
 * never pick or skip a key.
 *
 * An org in config: {name, adminKey, planUsd, grantDay, keys: [names], spendLimitUsd?}. `adminKey` and each key are secret
 * names; `readSecret(name)` returns a value and is the caller's (a secret adapter). This module never prints a value.
 */
import fs from "node:fs";
import path from "node:path";

const DAY = 86_400_000;
const HOUR = 3_600_000;
export const ADMIN_API = "https://api.anthropic.com/v1/organizations";
/** The plan's values; every one is a setting of the caller's config. */
export const DEFAULTS = {
	grantDays: 33,
	nextGrantBeforeExpiryDays: 3,
	/** A grant that will expire within this many days with value left is warned about. */
	warnDays: 5,
	/** The words of the refusal a key gets when its organization's spend limit has paused it. */
	pausedText: "specified API usage limits",
	/** `tick` reads spend at least this often. */
	readEveryMs: HOUR,
};
export const CANNOT_SEE = "Not seen: credit bought or granted outside the plan, a first grant shorter than the grant length, and a changed grant pattern. A figure that differs from the Console means the config's plan amount or grant day needs a correction. Spend is read in whole UTC days and ends at spend_read_to (not counted).";

const cents = (usd) => Math.round(usd * 100);
const usd = (c) => Math.round(c) / 100;
const dayStart = (ms) => Math.floor(ms / DAY) * DAY;
const iso = (ms) => new Date(ms).toISOString();

/** The grants an org would have held over the last three months, oldest first: [{at, expiresAt, cents}] in ms. A grant day past a short month's end falls on its last day. */
export function grantsFor(org, now, s = DEFAULTS) {
	const d = new Date(now);
	const out = [];
	for (let back = 2; back >= 0; back--) {
		const y = d.getUTCFullYear();
		const m = d.getUTCMonth() - back;
		const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
		const at = Date.UTC(y, m, Math.min(org.grantDay, last));
		if (at > now) continue;
		out.push({ at, expiresAt: at + s.grantDays * DAY, cents: cents(org.planUsd) });
	}
	return out;
}

/** The next grant day (a UTC date): the newest grant's expiry minus the lead time. */
export const nextGrantAt = (grants, s = DEFAULTS) => (grants.length ? new Date(Math.max(...grants.map((g) => g.expiresAt)) - s.nextGrantBeforeExpiryDays * DAY).toISOString().slice(0, 10) : null);

/**
 * Pure. Each day's spend is taken from the grants valid that day, the one that expires first first. `buckets` is
 * [{day: "YYYY-MM-DD", usd}]. Returns the grants with `left` in cents, never below zero.
 */
export function allocate(grants, buckets) {
	const gs = grants.map((g) => ({ ...g, left: g.cents }));
	for (const b of [...buckets].sort((x, y) => (x.day < y.day ? -1 : 1))) {
		let due = cents(b.usd);
		const t = Date.parse(`${b.day}T00:00:00Z`);
		for (const g of [...gs].sort((x, y) => x.expiresAt - y.expiresAt)) {
			if (due <= 0) break;
			if (g.at > t || g.expiresAt <= t) continue;
			const take = Math.min(g.left, due);
			g.left -= take;
			due -= take;
		}
	}
	return gs;
}

/** True when a key's refusal text is the spend-limit pause. */
export const pausedByLimit = (message, s = DEFAULTS) => typeof message === "string" && message.includes(s.pausedText);

/**
 * Pure. One org's figure. `spend` is {buckets, readTo} (readTo: ms, a whole UTC day) or null when spend was not read, with
 * `problem` saying why: "individual" (the Console org needs converting to a team org) or "unread" (nothing was tried or the call failed).
 * `refusals` is {keyName: the refusal text each key last got}. Returns the contract's per-org row.
 */
export function computeOrg({ org, spend, problem = null, refusals = {}, now, settings = DEFAULTS }) {
	const s = { ...DEFAULTS, ...settings };
	const all = grantsFor(org, now, s);
	const allocated = spend ? allocate(all, spend.buckets) : all.map((g) => ({ ...g, left: g.cents }));
	const live = allocated.filter((g) => g.expiresAt > now);
	const left = live.reduce((t, g) => t + g.left, 0);
	const keys = org.keys ?? [];
	const paused = keys.some((k) => pausedByLimit(refusals[k], s));
	let state = "ok";
	let warning = null;
	if (!spend) state = problem === "individual" ? "spend not read" : "not read";
	else if (paused) state = "paused by limit";
	else if (left <= 0) state = "spent";
	const warnings = [];
	if (spend) {
		for (const g of live) {
			if (g.left > 0 && g.expiresAt - now <= s.warnDays * DAY) warnings.push(`$${usd(g.left).toFixed(2)} of the grant that expires ${iso(g.expiresAt).slice(0, 10)} will be lost unused`);
		}
		if (Number.isFinite(org.spendLimitUsd)) {
			// The limit is a calendar month's: it resets on the first of the next UTC month.
			const d = new Date(now);
			const monthStart = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
			const nextReset = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
			const spentMonth = cents(spend.buckets.filter((b) => Date.parse(`${b.day}T00:00:00Z`) >= monthStart).reduce((t, b) => t + b.usd, 0));
			const allowed = Math.max(0, cents(org.spendLimitUsd) - spentMonth);
			const expiring = live.filter((g) => g.expiresAt <= nextReset).reduce((t, g) => t + g.left, 0);
			if (expiring > allowed) warnings.push(`the spend limit lets $${usd(allowed).toFixed(2)} more be spent this month, but $${usd(expiring).toFixed(2)} of credit expires before the limit resets: $${usd(expiring - allowed).toFixed(2)} cannot be used`);
		}
	}
	if (warnings.length) warning = warnings.join("; ");
	return {
		org: org.name,
		plan_usd: org.planUsd,
		grant_day: org.grantDay,
		next_grant_at: nextGrantAt(all, s),
		grants: live.map((g) => ({ at: iso(g.at).slice(0, 10), expires_at: iso(g.expiresAt).slice(0, 10), usd: usd(g.left) })),
		spend_usd: spend ? usd(cents(spend.buckets.reduce((t, b) => t + b.usd, 0))) : null,
		left_usd: spend ? usd(left) : null,
		spend_read_to: spend ? iso(spend.readTo).slice(0, 10) : null,
		keys,
		shared_with: keys.length > 1 ? keys[0] : null,
		state,
		warning,
	};
}

/** One row per key: the first key of an org carries its figure; a later key says `shared_with` the first and carries no figure, never 0. */
export function keyRows(orgRows) {
	return orgRows.flatMap((o) => o.keys.map((name, i) => (i === 0 ? { name, org: o.org, left_usd: o.left_usd, state: o.state } : { name, org: o.org, left_usd: null, shared_with: o.keys[0], state: o.state })));
}

async function getJson(fetchFn, url, key) {
	const res = await fetchFn(url, { headers: { "x-api-key": key, "anthropic-version": "2023-06-01" }, signal: AbortSignal.timeout(20_000) });
	if (!res.ok) {
		const why = await res.json().then((b) => String(b?.error?.message ?? ""), () => "");
		throw Object.assign(new Error(`HTTP ${res.status}${why ? `: ${why.replace(/\s+/g, " ").slice(0, 120)}` : ""}`), { status: res.status, why });
	}
	return res.json();
}

/** Daily spend [{day, usd}] from fromMs to toMs (both whole UTC days) from the cost report, following next_page. */
export async function readSpend(fetchFn, adminKey, fromMs, toMs) {
	const buckets = [];
	let page = null;
	for (let i = 0; i < 50; i++) {
		const q = new URLSearchParams({ starting_at: iso(fromMs), ending_at: iso(toMs), bucket_width: "1d", limit: "31", ...(page ? { page } : {}) });
		const body = await getJson(fetchFn, `${ADMIN_API}/cost_report?${q}`, adminKey);
		for (const b of body.data ?? []) {
			// An amount is a decimal string in cents.
			const c = (b.results ?? []).reduce((t, r) => t + (Number(r.amount) || 0), 0);
			buckets.push({ day: String(b.starting_at).slice(0, 10), usd: c / 100 });
		}
		if (!body.has_more || !body.next_page) return buckets;
		page = body.next_page;
	}
	throw new Error("cost report paging did not end");
}

/** The row states that hold no reading; each one is a credit-not-read warning. */
const NOT_READ = new Set(["not read", "spend not read"]);

/**
 * Credit left for every org in `orgs`. deps: readSecret(name) -> value, fetch, now() ms, refusals ({keyName: text}), settings.
 * A source that cannot be read becomes a state on its row, never a throw. Returns {at, orgs, keys, warnings, note}.
 */
export async function creditLeft({ orgs, readSecret, fetch: fetchFn = fetch, now = Date.now, refusals = {}, settings = DEFAULTS }) {
	const at = now();
	const todayStart = dayStart(at);
	const rows = [];
	for (const org of orgs) {
		let spend = null;
		let problem = "unread";
		let detail = null;
		let key = null;
		try {
			key = readSecret(org.adminKey);
		} catch {}
		if (key) {
			const from = Math.min(...grantsFor(org, at, { ...DEFAULTS, ...settings }).map((g) => g.at));
			try {
				spend = { buckets: await readSpend(fetchFn, key, from, todayStart), readTo: todayStart };
			} catch (e) {
				if (e.status === 400 || e.status === 403 || e.status === 404) problem = /individual/i.test(e.why ?? "") ? "individual" : "unread";
				detail = e.message;
			}
		} else detail = "admin key not available";
		const row = computeOrg({ org, spend, problem, refusals, now: at, settings });
		rows.push(detail ? { ...row, detail } : row);
	}
	const warnings = rows.filter((r) => r.warning).map((r) => ({ kind: /spend limit/.test(r.warning) ? "spend-limit" : "grant-expiry", detail: `${r.org}: ${r.warning}` }));
	// A row with no reading is a warning too: a missing or revoked admin key must not leave tick silent.
	for (const r of rows) if (NOT_READ.has(r.state)) warnings.push({ kind: "credit-not-read", detail: `${r.org}: credit not read (${r.state}${r.detail ? `: ${String(r.detail).slice(0, 200)}` : ""})` });
	return { at: iso(at), orgs: rows, keys: keyRows(rows), warnings, note: CANNOT_SEE };
}

/**
 * `poolshark tick`, the credit part: reads spend when the last reading is `readEveryMs` old or a grant has expired since it,
 * so the expired figure is shown once. Writes <stateDir>/credit-left.json (mode 600) on a read. Returns
 * {read, readings, warnings}; with no read due, the last file's orgs and no new warnings are returned.
 */
export async function tick({ stateDir, now = Date.now, settings = DEFAULTS, ...deps }) {
	const s = { ...DEFAULTS, ...settings };
	const file = path.join(stateDir, "credit-left.json");
	let last = null;
	try {
		last = JSON.parse(fs.readFileSync(file, "utf8"));
	} catch {}
	const at = now();
	const lastAt = last ? Date.parse(last.at) : NaN;
	const expiredSince = Number.isFinite(lastAt) && deps.orgs.some((o) => grantsFor(o, at, s).some((g) => g.expiresAt > lastAt && g.expiresAt <= at));
	const due = !Number.isFinite(lastAt) || at - lastAt >= s.readEveryMs || expiredSince;
	if (!due) return { read: false, readings: last.orgs, warnings: [] };
	const result = await creditLeft({ ...deps, now: () => at, settings: s });
	fs.mkdirSync(stateDir, { recursive: true });
	const tmp = `${file}.tmp-${process.pid}`;
	fs.writeFileSync(tmp, `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600 });
	fs.renameSync(tmp, file);
	return { read: true, readings: result.orgs, warnings: result.warnings };
}
