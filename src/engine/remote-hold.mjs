/**
 * src/engine/remote-hold.mjs: the wait on a job service that cannot be reached.
 *
 * While the service answers, nothing is stored. When no service answers, `<stateDir>/remote-hold.json` holds how many times in
 * a row that happened and when it is asked again: the wait is 1, 2, 4 ... minutes, at most 60. Until then jobs run on this
 * machine and the service is not asked. The first answer removes the file, so the client goes back by itself.
 */
import fs from "node:fs";
import path from "node:path";
import { writeState } from "./state-file.mjs";

const MINUTE_MS = 60_000;
const MAX_WAIT_MINUTES = 60;

export const holdFile = (stateDir) => path.join(stateDir, "remote-hold.json");

/** The hold: `{ failures, since, retryAt }` (times in ms), or null. */
export function readHold(stateDir) {
	try {
		const h = JSON.parse(fs.readFileSync(holdFile(stateDir), "utf8"));
		return Number.isInteger(h?.failures) && Number.isFinite(h?.retryAt) && Number.isFinite(h?.since) ? h : null;
	} catch {
		return null;
	}
}

/** The time (ms) the service is asked again, or null when it is not held now. */
export function remoteHeldUntil(stateDir, nowMs) {
	if (!stateDir) return null;
	const h = readHold(stateDir);
	return h && nowMs < h.retryAt ? h.retryAt : null;
}

/** Note one probe of the service: an answer ends the hold; no answer makes it longer. Never throws. Returns the hold, or null. */
export function noteRemote(stateDir, reachable, nowMs) {
	if (!stateDir) return null;
	try {
		const before = readHold(stateDir);
		if (reachable) {
			if (before) fs.rmSync(holdFile(stateDir), { force: true });
			return null;
		}
		// A probe inside a wait that is still running does not make it longer.
		if (before && nowMs < before.retryAt) return before;
		const failures = (before?.failures ?? 0) + 1;
		const hold = { failures, since: before?.since ?? nowMs, retryAt: nowMs + Math.min(2 ** (failures - 1), MAX_WAIT_MINUTES) * MINUTE_MS };
		writeState(holdFile(stateDir), `${JSON.stringify(hold)}\n`);
		return hold;
	} catch {
		return null;
	}
}
