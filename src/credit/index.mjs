/**
 * src/credit: API credit left per Console organization (plan section 5.4, contract C-CRD-1 to C-CRD-7).
 *
 * The source is the Admin API: spend per organization in whole UTC days, from the cost report, or from the analytics cost
 * endpoint where the cost report refuses the organization (an Individual org). No Console sign-in, ever.
 * No API lists grants, so each organization's config names its plan amount and its grant day: a grant is added on its grant
 * day and expires `grantDays` (33) days later; the next grant day is the expiry minus `nextGrantBeforeExpiryDays` (3).
 * Credit left is the live grants minus the spend, the grant that expires first used first. Figures are for display: they
 * never pick or skip a key. The API is the check on the config: a free token-count call with the org's first key says whether
 * it has any balance. A key refused for a low balance makes the figure 0; a key that works while no credit is counted makes it
 * unknown, never 0.
 *
 * An org in config: {name, adminKey, planUsd, grantDay, keys: [names], spendLimitUsd?}. `adminKey` and each key are secret
 * names; `readSecret(name)` returns a value and is the caller's (a secret adapter). This module never prints a value.
 */
import fs from "node:fs";
import path from "node:path";
import { writeState } from "../engine/state-file.mjs";

const DAY = 86_400_000;
const HOUR = 3_600_000;
const ADMIN_API = "https://api.anthropic.com/v1/organizations";
const ANALYTICS_BETA = "analytics-usage-cost-2026-08-24";
/** One analytics request spans at most 31 days. */
const ANALYTICS_SPAN = 30 * DAY;
/** The plan's values; every one is a setting of the caller's config. */
const DEFAULTS = {
	grantDays: 33,
	nextGrantBeforeExpiryDays: 3,
	/** A grant that will expire within this many days with value left is warned about. */
	warnDays: 5,
	/** The words of the refusal a key gets when its organization's spend limit has paused it. */
	pausedText: "specified API usage limits",
	/** The words of the refusal a key gets when its organization has no credit left. */
	lowBalanceText: "credit balance is too low",
	/** The model that the free balance check names. */
	balanceModel: "claude-haiku-4-5",
	/** `tick` reads spend at least this often. */
	readEveryMs: HOUR,
};
const CANNOT_SEE = "Not seen: credit bought or granted outside the plan, a first grant shorter than the grant length, and a changed grant pattern. A figure that differs from the Console means the config's plan amount or grant day needs a correction. Spend is read in whole UTC days and ends at spend_read_to (not counted).";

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
const pausedByLimit = (message, s = DEFAULTS) => typeof message === "string" && message.includes(s.pausedText);

/**
 * Pure. One org's figure. `spend` is {buckets, readTo} (readTo: ms, a whole UTC day) or null when spend was not read, with
 * `problem` saying why: "individual" (neither spend source reads this Individual org) or "unread" (nothing was tried or the call failed).
 * `refusals` is {keyName: the refusal text each key last got}. `hasBalance` is the balance check's answer: false, true, or null when
 * it is not known. Returns the contract's per-org row.
 */
export function computeOrg({ org, spend, problem = null, refusals = {}, hasBalance = null, now, settings = DEFAULTS }) {
	const s = { ...DEFAULTS, ...settings };
	const all = grantsFor(org, now, s);
	const allocated = spend ? allocate(all, spend.buckets) : all.map((g) => ({ ...g, left: g.cents }));
	const live = allocated.filter((g) => g.expiresAt > now).map((g) => (hasBalance === false ? { ...g, left: 0 } : g));
	const left = live.reduce((t, g) => t + g.left, 0);
	const keys = org.keys ?? [];
	const paused = keys.some((k) => pausedByLimit(refusals[k], s));
	let state = "ok";
	let warning = null;
	if (!spend) state = problem === "individual" ? "spend not read" : "not read";
	else if (paused) state = "paused by limit";
	else if (left <= 0) state = hasBalance === true ? "not known" : "spent";
	const warnings = [];
	if (state === "not known") warnings.push("the key works but no credit is counted; check planUsd and grantDay");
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
		left_usd: spend && state !== "not known" ? usd(left) : null,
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

async function getJson(fetchFn, url, key, extra = {}) {
	const res = await fetchFn(url, { headers: { "x-api-key": key, "anthropic-version": "2023-06-01", ...extra }, signal: AbortSignal.timeout(20_000) });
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

/**
 * Daily spend from the analytics cost endpoint, which also answers for an Individual org: {buckets: [{day, usd}], readTo}. Its data
 * is complete only to `data_refreshed_at`, so readTo is the last whole UTC day before that, and never after toMs.
 */
export async function readAnalyticsSpend(fetchFn, adminKey, fromMs, toMs) {
	const get = (params) => getJson(fetchFn, `${ADMIN_API}/analytics/cost?${new URLSearchParams(params)}`, adminKey, { "anthropic-beta": ANALYTICS_BETA });
	const probe = await get({ starting_at: iso(Math.max(fromMs, toMs - ANALYTICS_SPAN)), limit: "1" });
	const fresh = Date.parse(probe.data_refreshed_at);
	if (!Number.isFinite(fresh)) throw new Error("analytics cost gave no data_refreshed_at");
	const readTo = Math.max(fromMs, Math.min(toMs, dayStart(fresh)));
	const days = new Map();
	for (let start = fromMs; start < readTo; start += ANALYTICS_SPAN) {
		const params = { starting_at: iso(start), ending_at: iso(Math.min(start + ANALYTICS_SPAN, readTo)), time_bucket_width: "1h", order_by: "time", order: "asc", limit: "1000" };
		let page = null;
		for (let i = 0; ; i++) {
			if (i >= 200) throw new Error("analytics cost paging did not end");
			const body = await get(page ? { ...params, page } : params);
			for (const row of body.data ?? []) {
				const day = String(row.starting_at).slice(0, 10);
				days.set(day, (days.get(day) ?? 0) + (Number(row.cost?.amount) || 0));
			}
			if (!body.has_more || !body.next_page) break;
			page = body.next_page;
		}
	}
	return { buckets: [...days].map(([day, c]) => ({ day, usd: c / 100 })), readTo };
}

/** A free token count: false when the API refuses the key for a low balance, true when it takes the key, null when neither is known. */
export async function keyHasBalance(fetchFn, key, s = DEFAULTS) {
	try {
		const res = await fetchFn("https://api.anthropic.com/v1/messages/count_tokens", {
			method: "POST",
			headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
			body: JSON.stringify({ model: s.balanceModel, messages: [{ role: "user", content: "hi" }] }),
			signal: AbortSignal.timeout(20_000),
		});
		if (res.ok) return true;
		const why = String((await res.json())?.error?.message ?? "");
		return why.toLowerCase().includes(s.lowBalanceText.toLowerCase()) ? false : null;
	} catch {
		return null;
	}
}

/** The row states that hold no reading; each one is a credit-not-read warning. */
export const NOT_READ = new Set(["not read", "spend not read", "not known"]);

/**
 * Credit left for every org in `orgs`. deps: readSecret(name) -> value, fetch, now() ms, refusals ({keyName: text}), settings.
 * A source that cannot be read becomes a state on its row, never a throw. Returns {at, orgs, keys, warnings, note}.
 */
export async function creditLeft({ orgs, readSecret, why = () => null, fetch: fetchFn = fetch, now = Date.now, refusals = {}, settings = DEFAULTS }) {
	const at = now();
	const s = { ...DEFAULTS, ...settings };
	const todayStart = dayStart(at);
	const secret = (name) => {
		try {
			return name ? readSecret(name) : null;
		} catch {
			return null;
		}
	};
	const rows = [];
	for (const org of orgs) {
		let spend = null;
		let problem = "unread";
		let detail = null;
		const key = secret(org.adminKey);
		if (key) {
			const from = Math.min(...grantsFor(org, at, s).map((g) => g.at));
			try {
				spend = { buckets: await readSpend(fetchFn, key, from, todayStart), readTo: todayStart };
			} catch (e) {
				if (e.status === 400 || e.status === 403 || e.status === 404) {
					problem = /individual/i.test(e.why ?? "") ? "individual" : "unread";
					// The cost report refuses an Individual org; the analytics endpoint answers for it.
					try {
						spend = await readAnalyticsSpend(fetchFn, key, from, todayStart);
					} catch {}
				}
				if (!spend) detail = e.message;
			}
		} else detail = `admin key not available${why(org.adminKey) ? `: ${why(org.adminKey)}` : ""}`;
		const jobKey = spend ? secret(org.keys?.[0]) : null;
		const hasBalance = jobKey ? await keyHasBalance(fetchFn, jobKey, s) : null;
		const row = computeOrg({ org, spend, problem, refusals, hasBalance, now: at, settings: s });
		rows.push(detail ? { ...row, detail } : row);
	}
	const warnings = rows.filter((r) => r.warning && !NOT_READ.has(r.state)).map((r) => ({ kind: /spend limit/.test(r.warning) ? "spend-limit" : "grant-expiry", detail: `${r.org}: ${r.warning}` }));
	warnings.push(...notReadWarnings(rows));
	return { at: iso(at), orgs: rows, keys: keyRows(rows), warnings, note: CANNOT_SEE };
}

/** A row with no reading is a warning too: a missing or revoked admin key must not leave tick silent. */
const notReadWarnings = (rows) =>
	(Array.isArray(rows) ? rows : []).filter((r) => NOT_READ.has(r?.state)).map((r) => ({ kind: "credit-not-read", detail: `${r.org}: credit not read (${r.state}${(r.detail ?? r.warning) ? `: ${String(r.detail ?? r.warning).slice(0, 200)}` : ""})` }));

/**
 * `poolshark tick`, the credit part: reads spend when the last reading is `readEveryMs` old or a grant has expired since it,
 * so the expired figure is shown once. Writes <stateDir>/credit-left.json (mode 600) on a read. Returns
 * {read, readings, warnings}; with no read due, the last file's orgs and its credit-not-read warnings are returned, so a
 * failed read keeps warning on every tick until the next read.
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
	if (!due) return { read: false, readings: last.orgs, warnings: notReadWarnings(last.orgs) };
	const result = await creditLeft({ ...deps, now: () => at, settings: s });
	writeState(file, `${JSON.stringify(result, null, 2)}\n`);
	return { read: true, readings: result.orgs, warnings: result.warnings };
}
