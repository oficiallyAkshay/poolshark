/**
 * src/engine/cli.mjs: the command line. The command's name and help text come from the config object;
 * this file names neither. The wrapping bin calls entry(rawConfig, providers).
 *
 * Commands in this file: help, api, keys, run, collect, decide (and run --kind decision), status, wait, cancel, message,
 * self-test. Exit codes are EXIT in settings.mjs.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runApi, writeSyncAll } from "./api.mjs";
import { parseDuration, parseRunArgs, MAX_BATCH_TIMEOUT_MS } from "./args.mjs";
import { exec as defaultExec } from "./exec.mjs";
import { createKeyWalk, redactLine, scrubKeys } from "./keys.mjs";
import { collectIntent, collectOldBatch, INTENT_ID_RE } from "../runners/batch.mjs";
import { childEnv } from "../runners/pool.mjs";
import { buildDecisionSpec, decideJob, FALLBACK_MAX_TOKENS, parseDecideArgs, providerAllowed } from "./decide.mjs";
import { appendEvent } from "./events.mjs";
import { allSpent, probeAll } from "./probe.mjs";
import { DEFAULT_MODE, heldSession, isRunCaller, widening } from "./caller-guard.mjs";
import { autoTextOnly, isTextJob } from "./planner.mjs";
import { batchRoom } from "./room.mjs";
import { appendRun, buildRecord, gatherPlan, jobModel, poolUsePerJob, resultFailure, runJob } from "./router.mjs";
import { checkRepoBranch, JOB_ID_RE, jobAction, messageRefusal, otherBranchPushRefusal, pollJob, REMOTE_MAX_TIMEOUT_MINUTES, remoteFor, remoteRepoRefusal } from "./remote.mjs";
import { EXIT, helpText, loadConfig } from "./settings.mjs";
import { selfTest, selfTestLine } from "./selftest.mjs";
import { collectStatus, renderStatus } from "./status.mjs";

export const STDIN_OPTIONAL_WAIT_MS = 300;
export const POOL_LIST_TIMEOUT_MS = 30_000;

/**
 * Read stdin. `optional`: a prompt was given, so an open pipe nobody writes to must not hang the job; stop when
 * nothing has arrived after STDIN_OPTIONAL_WAIT_MS. A terminal is never read.
 */
export function readStdin(stream, { optional = false, waitMs = STDIN_OPTIONAL_WAIT_MS } = {}) {
	if (stream.isTTY) return Promise.resolve("");
	return new Promise((resolve) => {
		let data = "";
		let started = false;
		const finish = () => {
			clearTimeout(timer);
			stream.off("data", onData);
			stream.off("end", finish);
			stream.off("error", finish);
			stream.pause();
			resolve(data);
		};
		const onData = (chunk) => {
			started = true;
			data += chunk;
		};
		const timer = optional
			? setTimeout(() => {
					if (!started) finish();
				}, waitMs)
			: null;
		stream.setEncoding?.("utf8");
		stream.on("data", onData);
		stream.on("end", finish);
		stream.on("error", finish);
	});
}

/** The account list as the account-switch tool prints it, read with a key-free environment; null when unreadable. */
export async function readPoolList({ config, exec, env }) {
	if (!config.cswapPath) return null;
	const r = await exec(config.cswapPath, ["list", "--json"], { env: childEnv(config, env), timeoutMs: POOL_LIST_TIMEOUT_MS });
	if (r.code !== 0) return null;
	try {
		const parsed = JSON.parse(r.stdout);
		return Array.isArray(parsed?.accounts) ? parsed : null;
	} catch {
		return null;
	}
}

/** A --deny-settings file holds one JSON object with only a `permissions` block. Returns an error line or null. */
export function denySettingsError(text) {
	let parsed;
	try {
		parsed = JSON.parse(text);
	} catch {
		return "--deny-settings is not JSON";
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return "--deny-settings must be one JSON object";
	const keys = Object.keys(parsed);
	if (keys.length !== 1 || keys[0] !== "permissions") return "--deny-settings may hold only a permissions block";
	return null;
}

/**
 * Run one command. Returns the exit code.
 * @param {string[]} argv
 * @param {object} o
 * @param {object} o.config     a loadConfig result
 * @param {object} o.deps       { vault, fetch, env, now, sleep, signal, keyWalk?, lockOpts? }
 * @param {object} o.io         { stdout(text|bytes): Promise, stderr(text), marker(text) sync, stdin(): Promise<string> }
 */
export async function main(argv, { config, deps = {}, io: rawIo }) {
	const [command, ...rest] = argv;
	const env = deps.env ?? process.env;
	const keyWalk = deps.keyWalk ?? createKeyWalk({ config, vault: deps.vault ?? null, env, now: deps.now, lockOpts: deps.lockOpts });
	// Every stderr line is scrubbed of the key values this call walked and of any credential shape.
	const io = { ...rawIo, stderr: (text) => rawIo.stderr(redactLine(text, keyWalk.seenValues?.() ?? [])) };
	const fetch = deps.fetch ?? globalThis.fetch;
	const usage = (why) => {
		io.stderr(`[${config.name}] ${why}\n${helpText(config)}\n`);
		return EXIT.USAGE;
	};
	if (command === undefined) return usage("a command is needed");
	const beforePrompt = argv.indexOf("--") < 0 ? argv : argv.slice(0, argv.indexOf("--"));
	if (command === "help" || beforePrompt.some((a) => a === "--help" || a === "-h")) {
		await io.stdout(`${helpText(config)}\n`);
		return EXIT.OK;
	}
	if (command === "api") {
		// The origin is fixed: no flag and no environment value can move it.
		if (rest.length > 0) return usage("api takes no arguments; the envelope comes on stdin");
		return runApi({ config, keyWalk, input: await io.stdin(), fetch, write: io.stdout, marker: io.marker, signal: deps.signal, now: deps.now, sleep: deps.sleep, lockOpts: deps.lockOpts });
	}
	if (command === "keys") {
		const stray = rest.find((a) => a !== "--json");
		if (stray !== undefined) return usage(`unknown argument ${stray}`);
		const answer = allSpent(await probeAll({ config, keyWalk, fetch, now: deps.now }));
		await io.stdout(rest.includes("--json") ? `${JSON.stringify(answer)}\n` : `${answer === null ? "not every key is spent" : `every key is spent${answer.until ? ` until ${answer.until}` : ""}`}\n`);
		return EXIT.OK;
	}
	const ctx = { config, deps, io, env, keyWalk, fetch, usage };
	if (command === "decide") return decideCommand(rest, ctx);
	if (command === "run") {
		const end = rest.indexOf("--") < 0 ? rest.length : rest.indexOf("--");
		if (rest.slice(0, end).some((a, i) => a === "--kind=decision" || (a === "--kind" && rest[i + 1] === "decision"))) return decideCommand(rest, ctx);
		return runCommand(rest, ctx);
	}
	if (command === "wait" || command === "cancel" || command === "message") return jobCommand(command, rest, ctx);
	if (command === "self-test") {
		let role;
		for (let i = 0; i < rest.length; i++) {
			const [flag, inline] = rest[i].includes("=") ? [rest[i].slice(0, rest[i].indexOf("=")), rest[i].slice(rest[i].indexOf("=") + 1)] : [rest[i], undefined];
			if (flag === "--role") {
				role = inline ?? rest[++i];
				if (role !== "production" && role !== "dev") return usage("--role must be production or dev");
			} else if (flag !== "--json" && flag !== "--agent") return usage(`unknown argument ${rest[i]}`);
		}
		const r = await selfTest({ ...routerDeps(ctx), loadSdk: deps.loadSdk }, { agent: rest.includes("--agent"), role });
		await io.stdout(rest.includes("--json") ? `${selfTestLine(r)}\n` : `${r.rows.map((x) => `${x.ok ? "ok  " : "FAIL"} ${x.kind} ${x.name}${x.detail ? `: ${x.detail}` : ""}`).join("\n")}\n`);
		return r.exitCode;
	}
	if (command === "status") {
		const stray = rest.find((a) => a !== "--json" && a !== "--pool-only");
		if (stray !== undefined) return usage(`unknown argument ${stray}`);
		const d = routerDeps(ctx);
		const status = await collectStatus({ ...d, provider: deps.provider, readResets: deps.readResets }, { poolOnly: rest.includes("--pool-only") });
		await io.stdout(rest.includes("--json") ? `${JSON.stringify(status, null, 2)}\n` : `${renderStatus(status, config)}\n`);
		return EXIT.OK;
	}
	if (command === "collect") return collectCommand(rest, { config, deps, io, keyWalk, fetch, usage });
	return usage(`unknown command ${command}`);
}

/** The edges the router, decide and status share. */
function routerDeps({ config, deps, io, env, keyWalk, fetch }) {
	const exec = deps.exec ?? defaultExec;
	return {
		config,
		keyWalk,
		fetch,
		exec,
		env,
		now: deps.now,
		sleep: deps.sleep,
		signal: deps.signal,
		marker: io.marker,
		stderr: io.stderr,
		events: deps.events,
		lanes: deps.lanes,
		lockOpts: deps.lockOpts,
		agentState: deps.agentState,
		deadlineSignal: deps.deadlineSignal,
		readPoolList: deps.readPoolList ?? (() => readPoolList({ config, exec, env })),
	};
}

/** `decide` flags, or one JSON object on stdin. `--cwd` only chooses whether the decision provider may be asked. */
async function decideCommand(rest, ctx) {
	const { config, deps, io, env, usage } = ctx;
	const args = parseDecideArgs(rest);
	if (args.error) return usage(args.error);
	let input;
	if (args.question === undefined) {
		const raw = (await io.stdin()).trim();
		if (!raw) return usage("no decision: pass --question and flags, or one JSON object on stdin");
		try {
			input = JSON.parse(raw);
		} catch {
			return usage("stdin is not one JSON object");
		}
		if (input && typeof input === "object" && !Array.isArray(input)) input = { minConfidence: args.minConfidence, model: args.model, type: args.type, ...Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)) };
	} else {
		const state = args.state ?? (args.prompt || (await io.stdin()).trim());
		input = { type: args.type, question: args.question, state, options: args.options.length ? args.options : undefined, criteria: args.levels.length ? args.levels : undefined, minConfidence: args.minConfidence, model: args.model };
	}
	const d = { ...routerDeps(ctx), provider: deps.provider, cwd: args.cwd ?? env.PWD ?? process.cwd(), caller: args.caller };
	const n = config.name;
	if (args.dryRun) {
		const built = buildDecisionSpec(input);
		if (built.error) return usage(built.error);
		const gate = await providerAllowed(d.cwd, d);
		const { steps, skipped } = await gatherPlan({ kind: "mechanical", noTools: true, ...(gate.allowed ? { decisionPayload: "" } : {}), prompt: "", maxTokens: FALLBACK_MAX_TOKENS }, d);
		await io.stdout(`${JSON.stringify({ type: built.spec.type, allowed: built.spec.allowed.length, [config.decisionSourceName]: { allowed: gate.allowed, reason: gate.reason ?? null }, fallback_model: built.spec.model ?? config.decisionModel, steps, skipped }, null, 2)}\n`);
		return gate.allowed || steps.length > 0 ? EXIT.OK : EXIT.NO_LANE;
	}
	const res = await decideJob(input, d);
	if (res.exitCode === EXIT.USAGE) return usage(res.reason);
	if (res.exitCode !== EXIT.OK) {
		io.stderr(`[${n}] decide failed${res.lane ? ` lane=${res.lane}` : ""}: ${String(res.reason ?? "").replace(/\s+/g, " ").slice(0, 300)}${res.exitCode === EXIT.SETTLED ? ". It may be billed; do not re-run" : ""}\n`);
		return res.exitCode;
	}
	io.stderr(`[${n}] decide lane=${res.lane} latency_ms=${res.latencyMs}${res.confidence !== null ? ` confidence=${res.confidence}` : ""}\n`);
	await io.stdout(`${JSON.stringify({ lane: res.lane, answer: res.answer, confidence: res.confidence, latency_ms: res.latencyMs, source: res.source })}\n`);
	return EXIT.OK;
}

async function runCommand(rest, { config, deps, io, env, keyWalk, fetch, usage }) {
	const args = parseRunArgs(rest, config);
	if (args.error) return usage(args.error);
	const readFile = deps.readFile ?? ((p) => fs.readFileSync(p, "utf8"));
	let prompt = args.prompt;
	if (prompt === null || prompt === "") prompt = (await io.stdin()).trim();
	else {
		// A prompt after `--` and piped input are both the job: the prompt first, a blank line, then the input.
		const piped = ((await (io.stdinOptional ?? (async () => ""))()) ?? "").trim();
		if (piped) prompt = `${prompt}\n\n${piped}`;
	}
	if (!prompt) return usage("no prompt: pass it after -- or on stdin");
	if (args.branch !== undefined) {
		const second = otherBranchPushRefusal(prompt, args.branch);
		if (second) return usage(second);
	}
	let system;
	if (args.system !== undefined) {
		try {
			system = readFile(args.system);
		} catch {
			return usage(`cannot read --system file ${args.system}`);
		}
	}
	if (args.denySettings !== undefined) {
		let text;
		try {
			text = readFile(args.denySettings);
		} catch {
			return usage(`cannot read --deny-settings file ${args.denySettings}`);
		}
		const bad = denySettingsError(text);
		if (bad) return usage(bad);
	}
	const d = routerDeps({ config, deps, io, env, keyWalk, fetch });
	const job = { ...args, prompt, system };
	// A board session (`--caller run:<id>`, or a worker session held by fact whatever its flag) cannot widen its own permissions
	// through a job: refused before any lane, and logged.
	const held = () => heldSession({ config, env, ancestry: deps.ancestry, cwd: deps.cwd });
	const wider = widening(job, config, { held, home: deps.home });
	if (wider) {
		const nowMs = (deps.now ?? Date.now)();
		if (!args.dryRun) await appendRun(config, { ...buildRecord({ job, model: job.model ?? null, final: null, attempts: [], startedMs: nowMs, nowMs, exitCode: EXIT.REFUSED }), permission_mode: job.permissionMode ?? DEFAULT_MODE }, nowMs);
		io.stderr(`[${config.name}] refused: ${wider}\n`);
		return EXIT.REFUSED;
	}
	// A board session's judgment job with nothing to read runs as a text job, so the credit serves it first.
	if ((isRunCaller(job.caller) || held()) && autoTextOnly(job, { exists: deps.exists ?? fs.existsSync, home: deps.home ?? os.homedir() })) {
		job.textOnly = true;
		job.autoText = true;
	}
	// A job only the job service can run, over its time limit: say that limit here, not that no lane has room.
	if (config.remote && !isTextJob(job) && !config.agentReadyKinds.includes(job.kind) && job.timeoutMs > REMOTE_MAX_TIMEOUT_MINUTES * 60_000) {
		return usage(`--timeout ${job.timeoutMs / 60_000} is too long: the job service takes at most ${REMOTE_MAX_TIMEOUT_MINUTES} minutes`);
	}
	if (job.repo && config.remote) {
		// A repository job runs a pushed branch: no upstream, or commits not pushed, is refused before anything starts.
		const branch = await checkRepoBranch(path.resolve(job.cwd ?? process.cwd()), job.branch, d);
		if (!branch.ok) return usage(branch.reason);
	}
	if (args.dryRun) {
		const refusal = await remoteRepoRefusal(job, d);
		if (refusal) {
			io.stderr(`[${config.name}] job failed: ${refusal}\n`);
			return EXIT.FAILED;
		}
		const { steps, skipped, poolList } = await gatherPlan(job, d, { dropSpent: true });
		const model = jobModel(job, config) ?? null;
		// With --batch-jobs the plan also says whether that many pool jobs fit the room; without it the plan is as before.
		const room = args.batchJobs === undefined ? null : batchRoom({ jobs: args.batchJobs, list: poolList, perJobPct: await poolUsePerJob(config), steps });
		const plan = { kind: job.kind, lane: null, model, steps, skipped, ...(room ? { batch: room.batch } : {}) };
		const label = (s) => (s.keys ? `${s.lane} (${s.keys.length} key${s.keys.length === 1 ? "" : "s"})` : `${s.lane} account ${s.account}${s.switch ? " (account option)" : ""}`);
		await io.stdout(args.json ? `${JSON.stringify(plan, null, 2)}\n` : `${[...steps.map(label), ...skipped.map((s) => `skipped ${s}`), ...(room && !room.over ? [room.line] : [])].join("\n")}\n`);
		if (room?.over) {
			io.stderr(`[${config.name}] no lane for the batch: ${room.line}\n`);
			return EXIT.NO_LANE;
		}
		return steps.length > 0 ? EXIT.OK : job.creditOnly ? EXIT.FAILED : EXIT.NO_LANE;
	}
	return report(await runJob(job, d), { config, args, io });
}

/** `collect <intent-id|batch-id> [--batch-timeout <d>] [--json]`: read a pending batch; exit 4 while it is still running. */
async function collectCommand(rest, { config, deps, io, keyWalk, fetch, usage }) {
	let id = null;
	let timeoutMs = 0;
	let json = false;
	for (let i = 0; i < rest.length; i++) {
		const [flag, inline] = rest[i].includes("=") ? [rest[i].slice(0, rest[i].indexOf("=")), rest[i].slice(rest[i].indexOf("=") + 1)] : [rest[i], undefined];
		if (flag === "--json") json = true;
		else if (flag === "--batch-timeout") {
			timeoutMs = parseDuration(inline ?? rest[++i]);
			if (timeoutMs === null || timeoutMs > MAX_BATCH_TIMEOUT_MS) return usage("--batch-timeout must look like 30m, 90s or 2h, at most 12h");
		} else if (!flag.startsWith("--") && id === null) id = flag;
		else return usage(`unknown argument ${rest[i]}`);
	}
	if (!id) return usage("collect needs an intent id or a batch id");
	if (JOB_ID_RE.test(id)) return remoteCollect(id, timeoutMs, json, { config, deps, io, keyWalk, fetch, usage });
	const { keys } = await keyWalk.creditKeys();
	const common = { config, keys, fetch, marker: io.marker, event: (f) => (deps.events ?? appendEvent)(config.eventsDir, { caller: "collect", ...f }, (deps.now ?? Date.now)()), now: deps.now, sleep: deps.sleep, timeoutMs, lockOpts: deps.lockOpts };
	let v = INTENT_ID_RE.test(id) ? await collectIntent({ ...common, id }) : id.startsWith("msgbatch_") ? await collectOldBatch({ ...common, batchId: id }) : { outcome: "unknown-id", detail: `${id} is not an intent id or a batch id` };
	// The check of a run (a batch job has no grant). A finished batch was billed, so a failed check settles.
	const fault = v.outcome === "ok" ? resultFailure(config, {}, v) : null;
	if (fault) v = { ...v, outcome: "error", settled: true, detail: fault };
	const n = config.name;
	if (v.outcome === "unknown-id") return usage(v.detail);
	const exitCode = v.outcome === "pending" ? EXIT.PENDING : v.outcome === "ok" ? EXIT.OK : v.settled ? EXIT.SETTLED : EXIT.FAILED;
	if (json) await io.stdout(`${JSON.stringify(collectRecord({ lane: "batch", account: "credit", v: { ...v, intentId: INTENT_ID_RE.test(id) ? id : null }, exitCode, deps }), null, 2)}\n`);
	if (v.outcome === "pending") {
		io.stderr(`[${n}] batch still processing: collect with ${n} collect ${id}\n`);
		if (!json) await io.stdout(`${id}\n`);
		return EXIT.PENDING;
	}
	if (v.outcome === "ok") {
		if (!json) await io.stdout(`${v.text}\n`);
		return EXIT.OK;
	}
	if (v.settled) {
		io.stderr(`[${n}] settled: ${v.detail}. It may be billed; do not re-run\n`);
		return EXIT.SETTLED;
	}
	io.stderr(`[${n}] collect failed: ${v.detail}\n`);
	return EXIT.FAILED;
}

/** The full run record for a collect, with the answer, `collected: true` and any messages the job received. */
function collectRecord({ lane, account, v, exitCode, deps }) {
	const nowMs = (deps.now ?? Date.now)();
	const record = buildRecord({ job: { kind: null, prompt: "", batchable: lane === "batch" }, model: null, final: { step: { lane, account }, verdict: v }, attempts: [{ lane, account: v.key ?? account, outcome: v.outcome }], startedMs: nowMs, nowMs, exitCode, settled: Boolean(v.settled) });
	return { ...record, prompt_sha256: null, result: v.outcome === "ok" ? v.text : null, reason: v.outcome === "ok" ? null : (v.detail ?? null), collected: true, messages: v.messages ?? [] };
}

/** The job service this machine reaches, or a usage line saying it reaches none. */
async function serviceOrUsage(jobId, ctx) {
	const remote = ctx.config.remote ? await remoteFor({ config: ctx.config, keyWalk: ctx.keyWalk }) : null;
	if (!remote) return { code: ctx.usage(`job ${jobId} is on the job service, which this machine is not set up to reach`) };
	return { remote };
}

/** `collect <job-id>`: read a detached job from the job service. */
async function remoteCollect(jobId, timeoutMs, json, ctx) {
	const { remote, code } = await serviceOrUsage(jobId, ctx);
	if (!remote) return code;
	const now = ctx.deps.now ?? Date.now;
	let v = await pollJob({ config: ctx.config, stderr: ctx.io.stderr, fetch: ctx.fetch, now: ctx.deps.now, sleep: ctx.deps.sleep }, remote, jobId, now() + timeoutMs);
	// An answer with no text is a failure, never an empty success.
	if (v.outcome === "ok" && !String(v.text ?? "").trim()) v = { ...v, outcome: "error", detail: "the answer field is empty" };
	const n = ctx.config.name;
	for (const m of v.messages ?? []) ctx.io.stderr(`[${n}] message received ${String(m.at)}: ${String(m.text).slice(0, 500)}\n`);
	const exitCode = v.outcome === "pending" ? EXIT.PENDING : v.outcome === "ok" ? EXIT.OK : EXIT.FAILED;
	if (json) await ctx.io.stdout(`${JSON.stringify(collectRecord({ lane: "remote", account: "service", v, exitCode, deps: ctx.deps }), null, 2)}\n`);
	if (v.outcome === "pending") {
		if (!json) await ctx.io.stdout(`${jobId}\n`);
		return EXIT.PENDING;
	}
	if (v.outcome === "ok") {
		if (!json) await ctx.io.stdout(`${v.text}\n`);
		return EXIT.OK;
	}
	ctx.io.stderr(`[${n}] job failed: ${v.detail}\n`);
	return EXIT.FAILED;
}

/** `wait <job-id>`, `cancel <job-id> [--json]` and `message <job-id> "<text>"` on the job service. */
async function jobCommand(command, rest, ctx) {
	const { config, io, usage, deps } = ctx;
	const n = config.name;
	if (command === "message") {
		const [jobId, ...more] = rest;
		if (!JOB_ID_RE.test(jobId ?? "")) return usage(`${command} needs a job id (12 hex characters)`);
		const text = (more[0] === "--" ? more.slice(1) : more).join(" ").trim();
		if (!text) return usage(`message needs the text: ${n} message <job-id> "<text>"`);
		const { remote, code } = await serviceOrUsage(jobId, ctx);
		if (!remote) return code;
		const r = await jobAction(ctx, remote, jobId, "message", { text });
		if (r.status === 200) {
			await io.stdout(`job ${jobId} will read the message before its next tool call\n`);
			return EXIT.OK;
		}
		io.stderr(`[${n}] ${r.error ?? messageRefusal(r.status)}; job ${jobId} was not messaged\n`);
		return EXIT.FAILED;
	}
	let timeoutMs = 30 * 60_000;
	let json = false;
	let jobId = null;
	for (let i = 0; i < rest.length; i++) {
		const [flag, inline] = rest[i].includes("=") ? [rest[i].slice(0, rest[i].indexOf("=")), rest[i].slice(rest[i].indexOf("=") + 1)] : [rest[i], undefined];
		if (flag === "--json") json = true;
		else if (flag === "--batch-timeout" && command === "wait") {
			timeoutMs = parseDuration(inline ?? rest[++i]);
			if (timeoutMs === null || timeoutMs > MAX_BATCH_TIMEOUT_MS) return usage("--batch-timeout must look like 30m, 90s or 2h, at most 12h");
		} else if (!flag.startsWith("--") && jobId === null && JOB_ID_RE.test(flag)) jobId = flag;
		else return usage(`unknown argument ${rest[i]}`);
	}
	if (!jobId) return usage(`${command} needs a job id (12 hex characters)`);
	const say = async (state, line, detail = null) => io.stdout(json ? `${JSON.stringify({ job_id: jobId, state, detail })}\n` : line);
	const { remote, code } = await serviceOrUsage(jobId, ctx);
	if (!remote) return code;
	if (command === "cancel") {
		const r = await jobAction(ctx, remote, jobId, "cancel");
		if (r.status === 200 && (r.json?.state === "cancelled" || r.json?.state === "already-done")) {
			await io.stdout(json ? `${JSON.stringify(r.json)}\n` : r.json.state === "cancelled" ? `job ${jobId} cancelled: its worker was stopped; its branch was left as it is\n` : `job ${jobId} was already done; nothing to cancel\n`);
			return EXIT.OK;
		}
		io.stderr(`[${n}] ${r.error ?? (r.status === 404 ? "the job service has no such job" : r.status === 401 ? "the job service refused the token" : `the job service answered ${r.status}`)}; job ${jobId} was not cancelled\n`);
		return EXIT.FAILED;
	}
	const v = await pollJob({ config, stderr: io.stderr, fetch: ctx.fetch, now: deps.now, sleep: deps.sleep }, remote, jobId, (deps.now ?? Date.now)() + timeoutMs);
	if (v.outcome === "pending") {
		// Only the service's own word says running: an answer that names no state is pending.
		const state = timeoutMs >= 30 * 60_000 ? "pending-at-cap" : (v.state ?? "pending");
		await say(state, `job ${jobId} ${state}: collect with ${n} collect ${jobId}\n`);
		return EXIT.PENDING;
	}
	if (v.laneLost) {
		await say("lane-lost", `job ${jobId} lane-lost: ${v.detail}\n`, v.detail);
		return EXIT.FAILED;
	}
	if (v.finished) {
		await say("done", `job ${jobId} done: read it with ${n} collect ${jobId}\n`);
		return EXIT.OK;
	}
	io.stderr(`[${n}] ${v.detail ?? "the job could not be read"}\n`);
	return EXIT.FAILED;
}

/** Print one run's outcome: the answer (or the JSON record) on stdout, one status line on stderr. */
export async function report(res, { config, args, io }) {
	const n = config.name;
	const rec = res.record;
	const scrub = (t) => scrubKeys(String(t ?? ""), []).replace(/\s+/g, " ").slice(0, 500);
	const who = rec.key_item_id ? `key=${rec.key_item_id}` : `account=${rec.account}`;
	if (res.exitCode !== EXIT.NO_LANE) io.stderr(`[${n}] lane=${rec.lane} ${who} model=${rec.model ?? "default"} cost=${rec.total_cost_usd ?? "not reported"}\n`);
	if (res.exitCode === EXIT.PENDING) io.stderr(`[${n}] still processing: collect with ${n} collect ${res.intentId}\n`);
	else if (res.exitCode === EXIT.SETTLED) io.stderr(`[${n}] settled: ${scrub(res.reason)}. It may be billed; do not re-run\n`);
	else if (res.exitCode === EXIT.NO_LANE) io.stderr(`[${n}] lane=none reason=${scrub(res.reason)}\n`);
	else if (res.exitCode !== EXIT.OK) io.stderr(`[${n}] job failed: ${scrub(res.reason)}\n`);
	if (rec.stop_reason === "max_tokens") io.stderr(`[${n}] reply was cut off at --max-tokens\n`);
	if (res.warning) io.stderr(`[${n}] ${scrub(res.warning)}\n`);
	if (args.json) await io.stdout(`${JSON.stringify({ ...rec, result: res.result, reason: res.reason }, null, 2)}\n`);
	else if (res.exitCode === EXIT.PENDING) await io.stdout(`${res.intentId}\n`);
	else if (res.exitCode === EXIT.OK) await io.stdout(`${res.result}\n`);
	return res.exitCode;
}

/**
 * The process entry: check the config, wire SIGTERM to an abort signal, run main and exit with its code.
 * `proc` defaults to the real process; tests pass a stand-in.
 */
export async function entry(rawConfig, providers = {}, proc = process) {
	let config;
	try {
		config = loadConfig(rawConfig);
	} catch (e) {
		proc.stderr.write(`${e.message}\n`);
		proc.exitCode = EXIT.USAGE;
		return EXIT.USAGE;
	}
	const ac = new AbortController();
	const onTerm = () => {
		// The time of the signal rides on the abort reason: runJob names it on the failure line.
		const reason = new Error("SIGTERM");
		reason.at = new Date((providers.now ?? Date.now)()).toISOString();
		ac.abort(reason);
	};
	proc.once("SIGTERM", onTerm);
	const io = {
		stdout: (chunk) => new Promise((resolve, reject) => proc.stdout.write(chunk, (err) => (err ? reject(err) : resolve()))),
		stderr: (text) => proc.stderr.write(text),
		marker: (text) => writeSyncAll(2, text, providers.writeSync ? { writeSync: providers.writeSync } : undefined),
		stdin: () => readStdin(proc.stdin),
		stdinOptional: () => readStdin(proc.stdin, { optional: true }),
	};
	let code;
	try {
		code = await main(proc.argv.slice(2), { config, deps: { ...providers, env: providers.env ?? proc.env, signal: ac.signal }, io });
	} catch (e) {
		proc.stderr.write(`[${config.name}] fatal: ${String(e?.message ?? e).slice(0, 300)}\n`);
		code = EXIT.FAILED;
	} finally {
		proc.removeListener("SIGTERM", onTerm);
	}
	proc.exitCode = code;
	return code;
}
