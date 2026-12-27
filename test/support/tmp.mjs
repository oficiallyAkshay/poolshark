import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const made = [];
let hooked = false;

function sweep() {
	for (const dir of made.splice(0)) {
		try {
			fs.rmSync(dir, { recursive: true, force: true });
		} catch {
			// best effort: a folder another step already removed is fine
		}
	}
}

/** Make a throwaway folder that is removed when the test process exits. */
export function tmpDir(tag = "lanes", parent = os.tmpdir()) {
	if (!hooked) {
		hooked = true;
		process.on("exit", sweep);
	}
	const dir = fs.mkdtempSync(path.join(parent, `${tag}-`));
	made.push(dir);
	return dir;
}
