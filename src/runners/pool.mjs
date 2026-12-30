/**
 * src/runners/pool.mjs: a job as one `claude -p` run on the login pool.
 *
 * On the active login when it has room; when it is full, on another account with room through the account-switch
 * tool: `<cswap> run --require-session --share-history <account> -- <claude args>`, with the claude program's folder
 * first on PATH (the tool starts the first `claude` there). The child's environment never holds a key: every credit
 * key name, the browser key, the service token, the names config lists as handed, the remote token, API keys and the
 * profile folder are removed. A job with no working folder runs in an empty scratch folder with instruction files off.
 */
import { vaultTokenNames } from "../secret-adapters/onepassword.mjs";
import nodeFs from "node:fs";
import path from "node:path";
import { READ_ONLY_TOOLS } from "../engine/guard.mjs";
import { pluginIds } from "../engine/plugins.mjs";
import { stateFolder } from "../engine/state-file.mjs";

export const RUN_TIMEOUT_MS = 15 * 60 * 1000;
/** The cause of a model refusal, the same words on every lane. */
export const REFUSED = "the model refused (stop reason refusal)";
const STRIPPED = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CONFIG_DIR"];
const USAGE_LIMIT_RE = /\b(?:usage limit|limit reached|out of extra usage|weekly limit|5-hour limit|session limit)\b/i;
/**
 * A limit reply is the whole short answer, even with exit 0 and no error flag ("You've hit your session limit · resets 3pm"):
 * matched only at the start of a text under BANNER_MAX characters, so an answer that mentions a limit stays an answer.
 */
const LIMIT_BANNER_RE = /^\s*(?:claude (?:ai )?usage limit|usage limit|you['\u2019]ve hit your\b|you have reached your\b|limit reached|out of extra usage|weekly limit|5-hour limit|session limit)/i;
const BANNER_MAX = 200;

/**
 * The `enabledPlugins` value that turns off each id under `home` whose plugin name is on `names` (the config's `pluginsOff`,
 * by plugin name under any marketplace); null for none. Every other plugin and hook stays.
 */
export function pluginsOff(home, names, fs = nodeFs) {
	const off = home ? pluginIds({ home }, fs).filter((id) => names.includes(id.slice(0, id.indexOf("@")))) : [];
	return off.length ? Object.fromEntries(off.map((id) => [id, false])) : null;
}

/** The tools a job is granted: its own list, else its kind's tools for an agent-ready kind or review. Undefined for none. */
export function jobGrant(config, job) {
	// A kind's tool list becomes the grant only for an agent-ready kind or review, never for plain judgment.
	const kindTools = config.agentReadyKinds.includes(job.kind) || job.kind === "review" ? config.kinds[job.kind]?.tools : undefined;
	return job.allowedTools ?? (kindTools?.length ? kindTools.join(",") : undefined);
}

/** The probe rule a helper reads before its work: one probe command; a refusal stops the run and names the missing tool. */
export const PROBE_RULE = "Before the real work, run one probe command: `true`. If it is refused, stop at once, do no other work, and answer with one line that names the tool you lack (Bash) and says the brief was sent without an allowance for it (--allowed-tools).";

/** The text a pool job sends: the system text, the probe rule for a job that may run tools, then the prompt. */
export function jobInput(job) {
	// A job that goes on in a session has read the rule there.
	const parts = [job.system, job.textOnly || job.resume ? undefined : PROBE_RULE, job.prompt].filter(Boolean);
	return parts.join("\n\n");
}

/** A child environment with every key name removed. `extra` is added last. */
export function childEnv(config, base, extra = {}) {
	const env = { ...base };
	// A machine with its own login (a container) keeps the login's token and folder: they are how claude signs in there.
	const names = new Set([...STRIPPED.filter((n) => !(config.ownLogin && (n === "CLAUDE_CODE_OAUTH_TOKEN" || n === "CLAUDE_CONFIG_DIR"))), ...config.handedKeyNames, config.browserKey, config.remote?.tokenField, config.service?.tokenField].filter(Boolean));
	for (const name of Object.keys(env)) if (names.has(name) || config.keyPattern.test(name)) delete env[name];
	// The vault tokens are read by the engine in its own process; no job needs them. GH_TOKEN and GITHUB_TOKEN stay for the gh wrapper.
	for (const name of config.vaultTokenNames ?? vaultTokenNames(null)) delete env[name];
	return { ...env, CLAUDE_CODE_PROMPT_CACHE_TTL: "5m", ...extra };
}

/** Two settings objects as one: lists are joined, objects merged key by key, any other value taken from `b`. */
function join(a, b) {
	if (Array.isArray(a) && Array.isArray(b)) return [...a, ...b];
	const obj = (x) => x && typeof x === "object" && !Array.isArray(x);
	if (!obj(a) || !obj(b)) return b;
	const out = { ...a };
	for (const [k, v] of Object.entries(b)) out[k] = Object.hasOwn(a, k) ? join(a[k], v) : v;
	return out;
}

/**
 * The claude arguments for one pool job. The program keeps only the last `--settings` value (proved against the real program), so the job's deny settings file, the plugins turned off and the job service's channel file go as one joined value; a settings
 * file that cannot be read as JSON throws, so no job runs without its safeguards.
 */
export function poolArgs(config, job, env = {}, fs = nodeFs) {
	const args = ["-p", "--output-format", "json", "--verbose"];
	if (job.resume) args.push("--resume", job.resume);
	if (job.model) args.push("--model", job.model);
	if (job.permissionMode) args.push("--permission-mode", job.permissionMode);
	const allowed = jobGrant(config, job);
	if (allowed) args.push("--allowedTools", allowed);
	for (const dir of String(job.addDir ?? "").split(",").filter(Boolean)) args.push("--add-dir", dir);
	args.push("--disallowedTools", [...config.disallowedTools, ...(job.disallowedTools ? [job.disallowedTools] : [])].join(","));
	const read = (file) => {
		try {
			return JSON.parse(fs.readFileSync(file, "utf8"));
		} catch (e) {
			throw new Error(`cannot read the settings file ${file}: ${e.message}`);
		}
	};
	const off = pluginsOff(env.HOME, config.pluginsOff, fs);
	// The job's own safeguards, the plugins turned off, then the job service's channel (its message hook and push guard).
	const parts = [job.denySettings && read(job.denySettings), off && { enabledPlugins: off }, config.settingsChannelEnv && env[config.settingsChannelEnv] && read(env[config.settingsChannelEnv])].filter(Boolean);
	if (parts.length) args.push("--settings", JSON.stringify(parts.reduce(join)));
	// `--text-only` promises no tools: without this the login's own permission mode would hand the job every tool. A job marked text by itself (autoText) keeps its tools.
	if (job.noTools || (job.textOnly && !job.autoText)) args.push("--tools", "", "--strict-mcp-config", "--disable-slash-commands");
	return args;
}

/** The result object out of `--output-format json` stdout (an object or an event array). */
export function parseClaudeJson(stdout) {
	try {
		const parsed = JSON.parse(stdout);
		if (Array.isArray(parsed)) return [...parsed].reverse().find((e) => e?.type === "result") ?? null;
		return parsed && typeof parsed === "object" ? parsed : null;
	} catch {
		return null;
	}
}

/** The short model names the claude program takes: each asks for its family's current model. */
const MODEL_FAMILIES = Object.freeze(["sonnet", "opus", "haiku", "fable"]);

/**
 * True when a run asked for `requested` and ran `ran` (both without a `[1m]` tag): the same id, a short name and a model of
 * its family (`sonnet` and `claude-sonnet-4-5-20250929`), or an id without its date and the dated id it names.
 */
function sameModel(requested, ran) {
	const asked = requested.toLowerCase();
	const main = ran.toLowerCase();
	if (asked === main) return true;
	if (MODEL_FAMILIES.includes(asked)) return main.split("-").includes(asked);
	return main.startsWith(`${asked}-`) && /^\d{8}$/.test(main.slice(asked.length + 1));
}

/** Which model ran, from the init event, checked against the run's own model use. */
export function runModel(stdout, requested) {
	const strip = (m) => String(m ?? "").replace(/\[.*\]$/, "");
	let init = null;
	try {
		const parsed = JSON.parse(stdout);
		if (Array.isArray(parsed)) init = parsed.find((e) => e?.type === "system" && e.subtype === "init") ?? null;
	} catch {}
	const main = init?.model ? strip(init.model) : null;
	const used = Object.keys(parseClaudeJson(stdout)?.modelUsage ?? {}).map(strip);
	const ok = main !== null && (!requested || (sameModel(strip(requested), main) && used.includes(main)));
	return { main, ...(requested ? { requested } : {}), ok, cliVersion: init?.claude_code_version ?? null };
}

/** Text of the blocks of an assistant or user event's content. */
const textOf = (content) => (typeof content === "string" ? content : Array.isArray(content) ? content.filter((b) => b?.type === "text").map((b) => b.text ?? "").join("") : "");

/**
 * The turns of an event array: top-level events only, assistant blocks grouped by message id. Returns the last
 * assistant message's stop reason, the first path a tool outside READ_ONLY_TOOLS was given in a call that worked (its
 * result is no error, and no event or result message says it was denied: each record can miss one), and a final reply that a
 * blocked Stop hook was followed by more turns (`reportBeforeBlock`). A streamed assistant message has a null stop
 * reason (the pinned Agent SDK's sdk.d.ts, SDKAssistantMessage): a final reply is then one with text and no tool call.
 */
function readTurns(stdout) {
	let events;
	try {
		events = JSON.parse(stdout);
	} catch {
		return {};
	}
	if (!Array.isArray(events)) return {};
	const turns = [];
	const writes = [];
	const worked = new Set();
	const denied = new Set();
	let blocked = false;
	let reportBeforeBlock = null;
	let turnsAfterBlock = 0;
	for (const e of events) {
		if (!e || e.parent_tool_use_id) continue;
		if (e.type === "user" && Array.isArray(e.message?.content)) for (const b of e.message.content) if (b?.type === "tool_result" && !b.is_error) worked.add(b.tool_use_id);
		if (e.type === "system" && e.subtype === "permission_denied") denied.add(e.tool_use_id);
		if (e.type === "result") for (const d of e.permission_denials ?? []) denied.add(d?.tool_use_id);
		if (e.type === "assistant" && e.message) {
			let turn = turns.at(-1);
			if (!turn || turn.id !== e.message.id || e.message.id === undefined) turns.push((turn = { id: e.message.id, text: "", stopReason: null, calledTool: false }));
			turn.text += textOf(e.message.content);
			if (e.message.stop_reason) turn.stopReason = e.message.stop_reason;
			for (const b of Array.isArray(e.message.content) ? e.message.content : []) {
				if (b?.type === "tool_use") turn.calledTool = true;
				if (b?.type !== "tool_use" || READ_ONLY_TOOLS.includes(b.name)) continue;
				const p = [b.input?.file_path, b.input?.notebook_path].find((v) => typeof v === "string" && v);
				if (p) writes.push({ id: b.id, path: p });
			}
			if (blocked && reportBeforeBlock !== null) turnsAfterBlock++;
		} else if (!blocked && isBlockedStop(e)) {
			// The last final reply before the block is the report; later turns only count when the run went on.
			const last = turns.at(-1);
			if (last && !last.calledTool && (last.stopReason ?? "end_turn") === "end_turn" && last.text.trim()) {
				blocked = true;
				reportBeforeBlock = last.text;
			}
		}
	}
	const wrotePath = writes.find((w) => worked.has(w.id) && !denied.has(w.id))?.path;
	return { stopReason: turns.at(-1)?.stopReason, wrotePath, report: turnsAfterBlock > 0 ? reportBeforeBlock : null };
}

/** The run's stop reason: the result event's, else the last assistant message's. A refusal in either place is a refusal. */
const runStopReason = (parsed, turns) => (turns.stopReason === "refusal" ? "refusal" : (parsed?.stop_reason ?? turns.stopReason));

/** A record showing a Stop hook blocked the stop (made the run continue): see tests/fixtures/stop-hook-blocked.json. */
function isBlockedStop(e) {
	if (e.type === "system" && e.subtype === "stop_hook_summary") return Array.isArray(e.hookErrors) && e.hookErrors.length > 0 && e.preventedContinuation !== true;
	return e.type === "user" && /^Stop hook feedback/.test(textOf(e.message?.content));
}

/** What the claude program says of a session it cannot find. */
const NO_SESSION_RE = /^No conversation found with session ID\b/im;
const LOGIN_RE = /\b(?:not logged in|invalid api key|authentication|oauth token|credit balance)\b/i;

/** The session a run was in, from its init event or its result, or null. */
export function sessionOf(stdout) {
	let events;
	try {
		events = [JSON.parse(stdout)].flat();
	} catch {
		return null;
	}
	const id = events.find((e) => e?.type === "system" && e.subtype === "init")?.session_id ?? parseClaudeJson(stdout)?.session_id;
	return typeof id === "string" && id ? id : null;
}

/**
 * True when a job that named a session failed because that session cannot go on: the program does not find it, no turn
 * began, or the model refuses its content for good (400, 413: too long). A limit, a lost login, an outage and a stop say
 * nothing of the session. The caller then sends the whole job again without --resume.
 */
export function sessionLost(r, verdict) {
	if (verdict.outcome !== "error" || r.timedOut || r.aborted || r.code === 143 || r.code === 137) return false;
	if (NO_SESSION_RE.test(r.stderr ?? "") || NO_SESSION_RE.test(r.stdout ?? "")) return true;
	const parsed = parseClaudeJson(r.stdout);
	if (!parsed?.is_error) return false;
	const status = parsed.api_error_status;
	if ([400, 413].includes(status)) return !LOGIN_RE.test(String(parsed.result ?? ""));
	return !status && parsed.num_turns === 0 && !LOGIN_RE.test(String(parsed.result ?? ""));
}

/** One finished run as a verdict: ok | usage_limit | error. `now` stamps the exit 143 and 137 lines. */
export function classifyRun(r, requested, now = Date.now) {
	const parsed = parseClaudeJson(r.stdout);
	const run = runModel(r.stdout, requested);
	const turns = readTurns(r.stdout);
	// A blocked Stop hook made the run take another turn after its report: the report is the answer, even when that turn failed.
	const afterBlock = turns.report && !r.timedOut && !r.aborted && (r.code === 0 || parsed?.is_error);
	// The report's own turn ended the answer (end_turn): a refusal in the extra turn does not undo it.
	const stopReason = afterBlock ? "end_turn" : runStopReason(parsed, turns);
	const result = typeof parsed?.result === "string" ? parsed.result.trim() : "";
	if (!afterBlock && result.length < BANNER_MAX && LIMIT_BANNER_RE.test(result)) return { outcome: "usage_limit", detail: "usage limit", run };
	if ((r.code === 0 && parsed && !parsed.is_error) || afterBlock) {
		if (!run.ok) return { outcome: "error", detail: `asked for ${requested ?? "the default model"}, the run reported ${run.main ?? "no model"}`, run };
		const failed = parsed?.is_error || !String(parsed?.result ?? "").trim();
		const warning = afterBlock ? `a Stop hook blocked the stop and the run took another turn after the report; ${failed ? "that turn failed; " : ""}the report is returned` : undefined;
		return {
			outcome: "ok",
			text: afterBlock ? turns.report : typeof parsed.result === "string" ? parsed.result : "",
			usage: parsed?.usage ?? {},
			costUsd: parsed?.total_cost_usd ?? null,
			run,
			...(stopReason ? { stopReason } : {}),
			...(turns.wrotePath ? { wrotePath: turns.wrotePath } : {}),
			...(warning ? { warning } : {}),
		};
	}
	if (r.timedOut) return { outcome: "error", detail: "timed out", run };
	if (r.aborted) return { outcome: "error", detail: "stopped", run };
	if (stopReason === "refusal") return { outcome: "error", detail: REFUSED, stopReason, run };
	const text = [typeof parsed?.result === "string" ? parsed.result : "", r.stderr ?? "", parsed ? "" : (r.stdout ?? "")].join("\n");
	if (USAGE_LIMIT_RE.test(text)) return { outcome: "usage_limit", detail: "usage limit", run };
	if (r.code === 143 || r.code === 137) return { outcome: "error", detail: `claude exit ${r.code} (a ${r.code === 143 ? "SIGTERM" : "SIGKILL"}, likely from outside this command) at ${new Date(now()).toISOString()}`, run };
	const line = text.split("\n").find((l) => l.trim()) ?? "";
	return { outcome: "error", detail: line.trim().slice(0, 200) || `exit ${r.code}`, run };
}

/**
 * Run one pool step. `step` is the planner's { account, switch }.
 * @returns {Promise<object>} a classifyRun verdict plus `account`
 */
export async function runPool({ config, job, step, exec, env, signal, now }) {
	const claude = config.claudePath ?? "claude";
	const cwd = job.cwd ?? path.join(config.stateDir, "scratch");
	if (!job.cwd) stateFolder(cwd);
	const extra = job.cwd ? {} : { CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1" };
	const childEnvironment = childEnv(config, env, extra);
	let args;
	try {
		args = poolArgs(config, job, env);
	} catch (e) {
		return { outcome: "error", detail: e.message, account: step.account };
	}
	let cmd = claude;
	let argv = args;
	if (step.switch && !config.ownLogin) {
		if (!config.cswapPath) return { outcome: "error", detail: "the account option needs cswapPath in config", account: step.account };
		cmd = config.cswapPath;
		argv = ["run", "--require-session", "--share-history", String(step.account), "--", ...args];
		if (path.isAbsolute(claude)) childEnvironment.PATH = [path.dirname(claude), ...String(childEnvironment.PATH ?? "").split(":").filter((d) => d && d !== path.dirname(claude))].join(":");
	}
	const input = jobInput(job);
	const r = await exec(cmd, argv, { env: childEnvironment, cwd, input, timeoutMs: job.timeoutMs ?? RUN_TIMEOUT_MS, signal });
	const verdict = classifyRun(r, job.model, now);
	const sessionId = sessionOf(r.stdout);
	return { ...verdict, account: step.account, ...(sessionId ? { sessionId } : {}), ...(job.resume && sessionLost(r, verdict) ? { sessionLost: true } : {}) };
}
