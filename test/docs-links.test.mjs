/**
 * test/docs-links.test.mjs: each guide page under docs/ points only at what exists: a linked file, and a README section the README holds.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const docs = path.join(repo, "docs");
const pages = fs.readdirSync(docs).filter((f) => f.endsWith(".md"));
const headings = [...fs.readFileSync(path.join(repo, "README.md"), "utf8").matchAll(/^#+ (.+)$/gm)].map((m) => m[1].trim());

test("each relative link of a guide page names a file that exists", () => {
	for (const page of pages) {
		const text = fs.readFileSync(path.join(docs, page), "utf8");
		for (const m of text.matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)/g)) {
			if (/^[a-z]+:/.test(m[1])) continue;
			assert.ok(fs.existsSync(path.resolve(docs, m[1])), `${page}: the link ${m[1]} names no file`);
		}
	}
});

test("each README section a guide page names is a heading of the README", () => {
	for (const page of pages) {
		const text = fs.readFileSync(path.join(docs, page), "utf8");
		for (const m of text.matchAll(/README, section "([^"]+)"/g)) assert.ok(headings.includes(m[1]), `${page}: the README has no section "${m[1]}"`);
	}
});
