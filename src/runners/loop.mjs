/**
 * src/runners/loop.mjs: the review kind as this module's own small tool loop over the Messages API,
 * behind config's `reviewLoop` switch. The module carries out Read, Grep and Glob itself, under the same path check
 * as the SDK lane. A per-job token cap is checked after every turn; the cost is tokens times the configured price of
 * the loop's one model, and that is what the ledger is charged. Before the first answer a spent or refused key moves
 * to the next key; after it, any failure is an unknown outcome that moves only to the pool (the tools are read-only).
 */
import fs from "node:fs/promises";
import path from "node:path";
import { classifyReply, keyHeaders, messageText, SendError, send } from "../engine/messages.mjs";
import { API_ORIGIN } from "../engine/settings.mjs";

const MAX_READ_BYTES = 256 * 1024;
const MAX_MATCHES = 200;
const MAX_FILES = 5000;

export const LOOP_TOOLS = Object.freeze([
	{ name: "Read", description: "Read a text file. Lines from offset (1-based), at most limit lines.", input_schema: { type: "object", properties: { file_path: { type: "string" }, offset: { type: "integer" }, limit: { type: "integer" } }, required: ["file_path"] } },
	{ name: "Grep", description: "Search file contents with a regular expression under a folder, optionally only files matching a glob.", input_schema: { type: "object", properties: { pattern: { type: "string" }, path: { type: "string" }, glob: { type: "string" } }, required: ["pattern"] } },
	{ name: "Glob", description: "List files matching a glob pattern under a folder.", input_schema: { type: "object", properties: { pattern: { type: "string" }, path: { type: "string" } }, required: ["pattern"] } },
]);

async function* walk(dir, count = { n: 0 }) {
	let entries = [];
	try {
		entries = await fs.readdir(dir, { withFileTypes: true });
	} catch {
		return;
	}
	for (const e of entries) {
		if (count.n >= MAX_FILES) return;
		const p = path.join(dir, e.name);
		if (e.isDirectory()) {
			if (e.name !== ".git" && e.name !== "node_modules") yield* walk(p, count);
		} else if (e.isFile()) {
			count.n++;
			yield p;
		}
	}
}

/** Carry out one tool call. The caller has already passed the path check. Returns the text for the tool result. */
export async function runTool(name, input, { cwd }) {
	const base = path.resolve(cwd, String(input.path ?? input.file_path ?? "."));
	if (name === "Read") {
		const text = (await fs.readFile(base, "utf8")).slice(0, MAX_READ_BYTES);
		const lines = text.split("\n");
		const from = Math.max(1, Number(input.offset) || 1);
		const count = Math.max(1, Number(input.limit) || lines.length);
		return lines
			.slice(from - 1, from - 1 + count)
			.map((l, i) => `${from + i}\t${l}`)
			.join("\n");
	}
	if (name === "Glob") {
		const out = [];
		for await (const f of walk(base)) if (path.matchesGlob(path.relative(base, f), String(input.pattern))) out.push(f);
		return out.join("\n") || "no files match";
	}
	const re = new RegExp(String(input.pattern));
	const out = [];
	for await (const f of walk(base)) {
		if (input.glob && !path.matchesGlob(path.relative(base, f), String(input.glob)) && !path.matchesGlob(path.basename(f), String(input.glob))) continue;
		const text = await fs.readFile(f, "utf8").catch(() => "");
		text.split("\n").forEach((line, i) => {
			if (out.length < MAX_MATCHES && re.test(line)) out.push(`${f}:${i + 1}:${line}`);
		});
	}
	return out.join("\n") || "no matches";
}

/**
 * @param {object} o  config, job, spec, keys, check(tool, input), cwd, d { fetch, marker, sleep, signal }, event
 * @returns {Promise<object>} ok { text, usage, costUsd } | unavailable | unknown { readOnly, costUsd }
 */
export async function runLoop({ config, job, spec, keys, check, cwd, d, event, origin = API_ORIGIN }) {
	const loop = config.reviewLoop;
	const price = (u) => ((u.input_tokens ?? 0) * loop.price.input + (u.output_tokens ?? 0) * loop.price.output) / 1e6;
	for (const key of keys) {
		const messages = [{ role: "user", content: job.prompt }];
		const usage = { input_tokens: 0, output_tokens: 0 };
		let answered = false;
		const fail = async (detail) => {
			const costUsd = price(usage);
			await event({ lane: "agent", outcome: "unknown", key: key.id, tokens: usage, costUsd, detail });
			return { outcome: "unknown", readOnly: true, detail: `agent loop: ${detail}`, key: key.id, usage, costUsd };
		};
		for (let turn = 1; ; turn++) {
			if (turn > spec.maxTurns) return fail(`stopped at ${spec.maxTurns} turns`);
			let res;
			try {
				res = await send({
					fetch: d.fetch,
					url: `${origin}/v1/messages`,
					init: { method: "POST", headers: keyHeaders(key.value), body: JSON.stringify({ model: loop.model, max_tokens: spec.maxTokens ?? 8192, ...(job.system ? { system: job.system } : {}), tools: LOOP_TOOLS, messages }) },
					signal: d.signal,
					...(d.sleep ? { sleep: d.sleep } : {}),
					onSend: () => d.marker(`[${config.name}] sending\n`),
				});
			} catch (e) {
				if (!answered && e instanceof SendError && !e.sent) return { outcome: "unavailable", detail: `agent loop: ${e.message}` };
				return fail(e.message);
			}
			const body = res.ok ? await res.json().catch(() => null) : null;
			if (!res.ok) {
				const c = classifyReply(res.status, await res.text().catch(() => ""));
				if (!answered && (c.kind === "spent" || c.kind === "rejected")) {
					await event({ lane: "agent", outcome: c.kind, key: key.id, status: res.status });
					break;
				}
				if (!answered) return { outcome: "unavailable", detail: `agent loop: the API answered ${res.status}` };
				return fail(`the API answered ${res.status}`);
			}
			answered = true;
			usage.input_tokens += body?.usage?.input_tokens ?? 0;
			usage.output_tokens += body?.usage?.output_tokens ?? 0;
			if (usage.input_tokens + usage.output_tokens > loop.tokenCap) return fail(`the token cap of ${loop.tokenCap} was passed`);
			const calls = (body?.content ?? []).filter((b) => b?.type === "tool_use");
			if (body?.stop_reason !== "tool_use" || calls.length === 0) {
				const costUsd = price(usage);
				await event({ lane: "agent", outcome: "ok", key: key.id, tokens: usage, costUsd });
				return { outcome: "ok", text: messageText(body), usage, costUsd, stopReason: body?.stop_reason ?? null, key: key.id };
			}
			messages.push({ role: "assistant", content: body.content });
			const results = [];
			for (const call of calls) {
				const why = check(call.name, call.input);
				let content;
				let isError = Boolean(why);
				if (why) content = `refused: ${why}`;
				else {
					try {
						content = await runTool(call.name, call.input ?? {}, { cwd });
					} catch (e) {
						content = `error: ${e?.message ?? e}`;
						isError = true;
					}
				}
				results.push({ type: "tool_result", tool_use_id: call.id, content, ...(isError ? { is_error: true } : {}) });
			}
			messages.push({ role: "user", content: results });
		}
	}
	return { outcome: "unavailable", detail: "agent loop: every key is spent or refused" };
}
