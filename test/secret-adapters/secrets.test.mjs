import test from "node:test";
import assert from "node:assert/strict";
import { createEnvSecrets, createKeychainSecrets, chainSecrets } from "../../src/secret-adapters/index.mjs";

test("env adapter returns a set value and null for unset or empty", async () => {
	const s = createEnvSecrets({ env: { A: "x", B: "" } });
	assert.equal(await s.get("A"), "x");
	assert.equal(await s.get("B"), null);
	assert.equal(await s.get("C"), null);
	assert.ok(createEnvSecrets().get);
});

test("keychain adapter asks `security find-generic-password` and trims the newline", async () => {
	const calls = [];
	const s = createKeychainSecrets({ service: "svc", platform: "darwin", exec: async (f, a) => (calls.push([f, ...a]), "secret\n") });
	assert.equal(await s.get("NAME"), "secret");
	assert.deepEqual(calls[0], ["security", "find-generic-password", "-s", "svc", "-a", "NAME", "-w"]);
});

test("keychain adapter gives null on a missing item, an empty value or another platform", async () => {
	const boom = async () => { throw new Error("could not be found"); };
	assert.equal(await createKeychainSecrets({ platform: "darwin", exec: boom }).get("N"), null);
	assert.equal(await createKeychainSecrets({ platform: "darwin", exec: async () => "\n" }).get("N"), null);
	let ran = false;
	assert.equal(await createKeychainSecrets({ platform: "linux", exec: async () => ((ran = true), "x") }).get("N"), null);
	assert.equal(ran, false);
});

test("the default keychain exec fails soft when the item does not exist", async () => {
	assert.equal(await createKeychainSecrets({ service: "poolshark-test-none", platform: "darwin" }).get("poolshark-test-none-item"), null);
});

test("chainSecrets takes the first adapter that holds the name and skips one that throws", async () => {
	const c = chainSecrets([{ name: "a", get: async () => { throw new Error("x"); } }, createEnvSecrets({ env: { K: "v" } }), { name: "z", get: async () => "late" }]);
	assert.equal(c.name, "a+env+z");
	assert.equal(await c.get("K"), "v");
	assert.equal(await c.get("Q"), "late");
	assert.equal(await chainSecrets([createEnvSecrets({ env: {} })]).get("Q"), null);
});
