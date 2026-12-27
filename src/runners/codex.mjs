/**
 * src/runners/codex.mjs: a job as one `codex exec` run on a Codex login. Only a job that asked for Codex gets here.
 *
 * The run: `<codex> exec --json --skip-git-repo-check --sandbox <mode> --cd <folder> [--model <id>] [--add-dir <dir>] -`,
 * the prompt on stdin, `CODEX_HOME` set to the login's home. The child's environment holds no key: every name the pool
 * runner removes is removed, and so are the OpenAI key names, so the run is paid by the login and nothing else.
 * A key step (`step.key`, planned only when the config's openai-keys source sets `codexJobs`) runs the same command with
 * `CODEX_API_KEY` set to that one key and `CODEX_HOME` set to a folder of poolshark's own that holds no login.
 * Permission limits are the job's own, as Codex sandbox modes: no mode, `default` and `plan` read only; `acceptEdits`
 * writes inside the job's folder; `bypassPermissions` has no sandbox. A mode with no sandbox is refused, never guessed.
 * Verdict: ok, usage_limit (the login is full: the next login gets the job), unavailable (the login is signed out: the
 * next login gets the job) or error (the run ends: a job with tools may have done work that must not run twice).
 */
import path from "node:path";
import { plainValue } from "../engine/keys.mjs";
import { redactSecrets } from "../engine/redact.mjs";
import { stateFolder } from "../engine/state-file.mjs";
import { childEnv, RUN_TIMEOUT_MS } from "./pool.mjs";

const CODEX_SANDBOX = Object.freeze({ default: "read-only", plan: "read-only", acceptEdits: "workspace-write", bypassPermissions: "danger-full-access" });
const STRIPPED = ["OPENAI_API_KEY", "CODEX_API_KEY", "OPENAI_BASE_URL", "OPENAI_ORG_ID", "OPENAI_PROJECT", "CLAUDE_CODE_PROMPT_CACHE_TTL"];
const USAGE_LIMIT_RE = /\b(?:usage limit|rate limit reached|limit reached|quota exceeded|out of credits)\b/i;
const SIGNED_OUT_RE = /\b(?:not logged in|not signed in|401 unauthorized|token (?:is |has )?expired|refresh token)\b/i;

/** The sandbox for a job's permission mode, or null when Codex has none for it. */
const codexSandbox = (mode) => CODEX_SANDBOX[mode ?? "default"] ?? null;

/** Why Codex cannot run this job as asked, or null. These limits cannot be handed to Codex, so the job is refused, never run without them. */
export function codexRefusal(job) {
	if (job.batchable) return "--batchable is the credit's batch lane";
	if (job.creditOnly) return "--credit-only is the API credit";
	if (job.allowedTools) return "--allowed-tools is a Claude tool grant; Codex takes a sandbox (--permission-mode)";
	if (job.disallowedTools) return "--disallowed-tools is a Claude tool list";
	if (job.denySettings) return "--deny-settings is a Claude settings file";
	if (!codexSandbox(job.permissionMode)) return `--permission-mode ${job.permissionMode} has no Codex sandbox; the modes are ${Object.keys(CODEX_SANDBOX).join(", ")}`;
	return null;
}

/** The codex arguments for one job. */
export function codexArgs(job, cwd) {
	const args = ["exec", "--json", "--skip-git-repo-check", "--sandbox", codexSandbox(job.permissionMode), "--cd", cwd];
	if (job.model) args.push("--model", job.model);
	for (const dir of String(job.addDir ?? "").split(",").filter(Boolean)) args.push("--add-dir", dir);
	// The prompt comes on stdin.
	args.push("-");
	return args;
}

/** The child environment: no key of either provider, and the login's home. */
export function codexEnv(config, base, home, key = null) {
	const env = childEnv(config, base);
	for (const name of STRIPPED) delete env[name];
	// A key step (the config allows keys for Codex jobs): the one key this step runs on, and a home that holds no login.
	return { ...env, CODEX_HOME: home, ...(key ? { CODEX_API_KEY: key } : {}) };
}

/** One finished `codex exec --json` run as a verdict. */
export function classifyCodex(r) {
	let text = null;
	let usage = null;
	let completed = false;
	const errors = [];
	for (const line of String(r.stdout ?? "").split("\n")) {
		let e;
		try {
			e = JSON.parse(line);
		} catch {
			continue;
		}
		if (e?.type === "item.completed" && e.item?.type === "agent_message" && typeof e.item.text === "string") text = e.item.text;
		else if (e?.type === "turn.completed") {
			completed = true;
			usage = e.usage ?? null;
		} else if (e?.type === "turn.failed") errors.push(String(e.error?.message ?? "the turn failed"));
		else if (e?.type === "error") errors.push(String(e.message ?? "error"));
	}
	const said = [...errors, r.stderr ?? ""].join("\n");
	if (r.code === 0 && completed && errors.length === 0) {
		return { outcome: "ok", text: text ?? "", usage: usage ? { input_tokens: usage.input_tokens ?? null, output_tokens: usage.output_tokens ?? null, cache_read_input_tokens: usage.cached_input_tokens ?? null } : {}, costUsd: null };
	}
	if (r.timedOut) return { outcome: "error", detail: "timed out" };
	if (r.aborted) return { outcome: "error", detail: "stopped" };
	if (USAGE_LIMIT_RE.test(said)) return { outcome: "usage_limit", detail: "usage limit" };
	// A signed-out login fails before any turn: nothing ran, so the next login may take the job.
	if (!completed && text === null && SIGNED_OUT_RE.test(said)) return { outcome: "unavailable", detail: "the login is signed out" };
	const line = said.split("\n").find((l) => l.trim()) ?? "";
	return { outcome: "error", detail: line.trim().slice(0, 200) || `codex exit ${r.code}` };
}

/**
 * Run one Codex step. `step` is the planner's `{ lane: "codex", account: <login name> }`.
 * @returns {Promise<object>} a classifyCodex verdict plus `account`
 */
export async function runCodex({ config, job, step, exec, env, signal, secrets }) {
	const account = step.account;
	let login = config.codex?.logins.find((l) => l.name === account);
	let key = null;
	if (step.key) {
		// Only a key the config's openai-keys source lists, and only when it allows keys for Codex jobs.
		if (!config.openai?.codexJobs || !config.openai.keys.includes(account)) return { outcome: "error", detail: `the config allows no OpenAI key named ${account} for Codex jobs`, account };
		key = plainValue(await secrets?.get(account).catch(() => null));
		if (!key) return { outcome: "unavailable", detail: "the key has no value", account };
		login = { name: account, home: path.join(config.stateDir, "codex-key-home") };
		stateFolder(login.home);
	}
	if (!config.codexPath || !login) return { outcome: "error", detail: !login ? `no Codex login named ${account}` : "the config names no codexPath", account };
	const refusal = codexRefusal(job);
	if (refusal) return { outcome: "error", detail: `Codex cannot honour this job: ${refusal}`, account };
	const cwd = job.cwd ?? path.join(config.stateDir, "scratch");
	if (!job.cwd) stateFolder(cwd);
	const input = job.system ? `${job.system}\n\n${job.prompt}` : job.prompt;
	const r = await exec(config.codexPath, codexArgs(job, cwd), { env: codexEnv(config, env ?? {}, login.home, key), cwd, input, timeoutMs: job.timeoutMs ?? RUN_TIMEOUT_MS, signal });
	const verdict = classifyCodex(r);
	if (key && verdict.detail) verdict.detail = redactSecrets(verdict.detail, { values: [key] });
	return { ...verdict, account, ...(key ? { key: account } : {}) };
}
