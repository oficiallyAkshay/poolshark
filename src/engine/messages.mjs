/**
 * src/engine/messages.mjs: talking to the Messages API, with the rules on what is billed and what is retried.
 *
 * - classifyReply sorts an HTTP answer: ok, spent (credit too low, usage limit), rejected (401, 403), missing (404, or a
 *   400 naming a missing model, beta or permission), transient (429 or 5xx with an API error body), or error.
 * - send() retries only a failure before the socket opened (DNS, refused connection, TLS handshake) and a transient
 *   answer; a reset or timeout after the request was sent is never retried, because it may be billed.
 * - readStream() assembles a streamed reply with an idle limit per chunk.
 */
import { setTimeout as delay } from "node:timers/promises";
import { API_VERSION } from "./settings.mjs";

const CREDIT_LOW_RE = /credit balance (?:is )?too low/i;
const USAGE_LIMIT_RE = /reached your specified API usage limits/i;
const REGAIN_RE = /regain access on (\d{4}-\d{2}-\d{2})(?:(?:[T ]| at )(\d{2}:\d{2}(?::\d{2})?))?/i;
const MISSING_400_RE = /\bmodel\b[^.]*\b(?:not found|does not exist|not available|unknown|invalid)\b|anthropic-beta|\bbeta\b|\bpermission\b/i;
const MAX_UNTIL_MS = 400 * 24 * 60 * 60 * 1000;
export const RETRY_DELAYS_MS = Object.freeze([500, 1500]);

// Error codes that mean the request never left this machine: nothing was sent, nothing billed.
const PRE_SOCKET_CODES = new Set(["ENOTFOUND", "EAI_AGAIN", "EAI_NONAME", "ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "EADDRNOTAVAIL"]);
const TLS_CODE_RE = /^(?:ERR_TLS_|ERR_SSL_|CERT_|UNABLE_TO_|DEPTH_ZERO_|SELF_SIGNED_|ERR_OSSL_)/;

/** The error body's message, or "" when the body is not an API error. */
export function apiErrorMessage(text) {
	try {
		const j = JSON.parse(text);
		return j?.type === "error" && typeof j?.error?.type === "string" ? `${j.error.type} ${j.error.message ?? ""}`.trim() : "";
	} catch {
		return "";
	}
}

export const isApiErrorBody = (text) => apiErrorMessage(text) !== "";

/** When a usage-limit answer says access returns, as an ISO time; null when it names no date in the next 400 days. */
export function regainAt(text, nowMs) {
	const m = REGAIN_RE.exec(String(text ?? ""));
	if (!m) return null;
	const t = Date.parse(`${m[1]}T${m[2] ?? "00:00"}Z`);
	return Number.isFinite(t) && t > nowMs && t - nowMs <= MAX_UNTIL_MS ? new Date(t).toISOString() : null;
}

/** Sort one HTTP answer. `kind`: ok | spent | rejected | missing | transient | error; `limit` true for a usage limit. */
export function classifyReply(status, text = "") {
	if (status >= 200 && status < 300) return { kind: "ok" };
	const body = String(text);
	if (status === 402 || (status === 400 && CREDIT_LOW_RE.test(body))) return { kind: "spent", limit: false };
	if ((status === 400 || status === 429) && USAGE_LIMIT_RE.test(body)) return { kind: "spent", limit: true };
	if (status === 401 || status === 403) return { kind: "rejected" };
	if (status === 404) return { kind: "missing" };
	if (status === 400 && MISSING_400_RE.test(apiErrorMessage(body))) return { kind: "missing" };
	if ((status === 429 || status >= 500) && isApiErrorBody(body)) return { kind: "transient" };
	return { kind: "error" };
}

/** True when a fetch error happened before the request socket opened (nothing sent, nothing billed). */
export function preSocketError(e) {
	const code = e?.cause?.code ?? e?.code ?? "";
	return PRE_SOCKET_CODES.has(code) || TLS_CODE_RE.test(code);
}

/** Request headers for one key: the caller's anthropic-* headers, the key, the version and the content type. */
/**
 * A handed key's value went stale: after the first 401 refusal, the vault's current value when it differs from `value`;
 * null otherwise, and the caller goes on to the next key.
 */
export async function vaultRetryValue(keyWalk, { key, value, status, kind, second }) {
	if (kind !== "rejected" || status !== 401 || !key.handed || second) return null;
	const fresh = await keyWalk.vaultValue(key.id);
	return fresh && fresh !== value ? fresh : null;
}

export function keyHeaders(key, extra = {}) {
	const headers = {};
	for (const [k, v] of Object.entries(extra)) if (/^anthropic-/i.test(k) && typeof v === "string") headers[k.toLowerCase()] = v;
	headers["x-api-key"] = key;
	if (!headers["anthropic-version"]) headers["anthropic-version"] = API_VERSION;
	headers["content-type"] = "application/json";
	return headers;
}

export class SendError extends Error {
	/** `sent` false: the request never left (refused, not billed); true: it may have reached the API (outcome unknown). */
	constructor(message, { sent, cause }) {
		super(message, { cause });
		this.name = "SendError";
		this.sent = sent;
	}
}

/**
 * One request with the retry rules. `onSend()` runs synchronously just before each socket opens (the "sending" marker);
 * `onRefused()` after a failure that sent nothing. `mayRetry()` is asked before every new attempt (the deadline rule).
 * Returns the Response; throws SendError.
 */
export async function send({ fetch, url, init, signal, sleep = delay, delays = RETRY_DELAYS_MS, onSend = () => {}, onRefused = () => {}, mayRetry = () => true }) {
	for (let attempt = 0; ; attempt++) {
		if (signal?.aborted) throw new SendError("aborted before the send", { sent: false });
		onSend();
		let res;
		try {
			res = await fetch(url, { ...init, signal });
		} catch (e) {
			if (preSocketError(e)) {
				onRefused();
				if (attempt < delays.length && mayRetry()) {
					await sleep(delays[attempt]);
					continue;
				}
				throw new SendError(`no connection (${e?.cause?.code ?? e?.code})`, { sent: false, cause: e });
			}
			throw new SendError(`${e?.name ?? "error"} after the send`, { sent: true, cause: e });
		}
		if ((res.status === 429 || res.status >= 500) && attempt < delays.length && mayRetry()) {
			const text = await res
				.clone()
				.text()
				.catch(() => "");
			if (classifyReply(res.status, text).kind === "transient") {
				await res.body?.cancel().catch(() => {});
				await sleep(delays[attempt]);
				continue;
			}
		}
		return res;
	}
}

/** The text of a message's text blocks, joined. */
export function messageText(message) {
	return (Array.isArray(message?.content) ? message.content : [])
		.filter((b) => b?.type === "text" && typeof b.text === "string")
		.map((b) => b.text)
		.join("");
}

/**
 * Read a server-sent-events body into one message. Each chunk must arrive within `idleMs` of the last; an idle stream
 * throws an IdleError. An in-stream error event throws a StreamError. Returns the assembled message.
 */
export async function readStream(body, { idleMs, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
	const reader = body.getReader();
	const decoder = new TextDecoder();
	const msg = { type: "message", content: [], stop_reason: null, usage: {}, model: null };
	let buffer = "";
	const handle = (event) => {
		if (event.type === "message_start") {
			msg.model = event.message?.model ?? null;
			msg.id = event.message?.id;
			msg.usage = { ...(event.message?.usage ?? {}) };
		} else if (event.type === "content_block_start") {
			msg.content[event.index] = { ...(event.content_block ?? {}) };
		} else if (event.type === "content_block_delta") {
			const block = msg.content[event.index] ?? (msg.content[event.index] = { type: "text", text: "" });
			if (event.delta?.type === "text_delta") block.text = (block.text ?? "") + event.delta.text;
			else if (event.delta?.type === "input_json_delta") block.partial = (block.partial ?? "") + event.delta.partial_json;
		} else if (event.type === "message_delta") {
			if (event.delta?.stop_reason !== undefined) msg.stop_reason = event.delta.stop_reason;
			Object.assign(msg.usage, event.usage ?? {});
		} else if (event.type === "error") {
			const err = new Error(`stream error ${event.error?.type ?? ""} ${event.error?.message ?? ""}`.trim());
			err.name = "StreamError";
			throw err;
		}
	};
	for (;;) {
		let timer;
		const idle = new Promise((_, reject) => {
			timer = setTimer(() => reject(Object.assign(new Error(`no stream data for ${idleMs} ms`), { name: "IdleError" })), idleMs);
		});
		let chunk;
		try {
			chunk = await Promise.race([reader.read(), idle]);
		} catch (e) {
			reader.cancel().catch(() => {});
			throw e;
		} finally {
			clearTimer(timer);
		}
		if (chunk.done) break;
		buffer += decoder.decode(chunk.value, { stream: true });
		let cut = buffer.indexOf("\n\n");
		while (cut >= 0) {
			const frame = buffer.slice(0, cut);
			buffer = buffer.slice(cut + 2);
			const data = frame
				.split("\n")
				.filter((l) => l.startsWith("data:"))
				.map((l) => l.slice(5).trimStart())
				.join("\n");
			if (data) {
				let event = null;
				try {
					event = JSON.parse(data);
				} catch {}
				if (event) handle(event);
			}
			cut = buffer.indexOf("\n\n");
		}
	}
	msg.content = msg.content.filter(Boolean);
	for (const b of msg.content) {
		if (b.type !== "tool_use" || b.partial === undefined) continue;
		try {
			b.input = JSON.parse(b.partial);
		} catch {
			b.input = null;
		}
		delete b.partial;
	}
	return msg;
}
