/**
 * src/engine/running.mjs: the credit-lane steps that run now, in `<stateDir>/credit-running.json` on the
 * production host, so a page can show a spinner while one runs.
 *
 * The file: `{ updated_at, jobs: [{ id, key, lane, started_at, deadline_at, host, pid }] }`. It is written atomically (a temp
 * file and a rename, mode 600) under its own lock, when a step starts and when it ends. Every write first prunes the crash
 * leftovers: a job of this host whose pid is gone, and a job of the other host whose deadline has passed.
 *
 * A reader counts a job as running when it is listed and either its host is the reader's own host and its pid is alive, or its
 * host is the other host and now is before its `deadline_at` (`isRunning`).
 *
 * On the production role the command writes the file itself. On the dev role with a job service, it posts the start and the
 * end to the service's `POST /credit-running`; the service hands the body to the command's `credit-running`, which writes it
 * with host "dev" (`applyRemote`). A failure to publish is ignored: it never blocks or fails the job.
 */
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { withLock } from "./lock.mjs";

export const RUNNING_FILE = "credit-running.json";
/** What a step's own deadline gets on top, so a slow end is not counted as a crash. */
export const RUNNING_GRACE_MS = 2 * 60_000;
/** A step's deadline is at most this long after its start (the longest batch wait is 12 hours). */
export const RUNNING_MAX_MS = 13 * 60 * 60_000;
export const RUNNING_LANES = Object.freeze(["credit", "batch", "agent", "api"]);
export const POST_TIMEOUT_MS = 5000;
export const MAX_BODY_BYTES = 4096;
const ID_RE = /^[0-9a-f]{12}$/;
const KEY_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
const HOSTS = ["production", "dev"];

export const runningFile = (stateDir) => path.join(stateDir, RUNNING_FILE);
export const newRunId = () => randomBytes(6).toString("hex");

/** True when a process with this pid exists on this host (EPERM counts: it exists, owned by another user). */
export function pidAlive(pid, kill = process.kill.bind(process)) {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		kill(pid, 0);
		return true;
	} catch (e) {
		return e?.code === "EPERM";
	}
}

/** The reader rule: listed, and (own host: pid alive) or (other host: before its deadline). */
export function isRunning(job, { host, now, alive = pidAlive }) {
	if (!job || typeof job !== "object") return false;
	if (job.host === host) return alive(job.pid);
	const deadline = Date.parse(job.deadline_at);
	return Number.isFinite(deadline) && now < deadline;
}

/** Why a job entry is not one this file may hold, or null. host is checked too. */
export function entryFault(job) {
	if (!job || typeof job !== "object" || Array.isArray(job)) return "the job is not an object";
	if (!ID_RE.test(job.id ?? "")) return "id must be 12 hex characters";
	if (job.key !== null && !KEY_RE.test(job.key ?? "")) return "key must be null or a key name";
	if (!RUNNING_LANES.includes(job.lane)) return `lane must be one of ${RUNNING_LANES.join(", ")}`;
	const start = Date.parse(job.started_at);
	const deadline = Date.parse(job.deadline_at);
	if (!Number.isFinite(start) || !Number.isFinite(deadline)) return "started_at and deadline_at must be times";
	if (!(deadline > start) || deadline - start > RUNNING_MAX_MS) return "deadline_at must be after started_at and at most 13 hours after it";
	if (job.pid !== null && !(Number.isInteger(job.pid) && job.pid > 0)) return "pid must be a positive whole number or null";
	if (!HOSTS.includes(job.host)) return "host must be production or dev";
	return null;
}

async function readJobs(file) {
	try {
		const body = JSON.parse(await fs.readFile(file, "utf8"));
		return Array.isArray(body?.jobs) ? body.jobs : [];
	} catch {
		return [];
	}
}

/**
 * Apply one change under the lock: `{ op: "start", job }` adds (or replaces) the job, `{ op: "end", id }` removes it. Every
 * write prunes first (a job that is not running by the reader rule, or not well formed). Returns the jobs written.
 * o: { host (this host), now, alive, lockOpts }.
 */
export async function applyRunning(file, change, { host, now = Date.now, alive = pidAlive, lockOpts } = {}) {
	return withLock(
		`${file}.lock`,
		async () => {
			const at = now();
			const kept = (await readJobs(file)).filter((j) => entryFault(j) === null && isRunning(j, { host, now: at, alive }));
			const id = change.op === "start" ? change.job.id : change.id;
			const jobs = kept.filter((j) => j.id !== id);
			if (change.op === "start") jobs.push(change.job);
			await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
			const tmp = `${file}.${process.pid}.${at}.tmp`;
			await fs.writeFile(tmp, `${JSON.stringify({ updated_at: new Date(at).toISOString(), jobs }, null, "\t")}\n`, { mode: 0o600 });
			await fs.rename(tmp, file);
			return jobs;
		},
		lockOpts,
	);
}

/**
 * The service side of `POST /credit-running`: one parsed body from the dev host, written with host "dev". Returns
 * `{ status, body }` (200, or 400 with the reason).
 */
export async function applyRemote(file, body, { now = Date.now, alive = pidAlive, lockOpts } = {}) {
	if (body?.op === "end") {
		if (!ID_RE.test(body.id ?? "")) return { status: 400, body: { ok: false, error: "id must be 12 hex characters" } };
		await applyRunning(file, { op: "end", id: body.id }, { host: "production", now, alive, lockOpts });
		return { status: 200, body: { ok: true } };
	}
	if (body?.op !== "start") return { status: 400, body: { ok: false, error: "op must be start or end" } };
	const job = { ...body.job, host: "dev" };
	const fault = entryFault(job);
	if (fault) return { status: 400, body: { ok: false, error: fault } };
	const { id, key, lane, started_at, deadline_at, pid, host } = job;
	await applyRunning(file, { op: "start", job: { id, key, lane, started_at, deadline_at, host, pid } }, { host: "production", now, alive, lockOpts });
	return { status: 200, body: { ok: true } };
}

/**
 * The command's publisher. `start({ lane, key, deadlineMs })` returns the step's id; `end(id)` removes it. Never throws.
 * d: { config (role, stateDir, remote, name), keyWalk (for the service token), fetch, now, lockOpts, pid }.
 */
export function createPublisher(d) {
	const now = d.now ?? Date.now;
	const role = d.config.role;
	const pid = d.pid ?? process.pid;
	const file = runningFile(d.config.stateDir);
	const remote = role === "dev" ? d.config.remote : null;
	let token;
	const post = async (body) => {
		if (!remote) return;
		if (token === undefined) token = (await d.keyWalk?.named?.(remote.tokenField)) ?? null;
		if (!token) return;
		await d.fetch(`${remote.url.replace(/\/+$/, "")}/credit-running`, {
			method: "POST",
			headers: { authorization: `Bearer ${token}`, "x-protocol-version": "1", "content-type": "application/json" },
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(POST_TIMEOUT_MS),
		});
	};
	const write = async (change) => {
		if (role === "production") await applyRunning(file, change, { host: "production", now, lockOpts: d.lockOpts });
		else await post(change);
	};
	return {
		async start({ lane, key = null, deadlineMs }) {
			const id = newRunId();
			const at = now();
			const job = { id, key, lane, started_at: new Date(at).toISOString(), deadline_at: new Date(at + Math.min(deadlineMs, RUNNING_MAX_MS - RUNNING_GRACE_MS) + RUNNING_GRACE_MS).toISOString(), host: role, pid };
			if (role === "dev") delete job.host;
			await write({ op: "start", job }).catch(() => {});
			return id;
		},
		async end(id) {
			await write({ op: "end", id }).catch(() => {});
		},
	};
}
