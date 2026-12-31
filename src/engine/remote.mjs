/**
 * src/engine/remote.mjs: the client of the job service, on with the dev role only (settings drops the
 * remote service for any other role, so the production host never posts to its own service).
 *
 * A job is submitted and its answer asked for by job id, so a long job never hangs on one request: a service that says so
 * on /version holds each request until the job ends (20 seconds at most), any other is asked after 1, 2, 4 ... seconds.
 * A stopped client stops the job it sent; `run --detach` returns once the service took the job, and `collect <job-id>` reads it later. A repository job (--repo and --branch) runs only here. The token is read
 * through the key walk (handed, else one vault read). The remote protocol has its own version, sent with every
 * request; a service that refuses an old client answers 426, and the client says to rerun the installer.
 * Safeguards that only a local run can honour (--deny-settings, --disallowed-tools, --env-allow, --cwd without a
 * repository, --allowed-tools, --add-dir) are refused here, never dropped. --max-tokens and --text-only go only to a
 * service whose /version lists them.
 */
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { preSocketError } from "./messages.mjs";
import { BUILT_IN_KINDS } from "./planner.mjs";

export const PROTOCOL_VERSION = 1;
export const REMOTE_MAX_TIMEOUT_MINUTES = 120;
const REMOTE_WAIT_GRACE_MS = 2 * 60 * 1000;
const POLL_TIMEOUT_MS = 30_000;
/** The longest wait between two questions about a job, and the longest a service is asked to hold one. */
const POLL_MS = 20_000;
const POLL_FIRST_MS = 1000;
/** A stopped client has this long in all to stop the job it sent; an id not known there yet is asked again this often. */
const STOP_LIMIT_MS = 5000;
const STOP_RETRY_MS = 250;
const DRAIN_MAX_WAIT_S = 60;
/** A refused connection is the service between two processes (a restart takes seconds): asked again this often, this many times. */
const RESTART_RETRY_S = 5;
const RESTART_RETRIES = 3;
const CAPACITY_RETRIES = 3;
export const JOB_ID_PART = "[0-9a-f]{12}";
export const JOB_ID_RE = new RegExp(`^${JOB_ID_PART}$`);

/** A new job id, made by the caller: 12 hex characters. The service refuses an id it has seen, so a job never runs twice. */
export const newJobId = () => randomBytes(6).toString("hex");
const OUTDATED = "the job service does not serve this client's protocol version; rerun the installer";

/** Why a job cannot go to the job service, or null. */
export function remoteBlockReason(job) {
	if (!BUILT_IN_KINDS.includes(job.kind)) return `the job service takes only ${BUILT_IN_KINDS.join(", ")} jobs`;
	if (job.resume) return "--resume names a session on this machine";
	if (job.noTools) return "the job service cannot switch tools off";
	if (job.denySettings || job.disallowedTools || job.envAllow) return "the job service cannot take --deny-settings, --disallowed-tools or --env-allow";
	if (job.cwd && !job.repo) return "--cwd names a folder on this machine; use --repo and --branch for a repository job";
	if (job.permissionMode && !job.repo) return "a permission mode needs --repo and --branch";
	if (job.allowedTools || job.addDir) return "the job service cannot take --allowed-tools or --add-dir";
	if (job.maxTokens !== undefined && job.repo) return "the job service takes --max-tokens only for a job with no repository";
	if (job.timeoutMs !== undefined && job.timeoutMs > REMOTE_MAX_TIMEOUT_MINUTES * 60_000) return `--timeout is over ${REMOTE_MAX_TIMEOUT_MINUTES} minutes`;
	return null;
}

const GIT_PUSH_RE = /\bgit\s+push\b/;
/** What may close a branch name in a sentence and is no part of it: quotes, a backtick, brackets, bold marks, a full stop. */
const CLOSING_MARKS_RE = /[`"'’”»)\]}>*\\.,;:!?…]+$/;
const QUOTED_RE = /"[^"\n]*"|“[^”\n]*”|(?<![A-Za-z0-9])'[^'\n]*'(?![A-Za-z0-9])/g;

/**
 * The brief without the text it only quotes: fenced blocks, `>` lines, and a quoted span that holds a whole `git push`.
 * A quoted refspec stays, so `git push origin "HEAD:main"` is still read.
 */
function ownWords(prompt) {
	let fence = null;
	const lines = String(prompt)
		.split("\n")
		.filter((line) => {
			const mark = /^\s*(```|~~~)/.exec(line)?.[1];
			if (fence) {
				if (mark === fence) fence = null;
				return false;
			}
			fence = mark ?? null;
			return !fence && !/^\s*>/.test(line);
		});
	return lines.join("\n").replace(QUOTED_RE, (span) => (GIT_PUSH_RE.test(span) ? "" : span));
}

/**
 * True when the `git push` at `index` starts a command, not a sentence about one: it opens its line (after a prompt or
 * list mark), follows a backtick, a shell separator, a colon or "then"/"run", and no "not", "never" or "don't" comes first on its line.
 */
function isCommandPosition(text, index) {
	const before = text.slice(text.lastIndexOf("\n", index - 1) + 1, index);
	if (/\b(?:not|never|no|don'?t|cannot|can'?t|won'?t|without)\b/i.test(before.split(/[.;:!?]\s/).pop())) return false;
	return /^\s*(?:[$#>]\s*|[-*+]\s+|\d+[.)]\s+)*$/.test(before) || /(?:`|(?:;|&&|\|\||\||\()\s*|:\s|\b(?:then|run|runs|running|and|finally)\s)$/i.test(before);
}

/**
 * A --repo job may push only to its own branch: a brief with a `git push` command to anywhere else is refused before it
 * runs. Only commands are read, never prose or quoted text; the push guard still stops any other push during the job.
 */
export function otherBranchPushRefusal(prompt, branch) {
	const text = ownWords(prompt);
	for (const m of text.matchAll(/\bgit\s+push\b([^\n`;&|]*)/g)) {
		if (!isCommandPosition(text, m.index)) continue;
		// A shell redirection (`2>`, `>>`, `<`, with or without a space before the file) is no branch.
		const args = m[1].replace(/(?:(?<=\s)\d+)?(?:>>?|<)\s*\S*/g, " ").split(/\s+/).filter((t) => t && !t.startsWith("-"));
		for (const spec of args.slice(1)) {
			const dest = spec.replace(CLOSING_MARKS_RE, "").replace(/^\+/, "").split(":").pop().replace(/^refs\/heads\//, "").replace(/^["'<]/, "");
			if (dest && dest !== "HEAD" && dest !== branch) return `the brief asks to push to branch ${dest}, but this job may push only to ${branch}; name that one branch and nothing else`;
		}
	}
	return null;
}

/** The job service's /health: `{ reachable, draining, failed? }`. A draining service answers 200 but takes no job; one that is not ready answers 503 with what failed. A stop (`signal`) ends the request at once. */
export async function serviceHealth(url, fetch, signal) {
	try {
		const timeout = AbortSignal.timeout(4000);
		const res = await fetch(`${url}/health`, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
		const json = await res.json();
		const reachable = res.status === 200 && json?.ok === true;
		// `providers` is the service's own word: one that names none runs Claude jobs only.
		const failed = !reachable && Array.isArray(json?.failed) ? json.failed.filter((f) => typeof f === "string") : [];
		return { reachable, draining: reachable && json.draining === true, providers: reachable && Array.isArray(json.providers) ? json.providers : ["claude"], ...(failed.length ? { failed } : {}) };
	} catch {
		// No answer, or one that is not the service's JSON: the caller reports it as not reachable.
		return { reachable: false, draining: false };
	}
}

/**
 * The job service's /version: `{ waits, callOptions, refused? }`, or null when it did not answer. `waits`: it can hold a
 * question about a job until the job ends. `callOptions`: the options it honours for a job with no repository. An older
 * service names neither. `refused` is the verdict of a wrong token or an old client.
 */
async function serviceVersion(d, remote) {
	try {
		const res = await d.fetch(`${remote.url}/version`, { headers: serviceHeaders(remote.token), signal: requestSignal(d) });
		const json = await res.json().catch(() => null);
		const ok = res.status === 200;
		return {
			waits: ok && json?.waits === true,
			callOptions: ok && Array.isArray(json?.callOptions) ? json.callOptions : [],
			...(res.status === 401 || res.status === 426 ? { refused: remoteVerdict(res.status, json) } : {}),
		};
	} catch {
		return null;
	}
}

/** The options the caller asked for that a service must say it honours: its name for each, and the flag. */
function askedOptions(job) {
	return [...(job.maxTokens !== undefined ? [["maxTokens", "--max-tokens"]] : []), ...(job.textOnly && !job.autoText ? [["textOnly", "--text-only"]] : [])];
}

/**
 * Which of `urls` honour the options this job asked for: `{ urls }`, or `{ block, code }` when none does. Null when the
 * job asked for none, so nothing is read.
 */
export async function optionUrls(job, d, urls) {
	const asked = askedOptions(job);
	if (asked.length === 0) return null;
	const base = await remoteFor(d);
	if (!base) return { block: "the job service token could not be read", code: "no-token" };
	const versions = await Promise.all(urls.map((url) => serviceVersion(d, { ...base, url })));
	const fit = urls.filter((_, i) => asked.every(([name]) => versions[i]?.callOptions.includes(name)));
	if (fit.length > 0) return { urls: fit };
	const up = versions.filter(Boolean);
	if (up.length === 0) return { block: "the job service cannot be reached", code: "unreachable" };
	if (up.every((v) => v.refused)) return { block: up[0].refused.detail, code: up[0].refused.code };
	return { block: `the job service does not take ${asked.map(([, flag]) => flag).join(" and ")}`, code: null };
}

/** The service machines and their token: `{ url, urls, token }` (`url` is the first of `urls`), or null when the token cannot be read. */
export async function remoteFor(d) {
	const r = d.config.remote;
	if (!r) return null;
	const token = await d.keyWalk.named(r.tokenField);
	const urls = r.urls ?? [r.url];
	return token ? { url: urls[0], urls, token } : null;
}

/**
 * The service machine that holds a job (several are listed): the first that knows the id. With one machine, that one. A
 * machine that does not answer is skipped; when none knows the id, the first is returned and its own answer tells why.
 */
export async function locateJob(d, remote, jobId) {
	if (remote.urls.length < 2) return remote;
	for (const url of remote.urls) {
		try {
			const res = await d.fetch(`${url}/jobs/${jobId}`, { headers: serviceHeaders(remote.token), signal: requestSignal(d) });
			if (res.status !== 404) return { ...remote, url };
		} catch {
			// Not reachable: the job may be there, but this machine cannot say.
		}
	}
	return remote;
}

/** The headers every job service request carries: the token, the protocol version and, for a body, its type. */
export const serviceHeaders = (token, json = false) => ({ authorization: `Bearer ${token}`, "x-protocol-version": String(PROTOCOL_VERSION), ...(json ? { "content-type": "application/json" } : {}) });
/** A request's signal: the poll timeout, ended at once by the caller's stop (SIGTERM) when there is one. */
const requestSignal = (d) => (d.signal ? AbortSignal.any([d.signal, AbortSignal.timeout(POLL_TIMEOUT_MS)]) : AbortSignal.timeout(POLL_TIMEOUT_MS));
/** A request error in one word: the system code (ECONNREFUSED), else the error's name; a stop is "stopped". A DOMException's numeric code is never shown. */
const short = (e) => {
	if (e?.name === "AbortError") return "stopped";
	const code = e?.cause?.code ?? e?.code;
	return String(typeof code === "string" ? code : (e?.name ?? "network error"));
};

const TOKEN_COUNTS = ["input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"];
const isCount = (n) => Number.isFinite(n) && n >= 0;

/** The model, token counts and cost of a finished job, as far as the service gave them. */
function reported(json) {
	return {
		usage: Object.fromEntries(TOKEN_COUNTS.filter((k) => isCount(json.usage?.[k])).map((k) => [k, json.usage[k]])),
		...(isCount(json.cost) ? { costUsd: json.cost } : {}),
		...(typeof json.model === "string" && json.model ? { model: json.model } : {}),
	};
}

/** True for the service's refusal of a repository it does not hold (an older service names it only in its words). */
const repoNotListed = (status, json) => status === 422 && (json?.code === "repo-not-listed" || /^repo must be one of /.test(String(json?.error ?? "")));

/**
 * A service answer (a /run reply, or a finished job's stored one) as a lane verdict. A verdict that leaves the job with no
 * lane there carries `code`, one of NO_LANE_REASONS.
 */
export function remoteVerdict(status, json) {
	const said = typeof json?.error === "string" ? `: ${json.error.slice(0, 200)}` : "";
	if (status === 426) return { outcome: "unavailable", code: "unreachable", detail: OUTDATED };
	if (status === 401) return { outcome: "unavailable", code: "no-token", detail: "the job service refused the token" };
	if (status === 429) return { outcome: "unavailable", code: "accounts-full", detail: json?.code === "machine-busy" ? `the job service machine is busy${said}` : "the job service is at capacity" };
	if (repoNotListed(status, json)) return { outcome: "error", code: "repo-not-listed", detail: `the job service rejected the job${said}` };
	if ([400, 408, 413, 422].includes(status)) return { outcome: "error", detail: `the job service rejected the job${said}` };
	if (status !== 200 || json === null || typeof json !== "object") return { outcome: "unavailable", code: "unreachable", detail: `the job service answered ${status}${said}` };
	const common = { account: json.account ?? null, jobId: json.jobId ?? null, ...reported(json) };
	if (json.exitCode === 0) return { outcome: "ok", text: typeof json.result === "string" ? json.result : "", ...common };
	if (json.exitCode === 3) return { outcome: "unavailable", code: "accounts-full", detail: `the job service has no lane with room${json.reason ? ` (${String(json.reason).slice(0, 200)})` : ""}`, ...common };
	return { outcome: "error", detail: json.reason ? String(json.reason).slice(0, 300) : `the job failed on the service (exit ${json.exitCode})`, ...common };
}

/**
 * Ask for a detached job until it finishes or `deadline` passes. Every outcome is settled: the job exists there.
 * `onRunning` is called once, when the service first says the job started; a pending outcome carries the last `state`
 * the service named ("queued" or "running"), or null when it named none.
 */
export async function pollJob(d, remote, jobId, deadline, { onRunning } = {}) {
	const now = d.now ?? Date.now;
	const sleep = d.sleep ?? abortableSleep(d.signal);
	const stopped = { outcome: "error", jobId, aborted: true, detail: "stopped" };
	let state = null;
	let toldRunning = false;
	let toldUnread = false;
	let toldSteps = 0;
	// Unknown until the service was asked; a job that is done at the first question needs no answer to it.
	let waits;
	let pause = POLL_FIRST_MS;
	// The service's steps for this job, each told once as it comes: the caller reads how the job goes.
	const tell = (json) => {
		const steps = Array.isArray(json?.steps) ? json.steps : [];
		for (const s of steps.slice(toldSteps)) if (typeof s?.step === "string") d.stderr?.(`[${d.config.name}] job ${jobId}: ${s.step.slice(0, 200)}\n`);
		toldSteps = Math.max(toldSteps, steps.length);
	};
	for (;;) {
		if (d.signal?.aborted) return stopped;
		let res = null;
		const askedAt = now();
		const waitMs = waits ? Math.min(POLL_MS, Math.max(0, Math.floor(deadline - askedAt))) : 0;
		try {
			res = await d.fetch(`${remote.url}/jobs/${jobId}?steps=1${waitMs > 0 ? `&waitMs=${waitMs}` : ""}`, { headers: serviceHeaders(remote.token), signal: requestSignal(d) });
		} catch {
			// Unreachable for now: the job keeps running there, so ask again.
		}
		// The time in the 404 line is the time of this poll, not the time the job was lost.
		if (res?.status === 404) return { outcome: "error", jobId, laneLost: true, detail: `the job service has no job ${jobId}: it finished over a day ago, or was lost in a restart (polled at ${new Date(now()).toISOString()})` };
		if (res && res.status !== 202) {
			const json = await res.json().catch(() => null);
			if (res.status === 401 || res.status === 426) return { ...remoteVerdict(res.status, json), outcome: "error", jobId };
			if (json?.jobId === jobId) tell(json);
			if (json?.jobId === jobId) return { ...remoteVerdict(res.status, json), ...(res.status !== 200 ? { outcome: "error" } : {}), jobId, finished: true, messages: Array.isArray(json.messages) ? json.messages : [], answer: { status: res.status, json } };
		}
		if (res?.status === 202) {
			let said = null;
			try {
				const json = await res.json();
				said = json?.status;
				tell(json);
			} catch (err) {
				if (!toldUnread) d.stderr?.(`[${d.config.name}] the state of job ${jobId} could not be read: ${err.message}\n`);
				toldUnread = true;
			}
			state = said === "queued" || said === "running" ? said : null;
			if (state === "running" && !toldRunning) {
				toldRunning = true;
				onRunning?.();
			}
		}
		const left = deadline - now();
		if (left <= 0) return { outcome: "pending", jobId, state, detail: `job ${jobId} has not been read back yet` };
		waits ??= (await serviceVersion(d, remote))?.waits;
		if (d.signal?.aborted) return stopped;
		// The service held the last question, or can hold the next one: ask at once. One that answers early is not trusted to.
		if (waits && res?.status === 202 && (waitMs === 0 || now() - askedAt >= waitMs / 2)) continue;
		await sleep(Math.min(pause, left));
		pause = Math.min(pause * 2, POLL_MS);
		if (d.signal?.aborted) return stopped;
	}
}

/** A sleep that ends early when the signal aborts. */
function abortableSleep(signal) {
	return (ms) => delay(ms, undefined, { signal }).catch(() => {});
}

/** Stop a job this client sent, because the client itself was stopped. `cut`: the send had no answer, so the id may not be known there yet. */
async function stopSent(d, remote, jobId, { cut = false } = {}) {
	const signal = AbortSignal.timeout(STOP_LIMIT_MS);
	let r;
	for (;;) {
		r = await jobAction(d, remote, jobId, "cancel", undefined, signal);
		if (!cut || r.status !== 404 || signal.aborted) break;
		await delay(STOP_RETRY_MS);
	}
	const n = d.config.name;
	const state = r.status === 200 ? r.json?.state : null;
	if (state === "cancelled") d.stderr?.(`[${n}] job ${jobId} was stopped on the job service\n`);
	else if (state === "already-done") d.stderr?.(`[${n}] job ${jobId} had already ended; read it with: ${n} collect ${jobId}\n`);
	else d.stderr?.(`[${n}] job ${jobId} could not be stopped (${r.error ?? `the job service answered ${r.status}`}); stop it with: ${n} cancel ${jobId}\n`);
}

/**
 * The remote lane's step: submit with the caller's job id, then poll. A stop signal is held until the sent job is stopped.
 * The job may run on this machine instead only when the service never acknowledged it (no 202): unreachable, restarting,
 * at capacity, or a refusal before it took the job. Once acknowledged, or once the request left with no answer, the job is
 * the service's: never another lane. An id the service has seen (409) is never sent again.
 */
export async function runRemote({ job, d }) {
	const release = d.holdStop?.();
	try {
		return await sendJob({ job, d });
	} finally {
		release?.();
	}
}

async function sendJob({ job, d }) {
	const base = await remoteFor(d);
	if (!base) return { outcome: "unavailable", code: "no-token", detail: "the job service token could not be read" };
	const jobId = job.jobId ?? newJobId();
	// Several service machines: each is tried in turn while it did not take the job. Only the last one is waited on.
	const failed = [];
	// A Codex job goes only to the machines whose /health listed codex, a job with call options to those that honour them.
	const urls = job.remoteUrls ? base.urls.filter((u) => job.remoteUrls.includes(u)) : base.urls;
	for (const [i, url] of urls.entries()) {
		const last = i === urls.length - 1;
		const v = await submitTo({ job, d, remote: { ...base, url }, jobId, patient: last });
		if (v.outcome !== "unavailable" || last) return failed.length && v.outcome === "unavailable" ? { ...v, detail: `${v.detail} (${failed.length} other service machine${failed.length > 1 ? "s" : ""} did not take it: ${failed.join("; ")})` } : v;
		failed.push(v.detail);
	}
	return { outcome: "unavailable", code: "unreachable", detail: "no job service machine is listed" };
}

/** The submit and poll against one service machine. `outcome: "unavailable"` means that machine did not take the job. */
async function submitTo({ job, d, remote, jobId: ownId, patient }) {
	const sleep = d.sleep ?? abortableSleep(d.signal);
	// The service took no job yet, so a stop during a wait sends nothing more.
	const notSent = { outcome: "unavailable", detail: "stopped before the job was sent again" };
	let jobId = ownId;
	const body = { protocol: PROTOCOL_VERSION, jobId, kind: job.kind, prompt: job.system ? `${job.system}\n\n${job.prompt}` : job.prompt, detach: true };
	if (job.model) body.model = job.model;
	if (job.timeoutMs !== undefined) body.timeoutMin = Math.ceil(job.timeoutMs / 60_000);
	// Only a job that asked for Codex names a provider; gatherPlan sends it only to a service whose /health lists codex.
	if (job.provider === "codex") body.provider = "codex";
	if (job.caller) body.caller = job.caller;
	// `maxTokens` is always set by now (the router's default); only the caller's own number is sent.
	if (job.maxTokensAsked !== undefined) body.maxTokens = job.maxTokensAsked;
	if (job.textOnly && !job.autoText) body.textOnly = true;
	if (job.repo) Object.assign(body, { repo: job.repo, branch: job.branch, ...(job.permissionMode ? { permissionMode: job.permissionMode } : {}) });
	const post = async () => {
		try {
			const res = await d.fetch(`${remote.url}/run`, { method: "POST", headers: serviceHeaders(remote.token, true), body: JSON.stringify(body), signal: requestSignal(d) });
			return { res, json: await res.json().catch(() => null) };
		} catch (e) {
			if (preSocketError(e)) return { early: { outcome: "unavailable", code: "unreachable", detail: `the job service is unreachable (${short(e)})` }, refused: short(e) === "ECONNREFUSED" };
			return { early: { outcome: "unknown", settled: true, jobId, detail: `no answer from the job service after the request left (${short(e)}); the job may be running there: read it with ${d.config.name} collect ${jobId}` } };
		}
	};
	// A send that a stop cut off may have arrived: the job is stopped there too.
	const ended = async (verdict) => {
		if (verdict.outcome === "unknown" && d.signal?.aborted && !job.detach) await stopSent(d, remote, jobId, { cut: true });
		return verdict;
	};
	let { early, res, json, refused } = await post();
	// A refused token is read a second time, past any kept copy: a token that was rotated since the first read works then. Once only.
	if (res?.status === 401 && d.keyWalk.reread) {
		const fresh = await d.keyWalk.reread(d.config.remote.tokenField);
		if (fresh && fresh !== remote.token) {
			remote = { ...remote, token: fresh };
			({ early, res, json, refused } = await post());
		}
	}
	for (let retry = 1; patient && refused && retry <= RESTART_RETRIES; retry++) {
		await sleep(RESTART_RETRY_S * 1000);
		if (d.signal?.aborted) return notSent;
		({ early, res, json, refused } = await post());
	}
	if (early) return ended(early);
	if (res.status === 503 && json?.draining === true) {
		const waitS = Number.parseInt(res.headers.get("retry-after") ?? "", 10);
		if (!patient || !(waitS >= 1 && waitS <= DRAIN_MAX_WAIT_S)) return { outcome: "unavailable", code: "draining", detail: "the job service is restarting" };
		await sleep(waitS * 1000);
		if (d.signal?.aborted) return notSent;
		({ early, res, json } = await post());
		if (early) return ended(early);
		if (res.status === 503) return { outcome: "unavailable", code: "draining", detail: "the job service is still restarting" };
	}
	for (let retry = 1; patient && res.status === 429 && retry <= CAPACITY_RETRIES; retry++) {
		await sleep(Math.min(Math.max(Number.parseInt(res.headers.get("retry-after") ?? "", 10) || 30, 1), 60) * 1000);
		if (d.signal?.aborted) return notSent;
		({ early, res, json } = await post());
		if (early) return ended(early);
	}
	// The service has seen this id: the job was sent before, so it is never run again here or there.
	if (res.status === 409 && json?.seen === true) return { outcome: "unknown", settled: true, jobId, detail: `the job service has already seen job ${jobId}; read it with ${d.config.name} collect ${jobId}` };
	if (res.status !== 202) return remoteVerdict(res.status, json);
	// A service that makes its own job ids names the one it gave in its answer: that id is the job there, so it is the one polled.
	if (typeof json?.jobId === "string" && json.jobId && json.jobId !== jobId) jobId = json.jobId;
	// A batch is a cheaper, slower way the caller allows, not one it needs: the job runs, and the caller is told how.
	if (job.batchable || job.batchTimeoutMs !== undefined) d.stderr?.(`[${d.config.name}] job ${jobId} runs now, not as a batch: the job service has no batch lane, so --batchable and --batch-timeout do nothing there\n`);
	if (job.detach) return { outcome: "pending", jobId, intentId: jobId, detail: `job ${jobId} was sent detached` };
	d.stderr?.(`[${d.config.name}] job ${jobId} is queued on the job service until it starts; stopping this command stops the job; if the command is lost, read it with: ${d.config.name} collect ${jobId}\n`);
	const v = await pollJob(d, remote, jobId, (d.now ?? Date.now)() + (job.timeoutMs ?? 15 * 60_000) + REMOTE_WAIT_GRACE_MS, { onRunning: () => d.stderr?.(`[${d.config.name}] job ${jobId} is running on the job service\n`) });
	if (v.outcome === "pending") return { ...v, intentId: jobId };
	// A stop after the submit: the job is stopped there and may have used tokens, so this settles; runJob names the signal on line 1.
	if (v.aborted) {
		await stopSent(d, remote, jobId);
		return { outcome: "unknown", settled: true, detail: "stopped" };
	}
	// A finished job with a reason failed there (exit 1); a lost or unreadable one is unknown.
	if (v.outcome === "error") return v.finished ? { ...v, settled: true } : { ...v, outcome: "unknown", settled: true };
	// An acknowledged job that found no lane there ends here: it never runs on this machine too.
	if (v.outcome === "unavailable") return { ...v, outcome: "error" };
	return v;
}

/** POST to a job's action (`cancel`). `{ status, json }`, or `{ error }` when unreachable. `signal` replaces the request's own time limit and stop. */
export async function jobAction(d, remote, jobId, action, body, signal = requestSignal(d)) {
	try {
		const res = await d.fetch(`${remote.url}/jobs/${jobId}/${action}`, { method: "POST", headers: serviceHeaders(remote.token, Boolean(body)), ...(body ? { body: JSON.stringify(body) } : {}), signal });
		return { status: res.status, json: await res.json().catch(() => null) };
	} catch (e) {
		return { error: `the job service is unreachable (${short(e)})` };
	}
}

/** A --repo job needs its branch on the remote: no upstream, or commits not pushed, is refused. Never echoes the remote address. */
export async function checkRepoBranch(cwd, branch, d) {
	const git = async (...args) => {
		const r = await d.exec("git", ["-C", cwd, ...args], { env: d.env, timeoutMs: 30_000 });
		return { ok: r.code === 0, out: String(r.stdout ?? "").trim() };
	};
	if (!(await git("rev-parse", "--is-inside-work-tree")).ok) return { ok: false, reason: "this folder is not a git repository; run from a clone of the repository or pass --cwd" };
	if (!(await git("rev-parse", "--verify", "--quiet", `refs/heads/${branch}`)).ok) return { ok: true };
	if (!(await git("rev-parse", "--abbrev-ref", "--symbolic-full-name", `${branch}@{u}`)).ok) return { ok: false, reason: `branch ${branch} has not been pushed (no upstream); push it first` };
	const ahead = await git("rev-list", "--count", `${branch}@{u}..${branch}`);
	if (!ahead.ok || ahead.out !== "0") return { ok: false, reason: `branch ${branch} has commits that are not pushed yet; push it first` };
	return { ok: true };
}

/** A --repo dry run asks GET /repos and gives the live call's refusal when the repository is not served; null otherwise. */
export async function remoteRepoRefusal(job, d) {
	if (!job.repo) return null;
	const remote = await remoteFor(d);
	if (!remote) return null;
	try {
		const res = await d.fetch(`${remote.url}/repos`, { headers: serviceHeaders(remote.token), signal: requestSignal(d) });
		const repos = res.status === 200 ? (await res.json().catch(() => null))?.repos : null;
		if (!Array.isArray(repos) || !repos.every((r) => typeof r === "string") || repos.includes(job.repo)) return null;
		return `the job service rejected the job: repo must be one of ${repos.join(", ")}`;
	} catch {
		return null;
	}
}
