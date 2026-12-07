/**
 * src/engine/remote.mjs: the client of the job service, on with the dev role only (settings drops the
 * remote service for any other role, so the production host never posts to its own service).
 *
 * A job is submitted detached and its answer polled with short requests by job id, so a long job never hangs on one
 * request; `collect <job-id>` reads it later. A repository job (--repo and --branch) runs only here. The token is read
 * through the key walk (handed, else one vault read). The remote protocol has its own version, sent with every
 * request; a service that refuses an old client answers 426, and the client says to rerun the installer.
 * Safeguards that only a local run can honour (--deny-settings, --disallowed-tools, --env-allow, --cwd without a
 * repository, --allowed-tools, --add-dir) are refused here, never dropped.
 */
import { preSocketError } from "./messages.mjs";

export const PROTOCOL_VERSION = 1;
export const REMOTE_MAX_TIMEOUT_MINUTES = 120;
export const REMOTE_WAIT_GRACE_MS = 2 * 60 * 1000;
export const POLL_TIMEOUT_MS = 30_000;
export const POLL_MS = 20_000;
export const DRAIN_MAX_WAIT_S = 60;
/** A refused connection is the service between two processes (a restart takes seconds): asked again this often, this many times. */
export const RESTART_RETRY_S = 5;
export const RESTART_RETRIES = 3;
export const CAPACITY_RETRIES = 3;
export const JOB_ID_RE = /^[0-9a-f]{12}$/;
export const DECISION_REMOTE_TIMEOUT_MS = 3 * 60 * 1000;
// A decision waits on its one request for the service's own limit plus the grace, as the earlier client did.
export const DECISION_REMOTE_WAIT_MS = DECISION_REMOTE_TIMEOUT_MS + REMOTE_WAIT_GRACE_MS;
// The kinds the job service takes.
export const SERVICE_KINDS = Object.freeze(["mechanical", "judgment", "decision"]);
// The person-only first push of a new repository. Not in SERVICE_KINDS, so `run` never sends it; only `seed` does (runSeed).
export const SEED_KIND = "seed-repository";
// A seed answer with one of these is the service's own refusal, with its reason: never "unavailable, try another lane".
export const SEED_ERROR_STATUSES = Object.freeze([403, 409, 422, 500, 502]);
// A seed's wait: the service's own job limit (15 minutes, the leak check included) plus the grace.
export const SEED_WAIT_MS = 15 * 60_000 + REMOTE_WAIT_GRACE_MS;
const OUTDATED = "the job service does not serve this client's protocol version; rerun the installer";

/** Why a job cannot go to the job service, or null. */
export function remoteBlockReason(job) {
	if (job.decisionPayload !== undefined) return null;
	if (!SERVICE_KINDS.includes(job.kind)) return `the job service takes only ${SERVICE_KINDS.join(", ")} jobs`;
	if (job.noTools) return "the job service cannot switch tools off";
	if (job.denySettings || job.disallowedTools || job.envAllow) return "the job service cannot take --deny-settings, --disallowed-tools or --env-allow";
	if (job.cwd && !job.repo) return "--cwd names a folder on this machine; use --repo and --branch for a repository job";
	if (job.permissionMode && !job.repo) return "a permission mode needs --repo and --branch";
	if (job.allowedTools || job.addDir) return "the job service cannot take --allowed-tools or --add-dir";
	if (job.timeoutMs !== undefined && job.timeoutMs > REMOTE_MAX_TIMEOUT_MINUTES * 60_000) return `--timeout is over ${REMOTE_MAX_TIMEOUT_MINUTES} minutes`;
	return null;
}

const GIT_PUSH_RE = /\bgit\s+push\b/;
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
 * A --repo job may push only to its own branch: a brief with a `git push` command to anywhere else is refused before it
 * runs. Only commands are read, never prose or quoted text; the push guard still stops any other push during the job.
 */
export function otherBranchPushRefusal(prompt, branch) {
	for (const m of ownWords(prompt).matchAll(/\bgit\s+push\b([^\n`;&|]*)/g)) {
		const args = m[1].split(/\s+/).filter((t) => t && !t.startsWith("-"));
		for (const spec of args.slice(1)) {
			const dest = spec.replace(/^\+/, "").split(":").pop().replace(/^refs\/heads\//, "").replace(/^["'<]|["'>.,]$/g, "");
			if (dest && dest !== "HEAD" && dest !== branch) return `the brief asks to push to branch ${dest}, but this job may push only to ${branch}; name that one branch and nothing else`;
		}
	}
	return null;
}

/** The job service's /health: `{ reachable, draining }`. A draining service answers 200 but takes no job. */
export async function serviceHealth(url, fetch) {
	try {
		const res = await fetch(`${url.replace(/\/+$/, "")}/health`, { signal: AbortSignal.timeout(4000) });
		const json = await res.json();
		const reachable = res.status === 200 && json?.ok === true;
		return { reachable, draining: reachable && json.draining === true };
	} catch {
		// No answer, or one that is not the service's JSON: the caller reports it as not reachable.
		return { reachable: false, draining: false };
	}
}

/** The service and its token: `{ url, token }`, or null when the token cannot be read. */
export async function remoteFor(d) {
	const r = d.config.remote;
	if (!r) return null;
	const token = await d.keyWalk.named(r.tokenField);
	return token ? { url: r.url.replace(/\/+$/, ""), token } : null;
}

const headers = (remote, json = false) => ({ authorization: `Bearer ${remote.token}`, "x-protocol-version": String(PROTOCOL_VERSION), ...(json ? { "content-type": "application/json" } : {}) });
const short = (e) => String(e?.cause?.code ?? e?.code ?? e?.name ?? "network error");

/** A service answer (a /run reply, or a finished job's stored one) as a lane verdict. */
export function remoteVerdict(status, json) {
	const said = typeof json?.error === "string" ? `: ${json.error.slice(0, 200)}` : "";
	if (status === 426) return { outcome: "unavailable", detail: OUTDATED };
	if (status === 401) return { outcome: "unavailable", detail: "the job service refused the token" };
	if (status === 429) return { outcome: "unavailable", detail: "the job service is at capacity" };
	if ([400, 408, 413, 422].includes(status)) return { outcome: "error", detail: `the job service rejected the job${said}` };
	if (status !== 200 || json === null || typeof json !== "object") return { outcome: "unavailable", detail: `the job service answered ${status}${said}` };
	const common = { account: json.account ?? null, jobId: json.jobId ?? null, usage: {} };
	if (json.exitCode === 0) return { outcome: "ok", text: typeof json.result === "string" ? json.result : "", ...common };
	if (json.exitCode === 3) return { outcome: "unavailable", detail: `the job service has no lane with room${json.reason ? ` (${String(json.reason).slice(0, 200)})` : ""}`, ...common };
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
	for (;;) {
		if (d.signal?.aborted) return stopped;
		let res = null;
		try {
			const timeout = AbortSignal.timeout(POLL_TIMEOUT_MS);
			res = await d.fetch(`${remote.url}/jobs/${jobId}`, { headers: headers(remote), signal: d.signal ? AbortSignal.any([timeout, d.signal]) : timeout });
		} catch {
			// Unreachable for now: the job keeps running there, so ask again.
		}
		// The time in the 404 line is the time of this poll, not the time the job was lost.
		if (res?.status === 404) return { outcome: "error", jobId, laneLost: true, detail: `the job service has no job ${jobId}: it finished over a day ago, or was lost in a restart (polled at ${new Date(now()).toISOString()})` };
		if (res && res.status !== 202) {
			const json = await res.json().catch(() => null);
			if (res.status === 401 || res.status === 426) return { ...remoteVerdict(res.status, json), outcome: "error", jobId };
			if (json?.jobId === jobId) return { ...remoteVerdict(res.status, json), ...(res.status !== 200 ? { outcome: "error" } : {}), jobId, finished: true, messages: Array.isArray(json.messages) ? json.messages : [], answer: { status: res.status, json } };
		}
		if (res?.status === 202) {
			let said = null;
			try {
				said = (await res.json())?.status;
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
		await sleep(Math.min(POLL_MS, left));
		if (d.signal?.aborted) return stopped;
	}
}

/** A sleep that ends early when the signal aborts. */
function abortableSleep(signal) {
	return (ms) =>
		new Promise((resolve) => {
			if (signal?.aborted) return resolve();
			const done = () => {
				clearTimeout(timer);
				signal?.removeEventListener("abort", done);
				resolve();
			};
			const timer = setTimeout(done, ms);
			signal?.addEventListener("abort", done, { once: true });
		});
}

/**
 * The remote lane's step: submit detached, then poll. A decision is not detached: it waits on one request.
 * A failure after the submit left (a timeout, an abort) may have started the job there: settled, never another lane.
 */
export async function runRemote({ job, d }) {
	const remote = await remoteFor(d);
	if (!remote) return { outcome: "unavailable", detail: "the job service token could not be read" };
	const sleep = d.sleep ?? abortableSleep(d.signal);
	// The service took no job yet, so a stop during a wait sends nothing more.
	const notSent = { outcome: "unavailable", detail: "stopped before the job was sent again" };
	const decision = job.decisionPayload !== undefined;
	const body = decision ? { protocol: PROTOCOL_VERSION, kind: "decision", prompt: job.decisionPayload, ...(job.sourceRepo ? { sourceRepo: job.sourceRepo } : {}) } : { protocol: PROTOCOL_VERSION, kind: job.kind, prompt: job.system ? `${job.system}\n\n${job.prompt}` : job.prompt, detach: true };
	if (job.model) body.model = job.model;
	if (job.timeoutMs !== undefined && !decision) body.timeoutMin = Math.ceil(job.timeoutMs / 60_000);
	if (job.repo) Object.assign(body, { repo: job.repo, branch: job.branch, ...(job.permissionMode ? { permissionMode: job.permissionMode } : {}) });
	const post = async () => {
		try {
			const res = await d.fetch(`${remote.url}/run`, { method: "POST", headers: headers(remote, true), body: JSON.stringify(body), signal: AbortSignal.timeout(decision ? DECISION_REMOTE_WAIT_MS : POLL_TIMEOUT_MS) });
			return { res, json: await res.json().catch(() => null) };
		} catch (e) {
			if (preSocketError(e)) return { early: { outcome: "unavailable", detail: `the job service is unreachable (${short(e)})` }, refused: short(e) === "ECONNREFUSED" };
			return { early: { outcome: "unknown", settled: true, detail: `no answer from the job service after the request left (${short(e)}); the job may be running there` } };
		}
	};
	let { early, res, json, refused } = await post();
	for (let retry = 1; refused && retry <= RESTART_RETRIES; retry++) {
		await sleep(RESTART_RETRY_S * 1000);
		if (d.signal?.aborted) return notSent;
		({ early, res, json, refused } = await post());
	}
	if (early) return early;
	if (res.status === 503 && json?.draining === true) {
		const waitS = Number.parseInt(res.headers.get("retry-after") ?? "", 10);
		if (!(waitS >= 1 && waitS <= DRAIN_MAX_WAIT_S)) return { outcome: "unavailable", detail: "the job service is restarting" };
		await sleep(waitS * 1000);
		if (d.signal?.aborted) return notSent;
		({ early, res, json } = await post());
		if (early) return early;
		if (res.status === 503) return { outcome: "unavailable", detail: "the job service is still restarting" };
	}
	for (let retry = 1; res.status === 429 && retry <= CAPACITY_RETRIES; retry++) {
		await sleep(Math.min(Math.max(Number.parseInt(res.headers.get("retry-after") ?? "", 10) || 30, 1), 60) * 1000);
		if (d.signal?.aborted) return notSent;
		({ early, res, json } = await post());
		if (early) return early;
	}
	if (res.status !== 202) {
		const v = remoteVerdict(res.status, json);
		// A decision's answer comes on this request; a refusal that is not an allowed answer moves on.
		return decision && v.outcome === "error" && res.status === 200 ? { ...v, outcome: "unavailable" } : v;
	}
	const jobId = typeof json?.jobId === "string" && JOB_ID_RE.test(json.jobId) ? json.jobId : null;
	if (!jobId) return { outcome: "unknown", settled: true, detail: "the job service accepted the job but returned no job id" };
	d.stderr?.(`[${d.config.name}] job ${jobId} is queued on the job service until it starts; if this process stops, read it with: ${d.config.name} collect ${jobId}\n`);
	const v = await pollJob(d, remote, jobId, (d.now ?? Date.now)() + (job.timeoutMs ?? 15 * 60_000) + REMOTE_WAIT_GRACE_MS, { onRunning: () => d.stderr?.(`[${d.config.name}] job ${jobId} is running on the job service\n`) });
	if (v.outcome === "pending") return { ...v, intentId: jobId };
	// A stop (SIGTERM) after the submit: the job runs there, so this settles; runJob names the signal on line 1.
	if (v.aborted) return { outcome: "unknown", settled: true, detail: "stopped" };
	// A finished job with a reason failed there (exit 1); a lost or unreadable one is unknown.
	if (v.outcome === "error") return v.finished ? { ...v, settled: true } : { ...v, outcome: "unknown", settled: true };
	return v;
}

/**
 * A seed answer (the /run reply, or the finished job's stored one): `{ ok: true, repo, branch, commit, commits }` on state
 * "seeded", else `{ ok: false, state, status, reason }` with the service's own reason (a 400, 403 or 409 is a refusal).
 */
export function seedVerdict(status, json) {
	if (status === 200 && json?.state === "seeded") return { ok: true, repo: json.repo ?? null, branch: json.branch ?? null, commit: json.commit ?? null, commits: json.commits ?? null };
	const said = typeof json?.error === "string" && json.error ? json.error.slice(0, 300) : null;
	const refused = [400, 403, 409].includes(status) || json?.state === "refused";
	if (status === 400 || SEED_ERROR_STATUSES.includes(status)) return { ok: false, state: refused ? "refused" : "failed", status, reason: said ?? `the job service answered ${status}` };
	if (status === 200) return { ok: false, state: refused ? "refused" : "failed", status, reason: said ?? `the job service answered state ${String(json?.state ?? "none").slice(0, 40)}, not seeded` };
	return { ok: false, state: "failed", status, reason: remoteVerdict(status, json).detail };
}

/**
 * The seed command: POST one seed-repository job (caller "owner", detached), then poll it with pollJob. Never retried and
 * never moved to another lane: a seed has no other lane. A failure after the request left may have started it there.
 */
export async function runSeed(d, { repo, source, branch }) {
	const remote = await remoteFor(d);
	if (!remote) return { ok: false, state: "failed", status: null, reason: "the job service token could not be read; nothing was sent" };
	const body = { protocol: PROTOCOL_VERSION, kind: SEED_KIND, repo, caller: "owner", source, branch, detach: true };
	let res;
	let json;
	try {
		res = await d.fetch(`${remote.url}/run`, { method: "POST", headers: headers(remote, true), body: JSON.stringify(body), signal: AbortSignal.timeout(POLL_TIMEOUT_MS) });
		try {
			json = await res.json();
		} catch {
			json = null; // the service answered with no JSON body: the status line below says what that means
		}
	} catch (e) {
		if (preSocketError(e)) return { ok: false, state: "failed", status: null, reason: `the job service is unreachable (${short(e)}); nothing was sent` };
		return { ok: false, state: "unknown", status: null, reason: `no answer from the job service after the request left (${short(e)}); the seed may be running there` };
	}
	if (res.status !== 202) return seedVerdict(res.status, json);
	const jobId = typeof json?.jobId === "string" && JOB_ID_RE.test(json.jobId) ? json.jobId : null;
	if (!jobId) return { ok: false, state: "unknown", status: 202, reason: "the job service accepted the seed but returned no job id" };
	d.stderr?.(`[${d.config.name}] seed job ${jobId} is accepted by the job service\n`);
	const v = await pollJob(d, remote, jobId, (d.now ?? Date.now)() + SEED_WAIT_MS);
	if (v.answer) return { ...seedVerdict(v.answer.status, v.answer.json), jobId };
	return { ok: false, state: v.outcome === "pending" ? "pending" : "unknown", status: null, jobId, reason: v.detail ?? `seed job ${jobId} could not be read` };
}

/** POST to a job's action (`cancel` or `message`). `{ status, json }`, or `{ error }` when unreachable. */
export async function jobAction(d, remote, jobId, action, body) {
	try {
		const res = await d.fetch(`${remote.url}/jobs/${jobId}/${action}`, { method: "POST", headers: headers(remote, Boolean(body)), ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(POLL_TIMEOUT_MS) });
		return { status: res.status, json: await res.json().catch(() => null) };
	} catch (e) {
		return { error: `the job service is unreachable (${short(e)})` };
	}
}

/** Why a message cannot go to a job: the service refuses API-credit and decision jobs, which cannot read one. */
export function messageRefusal(status) {
	return (
		{
			404: "the job service has no such job",
			409: "the job is not running, or cannot read messages (an API-credit or decision job)",
			413: "the message is over 4096 bytes",
			401: "the job service refused the token",
			426: OUTDATED,
		}[status] ?? `the job service answered ${status}`
	);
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
		const res = await d.fetch(`${remote.url}/repos`, { headers: headers(remote), signal: AbortSignal.timeout(POLL_TIMEOUT_MS) });
		const repos = res.status === 200 ? (await res.json().catch(() => null))?.repos : null;
		if (!Array.isArray(repos) || !repos.every((r) => typeof r === "string") || repos.includes(job.repo)) return null;
		return `the job service rejected the job: repo must be one of ${repos.join(", ")}`;
	} catch {
		return null;
	}
}
