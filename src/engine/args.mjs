/**
 * src/engine/args.mjs: the `run` flags, checked. Pure. The same flags as before, plus --text-only,
 * --caller, --deny-settings, --disallowed-tools and --env-allow. --lane is gone (the cloud lane was removed).
 */
import { BUILT_IN_KINDS } from "./planner.mjs";
import { codexRefusal } from "../runners/codex.mjs";
import { openaiRefusal } from "../runners/openai.mjs";
import { columnProvider, MAX_RUN_MINUTES, PROVIDERS } from "./settings.mjs";
import { readFlags } from "./flags.mjs";
import { JOB_ID_RE } from "./remote.mjs";

export const MAX_BATCH_TIMEOUT_MS = 12 * 60 * 60 * 1000;
const VALUE_FLAGS = ["kind", "model", "cwd", "resume", "permission-mode", "allowed-tools", "add-dir", "system", "max-tokens", "batch-timeout", "timeout", "repo", "branch", "caller", "deny-settings", "disallowed-tools", "env-allow", "batch-jobs", "column", "job-id", "provider"];
const BOOL_FLAGS = ["batchable", "credit-only", "text-only", "dry-run", "json", "detach", "steps"];
const PERMISSION_MODE_RE = /^[A-Za-z][A-Za-z-]*$/;
const REPO_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const BRANCH_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/;
const MODEL_RE = /^[A-Za-z0-9._[\]-]+$/;
/** A Claude session id: a lower-case UUID. */
const SESSION_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){4}[0-9a-f]{8}$/;
const CALLER_RE = /^[A-Za-z0-9._:/-]{1,80}$/;
const camel = (flag) => flag.slice(2).replace(/-(\w)/g, (_, c) => c.toUpperCase());
const dashed = (key) => `--${key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;

/** "30m", "90s", "2h" or bare seconds, to milliseconds; null when malformed. */
export function parseDuration(text) {
	const m = /^(\d+)(s|m|h)?$/.exec(String(text));
	if (!m) return null;
	return Number(m[1]) * { s: 1000, m: 60_000, h: 3_600_000 }[m[2] ?? "s"];
}

/** Parse `run` flags (the words after `run`). Returns the options or `{ error }`. */
export function parseRunArgs(rest, config) {
	const read = readFlags(rest, { values: VALUE_FLAGS, bools: BOOL_FLAGS, prompt: true });
	if (/^unknown argument --lane(=|$)/.test(read.error ?? "")) return { error: "--lane is gone: the lanes are chosen from the job (the cloud lane was removed)" };
	if (read.error) return { error: read.error };
	const out = { batchable: false, creditOnly: false, textOnly: false, dryRun: false, json: false, prompt: read.prompt };
	for (const [name, value] of Object.entries(read.flags)) out[camel(`--${name}`)] = value;
	const kinds = [...BUILT_IN_KINDS, ...Object.keys(config.kinds).filter((k) => !BUILT_IN_KINDS.includes(k))];
	if (!kinds.includes(out.kind)) return { error: `--kind must be one of ${kinds.join(", ")}` };
	if (out.column !== undefined && !(out.column in config.columns)) return { error: `--column must be one of ${Object.keys(config.columns).join(", ")}` };
	if (out.provider !== undefined && !PROVIDERS.includes(out.provider)) return { error: `--provider must be one of ${PROVIDERS.join(", ")}` };
	// A job is a Codex job only when it asks: by --provider codex, or by --column with a Codex column. Nothing else sends it there.
	const columnOf = out.column !== undefined ? columnProvider(config, out.column) : null;
	if (out.provider !== undefined && columnOf && out.provider !== columnOf) return { error: `--provider ${out.provider} does not go with --column ${out.column}, a ${columnOf} column` };
	if ((out.provider ?? columnOf) === "codex") {
		const column = out.column ?? Object.keys(config.columns).find((c) => columnProvider(config, c) === "codex");
		if (column === undefined) return { error: "--provider codex needs a codex-logins source in the config" };
		out.providerAsked = out.provider === "codex" ? "flag" : "column";
		Object.assign(out, { provider: "codex", column });
	} else if ((out.provider ?? columnOf) === "openai") {
		// The same rule for a paid OpenAI key: only the job's own --provider openai, or its --column with an OpenAI column.
		const column = out.column ?? Object.keys(config.columns).find((c) => columnProvider(config, c) === "openai");
		if (column === undefined) return { error: "--provider openai needs an openai-keys source in the config" };
		out.providerAsked = out.provider === "openai" ? "flag" : "column";
		Object.assign(out, { provider: "openai", column });
	} else delete out.provider;
	if (out.model !== undefined && !MODEL_RE.test(out.model)) return { error: "--model must be a model id" };
	if (out.jobId !== undefined && !JOB_ID_RE.test(out.jobId)) return { error: "--job-id must be 12 lower-case hex characters" };
	if (out.caller !== undefined && !CALLER_RE.test(out.caller)) return { error: "--caller must be a short name of letters, digits and ._:/-" };
	const toolFlags = ["cwd", "permissionMode", "allowedTools", "addDir", "repo"];
	if (out.textOnly) {
		const unfit = toolFlags.find((k) => out[k] !== undefined);
		if (unfit) return { error: `--text-only does not go with ${dashed(unfit)}: a text-only job has no tools or folders` };
	}
	if (out.creditOnly) {
		const unfit = out.kind !== "mechanical" && !out.textOnly ? `--kind ${out.kind} without --text-only` : toolFlags.find((k) => out[k] !== undefined);
		if (unfit) return { error: `--credit-only does not apply to ${unfit.startsWith("--") ? unfit : dashed(unfit)}: the credit can never serve that job` };
	}
	if (out.resume !== undefined) {
		if (!SESSION_RE.test(out.resume)) return { error: "--resume must be a Claude session id" };
		// The session is a file of the claude program on this machine: only a pool job here can go on in it.
		const unfit = out.provider ? `--provider ${out.provider}` : out.kind !== "judgment" ? `--kind ${out.kind}` : ["textOnly", "creditOnly", "batchable", "repo", "detach"].find((k) => out[k] !== undefined && out[k] !== false);
		if (unfit) return { error: `--resume does not go with ${unfit.startsWith("--") ? unfit : dashed(unfit)}: a session goes on only in a judgment job on a Claude login of this machine` };
	}
	if (out.permissionMode !== undefined && !PERMISSION_MODE_RE.test(out.permissionMode)) return { error: "--permission-mode must be a mode name such as acceptEdits" };
	if ((out.repo === undefined) !== (out.branch === undefined)) return { error: "--repo and --branch go together" };
	if (out.repo !== undefined) {
		if (!REPO_NAME_RE.test(out.repo)) return { error: "--repo must be a repository name" };
		if (!BRANCH_NAME_RE.test(out.branch) || out.branch.includes("..")) return { error: "--branch must be a branch name" };
	}
	if (out.maxTokens !== undefined) {
		out.maxTokens = /^\d+$/.test(out.maxTokens) ? Number(out.maxTokens) : 0;
		if (!(out.maxTokens >= 1 && out.maxTokens <= 128_000)) return { error: "--max-tokens must be a whole number from 1 to 128000" };
	}
	if (out.timeout !== undefined) {
		const minutes = /^\d+$/.test(out.timeout) ? Number(out.timeout) : 0;
		if (!(minutes >= 1 && minutes <= MAX_RUN_MINUTES)) return { error: `--timeout must be a whole number of minutes from 1 to ${MAX_RUN_MINUTES}` };
		out.timeoutMs = minutes * 60_000;
		delete out.timeout;
	}
	if (out.batchTimeout !== undefined) {
		out.batchTimeoutMs = parseDuration(out.batchTimeout);
		if (out.batchTimeoutMs === null) return { error: "--batch-timeout must look like 30m, 90s or 2h" };
		if (out.batchTimeoutMs > MAX_BATCH_TIMEOUT_MS) return { error: "--batch-timeout is at most 12h" };
		delete out.batchTimeout;
	}
	if (out.batchJobs !== undefined) {
		out.batchJobs = /^\d+$/.test(out.batchJobs) ? Number(out.batchJobs) : 0;
		if (!(out.batchJobs >= 1)) return { error: "--batch-jobs must be a whole number from 1" };
		if (!out.dryRun) return { error: "--batch-jobs goes with --dry-run: it asks whether a batch fits, and starts nothing" };
	}
	if (out.detach && !config.remote) return { error: "--detach needs a job service: this machine is not set up to reach one" };
	if (out.provider === "codex") {
		const unfit = codexRefusal(out);
		if (unfit) return { error: `--provider codex does not take this job: ${unfit}` };
	}
	if (out.provider === "openai") {
		const unfit = openaiRefusal(out, config);
		if (unfit) return { error: `--provider openai does not take this job: ${unfit}` };
	}
	if (out.envAllow !== undefined) {
		const names = out.envAllow.split(",").filter(Boolean);
		const off = names.find((n) => !config.envAllow.includes(n));
		if (off) return { error: `--env-allow ${off} is not on the config's list` };
		out.envAllow = names;
	}
	return out;
}
