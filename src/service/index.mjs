/**
 * src/service/index.mjs: the job service (`poolshark serve`). Another machine's client (src/engine/remote.mjs) sends it a job;
 * this machine runs it with its own `run` command, so the job takes this machine's lanes.
 *
 * Routes (every one but /health needs the bearer token and protocol version 1):
 *   GET  /health                 { ok, draining }, plus { providers: ["claude", "codex"] } when this machine runs Codex jobs;
 *                                503 { ok: false, draining, failed: [why] } when git does not start, the claude program is
 *                                not found or cannot run, or the state folder cannot be written
 *   POST /run                    { jobId, kind, prompt, model?, timeoutMin?, caller?, repo?, branch?, permissionMode?, provider? } -> 202 { jobId, status }
 *   GET  /jobs/<id>              202 { jobId, status } while queued or running, then the stored { status, body };
 *                                with `?steps=1` both carry `steps`, the job's steps so far: [{ at, step }]
 *   POST /jobs/<id>/cancel       { state: "cancelled" | "already-done" }
 *   GET  /repos                  { repos: [names] }
 *   GET  /room                   { accounts, free }: the pool accounts this machine reads, and how many have room (null unread)
 *
 * The caller makes the job id. Each id is written to the state folder (an exclusive create) before the job starts, so an id
 * the service has seen is refused with 409 `{ seen: true }`, even after a restart: no job runs twice. A job a restart cut off
 * is stored as failed, never started again. A stop signal drains: new jobs get 503 `{ draining: true }`, running jobs finish.
 * A repository job runs in a fresh worktree of the clone `service.repos` names, with a pre-push hook that lets it push only
 * its own branch, never main or master, never a delete.
 */
import { timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { exec as defaultExec } from "../engine/exec.mjs";
import { roomOf } from "../engine/room.mjs";
import { stateFolder, writeState } from "../engine/state-file.mjs";
import { JOB_ID_PART, JOB_ID_RE, PROTOCOL_VERSION, REMOTE_MAX_TIMEOUT_MINUTES } from "../engine/remote.mjs";
import { BUILT_IN_KINDS } from "../engine/planner.mjs";
import { PROVIDERS } from "../engine/settings.mjs";

export const MAX_BODY_BYTES = 2 * 1024 * 1024;
export const RETRY_AFTER_S = 30;
const DEFAULT_TIMEOUT_MIN = 15;
const KILL_EXTRA_MS = 30_000;
const HEALTH_TTL_MS = 15_000;
const HEALTH_TIMEOUT_MS = 10_000;
const BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/;
const MODE_RE = /^[A-Za-z][A-Za-z-]*$/;
const CALLER_RE = /^[A-Za-z0-9._:/-]{1,80}$/;

/** The pre-push hook: stdin lines are `<local ref> <local sha> <remote ref> <remote sha>`. Only the job's branch, never a delete. */
export function prePushHook(branch) {
	return [
		"#!/bin/sh",
		`allowed="refs/heads/${branch}"`,
		"while read local_ref local_sha remote_ref remote_sha; do",
		'  case "$local_sha" in 0000000000000000000000000000000000000000) echo "push refused: a job never deletes a branch" >&2; exit 1;; esac',
		'  if [ "$remote_ref" != "$allowed" ]; then echo "push refused: this job may push only $allowed" >&2; exit 1; fi',
		"done",
		"exit 0",
		"",
	].join("\n");
}

/** Why a /run body cannot be taken (400 or 422 with the reason), or null. */
export function bodyError(body, repos, providers = ["claude"]) {
	if (body === null || typeof body !== "object" || Array.isArray(body)) return { status: 400, error: "the body must be one JSON object" };
	if (typeof body.jobId !== "string" || !JOB_ID_RE.test(body.jobId)) return { status: 400, error: "jobId must be 12 lower-case hex characters, made by the caller" };
	if (!BUILT_IN_KINDS.includes(body.kind)) return { status: 400, error: `kind must be one of ${BUILT_IN_KINDS.join(", ")}` };
	if (typeof body.prompt !== "string" || !body.prompt.trim()) return { status: 400, error: "prompt must be text" };
	if (body.model !== undefined && !(typeof body.model === "string" && /^[A-Za-z0-9._[\]-]+$/.test(body.model))) return { status: 400, error: "model must be a model id" };
	if (body.caller !== undefined && !(typeof body.caller === "string" && CALLER_RE.test(body.caller))) return { status: 400, error: "caller must be a short name" };
	if (body.timeoutMin !== undefined && !(Number.isInteger(body.timeoutMin) && body.timeoutMin >= 1 && body.timeoutMin <= REMOTE_MAX_TIMEOUT_MINUTES)) return { status: 400, error: `timeoutMin must be 1 to ${REMOTE_MAX_TIMEOUT_MINUTES}` };
	if (body.provider !== undefined && !providers.includes(body.provider)) return PROVIDERS.includes(body.provider) ? { status: 422, error: `this service runs no ${body.provider} jobs` } : { status: 400, error: `provider must be one of ${PROVIDERS.join(", ")}` };
	if ((body.repo === undefined) !== (body.branch === undefined)) return { status: 400, error: "repo and branch go together" };
	if (body.permissionMode !== undefined && (body.repo === undefined || !(typeof body.permissionMode === "string" && MODE_RE.test(body.permissionMode)))) return { status: 400, error: "permissionMode needs repo and branch, and a mode name" };
	if (body.repo !== undefined) {
		if (!Object.hasOwn(repos, body.repo)) return { status: 422, code: "repo-not-listed", error: `repo must be one of ${Object.keys(repos).join(", ") || "(none)"}` };
		if (!(typeof body.branch === "string" && BRANCH_RE.test(body.branch) && !body.branch.includes("..") && !["main", "master"].includes(body.branch))) return { status: 422, error: "branch must be a branch name other than main or master" };
	}
	return null;
}

/** The `run` arguments for one job. */
export function runArgs(body, worktree) {
	const args = ["run", "--kind", body.kind, "--json", "--caller", body.caller ?? "service"];
	if (body.model) args.push("--model", body.model);
	// Only a body that names Codex becomes a Codex job; any other body runs as a Claude job.
	if (body.provider === "codex") args.push("--provider", "codex");
	args.push("--timeout", String(body.timeoutMin ?? DEFAULT_TIMEOUT_MIN));
	if (worktree) args.push("--cwd", worktree, ...(body.permissionMode ? ["--permission-mode", body.permissionMode] : []));
	return args;
}

/** This machine's load: the 1-minute load average for each processor, and its free memory in megabytes. */
export const machineLoad = () => ({ load: os.loadavg()[0] / os.availableParallelism(), freeMemMb: os.freemem() / (1024 * 1024) });

/** Why this machine is over a limit of the `service` block (`maxLoad`, `minFreeMemMb`), in words, or null. */
export function overLimit(svc, m) {
	if (svc.maxLoad !== null && svc.maxLoad !== undefined && m.load > svc.maxLoad) return `the machine is over its load limit (${m.load.toFixed(2)} for each processor, limit ${svc.maxLoad})`;
	if (svc.minFreeMemMb !== null && svc.minFreeMemMb !== undefined && m.freeMemMb < svc.minFreeMemMb) return `the machine is under its free memory limit (${Math.round(m.freeMemMb)} MB free, limit ${svc.minFreeMemMb} MB)`;
	return null;
}

/** True when `program` (a path, or a name looked up on the PATH of `env`) is a file this process may run. */
export function canRun(program, env = process.env) {
	const runnable = (file) => {
		try {
			fs.accessSync(file, fs.constants.X_OK);
			return fs.statSync(file).isFile();
		} catch {
			return false;
		}
	};
	if (program.includes("/")) return runnable(program);
	return String(env.PATH ?? "").split(path.delimiter).some((dir) => dir !== "" && runnable(path.join(dir, program)));
}

/**
 * What a job needs from this machine: git starts, the claude program can run, and the state folder can be written. Returns
 * the list of what failed, in words (empty when all is well). Nothing here reads a secret. Claude is looked up, never
 * started: a start is a job's program start, and a job sent here starts its program once.
 */
export async function machineHealth({ config, stateDir = config.stateDir, env = process.env, exec = defaultExec }) {
	const failed = [];
	const git = await exec("git", ["--version"], { env, timeoutMs: HEALTH_TIMEOUT_MS }).catch(() => null);
	if (git?.code !== 0) failed.push("git does not start");
	if (!canRun(config.claudePath ?? "claude", env)) failed.push("claude cannot be run");
	const probe = path.join(stateDir, "service", `.health-${process.pid}`);
	try {
		writeState(probe, "ok\n");
		fs.rmSync(probe, { force: true });
	} catch {
		failed.push("the state folder cannot be written");
	}
	return failed;
}

/** A done job record is kept this long after it ended; after that its id is no longer seen (docs/job-runner.md). */
export const JOB_RECORD_KEEP_MS = 14 * 24 * 3600 * 1000;
const JOB_PRUNE_EVERY_MS = 6 * 3600 * 1000;

/**
 * The service. `deps`: config (with `service`), token, stateDir, command ([program, ...args] that starts this package's
 * command), env, exec, now, health (an async function that lists what a job would lack here; none means healthy) and
 * machine (this machine's load). Returns { server, handle, drain, idle, jobs }.
 */
export function createService({ config, token, stateDir = config.stateDir, command, env = process.env, exec = defaultExec, now = Date.now, readPoolList = async () => null, health = null, machine = machineLoad }) {
	const svc = config.service;
	const providers = config.codex && config.codexPath ? ["claude", "codex"] : ["claude"];
	const jobsDir = path.join(stateDir, "service", "jobs");
	stateFolder(jobsDir);
	const file = (id) => path.join(jobsDir, `${id}.json`);
	const write = (id, rec) => writeState(file(id), `${JSON.stringify(rec)}\n`);
	const read = (id) => {
		try {
			return JSON.parse(fs.readFileSync(file(id), "utf8"));
		} catch {
			return null;
		}
	};
	// A record a restart cut off is stored as failed: the job is never started again.
	for (const name of fs.readdirSync(jobsDir)) {
		const id = name.replace(/\.json$/, "");
		const rec = JOB_ID_RE.test(id) ? read(id) : null;
		if (rec && rec.state !== "done") write(id, { ...rec, state: "done", status: 200, body: { jobId: id, exitCode: 1, reason: "the job service restarted while this job ran; it was not started again" } });
	}
	const live = new Map(); // jobId -> { state, abort }
	/** One more step of a job, kept in its record: what the caller reads with `?steps=1`. */
	const step = (id, text) => {
		const rec = read(id);
		if (rec) write(id, { ...rec, steps: [...(rec.steps ?? []), { at: new Date(now()).toISOString(), step: text }] });
	};
	// The health answer is kept for a short time, so a caller that asks often starts no program each time.
	let healthAt = null;
	let healthFailed = [];
	const unhealthy = async () => {
		if (!health) return [];
		if (healthAt === null || now() - healthAt >= HEALTH_TTL_MS) {
			healthFailed = await health().catch((e) => [`the health check failed: ${String(e?.message ?? e).slice(0, 100)}`]);
			healthAt = now();
		}
		return healthFailed;
	};
	let draining = false;
	let onIdle = null;
	const want = Buffer.from(String(token));
	const authorized = (req) => {
		const got = Buffer.from(String(req.headers.authorization ?? "").replace(/^Bearer /, ""));
		return got.length === want.length && timingSafeEqual(got, want);
	};
	const git = (args, opts = {}) => exec("git", args, { env: { ...env, GIT_TERMINAL_PROMPT: "0" }, timeoutMs: 120_000, ...opts });

	async function prepare(body, id) {
		const clone = svc.repos[body.repo];
		step(id, `fetching branch ${body.branch} of ${body.repo}`);
		const fetched = await git(["-C", clone, "-c", "core.hooksPath=/dev/null", "fetch", "origin", body.branch]);
		if (fetched.code !== 0) return { error: `branch ${body.branch} could not be fetched from ${body.repo}` };
		const dir = path.join(os.tmpdir(), `poolshark-job-${id}`);
		const added = await git(["-C", clone, "-c", "core.hooksPath=/dev/null", "worktree", "add", "--detach", dir, "FETCH_HEAD"]);
		if (added.code !== 0) return { error: `a worktree of ${body.repo} could not be made` };
		const hooks = path.join(stateDir, "service", "hooks", id);
		stateFolder(hooks);
		fs.writeFileSync(path.join(hooks, "pre-push"), prePushHook(body.branch), { mode: 0o700 });
		step(id, "the checkout is ready");
		const brief = `Push branch: ${body.branch}. This is the only branch you may push; push with \`git push origin HEAD:${body.branch}\`.\nWork path: ${dir}. Do all work there.\n\n`;
		return { dir, hooks, brief, cleanup: () => git(["-C", clone, "worktree", "remove", "--force", dir]).then(() => fs.rmSync(hooks, { recursive: true, force: true })) };
	}

	async function runOne(body) {
		const id = body.jobId;
		const ac = new AbortController();
		live.set(id, { state: "queued", abort: () => ac.abort() });
		let done;
		let work = null;
		try {
			if (body.repo) {
				work = await prepare(body, id);
				if (work.error) throw Object.assign(new Error(work.error), { plain: true });
			}
			if (ac.signal.aborted) throw Object.assign(new Error("cancelled"), { plain: true });
			live.get(id).state = "running";
			write(id, { ...read(id), state: "running" });
			step(id, "running");
			const childEnv = work ? { ...env, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: work.hooks } : env;
			const r = await exec(command[0], [...command.slice(1), ...runArgs(body, work?.dir)], { env: childEnv, input: `${work?.brief ?? ""}${body.prompt}`, timeoutMs: (body.timeoutMin ?? DEFAULT_TIMEOUT_MIN) * 60_000 + KILL_EXTRA_MS, signal: ac.signal });
			let rec = null;
			try {
				rec = JSON.parse(r.stdout);
			} catch {}
			done = { jobId: id, exitCode: r.aborted || r.timedOut ? 1 : (r.code ?? 1), result: rec?.result ?? null, reason: r.aborted ? "cancelled" : r.timedOut ? "the job ran past its timeout" : (rec?.reason ?? (rec ? null : String(r.stderr).slice(-300) || null)), lane: rec?.lane ?? null, account: rec?.account ?? null, model: rec?.model ?? null };
		} catch (e) {
			done = { jobId: id, exitCode: 1, reason: e.plain ? e.message : `the job could not start: ${String(e?.message ?? e).slice(0, 200)}` };
		} finally {
			await work?.cleanup?.().catch(() => {});
		}
		// The slot is freed whatever the final write does: a throwing write must not leave the id in `live`.
		try {
			step(id, done.exitCode === 0 ? "done" : `ended: ${String(done.reason ?? `exit ${done.exitCode}`).slice(0, 200)}`);
			write(id, { ...read(id), state: "done", status: 200, body: done, endedAt: new Date(now()).toISOString() });
		} finally {
			live.delete(id);
			if (live.size === 0) onIdle?.();
		}
	}

	/** Removes done records that ended more than JOB_RECORD_KEEP_MS ago; returns how many. A record in `live` is never touched. */
	const prune = () => {
		let removed = 0;
		for (const name of fs.readdirSync(jobsDir)) {
			const id = name.replace(/\.json$/, "");
			if (!JOB_ID_RE.test(id) || live.has(id)) continue;
			const rec = read(id);
			const ended = Date.parse(rec?.endedAt ?? "");
			if (rec?.state === "done" && now() - ended > JOB_RECORD_KEEP_MS) {
				fs.rmSync(file(id), { force: true });
				removed++;
			}
		}
		return removed;
	};
	prune();

	const send = (res, status, json, headers = {}) => {
		res.writeHead(status, { "content-type": "application/json", ...headers });
		res.end(JSON.stringify(json));
	};

	function readBody(req) {
		return new Promise((resolve) => {
			let size = 0;
			const chunks = [];
			req.on("data", (c) => {
				size += c.length;
				if (size <= MAX_BODY_BYTES) chunks.push(c);
			});
			req.on("end", () => resolve(size > MAX_BODY_BYTES ? { tooBig: true } : { text: Buffer.concat(chunks).toString("utf8") }));
			req.on("error", () => resolve({ text: "" }));
		});
	}

	async function handle(req, res) {
		const url = new URL(req.url, "http://service");
		if (req.method === "GET" && url.pathname === "/health") {
			const failed = await unhealthy();
			return failed.length ? send(res, 503, { ok: false, draining, failed }) : send(res, 200, { ok: true, draining, ...(providers.length > 1 ? { providers } : {}) });
		}
		if (!authorized(req)) return send(res, 401, { error: "the token is wrong" });
		const version = Number(req.headers["x-protocol-version"] ?? PROTOCOL_VERSION);
		if (version !== PROTOCOL_VERSION) return send(res, 426, { error: "this service serves protocol version 1" });
		if (req.method === "GET" && url.pathname === "/repos") return send(res, 200, { repos: Object.keys(svc.repos) });
		if (req.method === "GET" && url.pathname === "/room") {
			const list = await readPoolList().catch(() => null);
			const accounts = Array.isArray(list?.accounts) ? list.accounts : null;
			return send(res, 200, { accounts: accounts?.length ?? null, free: accounts ? accounts.filter((a) => roomOf(a).eligible).length : null });
		}
		const m = new RegExp(`^/jobs/(${JOB_ID_PART})(/cancel)?$`).exec(url.pathname);
		if (m && req.method === "GET" && !m[2]) {
			const rec = read(m[1]);
			if (!rec) return send(res, 404, { error: "no such job" });
			const steps = url.searchParams.get("steps") === "1" ? { steps: rec.steps ?? [] } : {};
			if (rec.state !== "done") return send(res, 202, { jobId: m[1], status: live.get(m[1])?.state ?? rec.state, ...steps });
			return send(res, rec.status, { ...rec.body, ...steps });
		}
		if (m && req.method === "POST" && m[2]) {
			const rec = read(m[1]);
			if (!rec) return send(res, 404, { error: "no such job" });
			const job = live.get(m[1]);
			if (!job) return send(res, 200, { state: "already-done" });
			job.abort();
			return send(res, 200, { state: "cancelled" });
		}
		if (req.method === "POST" && url.pathname === "/run") {
			const raw = await readBody(req);
			if (raw.tooBig) return send(res, 413, { error: `the body is over ${MAX_BODY_BYTES} bytes` });
			let body;
			try {
				body = JSON.parse(raw.text);
			} catch {
				return send(res, 400, { error: "the body is not JSON" });
			}
			const bad = bodyError(body, svc.repos, providers);
			if (bad) return send(res, bad.status, { error: bad.error, ...(bad.code ? { code: bad.code } : {}) });
			if (read(body.jobId)) return send(res, 409, { seen: true, jobId: body.jobId, error: "this job id was seen before; the job is not run again" });
			if (draining) return send(res, 503, { draining: true, error: "the service is stopping" }, { "retry-after": String(RETRY_AFTER_S) });
			if (live.size >= svc.maxConcurrent) return send(res, 429, { error: "the service is at capacity" }, { "retry-after": String(RETRY_AFTER_S) });
			// A machine over its own limit takes no new job; the jobs it runs go on. The job is not seen, so it may be sent again.
			const busy = overLimit(svc, machine());
			if (busy) return send(res, 429, { code: "machine-busy", error: busy }, { "retry-after": String(RETRY_AFTER_S) });
			try {
				// The exclusive create is the one place an id becomes seen: a second request with it gets 409 here.
				const at = new Date(now()).toISOString();
				writeState(file(body.jobId), `${JSON.stringify({ jobId: body.jobId, state: "queued", at, steps: [{ at, step: "queued" }] })}\n`, { exclusive: true });
			} catch {
				return send(res, 409, { seen: true, jobId: body.jobId, error: "this job id was seen before; the job is not run again" });
			}
			runOne(body).catch(() => {}); // runOne stores its own failure; a failed write leaves the record for the next restart
			return send(res, 202, { jobId: body.jobId, status: "queued" });
		}
		return send(res, 404, { error: "no such route" });
	}

	const server = http.createServer((req, res) => {
		handle(req, res).catch((e) => send(res, 500, { error: String(e?.message ?? e).slice(0, 200) }));
	});
	/** Stop taking jobs; resolves once every running job has ended. */
	const drain = () => {
		draining = true;
		return live.size === 0 ? Promise.resolve() : new Promise((resolve) => (onIdle = resolve));
	};
	return { server, handle, drain, prune, jobs: live };
}

/** `serve`: listen until the signal aborts, then drain and close. Resolves with the exit code. */
export async function serve({ config, token, command, signal, stderr, env, exec, readPoolList, health = () => machineHealth({ config, env, exec }) }) {
	if (!config.service) {
		stderr(`[${config.name}] serve needs a "service" block in the config (port and tokenField)\n`);
		return 2;
	}
	if (!token) {
		stderr(`[${config.name}] the service token ${config.service.tokenField} could not be read\n`);
		return 1;
	}
	const s = createService({ config, token, command, env, exec, readPoolList, health });
	const pruning = setInterval(() => {
		try {
			s.prune();
		} catch {}
	}, JOB_PRUNE_EVERY_MS);
	pruning.unref();
	await new Promise((resolve, reject) => {
		s.server.once("error", reject);
		s.server.listen(config.service.port, config.service.host, resolve);
	});
	// `update` sends this process the stop signal after a switch: it drains, and its supervisor starts the new version.
	const pidFile = path.join(config.stateDir, "service", "serve.pid");
	writeState(pidFile, `${process.pid}\n`);
	stderr(`[${config.name}] job service listening on ${config.service.host}:${s.server.address().port}\n`);
	await new Promise((resolve) => (signal?.aborted ? resolve() : signal?.addEventListener("abort", resolve, { once: true })));
	stderr(`[${config.name}] job service draining\n`);
	clearInterval(pruning);
	await s.drain();
	await new Promise((resolve) => s.server.close(resolve));
	fs.rmSync(pidFile, { force: true });
	return 0;
}
