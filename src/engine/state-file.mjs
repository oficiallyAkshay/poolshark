/**
 * src/engine/state-file.mjs: the one way a state or event file is written. A folder it makes is 0700, a file 0600.
 *
 * `writeState` writes a whole file through a temporary file and a rename, so a reader never sees half a file.
 * `appendState` adds text to the end of a file (an event log line). Both throw; a caller that must not fail catches.
 */
import fs from "node:fs";
import path from "node:path";

let count = 0;

export function writeState(file, text) {
	fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
	const tmp = `${file}.${process.pid}.${count++}.tmp`;
	try {
		fs.writeFileSync(tmp, text, { mode: 0o600 });
		fs.renameSync(tmp, file);
	} catch (e) {
		fs.rmSync(tmp, { force: true });
		throw e;
	}
}

export function appendState(file, text) {
	fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
	fs.appendFileSync(file, text, { mode: 0o600 });
}
