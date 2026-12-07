import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { readEnvelope, runApi, writeSyncAll } from "../../src/engine/api.mjs";
import { createKeyWalk } from "../../src/engine/keys.mjs";
import { EXIT } from "../../src/engine/settings.mjs";
import { KEY_A, KEY_B, apiError, capture, fakeFetch, fakeVault, json, lockOpts, message, preSocket, readEventsSync, sseBody, testConfig } from "./fixtures/helpers.mjs";

const NOW = Date.parse("2026-11-16T10:00:00Z");
const envelope = (over = {}) => JSON.stringify({ v: 1, caller: "test-caller", path: "/v1/messages", headers: { "anthropic-beta": "b1" }, body: { model: "m", max_tokens: 10, messages: [{ role: "user", content: "hi" }] }, timeout_ms: 30_000, deadline: NOW + 25_000, caching: true, stream: false, ...over });

function setup({ names = [KEY_A, KEY_B], values = { [KEY_A]: "value-a", [KEY_B]: "value-b" }, env = {}, vaultFail = false } = {}) {
	const config = testConfig();
	const vault = fakeVault({ names, values, fail: vaultFail });
	let t = NOW;
	const now = () => t;
	const keyWalk = createKeyWalk({ config, vault, env, now, lockOpts });
	const out = capture();
	const run = (fetch, over = {}) =>
		runApi({ config, keyWalk, input: over.input ?? envelope(over.envelope), fetch, write: out.io.stdout, marker: out.io.marker, now, sleep: async () => {}, signal: over.signal });
	return { config, out, run, advance: (ms) => (t += ms), vault };
}

const lastMarker = (out) => out.markers.at(-1);
const header = (out) => JSON.parse(out.stdout.split("\n")[0]);

test("a credit answer is written to stdout as one header line and the body; exit 0", async () => {
	const { out, run, config } = setup();
	const fetch = fakeFetch(() => json(200, message("hello"), { "request-id": "req_1", "set-cookie": "x" }));
	assert.equal(await run(fetch), EXIT.OK);
	assert.deepEqual(header(out), { v: 1, status: 200, headers: { "content-type": "application/json", "request-id": "req_1" } });
	assert.equal(JSON.parse(out.stdout.split("\n").slice(1).join("\n")).content[0].text, "hello");
	assert.equal(fetch.calls[0].url, "https://api.anthropic.com/v1/messages");
	assert.equal(fetch.calls[0].key, "value-a");
	assert.equal(fetch.calls[0].headers["anthropic-beta"], "b1");
	assert.deepEqual(fetch.calls[0].body.cache_control, { type: "ephemeral" }, "caching on adds the top-level marker");
	assert.equal(out.stderr, "", "markers only, through the synchronous writer");
	const [ev] = readEventsSync(config);
	assert.equal(ev.caller, "test-caller");
	assert.equal(ev.lane, "credit");
	assert.equal(ev.outcome, "ok");
	assert.equal(ev.key, KEY_A);
});

test("an api envelope asks the credit key that expires soonest first", async () => {
	const config = testConfig({ keyExpiry: { [KEY_B]: NOW + 1000 } });
	const keyWalk = createKeyWalk({ config, vault: fakeVault({ names: [KEY_A, KEY_B], values: { [KEY_A]: "value-a", [KEY_B]: "value-b" } }), env: {}, now: () => NOW, lockOpts });
	const out = capture();
	const fetch = fakeFetch(() => json(200, message("x")));
	await runApi({ config, keyWalk, input: envelope(), fetch, write: out.io.stdout, marker: out.io.marker, now: () => NOW, sleep: async () => {} });
	assert.equal(fetch.calls[0].key, "value-b");
});

test("the marker is written before the socket opens", async () => {
	const { out, run } = setup();
	const fetch = fakeFetch(() => {
		out.order.push("socket");
		return json(200, message("x"));
	});
	await run(fetch);
	assert.deepEqual(out.order.slice(0, 3), ["marker:[lanes] sending", "socket", "stdout"]);
});

test("caching off, count_tokens and a caller's own cache marker leave the body as sent", async () => {
	const { run } = setup();
	const fetch = fakeFetch(() => json(200, { input_tokens: 3 }));
	await run(fetch, { envelope: { caching: false } });
	await run(fetch, { envelope: { path: "/v1/messages/count_tokens" } });
	await run(fetch, { envelope: { body: { model: "m", cache_control: { type: "ephemeral", ttl: "1h" } } } });
	assert.equal(fetch.calls[0].body.cache_control, undefined);
	assert.equal(fetch.calls[1].body.cache_control, undefined);
	assert.equal(fetch.calls[1].url, "https://api.anthropic.com/v1/messages/count_tokens");
	assert.equal(fetch.calls[2].body.cache_control.ttl, "1h");
});

test("a spent key moves to the next key; all spent is refused, not billed", async () => {
	const { out, run, config } = setup();
	const fetch = fakeFetch((_u, init) => (init.headers["x-api-key"] === "value-a" ? apiError(400, "invalid_request_error", "Your credit balance is too low") : json(200, message("b"))));
	assert.equal(await run(fetch), EXIT.OK);
	assert.deepEqual(fetch.calls.map((c) => c.key), ["value-a", "value-b"]);
	const all = fakeFetch(() => apiError(402, "billing_error", "Your credit balance is too low"));
	const out2 = setup();
	assert.equal(await out2.run(all), EXIT.REFUSED);
	assert.match(lastMarker(out2.out), /refused, not billed: every credit key is spent/);
	assert.equal(out2.out.stdout, "");
	assert.equal(readEventsSync(out2.config).at(-1).outcome, "spent");
	assert.ok(out.stdout.length > 0);
	assert.equal(readEventsSync(config).at(-1).outcome, "ok");
});

test("a 401 after the marker on every key is refused, not billed", async () => {
	const { out, run, config } = setup();
	const fetch = fakeFetch(() => apiError(401, "authentication_error", "invalid x-api-key"));
	assert.equal(await run(fetch), EXIT.REFUSED);
	assert.match(lastMarker(out), /refused, not billed: every credit key was refused/);
	const events = readEventsSync(config);
	assert.deepEqual(
		events.map((e) => e.outcome),
		["rejected", "rejected", "rejected"],
	);
	assert.deepEqual(
		events.map((e) => e.key),
		[KEY_A, KEY_B, null],
	);
});

test("a stale handed key does not stop another caller's credit", async () => {
	const { run, vault } = setup({ names: [KEY_A], values: { [KEY_A]: "fresh-a" }, env: { [KEY_A]: "stale-a" } });
	const fetch = fakeFetch((_u, init) => (init.headers["x-api-key"] === "stale-a" ? apiError(401, "authentication_error", "invalid") : json(200, message("ok"))));
	assert.equal(await run(fetch), EXIT.OK);
	assert.deepEqual(fetch.calls.map((c) => c.key), ["stale-a", "fresh-a"]);
	assert.deepEqual(vault.calls.read, [KEY_A]);
	// A handed key the vault has no newer value for moves to the next key.
	const same = setup({ names: [KEY_A, KEY_B], values: { [KEY_A]: "stale-a", [KEY_B]: "value-b" }, env: { [KEY_A]: "stale-a" } });
	assert.equal(await same.run(fetch), EXIT.OK);
});

test("a 404 or a 400 naming a missing model is refused at once", async () => {
	const { run, out } = setup();
	const fetch = fakeFetch(() => apiError(404, "not_found_error", "model: nope"));
	assert.equal(await run(fetch), EXIT.REFUSED);
	assert.equal(fetch.calls.length, 1);
	assert.match(lastMarker(out), /answered 404/);
});

test("a 429 or 5xx with an API error body is refused after the retries", async () => {
	const { run, config } = setup();
	const fetch = fakeFetch(() => apiError(529, "overloaded_error", "Overloaded"));
	assert.equal(await run(fetch), EXIT.REFUSED);
	assert.equal(fetch.calls.length, 3, "two retries on the same key");
	assert.equal(readEventsSync(config).at(-1).outcome, "transient");
});

test("a plain 400 is the caller's answer: written through with exit 0", async () => {
	const { run, out, config } = setup();
	const fetch = fakeFetch(() => apiError(400, "invalid_request_error", "max_tokens: too large"));
	assert.equal(await run(fetch), EXIT.OK);
	assert.equal(header(out).status, 400);
	assert.match(out.stdout, /too large/);
	assert.equal(readEventsSync(config).at(-1).outcome, "error");
});

test("a DNS, refused-connection or TLS failure is refused, not billed", async () => {
	for (const code of ["ENOTFOUND", "ECONNREFUSED", "ERR_TLS_CERT_ALTNAME_INVALID"]) {
		const { run, out } = setup();
		const fetch = fakeFetch(() => {
			throw preSocket(code);
		});
		assert.equal(await run(fetch), EXIT.REFUSED);
		assert.match(lastMarker(out), /refused, not billed/);
	}
});

test("a reset after the send is not retried", async () => {
	const { run, out, config } = setup();
	const fetch = fakeFetch(() => {
		throw preSocket("ECONNRESET");
	});
	assert.equal(await run(fetch), EXIT.FAILED);
	assert.equal(fetch.calls.length, 1);
	assert.equal(lastMarker(out), "[lanes] outcome unknown: TypeError after the send; it may be billed\n");
	assert.equal(readEventsSync(config).at(-1).outcome, "unknown");
});

test("an in-stream error event after the headers passes through with exit 0", async () => {
	const { run, out } = setup();
	const events = [
		{ type: "message_start", message: { id: "m" } },
		{ type: "error", error: { type: "overloaded_error", message: "Overloaded" } },
	];
	const fetch = fakeFetch(() => new Response(sseBody(events), { status: 200, headers: { "content-type": "text/event-stream" } }));
	assert.equal(await run(fetch, { envelope: { stream: true, body: { model: "m", stream: true } } }), EXIT.OK);
	assert.match(out.stdout, /overloaded_error/);
	assert.equal(fetch.calls.length, 1);
});

test("a stream that breaks after its headers is an unknown outcome", async () => {
	const { run, out } = setup();
	const body = new ReadableStream({
		start(c) {
			c.enqueue(new TextEncoder().encode("data: {}\n\n"));
			c.error(new Error("socket hang up"));
		},
	});
	const fetch = fakeFetch(() => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }));
	assert.equal(await run(fetch, { envelope: { stream: true } }), EXIT.FAILED);
	assert.match(lastMarker(out), /outcome unknown: socket hang up/);
});

test("the deadline reached before the send is refused and counted", async () => {
	const { run, config } = setup();
	const fetch = fakeFetch(() => json(200, message("x")));
	assert.equal(await run(fetch, { envelope: { deadline: NOW - 1 } }), EXIT.REFUSED);
	assert.equal(fetch.calls.length, 0);
	const ev = readEventsSync(config).at(-1);
	assert.equal(ev.outcome, "refused");
	assert.match(ev.detail, /deadline/);
});

test("no new attempt starts after half the caller's budget", async () => {
	const s = setup();
	const fetch = fakeFetch(() => {
		s.advance(16_000);
		return apiError(402, "billing_error", "credit balance is too low");
	});
	assert.equal(await s.run(fetch), EXIT.REFUSED);
	assert.equal(fetch.calls.length, 1, "the second key would start after 15 of 30 seconds");
	assert.match(lastMarker(s.out), /no time left/);
	assert.equal(readEventsSync(s.config).at(-1).outcome, "spent");
	// started_at from the envelope moves the half-budget line.
	const early = setup();
	const f2 = fakeFetch(() => json(200, message("x")));
	assert.equal(await early.run(f2, { envelope: { started_at: NOW - 20_000 } }), EXIT.REFUSED);
	assert.equal(f2.calls.length, 0);
	assert.equal(readEventsSync(early.config).at(-1).outcome, "refused");
});

test("SIGTERM before the send exits 10", async () => {
	const { run } = setup();
	const fetch = fakeFetch(() => json(200, message("x")));
	assert.equal(await run(fetch, { signal: AbortSignal.abort() }), EXIT.REFUSED);
	assert.equal(fetch.calls.length, 0);
});

test("SIGTERM after the send is an unknown outcome, never a refusal", async () => {
	const { run } = setup();
	const ac = new AbortController();
	const fetch = fakeFetch(
		(_u, init) =>
			new Promise((_, reject) => {
				ac.abort();
				if (init.signal.aborted) reject(new DOMException("aborted", "AbortError"));
			}),
	);
	assert.equal(await run(fetch, { signal: ac.signal }), EXIT.FAILED);
});

test("an envelope version this copy does not know is refused and counted as a bad envelope", async () => {
	const { run, config, out } = setup();
	const fetch = fakeFetch(() => json(200, message("x")));
	assert.equal(await run(fetch, { input: envelope({ v: 99 }) }), EXIT.REFUSED);
	assert.equal(await run(fetch, { input: "not json" }), EXIT.REFUSED);
	assert.equal(fetch.calls.length, 0);
	assert.deepEqual(
		readEventsSync(config).map((e) => e.outcome),
		["bad-envelope", "bad-envelope"],
	);
	assert.match(out.markers[0], /envelope version 99/);
});

test("a malformed envelope is refused without an event", async () => {
	for (const bad of [{ path: "/v1/complete" }, { body: [] }, { headers: "x" }, { timeout_ms: 0 }, { deadline: "soon" }]) {
		const { run, config } = setup();
		assert.equal(await run(fakeFetch(() => json(200, {})), { envelope: bad }), EXIT.REFUSED);
		assert.deepEqual(readEventsSync(config), []);
	}
	assert.equal(readEnvelope("[]").refuse, "the envelope is not an object");
	assert.equal(readEnvelope(JSON.stringify({ v: 1, path: "/v1/messages", body: {}, timeout_ms: 5, deadline: 9 })).envelope.caller, "unknown");
});

test("with no credit key the call is refused with no event", async () => {
	const { run, config } = setup({ names: [], values: {} });
	assert.equal(await run(fakeFetch(() => json(200, {}))), EXIT.REFUSED);
	assert.deepEqual(readEventsSync(config), []);
});

test("a key value never reaches a marker or an event", async () => {
	const { run, out, config } = setup();
	const fetch = fakeFetch(() => {
		throw Object.assign(new Error("reset while sending value-a"), { name: "Error", cause: { code: "ECONNRESET" } });
	});
	await run(fetch);
	const all = out.markers.join("") + JSON.stringify(readEventsSync(config));
	assert.equal(all.includes("value-a"), false);
});

test("the synchronous writer gets through a full non-blocking pipe", () => {
	let tries = 0;
	const written = [];
	const writeSync = (_fd, buf) => {
		tries++;
		if (tries === 1) throw Object.assign(new Error("full"), { code: "EAGAIN" });
		const n = Math.min(3, buf.length);
		written.push(buf.subarray(0, n).toString());
		return n;
	};
	assert.equal(writeSyncAll(2, "sending\n", { writeSync }), true);
	assert.equal(written.join(""), "sending\n");
	assert.equal(
		writeSyncAll(2, "x", {
			writeSync: () => {
				throw Object.assign(new Error("closed"), { code: "EPIPE" });
			},
		}),
		false,
	);
});

test("an api envelope is listed in credit-running.json while it is sent, on its first key, and gone when it ends", async () => {
	const { config, run } = setup();
	const file = path.join(config.stateDir, "credit-running.json");
	const seen = [];
	const fetch = fakeFetch(() => {
		seen.push(JSON.parse(fs.readFileSync(file, "utf8")).jobs);
		return json(200, message("hello"));
	});
	assert.equal(await run(fetch), EXIT.OK);
	assert.equal(seen[0].length, 1);
	assert.deepEqual({ lane: seen[0][0].lane, key: seen[0][0].key, host: seen[0][0].host, deadline_at: seen[0][0].deadline_at }, { lane: "api", key: KEY_A, host: "production", deadline_at: new Date(NOW + 25_000 + 120_000).toISOString() });
	assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).jobs, []);
});
