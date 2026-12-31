/**
 * src/engine/events.mjs: one typed event per call that plans or attempts a credit, batch or agent step.
 *
 * The line is the install job's credit-event contract: `{ at, type: "credit", caller, lane, outcome }`, where `outcome`
 * is one of the alarm's words (ALARM_OUTCOMES). This module's own finer word is kept beside it as `result`.
 *
 * Events go to `<eventsDir>/<YYYY-MM-DD>.jsonl` (UTC day), one JSON line each. The caller field comes from the `api`
 * envelope or `run --caller`. A pool-only call, a status read and a dry run write none. An event never holds a prompt,
 * a key value or an estimated cost: only what the API reported.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { appendState } from "./state-file.mjs";

export const EVENT_LANES = Object.freeze(["credit", "batch", "agent"]);
// ok: answered. spent: every key spent. rejected: a key refused (401/403). refused: not billed for another reason
// (404, missing model, a pre-socket failure, a deadline before the send). transient: 429/529/network after retries.
// crash: the process ended abnormally before the send. unknown: may be billed. settled: a job that ran a write ended.
// not-covered: the agent lane got "credit balance too low" while the key still answers text. bad-envelope: an
// envelope version this copy does not know (a code fault, never a credit failure). pending: a batch not yet ended.
export const EVENT_OUTCOMES = Object.freeze(["ok", "spent", "rejected", "refused", "transient", "crash", "unknown", "settled", "not-covered", "bad-envelope", "pending", "error"]);
const CALLER_RE = /^[A-Za-z0-9._:/-]{1,80}$/;

// The alarm's words: ok closes an incident; key-refused and crash count toward 10 in a row and the 3-hour rule;
// rate-limited and network count toward the 3-hour rule only; the rest never count.
export const ALARM_OUTCOMES = Object.freeze(["ok", "key-refused", "crash", "rate-limited", "network", "spent", "job-failed", "no-lane", "pending", "collect", "not-covered"]);

/** The alarm's word for one of this module's results. A collect poll is always `collect`. */
export function alarmOutcome({ outcome, status, caller }) {
	if (caller === "collect") return "collect";
	if (outcome === "refused") return Number.isInteger(status) ? "job-failed" : "network";
	return { ok: "ok", rejected: "key-refused", crash: "crash", transient: "rate-limited", unknown: "network", spent: "spent", pending: "pending", "not-covered": "not-covered" }[outcome] ?? "job-failed";
}

/** A checked event record, or a thrown TypeError naming the bad field. */
export function makeEvent({ caller, lane, outcome, status = null, key = null, keySource = null, tokens = null, costUsd = null, detail = null }, nowMs) {
	if (!EVENT_LANES.includes(lane)) throw new TypeError(`event lane ${lane} is not one of ${EVENT_LANES.join(", ")}`);
	if (!EVENT_OUTCOMES.includes(outcome)) throw new TypeError(`event outcome ${outcome} is not known`);
	const who = typeof caller === "string" && CALLER_RE.test(caller) ? caller : "unknown";
	return {
		at: new Date(nowMs).toISOString(),
		type: "credit",
		caller: who,
		lane,
		outcome: alarmOutcome({ outcome, status, caller: who }),
		result: outcome,
		status: Number.isInteger(status) ? status : null,
		key: typeof key === "string" ? key : null,
		key_source: typeof keySource === "string" ? keySource : null,
		input_tokens: tokens?.input_tokens ?? null,
		output_tokens: tokens?.output_tokens ?? null,
		reported_cost_usd: typeof costUsd === "number" ? costUsd : null,
		detail: typeof detail === "string" ? detail.slice(0, 200) : null,
	};
}

/**
 * The one event line of a job that asked for a provider other than the default: `{ at, type: "provider", caller, provider,
 * asked, lane, login, outcome, exit_code }`. `asked` says how the job asked: `flag` (--provider) or `column` (--column).
 * A job that ran on an OpenAI key also has `key`, the key's name (never its value); an OpenAI job always has the field.
 */
export function makeProviderEvent({ caller, provider, asked, lane, login = null, key = null, exitCode }, nowMs) {
	if (provider !== "codex" && provider !== "openai") throw new TypeError(`provider ${provider} writes no provider event`);
	if (asked !== "flag" && asked !== "column") throw new TypeError(`asked ${asked} is not flag or column`);
	return { at: new Date(nowMs).toISOString(), type: "provider", caller: typeof caller === "string" && CALLER_RE.test(caller) ? caller : "unknown", provider, asked, lane: String(lane), login: typeof login === "string" ? login : null, ...(provider === "openai" || typeof key === "string" ? { key: typeof key === "string" ? key : null } : {}), outcome: exitCode === 0 ? "ok" : exitCode === 3 ? "no-lane" : "job-failed", exit_code: exitCode };
}

const text = (v, n) => (typeof v === "string" ? v.slice(0, n) : null);
const ident = (v) => (Number.isInteger(v) ? v : text(v, 80));
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** The claim event of a reset request that was sent: `{ at, type: "claim", account, grant, rule, outcome, request_id }`. */
function makeClaimEvent({ account, grant, rule, outcome, requestId }, nowMs) {
	if (typeof requestId !== "string" || !requestId) throw new TypeError("claim event needs a request id");
	return { at: new Date(nowMs).toISOString(), type: "claim", account: ident(account), grant: text(grant, 80), rule: ident(rule), outcome: text(outcome, 80), request_id: requestId.slice(0, 120) };
}

/** A warning event: `{ at, type: "warning", kind, detail }`. The kind is a short word; the detail is cut to 200 characters. */
function makeWarningEvent({ kind, detail }, nowMs) {
	if (typeof kind !== "string" || !/^[a-z0-9-]{1,60}$/.test(kind)) throw new TypeError("warning kind must be a short lowercase word");
	return { at: new Date(nowMs).toISOString(), type: "warning", kind, detail: text(detail, 200) };
}

/** The event of a new reset request. `at` is the request's own creation time, so a replay lands in the day it was made. */
function makeRequestEvent({ id, account, grant, rule, reason, weeklyPct, weeklyResetsAt, resetEndsAt, expiresAt }, nowMs) {
	if (typeof id !== "string" || !id) throw new TypeError("request event needs an id");
	return { at: new Date(nowMs).toISOString(), type: "reset-request", id, account: ident(account), grant: text(grant, 80), rule: ident(rule), reason: text(reason, 200), weekly_pct: num(weeklyPct), weekly_resets_at: text(weeklyResetsAt, 40), reset_ends_at: text(resetEndsAt, 40), expires_at: text(expiresAt, 40) };
}

/** One repair: `{ at, type: "repair", fault, action, result, detail }`. `result` is repaired, failed or held. */
function makeRepairEvent({ fault, action, result, detail }, nowMs) {
	if (typeof fault !== "string" || !/^[a-z0-9-]{1,60}$/.test(fault)) throw new TypeError("repair fault must be a short lowercase word");
	return { at: new Date(nowMs).toISOString(), type: "repair", fault, action: text(action, 80), result: text(result, 40), detail: text(detail, 200) };
}

/** The one alarm of a fault whose repairs stopped: `{ at, type: "alarm", fault, reason }`. */
function makeAlarmEvent({ fault, reason }, nowMs) {
	if (typeof fault !== "string" || !/^[a-z0-9-]{1,60}$/.test(fault)) throw new TypeError("alarm fault must be a short lowercase word");
	return { at: new Date(nowMs).toISOString(), type: "alarm", fault, reason: text(reason, 200) };
}

const MAKERS = { claim: makeClaimEvent, warning: makeWarningEvent, "reset-request": makeRequestEvent, provider: makeProviderEvent, repair: makeRepairEvent, alarm: makeAlarmEvent };

export const eventFile = (dir, nowMs) => path.join(dir, `${new Date(nowMs).toISOString().slice(0, 10)}.jsonl`);

/**
 * The one writer of the daily event file. `fields.type` picks the checked maker (claim, warning, reset-request, provider, repair, alarm);
 * fields with no type are a credit event. Never throws: a log failure must not lose the answer. Returns true when written.
 */
export async function appendEvent(dir, fields, nowMs = Date.now()) {
	try {
		const { type, ...rest } = fields ?? {};
		const make = type === undefined ? makeEvent : MAKERS[type];
		if (!make) throw new TypeError(`event type ${type} is not known`);
		appendState(eventFile(dir, nowMs), `${JSON.stringify(make(rest, nowMs))}\n`);
		return true;
	} catch {
		return false;
	}
}

/** Append one provider event. Never throws. Returns true when written. */
export const appendProviderEvent = (dir, fields, nowMs = Date.now()) => appendEvent(dir, { type: "provider", ...fields }, nowMs);

/** The events of one UTC day, oldest first; unreadable lines are skipped. */
export async function readEvents(dir, nowMs) {
	let text = "";
	try {
		text = await fs.readFile(eventFile(dir, nowMs), "utf8");
	} catch {
		return [];
	}
	const out = [];
	for (const line of text.split("\n")) {
		if (!line) continue;
		try {
			out.push(JSON.parse(line));
		} catch {}
	}
	return out;
}
