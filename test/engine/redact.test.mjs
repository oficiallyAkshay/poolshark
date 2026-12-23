import assert from "node:assert/strict";
import { test } from "node:test";
import { redactSecrets } from "../../src/engine/redact.mjs";

test("an all-capital value with no underscore is redacted after a key name", () => {
[removed]
	assert.equal(redactSecrets("token: ABCDEFGHIJKL"), "token: [redacted]");
});

test("a value that is a variable name with an underscore stays", () => {
	assert.equal(redactSecrets("key=LANE_KEY_A"), "key=LANE_KEY_A");
	assert.equal(redactSecrets("secret=OTHER_FIELD"), "secret=OTHER_FIELD");
});
