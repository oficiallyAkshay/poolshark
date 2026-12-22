import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SCREENS, main, scanText, wordScreens } from "../../scripts/leak-scan.mjs";

const script = fileURLToPath(new URL("../../scripts/leak-scan.mjs", import.meta.url));
const scan = (args, env = {}) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8", env: { ...process.env, POOLSHARK_PRIVATE_WORDS: "", ...env } });
const screensOf = (text) => scanText(text).map((h) => h.screen);
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "leak-scan-test-"));

// Every planted value is put together here from parts, so this file itself holds none and passes the scan.
const dot = (...parts) => parts.join(".");
const HOME_PATH = `/${"Users"}/quentin/work/notes.md`;
const HOST_NAME = dot("build-box", "internal");
const KEY = `sk-ant-${"a1B2".repeat(8)}`;
const PLANTED = { "a user's home folder": HOME_PATH, "a private host name": HOST_NAME, "a key": KEY };

test("each screen fires on every spelling of its fault, and passes the public look-alike", () => {
	const rows = [
		["a user's home folder", [HOME_PATH, `/${"home"}/quentin/x`, `C:\\${"Users"}\\quentin\\x`], [`/${"Users"}/you/x`, `/${"home"}/runner/work/`, "the Users folder"]],
		["a hidden state folder in a home path", [`~/${".madeup"}/state/`, `$HOME/${".madeup"}/x/`], ["~/.poolshark/config.json", "~/.claude/settings.json"]],
		["a private host name", [HOST_NAME, dot("nas", "local"), dot("db", "office", "lan"), dot("git", "corp"), dot("printer", "home", "arpa")], ["s.local.runs", "~/.local/bin", "a local file", "example.com", "opts.internal(x)"]],
		["a private network address", [dot(10, 1, 2, 3), dot(172, 20, 0, 9), dot(192, 168, 1, 50), dot(100, 101, 102, 103), dot(169, 254, 0, 1)], ["127.0.0.1", "8.8.8.8", dot(172, 32, 0, 1), dot(100, 20, 0, 1), "1.2.3"]],
		["a mail address", [`quentin@${dot("made-up-mail", "net")}`], ["someone@example.com", "git@github.com:owner/repo.git", "a@b.invalid", "noreply@anthropic.com"]],
		["a key", [KEY, `ghp_${"a".repeat(36)}`, `github_pat_${"a".repeat(40)}`, `xoxb-${"1".repeat(12)}`, `lin_api_${"a".repeat(24)}`, `npm_${"a".repeat(36)}`, `AKIA${"A".repeat(16)}`, `-----BEGIN RSA ${"PRIVATE KEY"}-----`], ["sk-ant-short", "ANTHROPIC_API_KEY_A", "value-made-up"]],
	];
	assert.deepEqual(rows.map((r) => r[0]), SCREENS.map((s) => s.name), "every screen has a row");
	for (const [name, bad, good] of rows) {
		for (const text of bad) assert.ok(screensOf(text).includes(name), `${name} did not fire on planted value ${bad.indexOf(text) + 1}`);
		for (const text of good) assert.ok(!screensOf(text).includes(name), `${name} fired on ${text}`);
	}
});

test("the scan fails on a planted home path, host name and key in a file, and never prints the planted text", () => {
	for (const [screen, value] of Object.entries(PLANTED)) {
		const dir = tmp();
		fs.writeFileSync(path.join(dir, "clean.md"), "nothing private here\n");
		assert.equal(scan([dir]).status, 0, "the folder is clean before the plant");
		fs.writeFileSync(path.join(dir, "notes.md"), `first line\nsee ${value} for more\n`);
		const r = scan([dir]);
		assert.equal(r.status, 1, screen);
		assert.match(r.stdout, new RegExp(`^notes\\.md:2: ${screen}$`, "m"));
		assert.match(r.stdout, /leak scan: 2 files, 1 hit\n/);
		assert.ok(!r.stdout.includes(value) && !r.stderr.includes(value), "a public log never repeats the text");
	}
});

test("the scan fails on a planted home path, host name and key in the packed file, and passes a clean package", () => {
	const dir = tmp();
	fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "made-up-package", version: "0.0.1", files: ["lib"] }));
	fs.mkdirSync(path.join(dir, "lib"));
	fs.writeFileSync(path.join(dir, "lib", "index.mjs"), "export const one = 1;\n");
	// A fault outside the package's file list is not in the packed file: only what ships is judged here.
	fs.writeFileSync(path.join(dir, "notes.md"), `${KEY}\n`);
	const clean = scan(["--package", dir]);
	assert.equal(clean.status, 0, clean.stdout);
	assert.match(clean.stdout, /leak scan: 2 files in the package, 0 hits/);
	for (const [screen, value] of Object.entries(PLANTED)) {
		fs.writeFileSync(path.join(dir, "lib", "planted.mjs"), `// ${value}\n`);
		const r = scan(["--package", dir]);
		assert.equal(r.status, 1, screen);
		assert.match(r.stdout, new RegExp(`^lib/planted\\.mjs:1: ${screen}$`, "m"));
	}
});

test("a fault in a file name and a fault in a picture's bytes are hits", () => {
	const dir = tmp();
	fs.mkdirSync(path.join(dir, HOST_NAME));
	fs.writeFileSync(path.join(dir, HOST_NAME, "readme.txt"), "plain\n");
	fs.writeFileSync(path.join(dir, "art.png"), Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]), Buffer.from(HOME_PATH), Buffer.from([0, 255])]));
	const r = scan([dir]);
	assert.equal(r.status, 1);
	assert.match(r.stdout, /a private host name \(in the file name\)/);
	assert.match(r.stdout, /^art\.png:1: a user's home folder$/m);
});

test("the maintainer's own words are screened without case and never printed; an unknown argument is refused", () => {
	const dir = tmp();
	fs.writeFileSync(path.join(dir, "a.md"), "the Zebrafish project\n");
	assert.equal(scan([dir]).status, 0);
	const r = scan([dir], { POOLSHARK_PRIVATE_WORDS: "walrus, zebrafish" });
	assert.equal(r.status, 1);
	assert.match(r.stdout, /a\.md:1: private word 2\n/);
	assert.doesNotMatch(r.stdout, /zebrafish/i);
	assert.equal(wordScreens("a.b")[0].find("axb"), -1, "a word is matched as written, never as a pattern");
	const said = [];
	assert.equal(main(["--history"], { log: (t) => said.push(t) }), 2);
	assert.deepEqual(said, ["leak scan: unknown argument --history"]);
});

test("the files this repository tracks, and the package it ships, hold no private text", () => {
	const files = scan([]);
	assert.equal(files.status, 0, files.stdout);
	assert.match(files.stdout, /leak scan: \d{3,} files, 0 hits/);
	const pack = scan(["--package"]);
	assert.equal(pack.status, 0, pack.stdout);
	assert.match(pack.stdout, /leak scan: \d{2,} files in the package, 0 hits/);
});

test("CI runs both scans on every pull request, and the acceptance workflow runs on every merge to main and once a night", () => {
	const read = (f) => fs.readFileSync(new URL(`../../.github/workflows/${f}`, import.meta.url), "utf8");
	const scans = /run: node scripts\/leak-scan\.mjs\n[\s\S]*run: node scripts\/leak-scan\.mjs --package\n/;
	const ci = read("ci.yml");
	assert.match(ci, /^on:\n  push:\n    branches: \[main\]\n  pull_request:\n/m);
	assert.match(ci, scans);
	const acceptance = read("acceptance-private-setup.yml");
	assert.match(acceptance, /^on:\n  push:\n    branches: \[main\]\n  schedule: \[\{cron: "\d+ \d+ \* \* \*"\}\]\n/m, "every merge to main, and one run a day");
	assert.match(acceptance, /run: npm run acceptance:private-setup\n/);
	assert.match(acceptance, scans);
	const pkg = JSON.parse(fs.readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
	assert.equal(pkg.scripts["acceptance:private-setup"], "node --test test/private-setup.test.mjs test/scripts/leak-scan.test.mjs");
});
