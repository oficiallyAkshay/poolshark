import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { appendState, writeState } from "../../src/engine/state-file.mjs";

const mode = (p) => fs.statSync(p).mode & 0o777;
const SRC = path.join(import.meta.dirname, "../../src");

test("writeState and appendState make the folder 0700 and the file 0600, and leave no temporary file", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "state-file-"));
	try {
		const old = process.umask(0);
		try {
			writeState(path.join(root, "a", "b", "state.json"), "{}\n");
			writeState(path.join(root, "a", "b", "state.json"), "{\"n\":1}\n");
			appendState(path.join(root, "events", "day.jsonl"), "one\n");
			appendState(path.join(root, "events", "day.jsonl"), "two\n");
		} finally {
			process.umask(old);
		}
		assert.equal(mode(path.join(root, "a")), 0o700);
		assert.equal(mode(path.join(root, "a", "b")), 0o700);
		assert.equal(mode(path.join(root, "a", "b", "state.json")), 0o600);
		assert.equal(fs.readFileSync(path.join(root, "a", "b", "state.json"), "utf8"), "{\"n\":1}\n");
		assert.deepEqual(fs.readdirSync(path.join(root, "a", "b")), ["state.json"]);
		assert.equal(mode(path.join(root, "events")), 0o700);
		assert.equal(mode(path.join(root, "events", "day.jsonl")), 0o600);
		assert.equal(fs.readFileSync(path.join(root, "events", "day.jsonl"), "utf8"), "one\ntwo\n");
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("only the state-file helper renames a temporary file, and every mkdir and append in src passes a mode", () => {
	const renames = [];
	const noMode = [];
	const walk = (dir) => {
		for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
			const p = path.join(dir, e.name);
			if (e.isDirectory()) walk(p);
			else if (p.endsWith(".mjs"))
				fs.readFileSync(p, "utf8")
					.split("\n")
					.forEach((line, i) => {
						const at = `${path.relative(SRC, p)}:${i + 1}`;
						if (/rename(Sync)?\(tmp/.test(line)) renames.push(at);
						if (/\b(mkdir|mkdirSync|appendFile|appendFileSync)\(/.test(line) && !/mode: 0o[67]00/.test(line)) noMode.push(at);
					});
		}
	};
	walk(SRC);
	assert.deepEqual(renames, ["engine/state-file.mjs:17"]);
	assert.deepEqual(noMode, []);
});
