/**
 * src/engine/marks.mjs: the two small records the lanes leave in the state folder for `poolshark tick`.
 *
 * Busy marks: one file `pool-busy/<account>.<pid>.<n>` for each pool job that runs now. A mark whose process is gone is
 * ignored, so a killed job never keeps an account busy (C-RST-4).
 * Refusals: `credit-refusals.json`, {keyName: the text of the key's last refusal}; a key that answers again is removed (C-CRD-3).
 */
import fs from "node:fs";
import path from "node:path";

const BUSY_DIR = "pool-busy";
const REFUSALS_FILE = "credit-refusals.json";
let counter = 0;

/** Marks `account` busy for this process; returns the function that removes the mark. Never throws: a mark that cannot be written is no mark. */
export function markBusy(stateDir, account) {
	const file = path.join(stateDir, BUSY_DIR, `${account}.${process.pid}.${counter++}`);
	try {
		fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
		fs.writeFileSync(file, "", { mode: 0o600 });
	} catch {
		return () => {};
	}
	return () => fs.rmSync(file, { force: true });
}

const alive = (pid) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return e.code === "EPERM";
	}
};

/** The set of account numbers a live pool job uses now. */
export function readBusy(stateDir) {
	const busy = new Set();
	let names = [];
	try {
		names = fs.readdirSync(path.join(stateDir, BUSY_DIR));
	} catch {}
	for (const name of names) {
		const [account, pid] = name.split(".");
		if (/^\d+$/.test(account) && /^\d+$/.test(pid) && alive(Number(pid))) busy.add(Number(account));
	}
	return busy;
}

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
		fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
		const file = path.join(stateDir, REFUSALS_FILE);
		const tmp = `${file}.tmp-${process.pid}`;
		fs.writeFileSync(tmp, `${JSON.stringify(all)}\n`, { mode: 0o600 });
		fs.renameSync(tmp, file);
	} catch {}
}
