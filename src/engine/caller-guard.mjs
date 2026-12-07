/**
 * src/engine/caller-guard.mjs: a board session cannot widen its own permissions through a job.
 *
 * A caller `run:<run id>` is a board session (the worker's run folder `runs/<run id>`). Its own permission mode, tool list
 * and folders cannot be read from anything it cannot write itself: the worker passes them only as the session's arguments,
 * and its run folder is the session's to write. So every option that could widen them is refused outright for such a
 * caller, with the reason: `--permission-mode`, `--allowed-tools`, `--cwd`, `--add-dir`, `--repo`, and the tools a kind
 * grants (`jobGrant`). A job with none of them runs as before (no tools beyond the program's defaults, in an empty
 * scratch folder).
 *
 * The flag is the session's own word, so a worker session is also held by fact (`heldSession`): the environment name the
 * config names (`workerSessionEnv`, which the worker sets on every session it starts) set in this process's environment or
 * in the environment of any process above it. A session cannot change the environment of the processes that started it,
 * so dropping the name from its own call, or omitting or faking `--caller`, does not free it. Such a session under another
 * caller (a planning session's `plan:<id>` reviewer) may still pass the two options that narrow a job: `--permission-mode`
 * plan or default, and `--cwd` naming the folder the call runs in (never the home folder or above). A session the owner
 * drives (no fact, any caller but `run:`) is not checked here.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { jobGrant } from "../runners/pool.mjs";

/** The mode a job runs in when it names none: the program's default. */
export const DEFAULT_MODE = "default";
const OPTIONS = Object.freeze([
	["permissionMode", "--permission-mode"],
	["allowedTools", "--allowed-tools"],
	["cwd", "--cwd"],
	["addDir", "--add-dir"],
	["repo", "--repo"],
]);
// The modes that grant no more than the program's default: a held session may name them.
const NARROW_MODES = Object.freeze(["plan", DEFAULT_MODE]);
// How far up the process tree the fact is looked for; a real chain is a handful of processes.
const MAX_ANCESTORS = 64;
// A worker session's command line names its run folder (`--debug-file <state>/runs/<run id>/...`).
const RUN_FOLDER_RE = /[\\/]runs[\\/]([A-Za-z0-9._-]{1,80})[\\/]/;

/** True for a board session's caller. */
export const isRunCaller = (caller) => typeof caller === "string" && caller.startsWith("run:");

const real = (p) => {
	try {
		return fs.realpathSync(p);
	} catch {
		return path.resolve(p);
	}
};
const within = (root, child) => child === root || child.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`);

/** True when `name=<something>` is one of the environment entries. */
const carries = (entries, name) => entries.some((e) => e.startsWith(`${name}=`) && e.length > name.length + 1);

/**
 * The processes above `pid` (its parent first), each `{ pid, args, env }` with `env` the list of its `NAME=value` entries as
 * the process started. Read from /proc on Linux and with `ps -E` elsewhere; a process that cannot be read ends the walk.
 */
export function readAncestry({ pid = process.ppid, platform = process.platform, run = execFileSync, readFile = fs.readFileSync } = {}) {
	const out = [];
	const seen = new Set();
	let at = pid;
	while (Number.isInteger(at) && at > 1 && !seen.has(at) && out.length < MAX_ANCESTORS) {
		seen.add(at);
		let row;
		try {
			if (platform === "linux") {
				const stat = String(readFile(`/proc/${at}/stat`, "utf8"));
				const parent = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
				const split = (f) => String(readFile(`/proc/${at}/${f}`, "latin1")).split("\0").filter(Boolean);
				row = { pid: at, ppid: parent, args: split("cmdline").join(" "), env: split("environ") };
			} else {
				const ps = (flags) => String(run("ps", [...flags, "-ww", "-o", "ppid=,command=", "-p", String(at)], { encoding: "utf8", env: { PATH: "/bin:/usr/bin", LC_ALL: "C" } })).replace(/\n+$/, "");
				const plain = ps([]).trimStart();
				const withEnv = ps(["-E"]).trimStart();
				const parent = Number(plain.split(/\s+/, 1)[0]);
				const args = plain.slice(plain.search(/\s/) + 1).trimStart();
				const all = withEnv.slice(withEnv.search(/\s/) + 1).trimStart();
				// ps -E prints the arguments, then the environment: what follows the arguments is the environment.
				row = { pid: at, ppid: parent, args, env: (all.startsWith(args) ? all.slice(args.length) : "").split(/\s+/).filter(Boolean) };
			}
		} catch {
			break;
		}
		out.push(row);
		at = row.ppid;
	}
	return out.map(({ pid: p, args, env }) => ({ pid: p, args, env }));
}

/**
 * Whether this call comes from a worker session, by fact: `{ by, caller, cwd }` (`caller` is `run:<run id>` when an
 * ancestor's command line names its run folder, else null), or null. Null when the config names no `workerSessionEnv`.
 * `ancestry` is called only when this process's own environment does not already carry the name.
 */
export function heldSession({ config, env = {}, ancestry = () => readAncestry(), cwd = process.cwd() }) {
	const name = config.workerSessionEnv;
	if (!name) return null;
	let chain = [];
	try {
		chain = ancestry() ?? [];
	} catch {
		chain = [];
	}
	const runId = chain.map((a) => RUN_FOLDER_RE.exec(a.args ?? "")?.[1]).find(Boolean);
	const caller = runId ? `run:${runId}` : null;
	if (typeof env[name] === "string" && env[name] !== "") return { by: `${name} in its environment`, caller, cwd };
	const holder = chain.find((a) => Array.isArray(a.env) && carries(a.env, name));
	return holder ? { by: `${name} in the environment of process ${holder.pid} above it`, caller, cwd } : null;
}

/** True when the option, for a held session under a caller other than `run:`, only narrows the job. */
function narrows(key, job, held, home) {
	if (key === "permissionMode") return NARROW_MODES.includes(job.permissionMode);
	if (key !== "cwd") return false;
	const target = real(path.resolve(held.cwd, job.cwd));
	return target === real(held.cwd) && !within(target, real(home));
}

/**
 * Why the job is refused for its caller, or null when it may run. `held` is a function returning heldSession's answer; it
 * is called only when the job asks an option that could widen it.
 */
export function widening(job, config, { held = () => null, home = os.homedir() } = {}) {
	const runCaller = isRunCaller(job.caller);
	const asked = OPTIONS.filter(([key]) => job[key] !== undefined);
	const kindTools = job.allowedTools === undefined ? jobGrant(config, job) : undefined;
	if (!asked.length && !kindTools) return null;
	const fact = held();
	if (!runCaller && !fact) return null;
	const named = asked.filter(([key]) => runCaller || !narrows(key, job, fact, home)).map(([, flag]) => flag);
	if (kindTools) named.push(`--kind ${job.kind} (it grants ${kindTools})`);
	if (!named.length) return null;
	if (runCaller) return `a board session (${job.caller}) cannot pass ${named.join(", ")}: its own permission mode, tools and folders cannot be read, so no job of it may widen them`;
	const who = fact.caller ?? "a worker session";
	return `a board session (${who}, held by ${fact.by}, whatever --caller says) cannot pass ${named.join(", ")}: its own permission mode, tools and folders cannot be read, so no job of it may widen them`;
}
