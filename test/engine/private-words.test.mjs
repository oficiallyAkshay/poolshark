import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// No private value lives in the engine or the runners: every private value comes from the config the caller passes in.
// Built-in screens catch home paths, a person's mail address and token-shaped values. A maintainer adds their own words
// with POOLSHARK_PRIVATE_WORDS (a comma list, matched without case); the list itself never enters this repository.
const here = fileURLToPath(import.meta.url);
const root = path.join(path.dirname(here), "..", "..");
// Only this part's own folders: other parts of the package screen their own.
const FOLDERS = ["src/engine", "src/runners", "test/engine", "test/runners"];

const BUILT_IN = [
	{ name: "a user's home folder", re: /\/(?:Users|home)\/[a-z][a-z0-9._-]*\//i },
	{ name: "a hidden state folder in a home path", re: /(?:~|\$HOME|\/Users\/[^/\s]+|\/home\/[^/\s]+)\/\.(?!claude\b|config\b|local\b|cache\b)[a-z][\w-]*\//i },
	{ name: "a mail address", re: /\b(?!git@|token@)[\w.+-]+@(?!example\.(?:com|org)\b|github\.com\b)[\w-]+\.[a-z]{2,}\b/i },
	{ name: "a provider token", re: /\b(?:sk-ant-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{30,}|xox[abprs]-[A-Za-z0-9-]{10,})/ },
];

function files(dir) {
	if (!fs.existsSync(dir)) return [];
	return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : [path.join(dir, e.name)]));
}

const all = FOLDERS.flatMap((f) => files(path.join(root, f))).filter((f) => f !== here);

test("the source and test folders are found", () => {
	assert.ok(all.length > 20, `found ${all.length} files`);
});

test("no home path, mail address or token appears in the engine, the runners or their tests", () => {
	const hits = [];
	for (const file of all) {
		const text = fs.readFileSync(file, "utf8");
		for (const { name, re } of BUILT_IN) if (re.test(text)) hits.push(`${path.relative(root, file)}: ${name}`);
	}
	assert.deepEqual(hits, []);
});

test("every built-in screen fires on a planted value", () => {
	// The first value is put together here so that the file itself holds no home path.
	const planted = [`/${"Users"}/someone/work`, "/home/someone/work/", `~/${".hidden"}/y`, `name@${"private-host"}.net`, `sk-ant-${"a".repeat(24)}`];
	for (const text of planted) assert.ok(BUILT_IN.some(({ re }) => re.test(text)), `no screen fired on ${text.slice(0, 12)}`);
	assert.ok(!BUILT_IN.some(({ re }) => re.test("someone@example.com")), "a reserved example address is allowed");
});

test("no word of the maintainer's own list appears (POOLSHARK_PRIVATE_WORDS)", { skip: !process.env.POOLSHARK_PRIVATE_WORDS && "POOLSHARK_PRIVATE_WORDS is not set" }, () => {
	const words = process.env.POOLSHARK_PRIVATE_WORDS.split(",").map((w) => w.trim()).filter(Boolean);
	assert.ok(words.length > 0);
	const regexes = words.map((w) => new RegExp(w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i"));
	const hits = [];
	for (const file of all) {
		const text = fs.readFileSync(file, "utf8");
		for (const re of regexes) if (re.test(text) || re.test(path.basename(file))) hits.push(`${path.relative(root, file)}: ${re.source}`);
	}
	assert.deepEqual(hits, []);
});
