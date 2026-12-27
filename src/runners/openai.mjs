/**
 * src/runners/openai.mjs: a text job on an OpenAI API key. Only a job that asked for OpenAI gets here.
 *
 * One request: `POST <origin>/v1/responses` with `{ model, input, instructions?, max_output_tokens, store: false }` and the
 * key as a bearer token. The key is sent to the OpenAI origin and nowhere else. Keys take turns (the router orders them);
 * a key that OpenAI refuses before any work (401, 403, 429) is skipped and the next key gets the job. Once a request may
 * have been billed, nothing sends it again: a failure after the send, or an answer cut off while it is read, is `unknown`.
 * OpenAI reports token counts and no cost. The cost is those counts times the prices the config names (`price`, USD per
 * million tokens); with no price it stays null and the run line says "not reported".
 *
 * Verdicts: ok { text, usage, stopReason, costUsd, key } | unavailable { detail } (not billed) |
 * error { detail } (OpenAI refused the request itself, not billed) | unknown { detail } (may be billed).
 */
import { redactSecrets } from "../engine/redact.mjs";
import { SendError, send } from "../engine/messages.mjs";
import { isTextJob } from "../engine/planner.mjs";
import { creditDeadlineMs } from "./credit.mjs";

/** Why an OpenAI key cannot run this job as asked, or null. */
export function openaiRefusal(job, config) {
	if (job.batchable) return "--batchable is the Claude credit's batch lane";
	if (job.creditOnly) return "--credit-only is the Claude API credit";
	if (!isTextJob(job)) return "only a text job runs on an OpenAI key: --kind mechanical or --text-only, with no tools or folders";
	if (!job.model && !config.openai?.model) return "it names no model: pass --model, or set model in the openai-keys source";
	return null;
}

/** The request body for one job. */
function openaiParams({ model, system, prompt, maxTokens }) {
	return { model, input: prompt, ...(system ? { instructions: system } : {}), max_output_tokens: maxTokens, store: false };
}

/** The cost of one answer in USD from the reported token counts and the configured prices, or null when either is missing. */
export function openaiCost(usage, price) {
	if (!price || !Number.isFinite(usage?.input_tokens) || !Number.isFinite(usage?.output_tokens)) return null;
	const cached = Number.isFinite(usage.cache_read_input_tokens) ? Math.min(usage.cache_read_input_tokens, usage.input_tokens) : 0;
	const usd = ((usage.input_tokens - cached) * price.input + cached * (price.cachedInput ?? price.input) + usage.output_tokens * price.output) / 1_000_000;
	return Math.round(usd * 1e6) / 1e6;
}

/** Sort one refusal: rejected (401, 403), spent (429 with no quota left), limited (any other 429), down (5xx) or error. */
export function classifyOpenAI(status, text = "") {
	if (status === 401 || status === 403) return "rejected";
	if (status === 429) return /insufficient_quota|exceeded your current quota|billing/i.test(String(text)) ? "spent" : "limited";
	return status >= 500 ? "down" : "error";
}

/** A finished response as a verdict. An answer with no text that did not complete failed after billing: settled. */
export function openaiVerdict(data, key, price = null) {
	const parts = (Array.isArray(data?.output) ? data.output : []).flatMap((item) => (item?.type === "message" && Array.isArray(item.content) ? item.content : []));
	const text = parts
		.filter((p) => p?.type === "output_text" && typeof p.text === "string")
		.map((p) => p.text)
		.join("");
	const u = data?.usage ?? {};
	const usage = { input_tokens: u.input_tokens ?? null, output_tokens: u.output_tokens ?? null, cache_read_input_tokens: u.input_tokens_details?.cached_tokens ?? null };
	const cut = data?.status === "incomplete" ? String(data.incomplete_details?.reason ?? "incomplete") : null;
	const stopReason = parts.some((p) => p?.type === "refusal") && !text.trim() ? "refusal" : cut === "max_output_tokens" ? "max_tokens" : (cut ?? "end_turn");
	const costUsd = openaiCost(usage, price);
	if (data?.status !== "completed" && !text.trim() && stopReason !== "refusal") {
		const why = cut === "max_output_tokens" ? "the reply was cut off at max_tokens before any text; raise --max-tokens" : `OpenAI ended the response as ${data?.status ?? "unknown"}${data?.error?.message ? `: ${data.error.message}` : ""}`;
		return { outcome: "unknown", settled: true, detail: String(why).slice(0, 300), usage, stopReason, costUsd, key };
	}
	return { outcome: "ok", text, usage, stopReason, costUsd, run: typeof data?.model === "string" ? data.model : null, key };
}

/**
 * @param {object} o
 * @param {object} o.config
 * @param {Array<{id, value}>} o.keys   in the order this job tries them
 * @param {object} o.job                { model, system, prompt, maxTokens }
 * @param {(text) => void} o.marker     synchronous stderr
 */
export async function runOpenAI({ config, keys, job, fetch, marker, signal, sleep, deadlineSignal = (ms) => AbortSignal.timeout(ms) }) {
	const { origin, price } = config.openai;
	const body = JSON.stringify(openaiParams(job));
	const deadline = deadlineSignal(job.deadlineMs ?? creditDeadlineMs(config, job.maxTokens));
	const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
	const values = keys.map((k) => k.value);
	const said = [];
	for (const k of keys) {
		let res;
		try {
			res = await send({
				fetch,
				url: `${origin}/v1/responses`,
				init: { method: "POST", headers: { authorization: `Bearer ${k.value}`, "content-type": "application/json" }, body },
				signal: combined,
				...(sleep ? { sleep } : {}),
				onSend: () => marker(`[${config.name}] sending\n`),
				onRefused: () => marker(`[${config.name}] refused, not billed: no connection\n`),
			});
		} catch (e) {
			const detail = redactSecrets(e?.message ?? "error", { values });
			if (e instanceof SendError && !e.sent) return { outcome: "unavailable", detail: `openai: ${detail}` };
			return { outcome: "unknown", detail: `openai: ${detail} after the send; it may be billed`, key: k.id };
		}
		if (res.status >= 200 && res.status < 300) {
			let data;
			try {
				data = await res.json();
			} catch (e) {
				// The answer was cut off while it came in: OpenAI may have done the work, so no key gets the job again.
				return { outcome: "unknown", detail: `openai: the answer was cut off (${redactSecrets(e?.name ?? "error", { values })}); it may be billed`, key: k.id };
			}
			return openaiVerdict(data, k.id, price);
		}
		const text = await res.text().catch(() => "");
		const kind = classifyOpenAI(res.status, text);
		marker(`[${config.name}] refused, not billed: OpenAI answered ${res.status}\n`);
		if (kind === "rejected" || kind === "spent" || kind === "limited") {
			// A refused key did no work: the next key gets the job.
			said.push(`${k.id} ${kind === "rejected" ? "was refused" : kind === "spent" ? "has no quota left" : "is rate limited"} (${res.status})`);
			continue;
		}
		const detail = redactSecrets(`api ${res.status} ${text}`.replace(/\s+/g, " ").slice(0, 300), { values });
		return { outcome: kind === "down" ? "unavailable" : "error", detail: `openai: ${detail}`, key: k.id };
	}
	return { outcome: "unavailable", detail: `openai: ${said.length ? said.join(", ") : "no key has a value"}` };
}
