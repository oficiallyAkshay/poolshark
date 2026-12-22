import assert from "node:assert/strict";
import { test } from "node:test";
import { childEnv } from "../../src/runners/pool.mjs";
import { loadConfig } from "../../src/engine/settings.mjs";
import { rawConfig, tmpDir } from "./fixtures/helpers.mjs";

const base = { CLAUDE_CODE_OAUTH_TOKEN: "made-up-login", CLAUDE_CONFIG_DIR: "/srv/box/claude-login", ANTHROPIC_API_KEY: "made-up-key", PATH: "/bin" };

test("a machine with its own login keeps the login's token and folder for claude, and still drops every API key", () => {
	const own = childEnv(loadConfig(rawConfig(tmpDir("own"), { ownLogin: true })), base);
	assert.equal(own.CLAUDE_CODE_OAUTH_TOKEN, "made-up-login");
	assert.equal(own.CLAUDE_CONFIG_DIR, "/srv/box/claude-login");
	assert.equal(own.ANTHROPIC_API_KEY, undefined);
	const plain = childEnv(loadConfig(rawConfig(tmpDir("plain"))), base);
	assert.equal(plain.CLAUDE_CODE_OAUTH_TOKEN, undefined);
});

test("the settings take a list of service machines and the machine's limits, and refuse a bad one", () => {
	const dir = tmpDir("urls");
	const c = loadConfig(rawConfig(dir, { role: "dev", remote: { urls: ["http://one:1/", "http://two:2"], tokenField: "TEST_T" }, service: { port: 1, tokenField: "TEST_T", maxLoad: 1.5, minFreeMemMb: 256 } }));
	assert.deepEqual([...c.remote.urls], ["http://one:1", "http://two:2"]);
	assert.equal(c.remote.url, "http://one:1");
	assert.deepEqual([c.service.maxLoad, c.service.minFreeMemMb], [1.5, 256]);
	assert.throws(() => loadConfig(rawConfig(dir, { role: "dev", remote: { urls: ["ftp://x"], tokenField: "TEST_T" } })), /remote.urls/);
	assert.throws(() => loadConfig(rawConfig(dir, { role: "dev", remote: { url: "http://a", urls: ["http://b"], tokenField: "TEST_T" } })), /url or urls/);
	assert.throws(() => loadConfig(rawConfig(dir, { service: { port: 1, tokenField: "TEST_T", maxLoad: 0 } })), /maxLoad/);
});

test("a machine with its own login lists one account with room, so a job runs there with no switch tool", async () => {
	const { readPoolList } = await import("../../src/engine/cli.mjs");
	const { pickPoolAccount } = await import("../../src/engine/room.mjs");
	const list = await readPoolList({ config: loadConfig(rawConfig(tmpDir("own2"), { ownLogin: true })), exec: async () => assert.fail("no program runs"), env: {} });
	assert.deepEqual(pickPoolAccount(list), { account: 1, switch: false });
});
