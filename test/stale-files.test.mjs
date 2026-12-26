import test from "node:test";
import assert from "node:assert/strict";
import { JOB_ID_PART, JOB_ID_RE } from "../src/engine/remote.mjs";

test("the job-id regexp is built from the shared part", () => {
	assert.equal(JOB_ID_RE.source, `^${JOB_ID_PART}$`);
	assert.ok(JOB_ID_RE.test("0123456789ab"));
	assert.ok(!JOB_ID_RE.test("0123456789abc"));
});
