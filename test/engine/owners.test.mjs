import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { EVENT_LANES } from "../../src/engine/events.mjs";
import { BUILT_IN_KINDS } from "../../src/engine/planner.mjs";
import { JOB_ID_RE, SERVICE_KINDS } from "../../src/engine/remote.mjs";

const srcFiles = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? srcFiles(`${dir}/${e.name}`) : e.name.endsWith(".mjs") ? [`${dir}/${e.name}`] : []));
const files = srcFiles("src");
const count = (needle) => files.filter((f) => fs.readFileSync(f, "utf8").includes(needle));

test("the service kinds are the planner's kinds", () => {
	assert.deepEqual([...SERVICE_KINDS], [...BUILT_IN_KINDS]);
});
test("the three-lane literal is written only in the events module", () => {
	assert.deepEqual(count('"credit", "batch", "agent"'), ["src/engine/events.mjs"]);
	assert.deepEqual(EVENT_LANES.slice(), ["credit", "batch", "agent"]);
});
test("the job-id pattern is written only in the remote module", () => {
	assert.deepEqual(count("[0-9a-f]{12}"), ["src/engine/remote.mjs"]);
	assert.ok(JOB_ID_RE.test("0123456789ab"));
});
