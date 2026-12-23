// The npm stand-in sits under test/, so a bare `node --test` runs it as a test file with no command: it must exit 0 then,
// and still refuse a command it does not know.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const stub = fileURLToPath(new URL("./stub/npm.mjs", import.meta.url));

test("the npm stand-in exits 0 with no command and 1 with an unknown one", () => {
	assert.equal(spawnSync(process.execPath, [stub]).status, 0);
	assert.equal(spawnSync(process.execPath, [stub, "publish"]).status, 1);
});
