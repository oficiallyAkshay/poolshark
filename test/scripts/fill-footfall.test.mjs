import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { tmpDir } from "../support/tmp.mjs";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCRIPT = path.join(ROOT, "scripts", "fill-footfall.mjs");
const PAGE = fs.readFileSync(path.join(ROOT, "site", "index.html"), "utf8");
const metric = (display, as_of = "2026-12-22") => ({ display, as_of, stale_after_days: 7 });
const SAMPLE = {
	metrics: {
		"github.clones": metric("354"),
		"github.stars": metric("< 50"),
		"github.forks": metric("< 10"),
	},
};

// Builds the page in a fresh folder the way the Pages workflow does, and returns what each data-ff element shows.
function build(numbers, page = PAGE) {
	const dir = tmpDir("fill-footfall-test");
	const html = path.join(dir, "index.html");
	const json = path.join(dir, "footfall.numbers.json");
	fs.writeFileSync(html, page);
	if (numbers !== undefined) fs.writeFileSync(json, typeof numbers === "string" ? numbers : JSON.stringify(numbers));
	const r = spawnSync(process.execPath, [SCRIPT, json, html, "--today", "2026-12-23"], { encoding: "utf8" });
	const shown = {};
	for (const m of fs.readFileSync(html, "utf8").matchAll(/<b data-ff="([^"]+)">([^<]*)<\/b>/g)) shown[m[1]] = m[2];
	return { status: r.status, out: r.stdout + r.stderr, shown };
}

const TYPED = build().shown;

test("every count the hero shows has a data-ff key", () => {
	assert.deepEqual(Object.keys(TYPED).sort(), ["github.clones", "github.forks", "github.stars"]);
	const facts = PAGE.match(/<ul class="facts">([\s\S]*?)<\/ul>/)[1];
	const counts = [...facts.matchAll(/<li><b([^>]*)>[^<]*\d[^<]*<\/b>/g)];
	for (const [li, attrs] of counts) assert.match(attrs, /data-ff=/, li);
});

test("the built page shows the display values from the numbers file", () => {
	const r = build(SAMPLE);
	assert.equal(r.status, 0, r.out);
	assert.equal(r.shown["github.clones"], "354");
	assert.equal(r.shown["github.stars"], "&lt;&#8201;50");
	assert.equal(r.shown["github.forks"], "&lt;&#8201;10");
});

test("with the numbers file missing or unreadable, the build passes and keeps the typed values", () => {
	for (const numbers of [undefined, "", "{not json"]) {
		const r = build(numbers);
		assert.equal(r.status, 0, r.out);
		assert.deepEqual(r.shown, TYPED);
		assert.match(r.out, /typed/);
		assert.match(r.out, /^::warning [^\n]*github\.stars, github\.clones, github\.forks\.$/m);
	}
});

test("a metric that is missing or older than its stale_after_days keeps its typed value", () => {
	const r = build({ metrics: { "github.clones": metric("354", "2026-12-15"), "github.stars": metric("< 100", "2026-12-16") } });
	assert.equal(r.status, 0, r.out);
	assert.equal(r.shown["github.clones"], TYPED["github.clones"]);
	assert.equal(r.shown["github.stars"], "&lt;&#8201;100");
	assert.equal(r.shown["github.forks"], TYPED["github.forks"]);
});

test("a display value is written as text, never as markup", () => {
	const r = build({ metrics: { "github.clones": metric('<i>"&') } });
	assert.equal(r.shown["github.clones"], "&lt;i&gt;&quot;&amp;");
});

test("each kept key is named on a GitHub Actions warning line, and a full fill prints none", () => {
	const r = build({ metrics: { "github.clones": metric("354"), "github.stars": metric("< 50", "2026-12-01") } });
	assert.equal(r.status, 0, r.out);
	const warnings = r.out.split("\n").filter((l) => l.startsWith("::warning"));
	assert.equal(warnings.length, 1, r.out);
	for (const key of ["github.stars", "github.forks"]) assert.match(warnings[0], new RegExp(key.replace(".", "\\.")));
	assert.doesNotMatch(warnings[0], /github\.clones/);
	assert.doesNotMatch(build(SAMPLE).out, /::warning/);
});

test("a data-ff marker the fill cannot read fails the build", () => {
	const page = PAGE.replace('<b data-ff="github.forks">', '<b class="n" data-ff="github.forks">');
	const r = build(SAMPLE, page);
	assert.equal(r.status, 1, r.out);
	assert.match(r.out, /::error [^\n]*3 data-ff markers, but the fill read 2/);
});
