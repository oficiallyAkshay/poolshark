/**
 * src/engine/probe.mjs: ask each key live with one max_tokens 1 call. Nothing is remembered: every call asks.
 * Used by `keys` and `status`.
 */
import { classifyReply, keyHeaders, regainAt, send } from "./messages.mjs";
import { API_ORIGIN } from "./settings.mjs";

export const PROBE_TIMEOUT_MS = 30_000;

/** One key's answer: answers | credit-too-low | usage-limit (with until) | rejected (with status) | error (with detail). */
export async function probeKey({ key, model, fetch, now = Date.now, origin = API_ORIGIN, sleep }) {
	const signal = AbortSignal.timeout(PROBE_TIMEOUT_MS);
	let res;
	try {
		res = await send({
			fetch,
			url: `${origin}/v1/messages`,
			init: { method: "POST", headers: keyHeaders(key), body: JSON.stringify({ model, max_tokens: 1, messages: [{ role: "user", content: "ok" }] }) },
			signal,
			...(sleep ? { sleep } : {}),
		});
	} catch (e) {
		return { answer: "error", detail: signal.aborted ? "timeout" : (e?.cause?.cause?.code ?? e?.cause?.code ?? e?.name ?? "network") };
	}
	const text = await res.text().catch(() => "");
	const c = classifyReply(res.status, text);
	if (c.kind === "ok") return { answer: "answers" };
	if (c.kind === "spent" && !c.limit) return { answer: "credit-too-low" };
	if (c.kind === "spent") return { answer: "usage-limit", until: regainAt(text, now()) };
	if (c.kind === "rejected") return { answer: "rejected", status: res.status };
	return { answer: "error", detail: String(res.status) };
}

/** Every credit key and the browser key, asked in parallel: `{ source, keys: [{id, ...answer}], browser }`. */
export async function probeAll({ config, keyWalk, fetch, now, origin }) {
	const { source, keys } = await keyWalk.creditKeys();
	const browserValue = source === "disabled" ? null : await keyWalk.named(config.browserKey);
	const ask = async (id, key) => ({ id, ...(await probeKey({ key, model: config.probeModel, fetch, now, origin })) });
	const [credit, browser] = await Promise.all([Promise.all(keys.map((k) => ask(k.id, k.value))), browserValue ? ask(config.browserKey, browserValue) : null]);
	return { source, keys: credit, browser };
}

/** `{until}` when the browser key and every credit key are spent or rejected; null otherwise (and with no browser key). */
export function allSpent({ keys, browser }) {
	if (!browser) return null;
	const rows = [browser, ...keys];
	if (!rows.every((r) => ["credit-too-low", "usage-limit", "rejected"].includes(r.answer))) return null;
	const dated = rows.every((r) => r.answer === "usage-limit" && r.until);
	return { until: dated ? rows.map((r) => r.until).reduce((a, b) => (Date.parse(b) < Date.parse(a) ? b : a)) : null };
}
