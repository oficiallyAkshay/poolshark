/**
 * src/engine/marks.mjs: the record the lanes leave in the state folder for `poolshark tick`.
 *
 * Refusals: `credit-refusals.json`, {keyName: the text of the key's last refusal}; a key that answers again is removed (C-CRD-3).
 */
import fs from "node:fs";
import path from "node:path";
import { writeState } from "./state-file.mjs";

const REFUSALS_FILE = "credit-refusals.json";

/** {keyName: text} of the last refusals; {} when none were recorded or the file is unreadable. */
export function readRefusals(stateDir) {
	try {
		const j = JSON.parse(fs.readFileSync(path.join(stateDir, REFUSALS_FILE), "utf8"));
		return j && typeof j === "object" && !Array.isArray(j) ? j : {};
	} catch {
		return {};
	}
}

/** Records key `key`'s last refusal `text`, or removes its record when `text` is null. Never throws. */
export function noteRefusal(stateDir, key, text) {
	try {
		const all = readRefusals(stateDir);
		if (text === null && !(key in all)) return;
		if (text === null) delete all[key];
		else all[key] = text;
		writeState(path.join(stateDir, REFUSALS_FILE), `${JSON.stringify(all)}\n`);
	} catch {}
}
