import assert from "node:assert/strict";
import { test } from "node:test";
import { createKeyWalk } from "../../src/engine/keys.mjs";
import { allSpent, probeAll, probeKey } from "../../src/engine/probe.mjs";
import { BROWSER, KEY_A, KEY_B, apiError, fakeFetch, fakeVault, json, lockOpts, preSocket, testConfig } from "./fixtures/helpers.mjs";

const NOW = Date.parse("2026-11-16T00:00:00Z");
const noSleep = async () => {};

test("each key's live answer is read into words", async () => {
	const ask = (res) => probeKey({ key: "k", model: "m", fetch: fakeFetch(() => res), now: () => NOW, sleep: noSleep });
	assert.deepEqual(await ask(json(200, {})), { answer: "answers" });
	assert.deepEqual(await ask(apiError(400, "invalid_request_error", "Your credit balance is too low")), { answer: "credit-too-low" });
	assert.deepEqual(await ask(apiError(429, "rate_limit_error", "You have reached your specified API usage limits. You will regain access on 2026-12-01 at 00:00 UTC")), { answer: "usage-limit", until: "2026-12-01T00:00:00.000Z" });
	assert.deepEqual(await ask(apiError(401, "authentication_error", "bad")), { answer: "rejected", status: 401 });
	assert.deepEqual(await ask(apiError(400, "invalid_request_error", "other")), { answer: "error", detail: "400" });
	const down = await probeKey({
		key: "k",
		model: "m",
		fetch: fakeFetch(() => {
			throw preSocket("ENOTFOUND");
		}),
		sleep: noSleep,
	});
	assert.deepEqual(down, { answer: "error", detail: "ENOTFOUND" });
	const reset = await probeKey({
		key: "k",
		model: "m",
		fetch: fakeFetch(() => {
			throw new Error("x");
		}),
	});
	assert.deepEqual(reset, { answer: "error", detail: "SendError" });
});

test("a probe is one max_tokens 1 call on the probe model", async () => {
	const fetch = fakeFetch(() => json(200, {}));
	await probeKey({ key: "k", model: "model-small", fetch });
	assert.deepEqual(fetch.calls[0].body, { model: "model-small", max_tokens: 1, messages: [{ role: "user", content: "ok" }] });
});

test("probeAll asks every credit key and the browser key; the off switch skips the browser key", async () => {
	const config = testConfig();
	const vault = fakeVault({ names: [KEY_A, KEY_B], values: { [KEY_A]: "a", [KEY_B]: "b", [BROWSER]: "br" } });
	const keyWalk = createKeyWalk({ config, vault, env: {}, lockOpts });
	const fetch = fakeFetch((_u, init) => (init.headers["x-api-key"] === "b" ? apiError(402, "billing_error", "credit balance is too low") : json(200, {})));
	const r = await probeAll({ config, keyWalk, fetch });
	assert.deepEqual(r, { source: "vault", keys: [{ id: KEY_A, answer: "answers" }, { id: KEY_B, answer: "credit-too-low" }], browser: { id: BROWSER, answer: "answers" } });
	const off = createKeyWalk({ config, vault, env: { TEST_CREDIT_DISABLE: "1" }, lockOpts });
	assert.deepEqual(await probeAll({ config, keyWalk: off, fetch }), { source: "disabled", keys: [], browser: null });
});

test("allSpent is null with no browser key, and dated only when every key gave a date", () => {
	const spent = { id: "x", answer: "credit-too-low" };
	const dated = (until) => ({ id: "y", answer: "usage-limit", until });
	assert.equal(allSpent({ keys: [spent], browser: null }), null);
	assert.equal(allSpent({ keys: [{ answer: "answers" }], browser: spent }), null);
	assert.deepEqual(allSpent({ keys: [spent, { answer: "rejected" }], browser: spent }), { until: null });
	assert.deepEqual(allSpent({ keys: [dated("2026-12-02T00:00:00Z")], browser: dated("2026-12-01T00:00:00Z") }), { until: "2026-12-01T00:00:00Z" });
	assert.deepEqual(allSpent({ keys: [dated("2026-12-01T00:00:00Z")], browser: dated("2026-12-03T00:00:00Z") }), { until: "2026-12-01T00:00:00Z" });
});
