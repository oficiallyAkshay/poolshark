/**
 * src/runners/credit.mjs: a text job on the API credit, streamed.
 *
 * The reply streams with an idle limit per chunk, and the overall deadline grows with --max-tokens, so a long reply
 * finishes instead of timing out. Keys are tried in name order; a spent or refused key moves to the next key. Once
 * the request was sent, nothing moves it to another key: a reset, an idle stream or the deadline after the send is
 * `unknown` (may be billed), and the router lets it go on only to the pool.
 *
 * Verdicts: ok { text, usage, stopReason, key } | unavailable { detail } (not billed: next lane) |
 * error { detail } (the API refused the request itself, not billed) | unknown { detail } (may be billed).
 */
import { redactSecrets } from "../engine/redact.mjs";
import { noteRefusal } from "../engine/marks.mjs";
import { classifyReply, keyHeaders, messageText, readStream, SendError, send, vaultRetryValue } from "../engine/messages.mjs";
import { API_ORIGIN } from "../engine/settings.mjs";

/** The overall deadline for one credit job: a base plus a share per output token. */
export const creditDeadlineMs = (config, maxTokens) => config.creditBaseMs + maxTokens * config.creditMsPerToken;

/** The Messages API body: automatic caching on, the system text marked too. */
export function messageParams({ model, maxTokens, system, prompt, ttl, stream = false, answerSchema }) {
	const cache = ttl ? { type: "ephemeral", ttl } : { type: "ephemeral" };
	const params = { model, max_tokens: maxTokens, cache_control: cache, messages: [{ role: "user", content: prompt }] };
	if (system) params.system = [{ type: "text", text: system, cache_control: cache }];
	// A forced tool call: the reply is a tool input the API shapes to the allowed answers, not free text.
	if (answerSchema) {
		params.tools = [{ name: ANSWER_TOOL, description: "Give the answer.", input_schema: answerSchema }];
		params.tool_choice = { type: "tool", name: ANSWER_TOOL };
	}
	if (stream) params.stream = true;
	return params;
}

const ANSWER_TOOL = "answer";

/** A finished message as a verdict. A reply cut at max_tokens with no text failed after billing: settled. */
export function messageVerdict(message, key) {
	const call = (message?.content ?? []).find((b) => b?.type === "tool_use" && b.name === ANSWER_TOOL);
	const text = call ? JSON.stringify(call.input ?? null) : messageText(message);
	const stopReason = message?.stop_reason ?? null;
	const usage = message?.usage ?? {};
	if (stopReason === "max_tokens" && !text.trim()) return { outcome: "unknown", settled: true, detail: "the reply was cut off at max_tokens before any text; raise --max-tokens", usage, stopReason, key };
	return { outcome: "ok", text, usage, stopReason, key };
}

/**
 * @param {object} o
 * @param {object} o.config
 * @param {Array<{id, value, handed}>} o.keys
 * @param {object} o.keyWalk     for the 401 retry with the vault's value
 * @param {object} o.job         { model, system, prompt, maxTokens }
 * @param {(text) => void} o.marker   synchronous stderr
 * @param {(fields) => Promise} o.event
 */
export async function runCredit({ config, keys, keyWalk, job, fetch, marker, event, signal, sleep, origin = API_ORIGIN, deadlineSignal = (ms) => AbortSignal.timeout(ms) }) {
	const body = JSON.stringify(messageParams({ ...job, stream: true }));
	const deadline = deadlineSignal(job.deadlineMs ?? creditDeadlineMs(config, job.maxTokens));
	const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
	const values = keys.map((k) => k.value);
	let why = "no usable key";
	for (const k of keys) {
		let value = k.value;
		for (let second = false; ; second = true) {
			let res;
			try {
				res = await send({
					fetch,
					url: `${origin}/v1/messages`,
					init: { method: "POST", headers: keyHeaders(value), body },
					signal: combined,
					...(sleep ? { sleep } : {}),
					onSend: () => marker(`[${config.name}] sending\n`),
					onRefused: () => marker(`[${config.name}] refused, not billed: no connection\n`),
				});
			} catch (e) {
				const detail = redactSecrets(e?.message ?? "error", { values });
				if (e instanceof SendError && !e.sent) {
					await event({ lane: "credit", outcome: "refused", key: k.id, detail });
					return { outcome: "unavailable", detail: `credit: ${detail}` };
				}
				await event({ lane: "credit", outcome: "unknown", key: k.id, detail });
				return { outcome: "unknown", detail: `credit: ${detail} after the send; it may be billed`, key: k.id };
			}
			if (res.status >= 200 && res.status < 300) {
				let message;
				try {
					message = await readStream(res.body, { idleMs: config.creditIdleMs });
				} catch (e) {
					const detail = redactSecrets(`${e?.name ?? "error"}: ${e?.message ?? ""}`, { values });
					await event({ lane: "credit", outcome: "unknown", key: k.id, status: res.status, detail });
					return { outcome: "unknown", detail: `credit: ${detail}; it may be billed`, key: k.id };
				}
				noteRefusal(config.stateDir, k.id, null);
				const verdict = messageVerdict(message, k.id);
				await event({ lane: "credit", outcome: verdict.outcome === "ok" ? "ok" : "settled", key: k.id, status: res.status, tokens: verdict.usage });
				return verdict;
			}
			const text = await res.text().catch(() => "");
			const c = classifyReply(res.status, text);
			const fresh = await vaultRetryValue(keyWalk, { key: k, value, status: res.status, kind: c.kind, second });
			if (fresh) {
				value = fresh;
				values.push(fresh);
				continue;
			}
			if (c.kind === "spent" || c.kind === "rejected") {
				noteRefusal(config.stateDir, k.id, redactSecrets(text.replace(/\s+/g, " ").slice(0, 300), { values }));
				await event({ lane: "credit", outcome: c.kind, key: k.id, status: res.status });
				why = c.kind === "spent" ? "every key is spent" : "a key was refused";
				break;
			}
			marker(`[${config.name}] refused, not billed: the API answered ${res.status}\n`);
			const detail = redactSecrets(`api ${res.status} ${text}`.replace(/\s+/g, " ").slice(0, 300), { values });
			await event({ lane: "credit", outcome: c.kind === "transient" ? "transient" : c.kind === "missing" ? "refused" : "error", key: k.id, status: res.status });
			return { outcome: c.kind === "error" ? "error" : "unavailable", detail: `credit: ${detail}` };
		}
	}
	marker(`[${config.name}] refused, not billed: ${why}\n`);
	return { outcome: "unavailable", detail: `credit: ${why}` };
}
