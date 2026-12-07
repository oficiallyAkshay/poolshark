/**
 * src/engine/planner.mjs: the ordered lanes for one job, pure. The dry run prints this plan for the same
 * arguments as the real run; its JSON (kind, model, steps, skipped) is frozen by a contract test.
 *
 * The job's column (`job.column`, default claude-text) orders the tiers: the default is credit, then the pool, then a reset.
 * Within the credit tier, first that can serve wins:
 *   text job (mechanical with no tools, or any kind with --text-only):  batch (with --batchable and a batchable kind) or
 *     credit, then the pool when an account has room: monthly credit is used before it expires.
 *   a kind config lists as agent-ready, asking only for tools in its list:  agent, then the pool.
 *   anything else (a judgment job with its tools):  the pool.
 * A credit-only job has no pool step. With the dev role and a remote service, the remote step replaces the pool.
 * A repository job runs only through the remote service.
 */
import { pickPoolAccount } from "./room.mjs";
import { DEFAULT_COLUMN, SHELL_TOOLS } from "./settings.mjs";

export const BUILT_IN_KINDS = Object.freeze(["mechanical", "judgment"]);

/** The tool names a job asks for: its --allowed-tools list, each entry's name before any "(" pattern. */
export function requestedTools(allowedTools) {
	return String(allowedTools ?? "")
		.split(/[,\s]+/)
		.filter(Boolean)
		.map((t) => t.replace(/\(.*$/, ""));
}

export const needsTools = (job) => Boolean(job.cwd || job.permissionMode || job.allowedTools || job.addDir || job.repo);

/** True for a job the credit can serve as plain text: a mechanical job with no tools, or one marked --text-only. */
export const isTextJob = (job) => !needsTools(job) && (job.kind === "mechanical" || job.textOnly === true);

const PATH_IN_PROMPT = /(?:^|[\s"'`(=<:,])((?:~\/|\/)[^\s"'`)<>,;\]]+)/g;

/** The absolute or ~/ paths in a prompt that exist on disk (a trailing "." or ":" is cut). */
export function namedFiles(prompt, { exists, home }) {
	const found = [];
	for (const m of String(prompt ?? "").matchAll(PATH_IN_PROMPT)) {
		const p = m[1].replace(/[.:]+$/, "");
		const full = p.startsWith("~/") ? `${home}${p.slice(1)}` : p;
		if (p.length > 1 && exists(full)) found.push(p);
	}
	return found;
}

/** True for a judgment job that needs no tools and has nothing to read (no file on disk, no web address): the credit can serve it as text. */
export function autoTextOnly(job, { exists, home }) {
	if (job.kind !== "judgment" || job.textOnly === true || needsTools(job)) return false;
	const prompt = String(job.prompt ?? "");
	if (/https?:\/\//.test(prompt)) return false;
	return namedFiles(prompt, { exists, home }).length === 0;
}

/** True when a pool step is possible for this job, so the account list is worth reading. */
export const poolPossible = (job, { remote = false } = {}) => !job.creditOnly && !remote && !job.repo;

function keyStep(lane, keys, skipped) {
	if (keys?.source === "disabled") {
		skipped.push(`${lane}: switched off`);
		return null;
	}
	if (!keys || keys.keys.length === 0) {
		skipped.push(`${lane}: no usable key${keys?.reason ? ` (the key listing failed: ${keys.reason})` : ""}`);
		return null;
	}
	return { lane, account: "credit", keys: keys.keys.map((k) => k.id) };
}

/** Why the agent lane cannot take this job, or null. */
export function agentRefusal(config, job, agentState) {
	const spec = config.kinds[job.kind];
	if (!spec || !config.agentReadyKinds.includes(job.kind)) return `kind ${job.kind} is not listed as agent-ready`;
	if (job.repo) return "a repository job runs only on the pool";
	if (job.permissionMode) return "a permission mode runs only on the pool";
	const asked = requestedTools(job.allowedTools);
	const shell = asked.find((t) => SHELL_TOOLS.includes(t));
	if (shell) return `the grant names ${shell}, which the agent lane never runs`;
	const extra = asked.find((t) => !spec.tools.includes(t));
	if (extra) return `the grant names ${extra}, which kind ${job.kind} does not list`;
	if (agentState && !agentState.ready) return agentState.reason ?? "not ready";
	return null;
}

/**
 * @param {object} o
 * @param {object} o.config
 * @param {object} o.job       { kind, textOnly, batchable, creditOnly, cwd, permissionMode, allowedTools, addDir, repo }
 * @param {object} [o.keys]    creditKeys() for the credit lane
 * @param {object} [o.batchKeys]  creditKeys({ lane: "batch" })
 * @param {object} [o.agentKeys]  creditKeys({ lane: "agent" })
 * @param {object} [o.agentState] { ready, reason }: the version check, the not-covered mark and the daily cap
 * @param {object|null} [o.poolList]  the account list, or null when it could not be read
 * @param {boolean} [o.remote]  the dev role with a remote service
 * @param {string|null} [o.remoteBlock]  why this job cannot go to the remote service
 * @returns {{ steps: object[], skipped: string[] }}
 */
export function planLanes({ config, job, keys, batchKeys, agentKeys, agentState, poolList = null, remote = false, remoteBlock = null, resetReady = false }) {
	const column = job.column ?? config.kindColumns?.[job.kind] ?? DEFAULT_COLUMN;
	const tiers = config.columns[column];
	if (!tiers) return { steps: [], skipped: [`column ${column} is not configured`] };
	const steps = [];
	const skipped = [];
	let poolDry = false;
	for (const { kind } of tiers) {
		if (kind === "credit-keys") creditTier({ config, job, keys, batchKeys, agentKeys, agentState, steps, skipped });
		else if (kind === "lend") skipped.push(`column ${column} lends keys: use poolshark lend ${column}`);
		else if (job.creditOnly) continue;
		else if (kind === "pool") poolDry = poolTier({ job, poolList, remote, remoteBlock, steps, skipped });
		// The reset tier acts only when the pool was read and had no room; it claims one reset, then the router retries the pool.
		else if (poolDry && resetReady) steps.push({ lane: "reset", account: "claim" });
	}
	return { steps, skipped };
}

/** The credit tier: the batch, credit or agent step for this job, or the reason there is none. */
function creditTier({ config, job, keys, batchKeys, agentKeys, agentState, steps, skipped }) {
	if (isTextJob(job)) {
		if (job.batchable && config.batchableKinds.includes(job.kind)) {
			const s = keyStep("batch", batchKeys, skipped);
			if (s) steps.push(s);
		} else {
			if (job.batchable) skipped.push(`batch: kind ${job.kind} is not batchable`);
			const s = keyStep("credit", keys, skipped);
			if (s) steps.push(s);
		}
	} else if (job.kind === "judgment" && !config.agentReadyKinds.includes("judgment")) {
		skipped.push("credit: a judgment job without --text-only keeps its pool tools");
	} else {
		const refusal = agentRefusal(config, job, agentState);
		if (refusal) skipped.push(`agent: ${refusal}`);
		else {
			const s = keyStep("agent", agentKeys, skipped);
			if (s) steps.push({ ...s, engine: config.reviewLoop.enabled && job.kind === "review" ? "loop" : "sdk" });
		}
	}
}

/** The pool tier: the remote or pool step. Returns true when the pool was read and no account has room. */
function poolTier({ job, poolList, remote, remoteBlock, steps, skipped }) {
	if (remote) {
		if (remoteBlock) skipped.unshift(`remote: ${remoteBlock}`);
		else steps.push({ lane: "remote", account: "service" });
		skipped.push("pool: this machine sends pool jobs to the job service");
		return false;
	}
	if (job.repo) {
		skipped.push("pool: a --repo job runs only through the job service, which this machine does not reach");
		return false;
	}
	if (!poolList) {
		skipped.push("pool: account list unavailable");
		return false;
	}
	const pick = pickPoolAccount(poolList);
	if (pick) steps.push({ lane: "pool", account: pick.account, ...(pick.switch ? { switch: true } : {}) });
	else skipped.push("pool: no account has room");
	return !pick;
}
