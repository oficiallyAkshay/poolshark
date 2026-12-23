/**
 * src/engine/state-file.mjs: the one way a state or event file, or a state folder, is written. A folder is 0700, a file
 * 0600, on every write: a folder or file made before by a wider mode is tightened.
 *
 * `writeState` writes a whole file through a temporary file and a rename, so a reader never sees half a file. With
 * `{ exclusive: true }` it creates the file and throws EEXIST when it is there already (an id seen once, a claim lock).
 * `appendState` adds text to the end of a file (an event log line). `stateFolder` makes a folder of the state (a job's
 * scratch home). Each throws; a caller that must not fail catches.
 *
 * Only lock files (src/engine/lock.mjs), executable hook files and the gh wrapper with its bin folder are written outside this file:
 * test/engine/state-file.test.mjs holds that allow-list.
 */
import fs from "node:fs";
import path from "node:path";

let count = 0;

export function stateFolder(dir) {
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	fs.chmodSync(dir, 0o700);
}

export function writeState(file, text, { exclusive = false } = {}) {
	stateFolder(path.dirname(file));
	if (exclusive) return fs.writeFileSync(file, text, { flag: "wx", mode: 0o600 });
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
	stateFolder(path.dirname(file));
	fs.appendFileSync(file, text, { mode: 0o600 });
	fs.chmodSync(file, 0o600);
}
