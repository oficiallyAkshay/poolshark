import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { EVENT_LANES } from "../../src/engine/events.mjs";
import { BUILT_IN_KINDS } from "../../src/engine/planner.mjs";
import { JOB_ID_RE } from "../../src/engine/remote.mjs";

const srcFiles = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? srcFiles(`${dir}/${e.name}`) : e.name.endsWith(".mjs") ? [`${dir}/${e.name}`] : []));
const files = srcFiles("src");
const count = (needle) => files.filter((f) => fs.readFileSync(f, "utf8").includes(needle));

test("the shared names are used directly, with no alias of them", () => {
	assert.deepEqual(count("SERVICE_KINDS"), []);
	assert.deepEqual(count("KEY_LANES"), []);
	assert.deepEqual(count("ID_RE = JOB_ID_RE"), []);
	assert.ok(BUILT_IN_KINDS.length > 0);
});
test("the lane list is imported from the events module, never written out again", () => {
	assert.deepEqual(count('"credit", "batch", "agent"'), ["src/engine/events.mjs"]);
	assert.ok(EVENT_LANES.length > 0);
});
test("the job-id pattern is written only in the remote module", () => {
	assert.deepEqual(count("[0-9a-f]{12}"), ["src/engine/remote.mjs"]);
	assert.ok(JOB_ID_RE.test("0123456789ab"));
});
