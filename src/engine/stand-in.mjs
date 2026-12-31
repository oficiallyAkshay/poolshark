/**
 * src/engine/stand-in.mjs: a test-only stand-in limit, for drills. A mark makes one pool account look full to the router; it
 * never touches the account or its credit, and it clears itself at its time limit so a drill that dies blocks nothing for long.
 *
 * The marks live in `stand-in-full.json` of the state folder: {accountName: expiry in ms since the epoch}. An account's name is
 * its `name` in the account list when it has one, else its number as text.
 */
import fs from "node:fs";
import path from "node:path";
import { writeState } from "./state-file.mjs";

const FILE = "stand-in-full.json";
export const DEFAULT_FOR_MS = 15 * 60_000;
export const MAX_FOR_MS = 60 * 60_000;

/** The account's name in a drill: its own name, else its number as text. */
const accountName = (a) => String(a?.name ?? a?.number);

/** {name: expiryMs} of the marks still running at `nowMs`; {} when none or the file is unreadable. */
export function readMarks(stateDir, nowMs) {
	try {
		const j = JSON.parse(fs.readFileSync(path.join(stateDir, FILE), "utf8"));
		if (!j || typeof j !== "object" || Array.isArray(j)) return {};
		return Object.fromEntries(Object.entries(j).filter(([, until]) => Number.isFinite(until) && until > nowMs));
	} catch {
		return {};
	}
}

const save = (stateDir, marks) => writeState(path.join(stateDir, FILE), `${JSON.stringify(marks)}\n`);

/** Marks `name` full until `nowMs + forMs`. Returns the expiry. */
export function markFull(stateDir, name, forMs, nowMs) {
	const marks = readMarks(stateDir, nowMs);
	marks[name] = nowMs + forMs;
	save(stateDir, marks);
	return marks[name];
}

/** Clears the mark of `name`. Returns true when one was running. */
export function dropMark(stateDir, name, nowMs) {
	const marks = readMarks(stateDir, nowMs);
	const had = name in marks;
	delete marks[name];
	save(stateDir, marks);
	return had;
}

/**
 * The account list as the router sees it: each marked account shows full windows. A copy; the list read is never changed.
 * A null list stays null.
 */
export function applyMarks(list, stateDir, nowMs) {
	if (!Array.isArray(list?.accounts)) return list;
	const marks = readMarks(stateDir, nowMs);
	if (Object.keys(marks).length === 0) return list;
	const full = { pct: 100 };
	return { ...list, accounts: list.accounts.map((a) => (accountName(a) in marks ? { ...a, usageStatus: "ok", usageAgeSeconds: 0, usage: { fiveHour: full, sevenDay: full } } : a)) };
}

/** The account names of a list, as a plain array of text. */
export const accountNames = (list) => (Array.isArray(list?.accounts) ? list.accounts.map(accountName) : []);

/**
 * A stand-in reset claim: only for an account that holds a running stand-in mark. It never calls the reset service and never
 * touches the account; it clears the mark (the stand-in reset gave the room back) and returns { ok, reason }. An account with
 * no mark is a real account here and is refused.
 */
export function claimStandIn(stateDir, name, nowMs) {
	if (!(name in readMarks(stateDir, nowMs))) return { ok: false, reason: `${name} holds no stand-in limit, so it is a real account: nothing was claimed` };
	dropMark(stateDir, name, nowMs);
	return { ok: true, reason: `${name}: stand-in reset claimed, the stand-in limit is cleared` };
}
