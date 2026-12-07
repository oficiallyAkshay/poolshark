import assert from "node:assert/strict";
import { test } from "node:test";
import { apiErrorMessage, classifyReply, keyHeaders, messageText, preSocketError, readStream, regainAt, SendError, send } from "../../src/engine/messages.mjs";
import { apiError, fakeFetch, json, preSocket, sseBody } from "./fixtures/helpers.mjs";

const errBody = (type, message) => JSON.stringify({ type: "error", error: { type, message } });
const noSleep = async () => {};

test("answers are sorted into ok, spent, rejected, missing, transient and error", () => {
	assert.equal(classifyReply(200).kind, "ok");
	assert.deepEqual(classifyReply(402), { kind: "spent", limit: false });
	assert.deepEqual(classifyReply(400, errBody("invalid_request_error", "Your credit balance is too low")), { kind: "spent", limit: false });
	assert.deepEqual(classifyReply(429, errBody("rate_limit_error", "You have reached your specified API usage limits")), { kind: "spent", limit: true });
	assert.equal(classifyReply(401).kind, "rejected");
	assert.equal(classifyReply(403).kind, "rejected");
	assert.equal(classifyReply(404).kind, "missing");
	assert.equal(classifyReply(400, errBody("invalid_request_error", "model: x does not exist")).kind, "missing");
	assert.equal(classifyReply(400, errBody("invalid_request_error", "Unexpected value for the anthropic-beta header")).kind, "missing");
	assert.equal(classifyReply(400, errBody("invalid_request_error", "max_tokens is too large")).kind, "error");
	assert.equal(classifyReply(529, errBody("overloaded_error", "Overloaded")).kind, "transient");
	assert.equal(classifyReply(429, errBody("rate_limit_error", "slow down")).kind, "transient");
	assert.equal(classifyReply(502, "<html>bad gateway</html>").kind, "error", "a 5xx with no API error body is not retried");
	assert.equal(apiErrorMessage("{}"), "");
});

test("a regain date in a usage-limit answer is read when it is within 400 days", () => {
	const now = Date.parse("2026-11-16T00:00:00Z");
	assert.equal(regainAt("regain access on 2026-12-01 at 00:00 UTC", now), "2026-12-01T00:00:00.000Z");
	assert.equal(regainAt("regain access on 2026-12-01T10:30", now), "2026-12-01T10:30:00.000Z");
	assert.equal(regainAt("regain access on 2020-01-01", now), null);
	assert.equal(regainAt("no date", now), null);
});

test("pre-socket errors are told from errors after the send", () => {
	assert.equal(preSocketError(preSocket("ENOTFOUND")), true);
	assert.equal(preSocketError(preSocket("ERR_TLS_CERT_ALTNAME_INVALID")), true);
	assert.equal(preSocketError({ code: "ECONNREFUSED" }), true);
	assert.equal(preSocketError(preSocket("ECONNRESET")), false);
	assert.equal(preSocketError(new Error("x")), false);
});

test("key headers keep only the caller's anthropic headers", () => {
	const h = keyHeaders("k", { "Anthropic-Beta": "b1", authorization: "Bearer x", "anthropic-version": "2099-01-01", other: "y", "anthropic-n": 3 });
	assert.deepEqual(h, { "anthropic-beta": "b1", "anthropic-version": "2099-01-01", "x-api-key": "k", "content-type": "application/json" });
	assert.equal(keyHeaders("k")["anthropic-version"], "2023-06-01");
});

test("a failure before the socket opened is retried, and reports nothing sent when it stays", async () => {
	const marks = [];
	const fetch = fakeFetch(() => {
		throw preSocket("ECONNREFUSED");
	});
	await assert.rejects(
		send({ fetch, url: "u", init: {}, sleep: noSleep, onSend: () => marks.push("send"), onRefused: () => marks.push("refused") }),
		(e) => e instanceof SendError && e.sent === false,
	);
	assert.equal(fetch.calls.length, 3);
	assert.deepEqual(marks, ["send", "refused", "send", "refused", "send", "refused"]);
});

test("a reset after the send is not retried", async () => {
	const fetch = fakeFetch(() => {
		throw preSocket("ECONNRESET");
	});
	await assert.rejects(send({ fetch, url: "u", init: {}, sleep: noSleep }), (e) => e instanceof SendError && e.sent === true);
	assert.equal(fetch.calls.length, 1);
});

test("a transient answer is retried; a 5xx with no API body and an exhausted retry are returned", async () => {
	const fetch = fakeFetch((_u, _i, n) => (n === 0 ? apiError(529, "overloaded_error", "busy") : json(200, { ok: 1 })));
	assert.equal((await send({ fetch, url: "u", init: {}, sleep: noSleep })).status, 200);
	const plain = fakeFetch(() => new Response("bad gateway", { status: 502 }));
	assert.equal((await send({ fetch: plain, url: "u", init: {}, sleep: noSleep })).status, 502);
	assert.equal(plain.calls.length, 1);
	const always = fakeFetch(() => apiError(500, "api_error", "x"));
	assert.equal((await send({ fetch: always, url: "u", init: {}, sleep: noSleep })).status, 500);
	assert.equal(always.calls.length, 3);
});

test("no retry starts once mayRetry says no, and an aborted signal sends nothing", async () => {
	const fetch = fakeFetch(() => apiError(529, "overloaded_error", "busy"));
	assert.equal((await send({ fetch, url: "u", init: {}, sleep: noSleep, mayRetry: () => false })).status, 529);
	assert.equal(fetch.calls.length, 1);
	const refused = fakeFetch(() => {
		throw preSocket();
	});
	await assert.rejects(send({ fetch: refused, url: "u", init: {}, mayRetry: () => false }), { sent: false });
	assert.equal(refused.calls.length, 1);
	await assert.rejects(send({ fetch, url: "u", init: {}, signal: AbortSignal.abort() }), { sent: false });
	// The default sleep waits out the real delays.
	const once = fakeFetch((_u, _i, n) => (n === 0 ? apiError(529, "overloaded_error", "busy") : json(200, {})));
	assert.equal((await send({ fetch: once, url: "u", init: {}, delays: [1] })).status, 200);
});

const streamEvents = [
	{ type: "message_start", message: { id: "m1", model: "model-main", usage: { input_tokens: 5 } } },
	{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
	{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hel" } },
	{ type: "ping" },
	{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "lo" } },
	{ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "!" } },
	{ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{" } },
	{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 7 } },
	{ type: "message_stop" },
];

test("a streamed reply is assembled into one message", async () => {
	const msg = await readStream(sseBody(streamEvents), { idleMs: 1000 });
	assert.equal(messageText(msg), "Hello!");
	assert.equal(msg.stop_reason, "end_turn");
	assert.deepEqual(msg.usage, { input_tokens: 5, output_tokens: 7 });
	assert.equal(msg.model, "model-main");
	assert.equal(messageText(null), "");
});

test("an idle stream throws an IdleError; an error event throws a StreamError", async () => {
	await assert.rejects(readStream(sseBody(streamEvents, { hangAfter: 2 }), { idleMs: 20 }), { name: "IdleError" });
	await assert.rejects(readStream(sseBody([{ type: "error", error: { type: "overloaded_error", message: "busy" } }]), { idleMs: 1000 }), { name: "StreamError", message: /overloaded_error busy/ });
	await assert.rejects(readStream(sseBody([{ type: "error" }]), { idleMs: 1000 }), { name: "StreamError" });
});

test("frames with no data or bad JSON are skipped", async () => {
	const enc = new TextEncoder();
	const body = new ReadableStream({
		start(c) {
			c.enqueue(enc.encode(": comment\n\n"));
			c.enqueue(enc.encode("data: {bad\n\n"));
			c.enqueue(enc.encode(`data: ${JSON.stringify({ type: "message_start", message: {} })}\n\n`));
			c.enqueue(enc.encode(`data: ${JSON.stringify({ type: "message_delta", delta: {} })}\n\n`));
			c.close();
		},
	});
	const msg = await readStream(body, { idleMs: 100 });
	assert.deepEqual(msg.content, []);
	assert.equal(msg.model, null);
	assert.equal(msg.stop_reason, null);
});
