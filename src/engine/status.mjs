/**
 * src/engine/status.mjs: the `status` command. The JSON keeps the old shape, with every field its readers
 * use (active_login; pool[] number, room, headroom, usage_status, resets_at; credit[] id, answer, until; browser_key),
 * and no address: emails are masked. `recent_jobs` names each newest job's lane and its
 * credit key or pool account. `--pool-only` reads only the account list (no key read, no live ask), for the
 * worker's hot path. It writes no event. Run counts come from this month's run file only.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { readJson, readNotCovered, readSelfTest } from "../runners/agent.mjs";
import { listIntents } from "../runners/batch.mjs";
import { readLedger, spentToday } from "./ledger.mjs";
import { probeAll } from "./probe.mjs";
import { NOT_READ } from "../credit/index.mjs";
import { openRequests } from "../resets/requests.mjs";
import { NO_LOGINS, noLogins } from "./planner.mjs";
import { serviceHealth } from "./remote.mjs";
import { accountRoom, activeAccount, maskEmail } from "./room.mjs";
import { runLogFile } from "./router.mjs";
import { loginLabel, readCodexLogins } from "../sources/codex-logins.mjs";

const RECENT_JOBS = 10;
// A tick older than this is a warning: tick runs every 15 minutes (C-CMD table, plan section 9 row j).
const STALE_TICK_MS = 60 * 60 * 1000;

/** The run lines of this month's run file, oldest first; a line that is not a record is left out. */
async function runLines(config, nowMs) {
	let text = "";
	try {
		text = await fs.readFile(runLogFile(config, nowMs), "utf8");
	} catch {
		return [];
	}
	const out = [];
	for (const line of text.split("\n")) {
		try {
			const r = JSON.parse(line);
			if (r) out.push(r);
		} catch {}
	}
	return out;
}

/** Runs per lane today, from this month's run file. */
export async function runsToday(config, nowMs) {
	const today = new Date(nowMs).toISOString().slice(0, 10);
	const counts = {};
	for (const r of await runLines(config, nowMs)) if (String(r.ts).startsWith(today)) counts[r.lane] = (counts[r.lane] ?? 0) + 1;
	return counts;
}

/** The newest recorded jobs, oldest first, each with its lane and what it used: the credit key's name or the pool account. */
async function recentJobs(config, nowMs) {
	return (await runLines(config, nowMs)).slice(-RECENT_JOBS).map((r) => ({ ts: r.ts, caller: r.caller ?? null, lane: r.lane, used: r.key_item_id ?? (typeof r.account === "number" ? `account ${r.account}` : (r.account ?? null)) }));
}

/** The status object. `d`: config, keyWalk, fetch, now, readPoolList. */
export async function collectStatus(d, { poolOnly = false } = {}) {
	const { config } = d;
	const nowMs = (d.now ?? Date.now)();
	const health = config.remote ? await serviceHealth(config.remote.url, d.fetch, d.signal) : null;
	// `restarting` is there only while the service drains: it answers, and takes no job.
	const remote = health ? { reachable: health.reachable, ...(health.draining ? { restarting: true } : {}) } : null;
	const list = remote ? null : await d.readPoolList();
	const active = activeAccount(list);
	const out = {};
	const probe = poolOnly ? { source: "skipped", keys: [], browser: null } : await probeAll({ config, keyWalk: d.keyWalk, fetch: d.fetch, now: d.now });
	const row = (k) => ({ id: k.id, answer: k.answer, until: k.until ?? null, status: k.status ?? null, detail: k.detail ?? null });
	Object.assign(out, {
		credit_source: probe.source,
		credit: probe.keys.map(row),
		browser_key: probe.browser ? row(probe.browser) : null,
		pool: list ? list.accounts.map(accountRoom) : null,
		remote,
		active_login: active ? { number: active.number, email: maskEmail(active.email ?? null) } : null,
		open_batches: (await listIntents(config)).filter((i) => i.state === "open").length,
		decisions_today: await runsToday(config, nowMs),
		recent_jobs: await recentJobs(config, nowMs),
		date_utc: new Date(nowMs).toISOString().slice(0, 10),
		agent: { not_covered_since: (await readNotCovered(config))?.at ?? null, spent_today_usd: spentToday(await readLedger(config, nowMs)), self_tested_claude: (await readSelfTest(config))?.claudeVersion ?? null },
	});
	// The Codex logins, only when the config has them: each row is what Codex itself last reported, or "not read".
	if (config.codex) out.codex = await (d.readCodexLogins ?? (() => readCodexLogins(config, nowMs)))();
	const warnings = [];
	const lastTick = await readJson(path.join(config.stateDir, "last-tick.json"));
	out.last_tick_at = typeof lastTick?.at === "string" ? lastTick.at : null;
	if (!out.last_tick_at) warnings.push("tick has never run");
	else if (nowMs - Date.parse(out.last_tick_at) > STALE_TICK_MS) warnings.push(`tick has not run since ${out.last_tick_at}`);
	out.head = out.last_tick_at;
	out.credit_orgs = (await readJson(path.join(config.stateDir, "credit-left.json")))?.orgs ?? [];
	for (const o of out.credit_orgs) if (NOT_READ.has(o?.state)) warnings.push(`credit not read: ${o.org}`);
	out.next_run_at = out.credit_orgs.map((o) => o?.next_grant_at).filter((t) => typeof t === "string" && !Number.isNaN(Date.parse(t))).sort((a, b) => Date.parse(a) - Date.parse(b))[0] ?? null;
	out.resets = [];
	if (!poolOnly && d.readResets) {
		try {
			out.resets = await d.readResets();
		} catch (e) {
			warnings.push(`resets not read: ${String(e?.message ?? e).slice(0, 200)}`);
		}
	}
	// The reset requests that wait for an answer (claims.mode ask): files of this machine, read only.
	out.reset_requests = openRequests(config.stateDir, nowMs);
	// A major version of the package waits for a person (src/update/index.mjs).
	const notice = d.updateNotice?.();
	if (notice) warnings.push(notice);
	out.warnings = warnings;
	try {
		out.rows = JSON.parse(await fs.readFile(path.join(config.stateDir, "status-rows.json"), "utf8"));
	} catch {}
	return out;
}

/** One key's answer in words. */
export function keyAnswerLabel(k) {
	if (k.answer === "answers") return "answers";
	if (k.answer === "credit-too-low") return "credit too low";
	if (k.answer === "usage-limit") return k.until ? `usage limit until ${k.until}` : "usage limit";
	if (k.answer === "rejected") return `rejected (${k.status})`;
	return `no answer (${k.detail ?? "error"})`;
}

/** The time from `nowMs` to the ISO time `iso` in words: "in 4d", "in 3h 5m", "in 12m", "now" (past or under a minute), or null when unreadable. */
export function timeLeft(iso, nowMs) {
	const at = Date.parse(iso);
	if (!Number.isFinite(at)) return null;
	const mins = Math.floor((at - nowMs) / 60000);
	if (mins < 1) return "now";
	if (mins >= 1440) return `in ${Math.floor(mins / 1440)}d`;
	if (mins >= 60) return `in ${Math.floor(mins / 60)}h ${mins % 60}m`;
	return `in ${mins}m`;
}

/** The status as a table. `nowMs` is the time the "resets in" words count from. */
export function renderStatus(status, config, nowMs = Date.now()) {
	const rows = [["lane", "account", "state"]];
	if (status.credit.length === 0) rows.push(["credit", "-", status.credit_source === "skipped" ? "not asked (--pool-only)" : status.credit_source === "disabled" ? "switched off" : "no credit key found"]);
	for (const c of status.credit) rows.push(["credit", c.id, keyAnswerLabel(c)]);
	if (status.browser_key) rows.push(["browser", status.browser_key.id, keyAnswerLabel(status.browser_key)]);
	rows.push(["agent", "-", status.agent.not_covered_since ? `not covered since ${status.agent.not_covered_since}` : `spent today $${status.agent.spent_today_usd.toFixed(2)}`]);
	if (status.remote) rows.push(["pool", "-", `remote job service: ${status.remote.restarting ? "restarting (not ready)" : status.remote.reachable ? "reachable" : "unreachable"}`]);
	else if (!status.pool) rows.push(["pool", "-", noLogins(config) ? NO_LOGINS : "account list unavailable"]);
	for (const p of status.pool ?? []) {
		const room = p.room ? "room" : `no room (usage ${p.usage_status ?? "unknown"})`;
		rows.push(["pool", `${p.number} ${p.email ?? ""}`.trim(), [room, p.headroom === null ? null : `headroom ${Math.round(p.headroom)}%`, p.resets_at ? `resets ${timeLeft(p.resets_at, nowMs) ?? "at"} (${p.resets_at})` : null, p.active ? "active" : null].filter(Boolean).join(", ")]);
	}
	for (const c of status.codex ?? []) rows.push(["codex", c.login, loginLabel(c)]);
	const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
	const lines = rows.map((r) => r.map((cell, i) => cell.padEnd(widths[i])).join("  ").trimEnd());
	lines.splice(1, 0, widths.map((w) => "-".repeat(w)).join("  "));
	const counts = Object.entries(status.decisions_today)
		.map(([lane, n]) => `${lane === "none" ? "no lane" : lane} ${n}`)
		.join(", ");
	lines.push("", `active login: ${status.active_login ? `${status.active_login.number} ${status.active_login.email ?? ""}`.trim() : "unknown"}`, `open batches: ${status.open_batches}`, `runs today (${status.date_utc} UTC): ${counts || "none"}`);
	for (const j of status.recent_jobs ?? []) lines.push(`job ${j.ts}  ${String(j.lane).padEnd(6)}  ${j.used ?? "-"}  ${j.caller ?? "-"}`);
	for (const r of Array.isArray(status.rows) ? status.rows : []) lines.push(`${r.name ?? "row"}: ${r.state ?? ""}`);
	for (const q of status.reset_requests ?? []) lines.push(`reset request ${q.id}: rule ${q.rule} on account ${q.account}, answer before ${q.expires_at} (poolshark resets approve ${q.id} | resets reject ${q.id})`);
	for (const w of status.warnings ?? []) lines.push(`warning: ${w}`);
	return lines.join("\n");
}
