import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const yml = fs.readFileSync(new URL("../../.github/workflows/release.yml", import.meta.url), "utf8");

test("release workflow moves no dist-tag (the trusted publisher may not)", () => {
	assert.doesNotMatch(yml, /npm dist-tag add/);
	assert.doesNotMatch(yml, /^\s*promote:/m);
});

test("publish job publishes straight to latest", () => {
	assert.doesNotMatch(yml, /--tag next/);
	assert.match(yml, /run: npm publish \.\/dist\/\*\.tgz --provenance --access public\s*$/m);
});
