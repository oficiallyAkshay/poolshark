/**
 * src/engine/router.mjs: run one job through its planned lanes.
 *
 * Rules:
 * - A lane that refused the job without billing (spent keys, a failure before the send) hands it to the next lane.
 * - A credit call that may have been billed (a reset, idle stream or deadline after the send) never goes to another
 *   key. The job is text only, so it may finish on the pool (no money). With no pool step left it ends with exit 5.
 * - An agent job that ran only read-only tools and may have been billed also goes on only to the pool; one that ran a
 *   tool that can change something settles at once.
 * - The reset step (a column's last tier) runs only when the pool had no room. A claim that frees an account hands the job to the pool on
 *   it; a refused claim goes on to the next step; a claim that may have been spent settles the job and is never sent again.
 * - A pool failure ends the run: a pool job with tools may have done work that must not run twice.
 * - An OpenAI step (only in the plan of a job that asked for OpenAI) follows the same money rules: a refused key hands the job
 *   to the next key, and a call that may have been billed settles with exit 5, because that plan holds no pool step.
 * - Exit 5 ("settled, may be billed") is kept for 24 hours by the request's hash; an identical request in that time
 *   gets exit 5 again without sending anything.
 * - SIGTERM: exit 5 after a send whose outcome is not a known refusal, else 10.
 * Every run appends one line to `<state>/runs-<YYYY-MM>.jsonl` (hashes and token counts, never the prompt).
 * - A credit, batch or agent step is published to credit-running.json (running.mjs) when it starts and when it ends. The step's
 *   key turn is taken here, once, so the published key is the one the step starts on.
 */
import { applyMarks } from "./stand-in.mjs";
import fs from "node:fs/promises";
import path from "node:path";
import { appendEvent, appendProviderEvent, EVENT_LANES } from "./events.mjs";
import { sha256 } from "./hash.mjs";
import { plainValue, spreadKeys } from "./keys.mjs";
import { runOpenAI } from "../runners/openai.mjs";
import { AGENT_TIMEOUT_MS, agentState, runAgent } from "../runners/agent.mjs";
import { DEFAULT_BATCH_TIMEOUT_MS, runBatch } from "../runners/batch.mjs";
import { creditDeadlineMs, runCredit } from "../runners/credit.mjs";
import { createPublisher } from "./running.mjs";
import { noteRemote, remoteHeldUntil } from "./remote-hold.mjs";
import { appendState, writeState } from "./state-file.mjs";
import { jobGrant, REFUSED, runPool } from "../runners/pool.mjs";
import { probeKey } from "./probe.mjs";
import { optionUrls, remoteBlockReason, runRemote, serviceHealth } from "./remote.mjs";
import { isTextJob, jobProvider, planLanes, poolPossible, requestedTools } from "./planner.mjs";
import { runCodex } from "../runners/codex.mjs";
import { readCodexLogins } from "../sources/codex-logins.mjs";
import { DEFAULT_MAX_TOKENS, EXIT, localOnly } from "./settings.mjs";

/** The mode a job runs in when it names none: the program's default. */
export const DEFAULT_MODE = "default";
/** True for a board session's caller (`run:<id>`). */
export const isRunCaller = (caller) => typeof caller === "string" && caller.startsWith("run:");

const SETTLED_KEEP_MS = 24 * 60 * 60 * 1000;

// The probe answers that mean a credit key cannot serve a job now (`error` stays: the key may be fine).
const SPENT_ANSWERS = ["credit-too-low", "usage-limit", "rejected"];
const WRITE_TOOLS = ["Edit", "Write", "NotebookEdit"];

/**
 * The one result check on an ok verdict, run last: why the answer cannot be returned, or null. A refusal fails; an empty
 * answer fails unless the grant allows a write (a job that works in files may leave its report there).
 */
export function resultFailure(config, job, verdict) {
	if (verdict.stopReason === "refusal") return REFUSED;
	if (String(verdict.text ?? "").trim()) return null;
	const mayWrite = requestedTools(jobGrant(config, job)).some((t) => WRITE_TOOLS.includes(t)) || job.permissionMode === "acceptEdits" || job.permissionMode === "bypassPermissions";
	if (mayWrite) return null;
	return `the answer field is empty${verdict.wrotePath ? `; the run wrote ${verdict.wrotePath}` : ""}`;
}

/** The hash that names one request: what a second identical call would send. */
export function requestHash(job) {
	const fields = ["kind", "model", "system", "prompt", "maxTokens", "cwd", "allowedTools", "addDir", "permissionMode", "repo", "branch", "textOnly", "batchable"];
	// A Codex job is another request than the same words as a Claude job; a Claude job's hash is as it always was.
	return sha256(JSON.stringify([...fields.map((f) => job[f] ?? null), ...(job.provider === "codex" || job.provider === "openai" ? [job.provider] : []), ...(job.resume ? [`resume ${job.resume}`] : [])]));
}

const settledFile = (config, hash) => path.join(config.stateDir, "settled", `${hash}.json`);

async function settledRecently(config, hash, nowMs) {
	try {
		const rec = JSON.parse(await fs.readFile(settledFile(config, hash), "utf8"));
		return nowMs - rec.at < SETTLED_KEEP_MS ? rec : null;
	} catch {
		return null;
	}
}

async function markSettled(config, hash, nowMs, detail) {
	try {
		writeState(settledFile(config, hash), JSON.stringify({ at: nowMs, detail }));
	} catch {}
}

export const runLogFile = (config, nowMs) => path.join(config.stateDir, `runs-${new Date(nowMs).toISOString().slice(0, 7)}.jsonl`);

export const textJobFile = (config, nowMs) => path.join(config.stateDir, `text-jobs-${new Date(nowMs).toISOString().slice(0, 7)}.jsonl`);

/**
 * The one record of a text job, read by the credit-first count: its kind, whether it spent credit, the login or key name that served it,
 * and whether credit had room when the plan was made (`credit_keys` above 0). It holds names only, never a key, a token or a prompt.
 */
export function textJobRecord({ job, record, final, attempts, planned }) {
	const keyStep = (s) => s.lane === "credit" || s.lane === "batch";
	const codexJob = record.provider !== undefined;
	return {
		ts: record.ts,
		text: true,
		job_kind: job.kind ?? null,
		spent_credit: attempts.some((a) => keyStep(a) && (a.outcome === "ok" || a.outcome === "billed")),
		served_by: final?.verdict.outcome === "ok" ? (record.key_item_id ?? record.account ?? null) : null,
		credit_room: planned.some(keyStep),
		credit_keys: planned.filter(keyStep).length,
		login_order: planned.filter((s) => s.lane === "pool" || (s.lane === "codex" && !s.key)).map((s) => s.account),
		lane: record.lane,
		...(codexJob ? { provider: record.provider, provider_asked: record.provider_asked } : {}),
		attempts: attempts.map((a) => ({ lane: a.lane, account: a.account, outcome: a.outcome })),
	};
}

export async function appendRun(config, record, nowMs) {
	try {
		appendState(runLogFile(config, nowMs), `${JSON.stringify(record)}\n`);
	} catch {}
}

/** The job's lane plan, reading keys only when a credit-type step can be planned and the account list only for a pool step. */
export async function gatherPlan(job, d, { dropSpent = false } = {}) {
	if (jobProvider(d.config, job) === "codex") return gatherCodexPlan(job, d);
	// A job that asked for OpenAI reads no Claude key, account or job service: its plan is the OpenAI keys on this machine.
	if (jobProvider(d.config, job) === "openai") return { ...planLanes({ config: d.config, job }), poolList: null, remoteCode: null };
	const textJob = isTextJob(job);
	const agentPossible = !textJob && d.config.agentReadyKinds.includes(job.kind);
	let keys = textJob && !(job.batchable && d.config.batchableKinds.includes(job.kind)) ? await d.keyWalk.creditKeys() : undefined;
	if (dropSpent && keys?.keys?.length > 0) {
		// The dry run only: ask each credit key live and leave out the ones that cannot answer, so the plan lists that lane last as skipped. A real run never probes.
		// Only the credit keys the plan holds: one max_tokens 1 call each, never the browser key.
		const probed = await Promise.all(keys.keys.map(async (k) => ({ id: k.id, ...(await probeKey({ key: k.value, model: d.config.probeModel, fetch: d.fetch, now: d.now })) })));
		const spent = new Set(probed.filter((k) => SPENT_ANSWERS.includes(k.answer)).map((k) => k.id));
		keys = { ...keys, keys: keys.keys.filter((k) => !spent.has(k.id)) };
	}
	const batchKeys = textJob && job.batchable && d.config.batchableKinds.includes(job.kind) ? await d.keyWalk.creditKeys({ lane: "batch" }) : undefined;
	const agentKeys = agentPossible ? await d.keyWalk.creditKeys({ lane: "agent" }) : undefined;
	const agentReady = agentPossible ? await (d.agentState ? d.agentState() : agentState({ config: d.config, exec: d.exec })) : undefined;
	const remote = Boolean(d.config.remote);
	const poolList = poolPossible(job) ? applyMarks(await d.readPoolList(), d.config.stateDir, (d.now ?? Date.now)()) : null;
	let remoteBlock = remote ? remoteBlockReason(job) : null;
	if (remote && !remoteBlock && localOnly(d.config, job.caller)) remoteBlock = `caller ${job.caller} runs only on this machine`;
	// Ready, not only reachable: a draining service takes no job. A service out of reach is held: jobs run here, and it is asked
	// again only when its growing wait ends (src/engine/remote-hold.mjs).
	let remoteCode = null;
	const heldUntil = remote && !remoteBlock && !job.creditOnly ? remoteHeldUntil(d.config.stateDir, (d.now ?? Date.now)()) : null;
	if (heldUntil) {
		remoteBlock = `the job service cannot be reached; it is asked again at ${new Date(heldUntil).toISOString()}`;
		remoteCode = "unreachable";
	} else if (remote && !remoteBlock && !job.creditOnly && (await allDraining(d.config.remote.urls ?? [d.config.remote.url], d))) {
		remoteBlock = "the job service is restarting";
		remoteCode = "draining";
	}
	// An option the service must honour goes only to the machines that say they do; the dry run reads the same.
	let remoteUrls = null;
	if (remote && !remoteBlock && !job.creditOnly) {
		const fit = await optionUrls(job, d, d.config.remote.urls ?? [d.config.remote.url]);
		if (fit) ({ urls: remoteUrls = null, block: remoteBlock = null, code: remoteCode = null } = fit);
	}
	// A repository job with no job service to reach has no lane at all: no account is at fault.
	if (job.repo && !remote) remoteCode = "unreachable";
	return { ...planLanes({ config: d.config, job, keys, batchKeys, agentKeys, agentState: agentReady, poolList, remote, remoteBlock, resetReady: Boolean(d.lanes?.reset) }), poolList, remoteCode, remoteUrls };
}

/**
 * The plan of a job that asked for Codex. It reads no credit key, no Claude account list and no agent state. The job service
 * gets the job only when its own /health says it runs Codex jobs: a service that does not say so would run it on Claude.
 */
async function gatherCodexPlan(job, d) {
	const { config } = d;
	const remote = Boolean(config.remote);
	let remoteBlock = remote ? remoteBlockReason(job) : null;
	if (remote && !remoteBlock && localOnly(config, job.caller)) remoteBlock = `caller ${job.caller} runs only on this machine`;
	let remoteCode = null;
	let remoteUrls = null;
	if (remote && !remoteBlock) {
		const urls = config.remote.urls ?? [config.remote.url];
		const healths = await Promise.all(urls.map((u) => serviceHealth(u, d.fetch, d.signal)));
		remoteUrls = urls.filter((u, i) => healths[i].reachable && !healths[i].draining && healths[i].providers?.includes("codex"));
		if (remoteUrls.length === 0) {
			const up = healths.filter((h) => h.reachable);
			if (up.length > 0 && up.every((h) => h.draining)) {
				remoteBlock = "the job service is restarting";
				remoteCode = "draining";
			} else {
				remoteBlock = up.length > 0 ? "the job service does not run Codex jobs" : "the job service cannot be reached";
				if (up.length === 0) remoteCode = "unreachable";
			}
		} else {
			const fit = await optionUrls(job, d, remoteUrls);
			if (fit) ({ urls: remoteUrls = null, block: remoteBlock = null, code: remoteCode = null } = fit);
		}
	}
	if (job.repo && !remote) remoteCode = "unreachable";
	const codexLogins = job.repo ? null : await (d.readCodexLogins ?? (() => readCodexLogins(config, (d.now ?? Date.now)())))();
	return { ...planLanes({ config, job, codexLogins, remote, remoteBlock }), poolList: null, remoteCode, remoteUrls };
}

/** True when every service machine listed is up and draining: then no machine takes a job. One that is down or ready keeps the remote step. */
async function allDraining(urls, d) {
	const all = await Promise.all(urls.map((u) => serviceHealth(u, d.fetch, d.signal)));
	noteRemote(d.config.stateDir, all.some((h) => h.reachable), (d.now ?? Date.now)());
	return all.every((h) => h.draining);
}

/** How many of the newest pool jobs the per-job use is the mean of. */
const POOL_USE_KEPT = 50;
const poolUseFile = (config) => path.join(config.stateDir, "pool-use.jsonl");

/**
 * One pool job's use: the rise of its account's fuller-rising window between the reading before it and a reading taken
 * after it started. An old reading or a window that reset in between is no measure. It never fails the job.
 */
async function recordPoolUse({ d, before, account, startedMs }) {
	try {
		const after = await d.readPoolList();
		const of = (list) => list?.accounts?.find((a) => a.number === account);
		const was = of(before);
		const is = of(after);
		const now = (d.now ?? Date.now)();
		if (!was || !is || !(is.usageAgeSeconds * 1000 < now - startedMs)) return;
		const rise = (window) => (is.usage?.[window]?.pct ?? 0) - (was.usage?.[window]?.pct ?? 0);
		const pct = Math.max(rise("fiveHour"), rise("sevenDay"));
		if (!(pct >= 0)) return;
		appendState(poolUseFile(d.config), `${JSON.stringify({ at: new Date(now).toISOString(), pct })}\n`);
	} catch (err) {
		d.stderr?.(`[${d.config.name}] the pool use of this job was not recorded: ${err.message}\n`);
	}
}

/** The mean use of one pool job in percent of an account, or null while there is no measure. */
export async function poolUsePerJob(config) {
	let text = "";
	try {
		text = await fs.readFile(poolUseFile(config), "utf8");
	} catch {
		return null;
	}
	const seen = text
		.split("\n")
		.flatMap((line) => {
			try {
				const { pct } = JSON.parse(line);
				return Number.isFinite(pct) ? [pct] : [];
			} catch {
				return [];
			}
		})
		.slice(-POOL_USE_KEPT);
	return seen.length ? seen.reduce((a, b) => a + b, 0) / seen.length : null;
}

export function buildRecord({ job, model, final, attempts, startedMs, nowMs, exitCode, settled }) {
	const v = final?.verdict ?? {};
	const usage = v.usage ?? {};
	const lane = final?.step.lane ?? "none";
	const keyLane = BILLED_LANES.includes(lane);
	return {
		ts: new Date(startedMs).toISOString(),
		kind: job.kind ?? null,
		caller: job.caller ?? null,
		model: v.model ?? model ?? null,
		model_run: v.run ?? null,
		lane,
		account: final && !keyLane ? (v.account ?? final.step.account) : null,
		key_item_id: keyLane ? (v.key ?? null) : null,
		duration_ms: nowMs - startedMs,
		total_cost_usd: v.costUsd ?? null,
		is_error: exitCode !== EXIT.OK && exitCode !== EXIT.PENDING,
		input_tokens: usage.input_tokens ?? null,
		output_tokens: usage.output_tokens ?? null,
		cache_read_input_tokens: usage.cache_read_input_tokens ?? null,
		cache_creation_input_tokens: usage.cache_creation_input_tokens ?? null,
		stop_reason: v.stopReason ?? null,
		batchable: Boolean(job.batchable),
		...(job.autoText ? { auto_text: true } : {}),
		...(v.sessionId ? { session_id: v.sessionId } : {}),
		...(v.sessionLost ? { session_lost: true } : {}),
		batch_id: v.batchId ?? null,
		intent_id: v.intentId ?? null,
		cwd_kind: job.repo ? "repo" : job.cwd ? "caller" : "scratch",
		settled: Boolean(settled),
		exit_code: exitCode,
		attempts,
		prompt_sha256: sha256(job.prompt ?? ""),
	};
}

/**
 * The model a job runs: its own `--model`, else the config's default for a mechanical job and for a board session's job (`--caller run:<id>`).
 * A job that names no model would take the model of the pool account it lands on, so a mechanical job and a run-caller's job get the default.
 * A Codex job never gets that default (it is a Claude model id): with no `--model` it runs the model Codex itself picks.
 */
export const jobModel = (job, config) => {
	const provider = jobProvider(config, job);
	// An OpenAI job never gets the Claude default either: its model is its own `--model`, else the source's.
	if (provider === "openai") return job.model ?? config.openai.model ?? undefined;
	return job.model ?? (provider !== "codex" && (job.kind === "mechanical" || isRunCaller(job.caller)) ? config.defaultModel : undefined) ?? undefined;
};

/**
 * Run one job. `d` holds every edge: config, keyWalk, fetch, exec, env, now, sleep, marker, readPoolList, signal,
 * events, lanes (overrides for tests), agentState.
 * @returns {Promise<{ exitCode, record, result, reason, reasonCode, intentId }>}
 * `reasonCode` (one of NO_LANE_REASONS) is set on exit 3, and on a job the service refused for a repository it does not hold.
 */
export async function runJob(job, d) {
	const { config } = d;
	const now = d.now ?? Date.now;
	const startedMs = now();
	const model = jobModel(job, config);
	const provider = jobProvider(config, job);
	const codexJob = provider !== "claude";
	const hash = requestHash({ ...job, model, ...(codexJob ? { provider } : {}) });
	let planned = [];
	const finish = async ({ final = null, attempts = [], exitCode, reason = null, reasonCode = null, result = null, settled = false, warning }) => {
		// Line 1 of a failed run that a stop signal reached: it names the signal and its time, and claims no sender. On the
		// refused path (stopped before any send) it comes before the words already there.
		if (exitCode !== EXIT.OK && exitCode !== EXIT.PENDING && d.signal?.aborted) {
			const at = d.signal.reason?.at ?? new Date(now()).toISOString();
			const line1 = `${config.name} got ${d.signal.reason?.message === "SIGINT" ? "SIGINT" : "SIGTERM"} at ${at} (a host restart or its caller)`;
			reason = exitCode === EXIT.REFUSED && reason ? `${line1}; ${reason}` : line1;
		}
		const record = buildRecord({ job, model, final, attempts, startedMs, nowMs: now(), exitCode, settled });
		if (settled) await markSettled(config, hash, now(), reason);
		// The run line also holds the job's permission mode (the program's default when it names none); the --json record keeps its fields.
		// A Codex job's run line and its one event line name the provider and how the job asked for it.
		const asked = codexJob ? { provider, provider_asked: job.providerAsked ?? "column" } : {};
		// A text job's line also holds what the credit-first count needs: how many credit keys its plan held and its logins in plan order.
		const textJob = isTextJob(job);
		const text = textJob ? { text: true, credit_keys: planned.filter((s) => s.lane === "credit" || s.lane === "batch").length, login_order: planned.filter((s) => s.lane === "pool" || (s.lane === "codex" && !s.key)).map((s) => s.account) } : {};
		await appendRun(config, { ...record, permission_mode: job.permissionMode ?? DEFAULT_MODE, ...asked, ...text }, now());
		if (textJob) {
			const line = textJobRecord({ job, record: { ...record, ...asked }, final, attempts, planned });
			try {
				appendState(textJobFile(config, now()), `${JSON.stringify(line)}\n`);
			} catch {}
		}
		if (codexJob) await (d.providerEvents ?? appendProviderEvent)(config.eventsDir, { caller: job.caller, provider, asked: asked.provider_asked, lane: record.lane, login: record.lane === "codex" && !final?.step.key ? record.account : null, key: record.key_item_id ?? (final?.step.key ? record.account : null), exitCode }, now());
		return { exitCode, record, result, reason, reasonCode, intentId: record.intent_id, ...(warning ? { warning } : {}) };
	};
	const prior = await settledRecently(config, hash, startedMs);
	if (prior) return finish({ exitCode: EXIT.SETTLED, reason: `an identical request settled at ${new Date(prior.at).toISOString()}` });
	const { steps, skipped, poolList, remoteCode, remoteUrls } = await gatherPlan(job, d);
	planned = steps;
	// Why the job service took no job, when it is the cause: it names the reason of a run that ends with no lane.
	let serviceCode = remoteCode;
	// The event names where the key's value came from (a secret adapter's name), never the value.
	const event = (fields) => (d.events ?? appendEvent)(config.eventsDir, { caller: job.caller, ...fields, ...(fields.key ? { keySource: d.keyWalk.sourceOf?.(fields.key) ?? null } : {}) }, now());
	const lanes = { credit: runCreditStep, batch: runBatchStep, agent: runAgent, pool: runPoolStep, remote: runRemote, codex: runCodexStep, openai: runOpenAIStep, ...d.lanes };
	const jobFull = { ...job, model, maxTokens: job.maxTokens ?? DEFAULT_MAX_TOKENS, maxTokensAsked: job.maxTokens, ...(remoteUrls ? { remoteUrls } : {}) };
	const attempts = [];
	let mayBeBilled = null;
	let rejected = null;
	const running = d.running ?? createPublisher(d);
	const queue = [...steps];
	while (queue.length > 0) {
		const step = queue.shift();
		if (d.signal?.aborted) break;
		if (mayBeBilled && step.lane !== "pool") continue;
		const lane = await publishedLane(lanes[step.lane], step, { d, running, job: jobFull, config });
		if (!lane) {
			attempts.push({ lane: step.lane, account: step.account, outcome: "unavailable", detail: "this lane is not in this copy" });
			continue;
		}
		const stepStartedMs = now();
		let verdict = await lane({ step, job: jobFull, d, event });
		if (step.lane === "remote" && verdict.code) serviceCode = verdict.code;
		if (step.lane === "pool" && verdict.outcome === "ok" && !job.noTools) await recordPoolUse({ d, before: poolList, account: step.account, startedMs: stepStartedMs });
		// A reply the caller cannot use: the pool asks once more, then the next lane gets the job. A key lane's reply was billed,
		// so it is recorded as billed with its cause, never as refused, and the run ends as a rejected reply if no later lane answers.
		for (let tries = step.lane === "pool" ? 1 : 0; verdict.outcome === "ok" && job.accept?.(verdict.text); tries--) {
			if (tries <= 0) {
				verdict = { ...verdict, outcome: BILLED_LANES.includes(step.lane) ? "billed" : "refused", detail: `reply rejected: ${job.accept(verdict.text)}` };
				rejected = { step, verdict };
				break;
			}
			verdict = await lane({ step, job: jobFull, d, event });
		}
		attempts.push({ lane: step.lane, account: verdict.key ?? verdict.account ?? step.account, outcome: verdict.outcome, ...(verdict.detail && verdict.outcome !== "ok" ? { detail: verdict.detail } : {}) });
		const final = { step, verdict };
		// A reset claim (the `reset` lane, given in `d.lanes`) frees an account: the pool gets the job on it.
		if (verdict.outcome === "claimed") {
			queue.unshift({ lane: "pool", account: verdict.account });
			continue;
		}
		if (verdict.outcome === "ok") {
			const cause = resultFailure(config, job, verdict);
			if (!cause) return finish({ final, attempts, exitCode: EXIT.OK, result: verdict.text ?? "", warning: verdict.warning });
			// A failed check ends the run: no later lane gets the job. A lane that may have billed settles; the others fail.
			if (BILLED_LANES.includes(step.lane) || mayBeBilled) return finish({ final, attempts, exitCode: EXIT.SETTLED, reason: mayBeBilled ? `${mayBeBilled.verdict.detail}; then ${cause}` : cause, settled: true });
			return finish({ final, attempts, exitCode: EXIT.FAILED, reason: cause });
		}
		if (verdict.outcome === "pending") return finish({ final, attempts, exitCode: EXIT.PENDING, reason: verdict.detail ?? "batch still processing" });
		if (verdict.outcome === "unknown") {
			// A job that may have changed something settles at once; a text or read-only job may finish on the pool.
			if (verdict.settled || !(isTextJob(job) || verdict.readOnly)) return finish({ final, attempts, exitCode: EXIT.SETTLED, reason: verdict.detail, settled: true });
			mayBeBilled = final;
			continue;
		}
		// A pool failure, or a job the service rejected, ends the run.
		if ((step.lane === "pool" || step.lane === "remote" || step.lane === "codex" || step.lane === "openai") && verdict.outcome === "error") {
			if (mayBeBilled) return finish({ final, attempts, exitCode: EXIT.SETTLED, reason: `${mayBeBilled.verdict.detail}; then ${verdict.detail}`, settled: true });
			return finish({ final, attempts, exitCode: EXIT.FAILED, reason: verdict.detail, reasonCode: verdict.code === "repo-not-listed" ? verdict.code : null });
		}
	}
	if (mayBeBilled) return finish({ final: mayBeBilled, attempts, exitCode: EXIT.SETTLED, reason: mayBeBilled.verdict.detail, settled: true });
	const why = [...skipped, ...attempts.map((a) => `${a.lane} ${a.account}: ${a.outcome}${a.detail ? ` (${a.detail})` : ""}`)].join("; ");
	if (rejected) return finish({ final: rejected, attempts, exitCode: EXIT.FAILED, reason: why });
	if (d.signal?.aborted) return finish({ attempts, exitCode: EXIT.REFUSED, reason: `stopped before any billable send${why ? `; ${why}` : ""}` });
	if (job.creditOnly) return finish({ attempts, exitCode: EXIT.FAILED, reason: why || "the credit could not serve this job" });
	return finish({ attempts, exitCode: EXIT.NO_LANE, reason: why || "no lane available", reasonCode: serviceCode ?? "accounts-full" });
}

/** The lanes whose answer was paid for by a key: a reply the caller cannot use there was billed, never refused. */
const BILLED_LANES = Object.freeze([...EVENT_LANES, "openai"]);

/** How long a key step may run: its lane's own deadline. */
function stepDeadlineMs(lane, job, config) {
	if (lane === "credit") return job.deadlineMs ?? creditDeadlineMs(config, job.maxTokens);
	if (lane === "batch") return job.batchTimeoutMs ?? DEFAULT_BATCH_TIMEOUT_MS;
	return job.timeoutMs ?? AGENT_TIMEOUT_MS;
}

/**
 * A key lane with the step's key turn taken once, each call published (running.mjs) from its start to its end on the key it
 * starts on; any other lane as it is.
 */
async function publishedLane(lane, step, { d, running, job, config }) {
	if (!lane || !EVENT_LANES.includes(step.lane)) return lane;
	const turned = { ...step, turn: await d.keyWalk.nextTurn?.() };
	const key = spreadKeys(turned.keys.map((id) => ({ id })), turned.turn, d.config.keyExpiry)[0]?.id ?? null;
	return async (args) => {
		const id = await running.start({ lane: step.lane, key, deadlineMs: stepDeadlineMs(step.lane, job, config) });
		try {
			return await lane({ ...args, step: turned });
		} finally {
			await running.end(id);
		}
	};
}

async function runCreditStep({ step, job, d, event }) {
	const { keys } = await d.keyWalk.creditKeys();
	const wanted = spreadKeys(keys.filter((k) => step.keys.includes(k.id)), step.turn, d.config.keyExpiry);
	return runCredit({ config: d.config, keys: wanted, keyWalk: d.keyWalk, job, fetch: d.fetch, marker: d.marker, event, signal: d.signal, sleep: d.sleep, ...(d.deadlineSignal ? { deadlineSignal: d.deadlineSignal } : {}) });
}

async function runBatchStep({ step, job, d, event }) {
	const { keys } = await d.keyWalk.creditKeys({ lane: "batch" });
	const wanted = spreadKeys(keys.filter((k) => step.keys.includes(k.id)), step.turn, d.config.keyExpiry);
	return runBatch({ config: d.config, keys: wanted, job, fetch: d.fetch, marker: d.marker, event, now: d.now, sleep: d.sleep, batchTimeoutMs: job.batchTimeoutMs, lockOpts: d.lockOpts });
}

/** The secret adapters of this run: the ones the command wired, else none (a key is read from Connect only, never from the environment). */
const NO_SECRETS = { name: "none", get: async () => null };
const secretsOf = (d) => d.secrets ?? NO_SECRETS;

async function runCodexStep({ step, job, d }) {
	return runCodex({ config: d.config, job, step, exec: d.exec, env: d.env, signal: d.signal, secrets: secretsOf(d) });
}

/** The OpenAI keys of one step, read through the secret adapters, starting at this job's turn; a name with no value is left out. */
async function runOpenAIStep({ step, job, d }) {
	const turn = await d.keyWalk?.nextTurn?.();
	const keys = [];
	for (const { id } of spreadKeys(step.keys.map((name) => ({ id: name })), turn)) {
		const value = plainValue(await secretsOf(d).get(id).catch(() => null));
		if (value) keys.push({ id, value });
	}
	return runOpenAI({ config: d.config, keys, job, fetch: d.fetch, marker: d.marker, signal: d.signal, sleep: d.sleep, ...(d.deadlineSignal ? { deadlineSignal: d.deadlineSignal } : {}) });
}

async function runPoolStep({ step, job, d }) {
	return runPool({ config: d.config, job, step, exec: d.exec, env: d.env, signal: d.signal, now: d.now });
}
