import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { appendState, stateFolder, writeState } from "../../src/engine/state-file.mjs";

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

test("a state folder and an appended log made wide before are tightened on the next write", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "state-file-"));
	try {
		const state = path.join(root, "state");
		fs.mkdirSync(path.join(state, "events"), { recursive: true });
		fs.chmodSync(state, 0o755);
		fs.chmodSync(path.join(state, "events"), 0o755);
		fs.writeFileSync(path.join(state, "events", "day.jsonl"), "old\n", { mode: 0o644 });
		fs.chmodSync(path.join(state, "events", "day.jsonl"), 0o644);
		writeState(path.join(state, "tick.json"), "{}\n");
		appendState(path.join(state, "events", "day.jsonl"), "new\n");
		stateFolder(path.join(state, "events"));
		assert.equal(mode(state), 0o700);
		assert.equal(mode(path.join(state, "events")), 0o700);
		assert.equal(mode(path.join(state, "events", "day.jsonl")), 0o600);
		assert.equal(fs.readFileSync(path.join(state, "events", "day.jsonl"), "utf8"), "old\nnew\n");
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("an exclusive writeState creates the file once and throws EEXIST the second time", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "state-file-"));
	try {
		const file = path.join(root, "jobs", "one.json");
		writeState(file, "first\n", { exclusive: true });
		assert.throws(() => writeState(file, "second\n", { exclusive: true }), { code: "EEXIST" });
		assert.equal(fs.readFileSync(file, "utf8"), "first\n");
		assert.equal(mode(file), 0o600);
		assert.equal(mode(path.dirname(file)), 0o700);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

// The only writes in src outside state-file.mjs: a lock file (written and linked by the lock), an executable hook file, the executable gh wrapper and the bin folder on PATH that holds it, and the one marked PATH line in the user's own shell profile (a file of the user, not of the state folder, kept at its usual mode).
const ALLOWED = [
	["engine/lock.mjs", "await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });"],
	["engine/lock.mjs", "await fs.writeFile(tmp, record, { mode: 0o600 });"],
	["engine/repo-job.mjs", 'fs.writeFileSync(path.join(hooks, "pre-push"), hook, { mode: 0o700 });'],
	["service/index.mjs", 'fs.writeFileSync(path.join(hooks, "pre-push"), prePushHook(body.branch), { mode: 0o700 });'],
	["gh-wrapper.mjs", "fs.mkdirSync(dir, { recursive: true, mode: 0o755 });"],
	["gh-wrapper.mjs", "fs.writeFileSync(tmp, text, { mode: 0o755 });"],
	["gh-wrapper.mjs", 'fs.writeFileSync(profile, `${kept}${kept && !kept.endsWith("\\n") ? "\\n" : ""}${pathLine(dir)}\\n`, { mode: 0o644 });'],
	["gh-wrapper.mjs", 'fs.writeFileSync(profile, kept.join("\\n"));'],
];
const WRITE_RE = /\b(writeFile|writeFileSync|appendFile|appendFileSync|mkdir|mkdirSync|createWriteStream|copyFile|copyFileSync|cp|cpSync)\s*\(/;

/** Each `file:line` under `dir` that writes a file or makes a folder without the helper and is not on the allow-list. */
function bypasses(dir) {
	const found = [];
	const walk = (d) => {
		for (const e of fs.readdirSync(d, { withFileTypes: true })) {
			const p = path.join(d, e.name);
			const rel = path.relative(dir, p);
			if (e.isDirectory()) walk(p);
			else if (/\.[cm]?js$/.test(p) && rel !== path.join("engine", "state-file.mjs"))
				fs.readFileSync(p, "utf8")
					.split("\n")
					.forEach((line, i) => {
						if (!WRITE_RE.test(line) || /^\s*(\*|\/\/)/.test(line)) return;
						if (!ALLOWED.some(([f, text]) => rel === path.join(...f.split("/")) && line.trim() === text)) found.push(`${rel}:${i + 1}`);
					});
		}
	};
	walk(dir);
	return found;
}

test("every writeFile, appendFile and mkdir in src goes through the state-file helper, but for the allow-list", () => {
	assert.deepEqual(bypasses(SRC), []);
});

test("the scan finds a plain write to a state file, in each spelling", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "state-scan-"));
	try {
		fs.mkdirSync(path.join(root, "engine"));
		const lines = [
			'fs.writeFileSync(path.join(stateDir, "x.json"), "{}");',
			'await fs.writeFile(file, "{}", { mode: 0o600 });',
			'await fs.promises.appendFile(file, "x\\n");',
			"fs.appendFileSync(file, line);",
			"await fs.mkdir(dir, { recursive: true, mode: 0o700 });",
			"nodeFs.mkdirSync(dir);",
			"const out = fs.createWriteStream(file);",
			"fs.copyFileSync(a, b);",
			"// fs.writeFileSync(file, text) in a comment is no write",
		];
		fs.writeFileSync(path.join(root, "engine", "bad.mjs"), lines.join("\n"));
		assert.deepEqual(bypasses(root), [1, 2, 3, 4, 5, 6, 7, 8].map((n) => `${path.join("engine", "bad.mjs")}:${n}`));
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});
