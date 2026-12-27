import { test } from "node:test";
import assert from "node:assert/strict";
import { holes, newHoles, summarizeCopies } from "../scripts/repo-checks.mjs";

const report = (...ids) => ({ results: [{ packages: [{ package: { name: "pkg", version: "1.0.0" }, vulnerabilities: ids.map((id) => ({ id })) }] }] });

test("holes lists name, version and id", () => {
	assert.deepEqual([...holes(report("A-1"))], ["pkg@1.0.0:A-1"]);
	assert.equal(holes({}).size, 0);
});

test("a hole already on the base does not count as new", () => {
	assert.deepEqual(newHoles(report("A-1"), report("A-1", "B-2")), ["pkg@1.0.0:B-2"]);
	assert.deepEqual(newHoles(report("A-1"), report("A-1")), []);
});

test("copies that touch a changed file come first", () => {
	const dup = (a, b) => ({ lines: 5, firstFile: { name: a, startLoc: { line: 1 } }, secondFile: { name: b, startLoc: { line: 9 } } });
	const text = summarizeCopies({ duplicates: [dup("src/a.mjs", "src/b.mjs"), dup("src/c.mjs", "src/d.mjs")] }, ["src/d.mjs"]);
	assert.ok(text.indexOf("src/c.mjs") < text.indexOf("src/a.mjs"));
	assert.match(text, /\*\*new\*\*: src\/c.mjs:1/);
});
