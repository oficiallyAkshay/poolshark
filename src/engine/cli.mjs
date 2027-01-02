/**
 * src/engine/cli.mjs: the command line. The command's name and help text come from the config object;
 * this file names neither. The wrapping bin calls entry(rawConfig, providers).
 *
 * Commands in this file: help, api, keys, run, collect, status, wait, cancel, self-test, doctor. Exit codes are EXIT in settings.mjs.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runApi, writeSyncAll } from "./api.mjs";
import { parseDuration, parseRunArgs, MAX_BATCH_TIMEOUT_MS } from "./args.mjs";
import { readFlags } from "./flags.mjs";
import { exec as defaultExec } from "./exec.mjs";
import { createKeyWalk } from "./keys.mjs";
import { redactSecrets } from "./redact.mjs";
import { collectIntent, collectOldBatch, INTENT_ID_RE } from "../runners/batch.mjs";
import { childEnv } from "../runners/pool.mjs";
import { doctor, doctorLines } from "./doctor.mjs";
import { appendEvent } from "./events.mjs";
import { allSpent, probeAll } from "./probe.mjs";
import { autoTextOnly, isTextJob } from "./planner.mjs";
import { batchRoom } from "./room.mjs";
import { appendRun, buildRecord, DEFAULT_MODE, gatherPlan, isRunCaller, jobModel, poolUsePerJob, resultFailure, runJob } from "./router.mjs";
import { cancelRepoJob, prepareRepoJob, pushRepoJob } from "./repo-job.mjs";
import { checkRepoBranch, JOB_ID_RE, jobAction, locateJob, otherBranchPushRefusal, pollJob, REMOTE_MAX_TIMEOUT_MINUTES, remoteFor, remoteRepoRefusal } from "./remote.mjs";
import { EXIT, helpText, loadConfig, NO_LANE_REASONS } from "./settings.mjs";
import { jobRefusal } from "./job-rules.mjs";
import { selfTest, selfTestLine } from "./selftest.mjs";
import { collectStatus, renderStatus } from "./status.mjs";

const STDIN_OPTIONAL_WAIT_MS = 300;
const POOL_LIST_TIMEOUT_MS = 30_000;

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
	// A machine with its own login (a container) has one account; the login's own limit answers if it is full.
	if (config.ownLogin) return { activeAccountNumber: 1, accounts: [{ number: 1, active: true, usageStatus: "ok", usageAgeSeconds: 0, usage: { fiveHour: { pct: 0 }, sevenDay: { pct: 0 } } }] };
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
	const io = { ...rawIo, stderr: (text) => rawIo.stderr(redactSecrets(text, { values: keyWalk.seenValues?.() ?? [] })) };
	const fetch = deps.fetch ?? globalThis.fetch;
	// A usage error shows the cause, that command's own usage (a one-line shape when no command is known) and a pointer to help.
	const usage = (why) => {
		const own = usageLine(config, command);
		const shown = own ?? `usage: ${config.name} <command> [options]`;
		io.stderr(`[${config.name}] ${why}\n${shown}\nrun \`${config.name} help\` for every command\n`);
		return EXIT.USAGE;
	};
	if (command === undefined) return usage("a command is needed");
	if (command === "help" || wantsHelp(argv)) {
		// A named command shows its own lines; no command, or one no line names, shows the whole block.
		const named = command === "help" ? rest.find((a) => !a.startsWith("-")) : command;
		await io.stdout(`${(named && usageLine(config, named)) || helpText(config)}\n`);
		return EXIT.OK;
	}
	if (command === "api") {
		// The origin is fixed: no flag and no environment value can move it.
		if (rest.length > 0) return usage("api takes no arguments; the envelope comes on stdin");
		return runApi({ config, keyWalk, input: await io.stdin(), fetch, write: io.stdout, marker: io.marker, signal: deps.signal, now: deps.now, sleep: deps.sleep, lockOpts: deps.lockOpts });
	}
	if (command === "keys") {
		const read = readFlags(rest, { bools: ["json"] });
		if (read.error) return usage(read.error);
		const probed = await probeAll({ config, keyWalk, fetch, now: deps.now });
		const unread = keyWalk.problems?.() ?? [];
		const skipped = keyWalk.skipped?.() ?? [];
		const extra = { ...(unread.length ? { unread } : {}), ...(skipped.length ? { notCounted: skipped } : {}) };
		const more = [...unread.map((u) => `key ${u.name} was not read: ${u.why}`), ...skipped.map((n) => `1Password reference ${n} is not counted as a credit key: its name does not match ${config.keyPattern.source}`)];
		if (probed.keys.length === 0) {
			await io.stdout(read.flags.json ? `${JSON.stringify({ keys: 0, ...extra })}\n` : `${["no credit key found: credit keys are environment names that match " + config.keyPattern.source, ...more].join("\n")}\n`);
			return EXIT.OK;
		}
		const answer = allSpent(probed);
		const said = answer === null ? "not every key is spent" : `every key is spent${answer.until ? ` until ${answer.until}` : ""}`;
		await io.stdout(read.flags.json ? `${JSON.stringify(more.length ? { spent: answer, ...extra } : answer)}\n` : `${[said, ...more].join("\n")}\n`);
		return EXIT.OK;
	}
	const ctx = { config, deps, io, env, keyWalk, fetch, usage };
	if (command === "run") return runCommand(rest, ctx);
	if (command === "wait" || command === "cancel") return jobCommand(command, rest, ctx);
	if (command === "doctor") {
		const read = readFlags(rest, { values: ["repo"], bools: ["json", "fix"] });
		if (read.error) return usage(read.error);
		const repo = read.flags.repo;
		if (repo !== undefined && (!repo || repo.startsWith("-"))) return usage("--repo needs a repository name");
		const r = await doctor(routerDeps(ctx), { repo });
		// Rows a plug-in adds (the gh wrapper's state): told, never a cause of "no lane", so they do not change the exit code.
		r.checks.push(...(await deps.doctorRows?.() ?? []));
		// The faults a machine repairs by itself: listed with their state; `--fix` repairs them now (src/repair/index.mjs).
		r.checks.push(...(await deps.repairRows?.(read.flags.fix === true) ?? []));
		await io.stdout(read.flags.json ? `${JSON.stringify(r)}\n` : `${doctorLines(r)}\n`);
		return r.ok ? EXIT.OK : EXIT.NO_LANE;
	}
	if (command === "self-test") {
		const read = readFlags(rest, { values: ["role"], bools: ["json", "agent"] });
		if (read.error) return usage(read.error);
		const role = read.flags.role;
		if (role !== undefined && role !== "production" && role !== "dev") return usage("--role must be production or dev");
		const r = await selfTest({ ...routerDeps(ctx), loadSdk: deps.loadSdk }, { agent: Boolean(read.flags.agent), role });
		await io.stdout(read.flags.json ? `${selfTestLine(r)}\n` : `${r.rows.map((x) => `${x.ok ? "ok  " : "FAIL"} ${x.kind} ${x.name}${x.detail ? `: ${x.detail}` : ""}`).join("\n")}\n`);
		return r.exitCode;
	}
	if (command === "status") {
		const read = readFlags(rest, { bools: ["json", "pool-only"] });
		if (read.error) return usage(read.error);
		const d = routerDeps(ctx);
		const status = await collectStatus({ ...d, readResets: deps.readResets, updateNotice: deps.updateNotice }, { poolOnly: Boolean(read.flags["pool-only"]) });
		// The gh wrapper warnings `doctor` gives (a dead Pool Shark path, failed lends, another gh first), each naming its repair.
		const warnings = (await deps.doctorRows?.() ?? []).filter((c) => c.warn && c.name === "gh").map((c) => c.detail);
		if (warnings.length) status.ghWarnings = warnings;
		await io.stdout(read.flags.json ? `${JSON.stringify(status, null, 2)}\n` : `${renderStatus(status, config, (d.now ?? Date.now)())}\n${warnings.map((w) => `warning: ${w}\n`).join("")}`);
		return EXIT.OK;
	}
	if (command === "collect") return collectCommand(rest, { config, deps, io, keyWalk, fetch, usage });
	return usage(`unknown command ${command}`);
}

/** True when an argument before the prompt (`--`) asks for help. */
export function wantsHelp(argv) {
	const end = argv.indexOf("--");
	return (end < 0 ? argv : argv.slice(0, end)).some((a) => a === "--help" || a === "-h");
}

/** True when a help line is "<name> [options] <command>" (or, when asked, a "| <command>" continuation). No pattern is built from the arguments. */
function namesCommand(line, name, command, pipe) {
	let rest = line.trimStart().replace(/^usage: /, "");
	if (pipe && rest.split(" | ").slice(1).some((x) => x === command || x.startsWith(`${command} `))) return true;
	if (pipe && rest.startsWith("| ")) rest = rest.slice(2);
	else if (rest.startsWith(`${name} `)) {
		rest = rest.slice(name.length + 1);
		while (rest.startsWith("[")) {
			const close = rest.indexOf("]");
			if (close < 0) return false;
			rest = rest.slice(close + 1).trimStart();
		}
	} else return false;
	return rest === command || rest.startsWith(`${command} `);
}

/** The usage of one subcommand ("resets approve"): its own part of the lines that share a command; null when none names it. */
function subcommandUsage(config, head, sub) {
	const lines = helpText(config).split("\n");
	for (let i = 0; i < lines.length; i++) {
		if (!namesCommand(lines[i], config.name, head, false)) continue;
		const parts = [lines[i].replace(/^\s*/, "").slice(config.name.length + 1)];
		for (let j = i + 1; j < lines.length && /^ {10,}\S/.test(lines[j]) && !/^\s*\(/.test(lines[j]); j++) parts.push(lines[j].trim());
		const seg = parts.join(" ").split(" | ").map((x) => x.replace(/^\|\s*/, "").trim()).find((x) => x === `${head} ${sub}` || x.startsWith(`${head} ${sub} `));
		if (seg) return `usage: ${config.name} ${seg}`;
	}
	return null;
}

/** The help line for one command, with "usage: " in front; null when no line names it. */
export function usageLine(config, command) {
	if (!command || command.startsWith("-")) return null;
	const [head, sub] = command.split(" ");
	if (sub) return subcommandUsage(config, head, sub) ?? usageLine(config, head);
	const lines = helpText(config).split("\n");
	const at = lines.findIndex((l) => namesCommand(l, config.name, command, true));
	if (at < 0) return null;
	// The command's wrapped lines (indented deeper than a command line) belong to it.
	let end = at + 1;
	while (end < lines.length && (/^ {10,}\S/.test(lines[end]) || namesCommand(lines[end], config.name, command, true))) end++;
	return [`usage: ${lines[at].replace(/^(usage:)?\s*/, "")}`, ...lines.slice(at + 1, end)].join("\n");
}

/** The edges the router and status share. */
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
		holdStop: deps.holdStop,
		marker: io.marker,
		stderr: io.stderr,
		events: deps.events,
		lanes: deps.lanes,
		lockOpts: deps.lockOpts,
		agentState: deps.agentState,
		deadlineSignal: deps.deadlineSignal,
		readCodexLogins: deps.readCodexLogins,
		providerEvents: deps.providerEvents,
		secrets: deps.secrets,
		readPoolList: deps.readPoolList ?? (() => readPoolList({ config, exec, env })),
	};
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
	// The caller guard is a plug-in point the private layer fills (the public package ships none): it answers null, or
	// `{ refused }` (the job is refused before any lane, and logged) or `{ board: true }` (a board session held by fact).
	const guard = (await deps.callerGuard?.(job, { config, env, cwd: deps.cwd ?? process.cwd(), home: deps.home ?? os.homedir() })) ?? null;
	const wider = guard?.refused;
	if (wider) {
		const nowMs = (deps.now ?? Date.now)();
		if (!args.dryRun) await appendRun(config, { ...buildRecord({ job, model: job.model ?? null, final: null, attempts: [], startedMs: nowMs, nowMs, exitCode: EXIT.REFUSED }), permission_mode: job.permissionMode ?? DEFAULT_MODE }, nowMs);
		io.stderr(`[${config.name}] refused: ${wider}\n`);
		return EXIT.REFUSED;
	}
	const unfit = await jobRefusal(job, config, readFile);
	if (unfit) {
		const nowMs = (deps.now ?? Date.now)();
		if (!args.dryRun) await appendRun(config, { ...buildRecord({ job, model: job.model ?? null, final: null, attempts: [], startedMs: nowMs, nowMs, exitCode: EXIT.REFUSED }), permission_mode: job.permissionMode ?? DEFAULT_MODE }, nowMs);
		io.stderr(`[${config.name}] refused: ${unfit}\n`);
		return EXIT.REFUSED;
	}
	// A board session's judgment job with nothing to read runs as a text job, so the credit serves it first.
	if ((isRunCaller(job.caller) || guard?.board) && autoTextOnly(job, { exists: deps.exists ?? fs.existsSync, home: deps.home ?? os.homedir() })) {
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
			io.stderr(noLaneLine(config, "repo-not-listed", refusal));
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
	// The event hooks of a private setup (the `hook` provider): a request here, a failed job in report. Neither holds the prompt.
	const hook = deps.hook;
	await hook?.("request", { at: new Date((deps.now ?? Date.now)()).toISOString(), caller: job.caller ?? null, kind: job.kind, column: job.column ?? null, model: job.model ?? null, repo: job.repo ?? null });
	if (job.repo && !config.remote) return localRepoJob(job, d, { config, args, io, hook, cwd: path.resolve(job.cwd ?? deps.cwd ?? process.cwd()), usage });
	return report(await runJob(job, d), { config, args, io, hook });
}

/**
 * A repository job with no job service: it runs on this machine in a fresh clone of its branch (repo-job.mjs), on the
 * lane with room, as a folder job. Commits it did not push are pushed to its branch after an ok run.
 */
async function localRepoJob(job, d, { config, args, io, hook, cwd, usage }) {
	const announce = (id) => io.stderr(`[${config.name}] job ${id} is running on this machine in a fresh checkout of ${job.branch}\n`);
	const work = await prepareRepoJob(job, d, { cwd, announce });
	if (work.usage) return usage(work.usage);
	try {
		const { repo, branch, jobId, ...rest } = job;
		const res = await runJob({ ...rest, cwd: work.dir, prompt: `${work.brief}${job.prompt}` }, { ...d, env: work.env });
		if (res.exitCode === EXIT.OK) {
			const fault = await pushRepoJob(job, work, d);
			if (fault) return report({ ...res, exitCode: EXIT.FAILED, reason: fault }, { config, args, io, hook });
		}
		return report(res, { config, args, io, hook });
	} finally {
		work.cleanup();
	}
}

/** `collect <intent-id|batch-id> [--batch-timeout <d>] [--json]`: read a pending batch; exit 4 while it is still running. */
async function collectCommand(rest, { config, deps, io, keyWalk, fetch, usage }) {
	const read = readFlags(rest, { values: ["batch-timeout"], bools: ["json"], plain: 1 });
	if (read.error) return usage(read.error);
	const id = read.positionals[0] ?? null;
	const json = Boolean(read.flags.json);
	let timeoutMs = 0;
	if ("batch-timeout" in read.flags) {
		timeoutMs = parseDuration(read.flags["batch-timeout"]);
		if (timeoutMs === null || timeoutMs > MAX_BATCH_TIMEOUT_MS) return usage("--batch-timeout must look like 30m, 90s or 2h, at most 12h");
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
	return { remote: await locateJob({ fetch: ctx.fetch, signal: ctx.deps.signal }, remote, jobId) };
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

/** `wait <job-id>` and `cancel <job-id> [--json]` on the job service. */
async function jobCommand(command, rest, ctx) {
	const { config, io, usage, deps } = ctx;
	const n = config.name;
	const read = readFlags(rest, { values: command === "wait" ? ["batch-timeout"] : [], bools: ["json"], plain: 1 });
	if (read.error) return usage(read.error);
	const json = Boolean(read.flags.json);
	const jobId = read.positionals[0] !== undefined && JOB_ID_RE.test(read.positionals[0]) ? read.positionals[0] : null;
	if (read.positionals[0] !== undefined && jobId === null) return usage(`unknown argument ${read.positionals[0]}`);
	let timeoutMs = 30 * 60_000;
	if ("batch-timeout" in read.flags) {
		timeoutMs = parseDuration(read.flags["batch-timeout"]);
		if (timeoutMs === null || timeoutMs > MAX_BATCH_TIMEOUT_MS) return usage("--batch-timeout must look like 30m, 90s or 2h, at most 12h");
	}
	if (!jobId) return usage(`${command} needs a job id (12 hex characters)`);
	if (command === "cancel") {
		// A job this machine runs itself (a repository job with no job service) is stopped here.
		const here = await cancelRepoJob(config, jobId);
		if (here?.state === "refused") {
			if (json) await io.stdout(`${JSON.stringify({ job_id: jobId, state: "refused" })}\n`);
			else io.stderr(`job ${jobId} was refused: its record points outside the job folders, so nothing was cancelled\n`);
			return EXIT.FAILED;
		}
		if (here) {
			await io.stdout(json ? `${JSON.stringify({ job_id: jobId, state: here.state })}\n` : here.state === "cancelled" ? `job ${jobId} cancelled: its process group was stopped; its branch was left as it is\n` : `job ${jobId} was already done; nothing to cancel\n`);
			return EXIT.OK;
		}
	}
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

const scrub = (t) => redactSecrets(String(t ?? "")).replace(/\s+/g, " ").slice(0, 500);

/** The one line of a job no lane took: `lane=none reason=<code> <sentence> (<what each lane said>)`. */
function noLaneLine(config, code, detail) {
	const said = detail ? ` (${scrub(detail)})` : "";
	return `[${config.name}] lane=none reason=${code} ${NO_LANE_REASONS[code]}${said}\n`;
}

/** Print one run's outcome: the answer (or the JSON record) on stdout, one status line on stderr. A run that did not end ok or pending fires the `failedJob` hook first. */
export async function report(res, { config, args, io, hook }) {
	const n = config.name;
	const rec = res.record;
	if (res.exitCode !== EXIT.OK && res.exitCode !== EXIT.PENDING) await hook?.("failedJob", { at: rec.ts ?? null, caller: rec.caller ?? null, kind: rec.kind ?? null, lane: rec.lane ?? null, exitCode: res.exitCode, reasonCode: res.reasonCode ?? null, reason: res.reason ? scrub(res.reason) : null });
	const who = rec.key_item_id ? `key=${rec.key_item_id}` : `account=${rec.account}`;
	const noLane = res.exitCode === EXIT.NO_LANE || Boolean(res.reasonCode);
	// A job that asked for Codex or OpenAI says so on its status line.
	const asked = args.provider === "codex" || args.provider === "openai" ? ` provider=${args.provider} asked=${args.providerAsked}` : "";
	if (!noLane) io.stderr(`[${n}] lane=${rec.lane} ${who} model=${rec.model ?? "default"} cost=${rec.total_cost_usd ?? "not reported"}${asked}\n`);
	if (res.exitCode === EXIT.PENDING) io.stderr(`[${n}] still processing: collect with ${n} collect ${res.intentId}\n`);
	else if (res.exitCode === EXIT.SETTLED) io.stderr(`[${n}] settled: ${scrub(res.reason)}. It may be billed; do not re-run\n`);
	else if (noLane) io.stderr(noLaneLine(config, res.reasonCode ?? "accounts-full", res.reason));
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
 * While a job is on the job service (`holdStop`), SIGINT does the same and a repeated signal does not end the process, so
 * the job there can be stopped first (the starting command passes on a signal the terminal already sent to both).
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
	const onTerm = (signal = "SIGTERM") => {
		// The time of the signal rides on the abort reason: runJob names it on the failure line.
		const reason = new Error(signal);
		reason.at = new Date((providers.now ?? Date.now)()).toISOString();
		ac.abort(reason);
	};
	proc.once("SIGTERM", onTerm);
	const HELD = ["SIGINT", "SIGTERM"];
	const holdStop = () => {
		const held = HELD.map((signal) => [signal, () => onTerm(signal)]);
		for (const [signal, on] of held) proc.on(signal, on);
		return () => held.forEach(([signal, on]) => proc.removeListener(signal, on));
	};
	const io = {
		stdout: (chunk) => new Promise((resolve, reject) => proc.stdout.write(chunk, (err) => (err ? reject(err) : resolve()))),
		stderr: (text) => proc.stderr.write(text),
		marker: (text) => writeSyncAll(2, text, providers.writeSync ? { writeSync: providers.writeSync } : undefined),
		stdin: () => readStdin(proc.stdin),
		stdinOptional: () => readStdin(proc.stdin, { optional: true }),
	};
	let code;
	try {
		code = await main(proc.argv.slice(2), { config, deps: { ...providers, env: providers.env ?? proc.env, signal: ac.signal, holdStop }, io });
	} catch (e) {
		proc.stderr.write(`[${config.name}] fatal: ${String(e?.message ?? e).slice(0, 300)}\n`);
		code = EXIT.FAILED;
	} finally {
		proc.removeListener("SIGTERM", onTerm);
	}
	proc.exitCode = code;
	return code;
}
