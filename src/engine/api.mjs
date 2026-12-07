/**
 * src/engine/api.mjs: the `api` command, a thin entry with no SDK, router or account-switch code.
 *
 * It reads one versioned envelope on stdin:
 *   { v, caller, path, headers, body, timeout_ms, deadline, started_at?, caching, stream }
 * sends only POST /v1/messages or /v1/messages/count_tokens to the fixed origin, credit keys in name order, and writes
 * one JSON line `{ v, status, headers }` and then the reply body, unchanged, to stdout.
 *
 * Exit 0: done (any answer the caller should see, an in-stream error event included).
 * Exit 10: refused and not billed: every key spent or refused (401, 403), 404, a 400 that names a missing model, beta
 * or permission, a 429 or 5xx with an API error body after the retries, a failure before the socket opened, the
 * deadline reached before the send, SIGTERM before the send, or an envelope version this copy does not know.
 * Exit 1: outcome unknown (a reset or timeout after the send): it may be billed, so the caller must not pay again.
 *
 * The envelope is published to credit-running.json (running.mjs, lane "api") from its first key's turn to its end.
 *
 * Markers on stderr (stdout stays the reply alone): "<name> sending" is written synchronously just before each socket
 * opens; "<name> refused, not billed" after a known refusal. The last marker counts.
 */
import fs from "node:fs";
import { appendEvent } from "./events.mjs";
import { spreadKeys, scrubKeys } from "./keys.mjs";
import { createPublisher } from "./running.mjs";
import { classifyReply, keyHeaders, SendError, send } from "./messages.mjs";
import { API_ORIGIN, API_PATHS, ENVELOPE_VERSION, ENVELOPE_VERSIONS, EXIT } from "./settings.mjs";

const REPLY_HEADERS = /^(?:content-type|request-id|retry-after|anthropic-[a-z0-9-]+|x-should-retry)$/i;
const MAX_TIMEOUT_MS = 12 * 60 * 60 * 1000;

/** A synchronous write that also gets through a non-blocking pipe that is full (EAGAIN). */
export function writeSyncAll(fd, text, { writeSync = fs.writeSync } = {}) {
	let buf = Buffer.from(text);
	while (buf.length > 0) {
		try {
			const n = writeSync(fd, buf);
			buf = buf.subarray(n);
		} catch (e) {
			if (e?.code !== "EAGAIN") return false;
		}
	}
	return true;
}

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** Check an envelope. `{ envelope }`, or `{ refuse: reason, badVersion }` for a refusal. */
export function readEnvelope(text) {
	let e;
	try {
		e = JSON.parse(text);
	} catch {
		return { refuse: "the envelope is not JSON", badVersion: true };
	}
	if (!isObject(e)) return { refuse: "the envelope is not an object", badVersion: true };
	if (!ENVELOPE_VERSIONS.includes(e.v)) return { refuse: `envelope version ${JSON.stringify(e.v)} is not one of ${ENVELOPE_VERSIONS.join(", ")}`, badVersion: true };
	if (!API_PATHS.includes(e.path)) return { refuse: `path must be one of ${API_PATHS.join(", ")}` };
	if (!isObject(e.body)) return { refuse: "body must be an object" };
	if (e.headers !== undefined && !isObject(e.headers)) return { refuse: "headers must be an object" };
	if (!(Number.isInteger(e.timeout_ms) && e.timeout_ms > 0 && e.timeout_ms <= MAX_TIMEOUT_MS)) return { refuse: "timeout_ms must be a whole number of milliseconds" };
	if (!(Number.isFinite(e.deadline) && e.deadline > 0)) return { refuse: "deadline must be an epoch time in milliseconds" };
	return { envelope: { caller: typeof e.caller === "string" ? e.caller : "unknown", headers: e.headers ?? {}, ...e } };
}

/**
 * Run one envelope. Returns the exit code. Every edge is injected:
 * @param {object} o
 * @param {object} o.config      loadConfig's result
 * @param {object} o.keyWalk     createKeyWalk's result
 * @param {string} o.input       the envelope text
 * @param {Function} o.fetch
 * @param {(chunk: Uint8Array|string) => Promise<void>} o.write   stdout
 * @param {(text: string) => void} o.marker                       synchronous stderr
 * @param {AbortSignal} [o.signal]   fired on SIGTERM
 * @param {string} [o.origin]        the self-test's fake origin; never set from argv or the environment
 */
export async function runApi({ config, keyWalk, input, fetch, write, marker, signal, now = Date.now, sleep, origin = API_ORIGIN, events = appendEvent, lockOpts, running = createPublisher({ config, keyWalk, fetch, now, lockOpts }) }) {
	const name = config.name;
	const refused = (why) => {
		marker(`[${name}] refused, not billed: ${why}\n`);
		return EXIT.REFUSED;
	};
	const read = readEnvelope(input);
	if (read.refuse) {
		if (read.badVersion) await events(config.eventsDir, { caller: "unknown", lane: "credit", outcome: "bad-envelope", detail: read.refuse }, now());
		return refused(read.refuse);
	}
	const env = read.envelope;
	const event = (fields) => events(config.eventsDir, { caller: env.caller, lane: "credit", ...fields }, now());
	const startedAt = Number.isFinite(env.started_at) ? env.started_at : now();
	const half = startedAt + env.timeout_ms / 2;
	// A new attempt (a retry or the next key) starts only before half the caller's budget and before its deadline.
	const mayStart = () => now() < half && now() < env.deadline && !signal?.aborted;
	if (now() >= env.deadline) {
		await event({ outcome: "refused", detail: "deadline reached before the send" });
		return refused("the deadline was reached before the send");
	}
	const listed = await keyWalk.creditKeys();
	const keys = spreadKeys(listed.keys, 0, config.keyExpiry); // soonest expiry first; no turn here
	if (keys.length === 0) return refused("no credit key");
	const body = env.caching === true && env.path === "/v1/messages" && env.body.cache_control === undefined ? { ...env.body, cache_control: { type: "ephemeral" } } : env.body;
	const deadline = AbortSignal.timeout(Math.max(1, env.deadline - now()));
	const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
	const values = keys.map((k) => k.value);
	let spent = 0;
	let rejected = 0;
	const runId = await running.start({ lane: "api", key: keys[0].id, deadlineMs: Math.max(1, env.deadline - now()) });
	try {
		for (const k of keys) {
			let value = k.value;
			for (let second = false; ; second = true) {
				if (!mayStart()) {
					await event({ outcome: spent || rejected ? (spent ? "spent" : "rejected") : "refused", detail: "no time left for another attempt" });
					return refused("no time left for another attempt");
				}
				let res;
				try {
					res = await send({
						fetch,
						url: `${origin}${env.path}`,
						init: { method: "POST", headers: keyHeaders(value, env.headers), body: JSON.stringify(body) },
						signal: combined,
						...(sleep ? { sleep } : {}),
						onSend: () => marker(`[${name}] sending\n`),
						onRefused: () => marker(`[${name}] refused, not billed: no connection\n`),
						mayRetry: mayStart,
					});
				} catch (e) {
					if (e instanceof SendError && !e.sent) {
						await event({ outcome: "refused", key: k.id, detail: scrubKeys(e.message, values) });
						return refused(scrubKeys(e.message, values));
					}
					await event({ outcome: "unknown", key: k.id, detail: scrubKeys(e?.message ?? "error", values) });
					marker(`[${name}] outcome unknown: ${scrubKeys(e?.message ?? "error", values)}; it may be billed\n`);
					return EXIT.FAILED;
				}
				const ok = res.status >= 200 && res.status < 300;
				const text = ok ? null : await res.text().catch(() => "");
				const c = ok ? { kind: "ok" } : classifyReply(res.status, text);
				if (c.kind === "rejected" && res.status === 401 && k.handed && !second) {
					// A stale handed value: ask the vault once for the current one before the next key.
					const fresh = await keyWalk.vaultValue(k.id);
					if (fresh && fresh !== value) {
						value = fresh;
						values.push(fresh);
						continue;
					}
				}
				if (c.kind === "spent" || c.kind === "rejected") {
					if (c.kind === "spent") spent++;
					else {
						rejected++;
						await event({ outcome: "rejected", key: k.id, status: res.status });
					}
					break;
				}
				if (c.kind === "missing" || c.kind === "transient") {
					await event({ outcome: c.kind === "missing" ? "refused" : "transient", key: k.id, status: res.status });
					return refused(`the API answered ${res.status}`);
				}
				return passThrough({ res, text, write, event, k, marker, name, values });
			}
		}
	} finally {
		await running.end(runId);
	}
	await event({ outcome: spent ? "spent" : "rejected", detail: `${spent} spent, ${rejected} refused` });
	return refused(spent ? "every credit key is spent or refused" : "every credit key was refused");
}

/** Write the header line and the body. An answer cut after its headers is an unknown outcome (exit 1). */
async function passThrough({ res, text, write, event, k, marker, name, values }) {
	const headers = {};
	res.headers.forEach((v, h) => {
		if (REPLY_HEADERS.test(h)) headers[h.toLowerCase()] = v;
	});
	await write(`${JSON.stringify({ v: ENVELOPE_VERSION, status: res.status, headers })}\n`);
	try {
		if (text !== null) await write(text);
		else if (res.body) for await (const chunk of res.body) await write(chunk);
	} catch (e) {
		await event({ outcome: "unknown", key: k.id, status: res.status, detail: "the reply broke after its headers" });
		marker(`[${name}] outcome unknown: ${scrubKeys(e?.message ?? "the reply broke", values)}; it may be billed\n`);
		return EXIT.FAILED;
	}
	await event({ outcome: res.status < 300 ? "ok" : "error", key: k.id, status: res.status });
	return EXIT.OK;
}
