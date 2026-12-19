import assert from "node:assert/strict";
import { test } from "node:test";
import { ConfigError, EXIT, helpText, loadConfig, REVIEW_TOOLS } from "../../src/engine/settings.mjs";
import { rawConfig, testConfig, tmpDir } from "./fixtures/helpers.mjs";

const bad = (overrides, field) => {
	assert.throws(
		() => loadConfig(rawConfig(tmpDir(), overrides)),
		(e) => e instanceof ConfigError && e.field === field,
		`expected a ConfigError on ${field}`,
	);
};

test("a full test config loads with its defaults filled", () => {
	const c = testConfig();
	assert.equal(c.name, "lanes");
	assert.equal(c.role, "production");
	assert.equal(c.remote, null);
	assert.deepEqual(c.laneKeys.agent, ["TEST_CREDIT_KEY_A"]);
	assert.equal(c.reviewLoop.enabled, false);
	assert.ok(Object.isFrozen(c));
	assert.ok(c.keyPattern.test("TEST_CREDIT_KEY_X"));
});

test("exit codes are the documented set", () => {
	assert.deepEqual(Object.values(EXIT), [0, 1, 2, 3, 4, 5, 10]);
});

test("each malformed field is named", () => {
	assert.throws(() => loadConfig(null), ConfigError);
	bad({ name: "Bad Name" }, "name");
	bad({ stateDir: "relative/dir" }, "stateDir");
	bad({ macId: "a".repeat(24) }, "macId");
	bad({ keyPattern: "TEST_.*" }, "keyPattern");
	bad({ keyPattern: "^(unclosed$" }, "keyPattern");
	bad({ browserKey: "lower" }, "browserKey");
	bad({ kinds: [] }, "kinds");
	bad({ kinds: { "Bad Kind": {} } }, "kinds.Bad Kind");
	bad({ kinds: { x: 3 } }, "kinds.x");
	bad({ kinds: { x: { tools: "Read", maxTurns: 1, maxUsd: 1 } } }, "kinds.x.tools");
	bad({ kinds: { x: { tools: ["Bash"], maxTurns: 1, maxUsd: 1 } } }, "kinds.x.tools");
	bad({ kinds: { x: { tools: [], maxTurns: 0, maxUsd: 1 } } }, "kinds.x.maxTurns");
	bad({ kinds: { x: { tools: [], maxTurns: 1, maxUsd: 0 } } }, "kinds.x.maxUsd");
	bad({ agentReadyKinds: ["missing"] }, "agentReadyKinds");
	bad({ laneKeys: { credit: [] } }, "laneKeys.credit");
	bad({ laneKeys: { agent: ["lower"] } }, "laneKeys.agent");
	bad({ role: "other" }, "role");
	bad({ remote: { url: "ftp://x", tokenField: "T" } }, "remote");
	bad({ claudeVersionFloor: "2.1" }, "claudeVersionFloor");
	bad({ localOnlyCallers: ["has space"] }, "localOnlyCallers");
	bad({ reviewLoop: 1 }, "reviewLoop");
	bad({ oldStateFile: "rel.json" }, "oldStateFile");
	bad({ service: { port: 70000, tokenField: "T" } }, "service.port");
	bad({ service: { port: 1, tokenField: "lower" } }, "service.tokenField");
	bad({ service: { port: 1, tokenField: "T", repos: { r: "rel/path" } } }, "service.repos.r");
	bad({ defaultModel: undefined }, "defaultModel");
	bad({ oldBatchCustomId: "has space" }, "oldBatchCustomId");
	bad({ reviewLoop: { enabled: "yes" } }, "reviewLoop.enabled");
	bad({ reviewLoop: { enabled: true, model: "bad model" } }, "reviewLoop.model");
	bad({ reviewLoop: { enabled: true, model: "m", price: { input: 1 } } }, "reviewLoop.price");
	bad({ reviewLoop: { enabled: true, model: "m", price: { input: 1, output: 2 }, tokenCap: 0 } }, "reviewLoop.tokenCap");
});

test("the review kind's tools are Read, Grep and Glob whatever the config lists", () => {
	const c = testConfig({ kinds: { review: { tools: ["Read"], maxTurns: 5, maxUsd: 1 } } });
	assert.deepEqual([...c.kinds.review.tools], [...REVIEW_TOOLS]);
});

test("the remote service is kept only with the dev role", () => {
	const remote = { url: "http://host:1", tokenField: "TEST_TOKEN" };
	assert.equal(testConfig({ remote }).remote, null);
	assert.equal(testConfig({ remote, role: "dev" }).remote.url, "http://host:1");
});

test("a review loop that is switched on keeps its model, price and token cap", () => {
	const c = testConfig({ reviewLoop: { enabled: true, model: "m", price: { input: 1, output: 5 }, tokenCap: 1000 }, kinds: { review: { tools: [], maxTurns: 3, maxUsd: 1, maxTokens: 9 } } });
	assert.deepEqual({ ...c.reviewLoop, price: { ...c.reviewLoop.price } }, { enabled: true, model: "m", price: { input: 1, output: 5 }, tokenCap: 1000 });
	assert.equal(c.kinds.review.maxTokens, 9);
	assert.equal(testConfig({ reviewLoop: { enabled: false } }).reviewLoop.enabled, false);
});

test("the help text comes from the config, else is built from the command name", () => {
	assert.equal(helpText(testConfig({ help: "own words" })), "own words");
	const built = helpText(testConfig({ name: "tool" }));
	assert.match(built, /^usage: tool run/);
	assert.match(built, /may be billed; do not re-run/);
});
