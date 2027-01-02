import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { chainSecrets } from "../../src/secret-adapters/index.mjs";

test("the env and keychain adapters are gone: Connect is the only place a key is read from", () => {
	assert.equal(fs.existsSync(new URL("../../src/secret-adapters/env.mjs", import.meta.url)), false);
	assert.equal(fs.existsSync(new URL("../../src/secret-adapters/keychain.mjs", import.meta.url)), false);
});

test("chainSecrets takes the first adapter that holds the name and skips one that throws", async () => {
	const c = chainSecrets([{ name: "a", get: async () => { throw new Error("x"); } }, { name: "b", get: async (n) => (n === "K" ? "v" : null) }, { name: "z", get: async () => "late" }]);
	assert.equal(c.name, "a+b+z");
	assert.equal(await c.get("K"), "v");
	assert.equal(await c.get("Q"), "late");
	assert.equal(await chainSecrets([{ name: "b", get: async () => null }]).get("Q"), null);
});
