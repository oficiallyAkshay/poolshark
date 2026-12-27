/**
 * src/runners/batch.mjs: a text job as a one-request batch, safe across crashes.
 *
 * Before a submit an intent record is written: the request's hash (model, system, prompt, max tokens), the key name,
 * this Mac's id and the time. Its id is the request's custom_id, `<mac id>-<first 40 hex of the hash>`, so one request
 * has one intent and two runs of it share one exclusive lock. A submit whose outcome is unknown (a timeout, a broken
 * connection) leaves the intent pending (exit 4) and no other lane runs the job. A later run that finds an intent
 * with no batch id adopts the batch it made: it pages the workspace's batch list newest first with the intent's key,
 * stops at the first batch created before the window, and takes as candidates only one-request batches created inside
 * the window (intent time minus 5 minutes to intent time plus the submit timeout plus 5 minutes) that no other intent
 * names. While a candidate is in progress it stays pending; an ended candidate whose result has our custom_id is
 * adopted only when it succeeded; an errored, canceled or expired one (not billed) is resubmitted once after the
 * window. With no candidate it resubmits only once the window's end has passed. A list error keeps it pending.
 * A finished result is kept under the intent id for 24 hours, so the caller's next run reads it without a send. `tick` calls
 * pruneIntents, which deletes a done or failed intent, or a file that does not parse, last written more than that ago.
 * Intents older than 48 hours (past batch expiry) are settled by `collect`: their result, or a failed mark with a reason.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { sha256 } from "../engine/hash.mjs";
import { withLock } from "../engine/lock.mjs";
import { writeState } from "../engine/state-file.mjs";
import { classifyReply, keyHeaders, SendError, send } from "../engine/messages.mjs";
import { API_ORIGIN } from "../engine/settings.mjs";
import { messageParams, messageVerdict } from "./credit.mjs";

const SUBMIT_TIMEOUT_MS = 60_000;
export const WINDOW_MS = 5 * 60_000;
export const SETTLE_AFTER_MS = 48 * 60 * 60 * 1000;
export const DONE_KEEP_MS = 24 * 60 * 60 * 1000;
const POLL_MS = 20_000;
export const DEFAULT_BATCH_TIMEOUT_MS = 30 * 60_000;
export const INTENT_ID_RE = /^[A-Za-z0-9_-]{1,23}-[0-9a-f]{40}$/;
const BATCH_ID_RE = /^[A-Za-z0-9_-]{1,100}$/;
const ENDED_FAILED = new Set(["errored", "canceled", "expired"]);

export const batchHash = (job) => sha256(JSON.stringify([job.model ?? null, job.system ?? null, job.prompt ?? null, job.maxTokens ?? null]));
export const intentId = (config, hash) => `${config.macId}-${hash.slice(0, 40)}`;
const intentsDir = (config) => path.join(config.stateDir, "batch-intents");
const intentFile = (config, id) => path.join(intentsDir(config), `${id}.json`);

export async function readIntent(config, id) {
	try {
		return JSON.parse(await fs.readFile(intentFile(config, id), "utf8"));
	} catch {
		return null;
	}
}

const writeIntent = async (config, intent) => writeState(intentFile(config, intent.id), JSON.stringify(intent));

const dropIntent = (config, id) => fs.unlink(intentFile(config, id)).catch(() => {});

/** Every intent on this Mac that parses. Reads only; pruneIntents deletes. */
export async function listIntents(config) {
	let names = [];
	try {
		names = await fs.readdir(intentsDir(config));
	} catch {
		return [];
	}
	const out = [];
	for (const n of names.filter((f) => f.endsWith(".json"))) {
		const i = await readIntent(config, n.slice(0, -5));
		if (i) out.push(i);
	}
	return out;
}

/**
 * Delete each intent file last written more than DONE_KEEP_MS ago that is done, failed, or does not parse (a malformed or
 * empty file). An open intent is kept: collect settles it. Returns the number deleted.
 */
export async function pruneIntents(config, now = Date.now()) {
	let names = [];
	try {
		names = await fs.readdir(intentsDir(config));
	} catch {
		return 0;
	}
	let dropped = 0;
	for (const n of names.filter((f) => f.endsWith(".json"))) {
		const id = n.slice(0, -5);
		const written = await fs.stat(intentFile(config, id)).then((st) => st.mtimeMs, () => now);
		if (now - written <= DONE_KEEP_MS) continue;
		const i = await readIntent(config, id);
		if (i && typeof i === "object" && i.state !== "done" && i.state !== "failed") continue;
		await dropIntent(config, id);
		dropped++;
	}
	return dropped;
}

/** The context the batch calls share. */
function client({ config, fetch, marker, event, sleep, origin = API_ORIGIN, now }) {
	const call = async (key, pathname, { method = "GET", body, timeoutMs = SUBMIT_TIMEOUT_MS, mark = false } = {}) =>
		send({
			fetch,
			url: `${origin}${pathname}`,
			init: { method, headers: keyHeaders(key), ...(body ? { body: JSON.stringify(body) } : {}) },
			signal: AbortSignal.timeout(timeoutMs),
			...(sleep ? { sleep } : {}),
			...(mark ? { onSend: () => marker(`[${config.name}] sending\n`), onRefused: () => marker(`[${config.name}] refused, not billed: no connection\n`) } : {}),
		});
	const json = async (key, pathname) => {
		const res = await call(key, pathname);
		if (!res.ok) throw new Error(`batch read answered ${res.status}`);
		return res.json();
	};
	return { config, call, json, event, sleep: sleep ?? delay, origin, now };
}

/** Our request's line in an ended batch's results: `{ type, message?, error? }`, or null when it is not there. */
async function resultFor(c, key, batch, id) {
	const u = new URL(String(batch.results_url ?? ""), c.origin);
	if (u.origin !== new URL(c.origin).origin) throw new Error("the results address is not on the API host");
	const res = await c.call(key, `${u.pathname}${u.search}`);
	if (!res.ok) throw new Error(`batch results answered ${res.status}`);
	for (const line of (await res.text()).split("\n")) {
		let entry;
		try {
			entry = JSON.parse(line);
		} catch {
			continue;
		}
		if (entry?.custom_id === id) return entry.result ?? { type: "unknown" };
	}
	return null;
}

async function markDone(c, intent, verdict) {
	await writeIntent(c.config, { ...intent, state: "done", doneAt: c.now(), result: { outcome: verdict.outcome, text: verdict.text ?? "", usage: verdict.usage ?? {}, stopReason: verdict.stopReason ?? null, detail: verdict.detail ?? null } });
}

const doneVerdict = (intent) => ({ ...intent.result, key: intent.key, batchId: intent.batchId, intentId: intent.id, ...(intent.result.outcome === "unknown" ? { settled: true } : {}) });

/** Wait for a known batch until it ends or the time is up; read and keep its result. */
async function finish(c, intent, keyValue, timeoutMs) {
	const deadline = c.now() + timeoutMs;
	for (;;) {
		let batch;
		try {
			batch = await c.json(keyValue, `/v1/messages/batches/${intent.batchId}`);
		} catch (e) {
			return { outcome: "pending", intentId: intent.id, batchId: intent.batchId, detail: `the batch could not be read (${e.message}); collect it later` };
		}
		if (batch?.processing_status === "ended") {
			let result;
			try {
				result = await resultFor(c, keyValue, batch, intent.id);
			} catch (e) {
				return { outcome: "pending", intentId: intent.id, batchId: intent.batchId, detail: `the results could not be read (${e.message}); collect it later` };
			}
			if (result?.type === "succeeded") {
				const verdict = messageVerdict(result.message, intent.key);
				await markDone(c, intent, verdict);
				await c.event({ lane: "batch", outcome: verdict.outcome === "ok" ? "ok" : "settled", key: intent.key, tokens: verdict.usage });
				return { ...verdict, batchId: intent.batchId, intentId: intent.id };
			}
			await dropIntent(c.config, intent.id);
			await c.event({ lane: "batch", outcome: "refused", key: intent.key, detail: `request ${result?.type ?? "missing"}` });
			return { outcome: "error", detail: `batch ${intent.batchId}: the request ended ${result?.type ?? "with no result"} (not billed)`, intentId: intent.id };
		}
		const left = deadline - c.now();
		if (left <= 0) return { outcome: "pending", intentId: intent.id, batchId: intent.batchId, detail: "batch still processing" };
		await c.sleep(Math.min(POLL_MS, left));
	}
}

/** Submit the job's request with one key. `{ verdict }` to stop, or `{ next: reason }` to try the next key. */
async function submitWith(c, job, intent, key, timeoutMs) {
	const fresh = { ...intent, key: key.id, at: c.now() };
	await writeIntent(c.config, fresh);
	let res;
	try {
		res = await c.call(key.value, "/v1/messages/batches", { method: "POST", body: { requests: [{ custom_id: intent.id, params: messageParams({ ...job, ttl: "1h" }) }] }, mark: true });
	} catch (e) {
		if (e instanceof SendError && !e.sent) {
			await dropIntent(c.config, intent.id);
			return { next: "no connection" };
		}
		await c.event({ lane: "batch", outcome: "pending", key: key.id, detail: "the submit's outcome is unknown" });
		return { verdict: { outcome: "pending", intentId: intent.id, detail: "the submit's outcome is unknown; the next run adopts the batch or submits again" } };
	}
	if (res.ok) {
		const body = await res.json().catch(() => null);
		if (typeof body?.id !== "string" || !BATCH_ID_RE.test(body.id)) {
			// The batch may exist: keep the intent so the next run adopts it.
			return { verdict: { outcome: "pending", intentId: intent.id, detail: "the submit was accepted but returned no batch id" } };
		}
		const withId = { ...fresh, batchId: body.id };
		await writeIntent(c.config, withId);
		return { verdict: await finish(c, withId, key.value, timeoutMs) };
	}
	await dropIntent(c.config, intent.id);
	const cls = classifyReply(res.status, await res.text().catch(() => ""));
	await c.event({ lane: "batch", outcome: cls.kind === "spent" || cls.kind === "rejected" ? cls.kind : "refused", key: key.id, status: res.status });
	if (cls.kind === "spent" || cls.kind === "rejected") return { next: cls.kind };
	return { verdict: { outcome: cls.kind === "error" ? "error" : "unavailable", detail: `batch submit answered ${res.status}` } };
}

/** Find the batch an intent with no batch id made. */
async function adopt(c, job, intent, keys, timeoutMs) {
	const key = keys.find((k) => k.id === intent.key);
	if (!key) return { outcome: "pending", intentId: intent.id, detail: `key ${intent.key} is not listed now; collect settles the intent after 48 hours` };
	const from = intent.at - WINDOW_MS;
	const to = intent.at + SUBMIT_TIMEOUT_MS + WINDOW_MS;
	const named = new Set((await listIntents(c.config)).filter((i) => i.id !== intent.id && i.batchId).map((i) => i.batchId));
	const candidates = [];
	const readAt = c.now();
	try {
		let after = null;
		for (;;) {
			const page = await c.json(key.value, `/v1/messages/batches?limit=100${after ? `&after_id=${encodeURIComponent(after)}` : ""}`);
			const data = Array.isArray(page?.data) ? page.data : [];
			let older = false;
			for (const b of data) {
				const created = Date.parse(b.created_at);
				if (created < from) {
					older = true;
					break;
				}
				const counts = b.request_counts ?? {};
				const total = ["processing", "succeeded", "errored", "canceled", "expired"].reduce((n, f) => n + (counts[f] ?? 0), 0);
				if (created <= to && total === 1 && !named.has(b.id)) candidates.push(b);
			}
			if (older || !page?.has_more || data.length === 0) break;
			after = page.last_id ?? data.at(-1).id;
		}
	} catch (e) {
		return { outcome: "pending", intentId: intent.id, detail: `the batch list could not be read (${e.message}); nothing was resubmitted` };
	}
	if (candidates.some((b) => b.processing_status !== "ended")) return { outcome: "pending", intentId: intent.id, detail: "a batch from the submit window is still in progress" };
	let failedMatch = false;
	for (const b of candidates) {
		let result;
		try {
			result = await resultFor(c, key.value, b, intent.id);
		} catch (e) {
			return { outcome: "pending", intentId: intent.id, detail: `a candidate's results could not be read (${e.message})` };
		}
		if (!result) continue;
		if (result.type === "succeeded") {
			const adopted = { ...intent, batchId: b.id };
			await writeIntent(c.config, adopted);
			return finish(c, adopted, key.value, timeoutMs);
		}
		if (ENDED_FAILED.has(result.type)) failedMatch = true;
	}
	if (readAt <= to) return { outcome: "pending", intentId: intent.id, detail: "the submit window has not ended yet" };
	if ((intent.resubmits ?? 0) >= 1) {
		await writeIntent(c.config, { ...intent, state: "failed", reason: failedMatch ? "the resubmitted request ended without an answer" : "no batch was found after one resubmit" });
		return { outcome: "error", intentId: intent.id, detail: "the batch was resubmitted once already and is still not found" };
	}
	if (job.collectOnly) return { outcome: "pending", intentId: intent.id, detail: "no batch was found and collect has no request to resubmit; the intent is kept" };
	const r = await submitWith(c, job, { ...intent, resubmits: (intent.resubmits ?? 0) + 1 }, key, timeoutMs);
	return r.verdict ?? { outcome: "unavailable", detail: `batch: ${r.next}` };
}

/**
 * Run one batch step. `keys` are the batch lane's keys ({ id, value }) in the planned order.
 * @returns {Promise<object>} ok { text, usage, batchId, intentId } | pending { intentId } | unavailable | error
 */
export async function runBatch({ config, keys, job, fetch, marker, event, now = Date.now, sleep, origin, batchTimeoutMs = DEFAULT_BATCH_TIMEOUT_MS, lockOpts }) {
	const c = client({ config, fetch, marker, event, sleep, origin, now });
	const hash = batchHash(job);
	const id = intentId(config, hash);
	try {
		return await withLock(
			path.join(intentsDir(config), `${id}.lock`),
			async () => {
				const found = await readIntent(config, id);
				if (found?.state === "done" && c.now() - found.doneAt < DONE_KEEP_MS) return doneVerdict(found);
				const intent = found && found.state !== "done" && found.state !== "failed" ? found : { v: 1, id, hash, model: job.model ?? null, mac: config.macId, key: null, at: c.now(), batchId: null, resubmits: 0, state: "open" };
				if (intent.batchId) {
					const key = keys.find((k) => k.id === intent.key);
					if (!key) return { outcome: "pending", intentId: id, detail: `key ${intent.key} is not listed now` };
					return finish(c, intent, key.value, batchTimeoutMs);
				}
				if (found && found.state === "open") return adopt(c, job, intent, keys, batchTimeoutMs);
				let why = "no usable key";
				for (const key of keys) {
					const r = await submitWith(c, job, intent, key, batchTimeoutMs);
					if (r.verdict) return r.verdict;
					why = r.next;
				}
				marker(`[${config.name}] refused, not billed: ${why}\n`);
				return { outcome: "unavailable", detail: `batch: ${why}` };
			},
			{ waitMs: 10_000, ...lockOpts },
		);
	} catch (e) {
		return { outcome: "pending", intentId: id, detail: `another run holds this request (${e.message})` };
	}
}

/**
 * Collect an intent by id: a kept result, a known batch, or an adoption. An intent older than 48 hours with no result
 * is marked failed with a reason the caller reads. `keys` are every credit key now listed.
 */
export async function collectIntent({ config, id, keys, fetch, marker, event, now = Date.now, sleep, origin, timeoutMs = 0, lockOpts }) {
	const c = client({ config, fetch, marker, event, sleep, origin, now });
	return withLock(
		path.join(intentsDir(config), `${id}.lock`),
		async () => {
			const intent = await readIntent(config, id);
			if (!intent) return { outcome: "unknown-id", detail: `no batch intent ${id} on this Mac` };
			if (intent.state === "done") return doneVerdict(intent);
			if (intent.state === "failed") return { outcome: "error", intentId: id, detail: intent.reason };
			const old = c.now() - intent.at > SETTLE_AFTER_MS;
			const key = keys.find((k) => k.id === intent.key);
			if (old && !key) {
				await writeIntent(config, { ...intent, state: "failed", reason: `key ${intent.key} is gone from the vault; the batch was never read` });
				return { outcome: "error", intentId: id, detail: `key ${intent.key} is gone from the vault` };
			}
			const verdict = intent.batchId ? (key ? await finish(c, intent, key.value, timeoutMs) : { outcome: "pending", intentId: id, detail: `key ${intent.key} is not listed now` }) : await adopt(c, { model: intent.model, collectOnly: true }, intent, keys, timeoutMs).catch((e) => ({ outcome: "pending", intentId: id, detail: e.message }));
			if (verdict.outcome === "pending" && old) {
				await writeIntent(config, { ...(await readIntent(config, id)), state: "failed", reason: "past batch expiry with no result" });
				return { outcome: "error", intentId: id, detail: "past batch expiry with no result" };
			}
			return verdict;
		},
		{ waitMs: 10_000, ...lockOpts },
	);
}

/** Read a batch the old copy left in its state file, by full batch id. Reads that file; never writes it. */
export async function collectOldBatch({ config, batchId, keys, fetch, marker, event, now = Date.now, sleep, origin, timeoutMs = 0 }) {
	if (!config.oldStateFile || !config.oldBatchCustomId) return { outcome: "unknown-id", detail: `unknown batch ${batchId}` };
	let entry;
	try {
		entry = JSON.parse(await fs.readFile(config.oldStateFile, "utf8"))?.batches?.[batchId];
	} catch {}
	const keyName = entry?.key_item?.id;
	if (!keyName) return { outcome: "unknown-id", detail: `unknown batch ${batchId}` };
	const key = keys.find((k) => k.id === keyName);
	if (!key) return { outcome: "error", detail: `key ${keyName} is not listed now` };
	const c = client({ config, fetch, marker, event, sleep, origin, now });
	const deadline = c.now() + timeoutMs;
	for (;;) {
		let batch;
		try {
			batch = await c.json(key.value, `/v1/messages/batches/${batchId}`);
		} catch (e) {
			return { outcome: "error", detail: `the batch could not be read (${e.message})` };
		}
		if (batch?.processing_status === "ended") {
			const result = await resultFor(c, key.value, batch, config.oldBatchCustomId).catch(() => null);
			if (result?.type === "succeeded") return { ...messageVerdict(result.message, keyName), batchId };
			return { outcome: "error", detail: `batch ${batchId} ended ${result?.type ?? "with no result"}` };
		}
		const left = deadline - c.now();
		if (left <= 0) return { outcome: "pending", batchId, detail: "batch still processing" };
		await c.sleep(Math.min(POLL_MS, left));
	}
}
