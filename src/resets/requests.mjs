/**
 * src/resets/requests.mjs: the reset requests of `claims.mode: "ask"` (contract C-ASK-1 to C-ASK-6).
 *
 * A reset that a rule wants becomes one request file, <stateDir>/claims/requests/<id>.json, and one `reset-request` event.
 * The id comes from the rule, the account, the reset, its count and the window it is for, so two machines that read the same
 * account make the same request, and the claim it sends carries one request id on both.
 *
 * States: `open` (no answer yet), `approved` (the stored yes), `rejected`, `expired` (no answer in time: a no), `sent` (the
 * claim left and its answer is not stored yet), `claimed`, `failed` (the claim was refused or its answer was lost) and
 * `not-claimed` (the rule stopped holding; `why` says how). Only `approved` lets a claim go, once: every later state is final,
 * but a `not-claimed` request opens again when its rule holds again.
 */
import fs from "node:fs";
import path from "node:path";
import { sha256 as hash } from "../engine/hash.mjs";
import { writeState } from "../engine/state-file.mjs";

const H = 3_600_000;
const ID_RE = /^[a-f0-9]{10}$/;
/** A closed request is deleted this long after it closed. */
const KEEP_CLOSED_MS = 30 * 24 * H;
const WAITING = new Set(["open", "approved"]);

const requestsDir = (stateDir) => path.join(stateDir, "claims", "requests");
const fileOf = (stateDir, id) => path.join(requestsDir(stateDir), `${id}.json`);

/** The id of the request for one rule on one account's reset: the same on every machine that reads the same account. */
function requestId({ rule, account, grant, resetsLeft, windowEndsAt }) {
	return hash([rule, account, grant, resetsLeft, Math.round(Date.parse(windowEndsAt) / H)].join("|")).slice(0, 10);
}

/** The request id a claim sends for one request: a UUID made from the request's id, so a second send is the same claim. */
export function claimRequestId(id) {
	const h = hash(`claim|${id}`);
	return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** One request, or null when the id is not one or no file holds it. */
export function readRequest(stateDir, id) {
	if (!ID_RE.test(String(id))) return null;
	try {
		return JSON.parse(fs.readFileSync(fileOf(stateDir, id), "utf8"));
	} catch {
		return null;
	}
}

export function saveRequest(stateDir, request) {
	writeState(fileOf(stateDir, request.id), `${JSON.stringify(request)}\n`);
	return request;
}

/** Closes a request: the state, the reason in words and the time. */
export function closeRequest(stateDir, request, state, why, nowMs) {
	return saveRequest(stateDir, { ...request, state, why, closed_at: new Date(nowMs).toISOString() });
}

function readAll(stateDir) {
	let names = [];
	try {
		names = fs.readdirSync(requestsDir(stateDir));
	} catch {}
	return names
		.filter((n) => ID_RE.test(n.replace(/\.json$/, "")) && n.endsWith(".json"))
		.map((n) => readRequest(stateDir, n.slice(0, -5)))
		.filter((r) => r && typeof r.id === "string")
		.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
}

/** What a waiting request turns into once its time is over: no answer is a no, and a yes that came too late claims nothing. */
function overdue(request) {
	if (request.state === "open") return ["expired", "no answer in time: no answer is a no"];
	return ["not-claimed", request.rule === 1 ? "the account reset by itself" : "the reset ended before a check could claim it"];
}

/** Every request, oldest first. A waiting request whose time is over is closed here; an old closed one is deleted. */
export function listRequests(stateDir, nowMs) {
	const out = [];
	for (const r of readAll(stateDir)) {
		if (WAITING.has(r.state) && !(Date.parse(r.expires_at) > nowMs)) out.push(closeRequest(stateDir, r, ...overdue(r), nowMs));
		else if (!WAITING.has(r.state) && nowMs - Date.parse(r.closed_at ?? r.created_at) > KEEP_CLOSED_MS) fs.rmSync(fileOf(stateDir, r.id), { force: true });
		else out.push(r);
	}
	return out;
}

/** The open requests, for `status`: it reads and writes nothing. */
export function openRequests(stateDir, nowMs) {
	return readAll(stateDir)
		.filter((r) => r.state === "open" && Date.parse(r.expires_at) > nowMs)
		.map((r) => ({ id: r.id, rule: r.rule, account: r.account, grant: r.grant, weekly_pct: r.weekly_pct, weekly_resets_at: r.weekly_resets_at, reset_ends_at: r.reset_ends_at, expires_at: r.expires_at, reason: r.reason }));
}

/**
 * The request for `rule` on this account row's reset `grant`: the stored one, or a new open one. `created` is true when this
 * call made it (or opened a `not-claimed` one again): the caller then writes the one event. `write: false` (a dry run) makes none.
 */
export function proposeRequest(stateDir, { rule, account, row, grant, reason }, nowMs, { write = true } = {}) {
	const weeklyAt = row.weekly?.resetsAt ?? null;
	const windowEndsAt = rule === 1 ? weeklyAt : grant.ends_at;
	const id = requestId({ rule, account: account.organizationUuid ?? account.number, grant: grant.id, resetsLeft: grant.resets_left, windowEndsAt });
	const stored = readRequest(stateDir, id);
	if (stored && stored.state !== "not-claimed") return { request: stored, created: false };
	if (!write) return { request: stored, created: false };
	const ends = [grant.ends_at, rule === 1 ? weeklyAt : null].map((t) => Date.parse(t ?? "")).filter(Number.isFinite);
	const request = {
		id,
		state: "open",
		rule,
		reason,
		account: account.number,
		email: row.email ?? null,
		grant: grant.id,
		resets_left: grant.resets_left,
		weekly_pct: row.weekly?.pct ?? null,
		weekly_resets_at: weeklyAt,
		reset_ends_at: grant.ends_at ?? null,
		created_at: new Date(nowMs).toISOString(),
		expires_at: new Date(Math.min(...ends)).toISOString(),
		answered_at: null,
		closed_at: null,
		why: null,
		claim_request_id: null,
	};
	if (stored) return { request: saveRequest(stateDir, request), created: true };
	try {
		writeState(fileOf(stateDir, id), `${JSON.stringify(request)}\n`, { exclusive: true });
	} catch (e) {
		if (e?.code !== "EEXIST") throw e;
		// Another process made it first: its file is the request, and its event the one event.
		return { request: readRequest(stateDir, id) ?? request, created: false };
	}
	return { request, created: true };
}

/**
 * The owner's answer. A yes is stored on an open or a rejected request; a no on an open or an approved one. Returns
 * {ok, request, message}: `ok` is false when the request does not exist or its state takes no such answer.
 */
export function answerRequest(stateDir, id, yes, nowMs) {
	const request = listRequests(stateDir, nowMs).find((r) => r.id === id) ?? null;
	if (!request) return { ok: false, request: null, message: `no reset request has the id ${id}. Run \`poolshark resets requests\` to see the ids.` };
	const word = yes ? "approved" : "rejected";
	if (request.state === word) return { ok: true, request, message: `request ${id} is already ${word}` };
	if (!(yes ? ["open", "rejected"] : ["open", "approved"]).includes(request.state)) {
		return { ok: false, request, message: `request ${id} is ${request.state}${request.why ? ` (${request.why})` : ""}; nothing is sent. Run \`poolshark resets requests\` to see what is open.` };
	}
	const saved = saveRequest(stateDir, { ...request, state: word, answered_at: new Date(nowMs).toISOString() });
	return { ok: true, request: saved, message: `request ${id} ${word}` };
}

/**
 * Why a request's rule does not hold on a reading, in words, or null when it holds. `weekly` and `grants` are the reading,
 * `candidate` the reset the rule would claim on it (or null).
 */
export function whyNot(request, { weekly, grants }, candidate, nowMs) {
	const g = (grants ?? []).find((x) => x.id === request.grant && Number(x.resets_left) > 0 && Date.parse(x.ends_at ?? "") > nowMs);
	if (candidate?.id === request.grant && Number(candidate.resets_left) === Number(request.resets_left)) return null;
	if (!g) return "the reset is used or ended";
	if (Number(g.resets_left) !== Number(request.resets_left)) return "another claim used a reset of this grant since the request";
	if (request.rule === 1) {
		const was = Date.parse(request.weekly_resets_at ?? "");
		if (nowMs >= was || Date.parse(weekly?.resetsAt ?? "") - was > H) return "the account reset by itself";
		if (typeof weekly?.pct === "number" && weekly.pct < 95) return `the account has room again (weekly use ${Math.round(weekly.pct)}%)`;
	}
	return `rule ${request.rule} does not hold on a fresh reading`;
}
