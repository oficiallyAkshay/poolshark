/**
 * src/runners/agent.mjs: a job with read-only tools on the API credit, through the Agent SDK.
 *
 * Opt-in by config only: the planner sends a job here only when its kind is listed agent-ready and every tool it asks
 * for is in its kind's list. Shell tools are always refused. The review kind's tools are Read, Grep and Glob.
 * Guards, all in-process (no settings file, no session hook): only the kind's tools are offered (the SDK's `tools`), none
 * is approved in advance (an empty `allowedTools`, so the callback is never skipped), the SDK's PreToolUse hook checks
 * every tool call's paths (an exception or a timeout denies), and `canUseTool` denies by default. No setting sources load, so no project hook
 * runs; the review kind gets the repository's CLAUDE.md text in its system prompt instead. The child runs the claude
 * program from config with DISABLE_AUTOUPDATER=1, a scratch HOME and CLAUDE_CONFIG_DIR inside the job, and only the
 * key, PATH, LANG and the job's --env-allow names in its environment.
 * Settle rule: once a tool that can change something ran, any failure ends the job (exit 5). A job that ran only
 * read-only tools may move on, but only to the pool, never to another key. Before any tool ran, a spent or refused
 * key moves to the next key, unless the key still answers a text call: then the credit does not cover agent runs,
 * and a lane-level mark (no key name) sends agent jobs to the pool until it is cleared.
 * Every job reserves its kind's cap in the daily ledger first.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { guardRoots, READ_ONLY_TOOLS, refusal } from "../engine/guard.mjs";
import { spreadKeys } from "../engine/keys.mjs";
import { identify } from "../engine/lock.mjs";
import { reserve, settle } from "../engine/ledger.mjs";
import { NAME_IT, NAME_SDK } from "../engine/find-claude.mjs";
import { stateFolder, writeState } from "../engine/state-file.mjs";
import { probeKey } from "../engine/probe.mjs";
import { requestedTools } from "../engine/planner.mjs";
import { SHELL_TOOLS } from "../engine/settings.mjs";
import { REFUSED } from "./pool.mjs";

export const AGENT_TIMEOUT_MS = 15 * 60 * 1000;
export const HOOK_TIMEOUT_MS = 5000;
const CREDIT_LOW_RE = /credit balance (?:is )?too low/i;
const USAGE_LIMIT_RE = /reached your specified API usage limits/i;
const REJECTED_RE = /invalid x-api-key|authentication_error|invalid api key|permission_error|unauthorized/i;

const notCoveredFile = (config) => path.join(config.stateDir, "agent-not-covered.json");
const selfTestFile = (config) => path.join(config.stateDir, "self-test.json");

/** A JSON file's contents, or null when it is missing or not JSON. */
export async function readJson(file) {
	try {
		return JSON.parse(await fs.readFile(file, "utf8"));
	} catch {
		return null;
	}
}

/** The lane-level not-covered mark: `{ at }` or null. It names no key. */
export const readNotCovered = (config) => readJson(notCoveredFile(config));
export async function setNotCovered(config, nowMs) {
	writeState(notCoveredFile(config), JSON.stringify({ at: new Date(nowMs).toISOString() }));
}
export const clearNotCovered = (config) => fs.unlink(notCoveredFile(config)).catch(() => {});

/** The self-test's record of the claude version it last checked the agent lane with. */
export const readSelfTest = (config) => readJson(selfTestFile(config));

/** -1, 0 or 1 for two x.y.z versions. */
export function compareVersions(a, b) {
	const pa = a.split(".").map(Number);
	const pb = b.split(".").map(Number);
	for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
	return 0;
}

/** Whether the agent lane may run now: `{ ready, reason }`. Reads the mark, the claude version and the self-test record. */
export async function agentState({ config, exec }) {
	if (!config.claudePath) return { ready: false, reason: `no claude program on PATH: ${NAME_IT}` };
	if (!config.sdkPath) return { ready: false, reason: `no agent SDK beside claude: ${NAME_SDK}` };
	const mark = await readNotCovered(config);
	if (mark) return { ready: false, reason: `the credit did not pay for an agent run (marked ${mark.at})` };
	const r = await exec(config.claudePath, ["--version"], { timeoutMs: 10_000 });
	const version = /(\d+\.\d+\.\d+)/.exec(r.stdout ?? "")?.[1];
	if (!version) return { ready: false, reason: "the claude version could not be read" };
	if (config.claudeVersionFloor && compareVersions(version, config.claudeVersionFloor) < 0) return { ready: false, reason: `claude ${version} is below the floor ${config.claudeVersionFloor}` };
	const tested = await readSelfTest(config);
	if (tested?.claudeVersion !== version) return { ready: false, reason: `claude ${version} has not passed the self-test (last ${tested?.claudeVersion ?? "none"})` };
	return { ready: true, reason: null };
}

/** A PreToolUse hook that denies on a path refusal, an exception or a timeout. */
export function preToolUseHook(check, timeoutMs = HOOK_TIMEOUT_MS) {
	const deny = (why) => ({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: why } });
	return async (input) => {
		let timer;
		try {
			const why = await Promise.race([Promise.resolve().then(() => check(input?.tool_name, input?.tool_input)), new Promise((resolve) => (timer = setTimeout(() => resolve("the path check timed out"), timeoutMs)))]);
			return why ? deny(why) : { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } };
		} catch (e) {
			return deny(`the path check threw (${e?.message ?? e})`);
		} finally {
			clearTimeout(timer);
		}
	};
}

/** A canUseTool callback that allows only a listed tool whose paths pass; anything else is denied. */
export function canUseToolFor(allowed, check) {
	return async (tool, input) => {
		try {
			if (!allowed.includes(tool)) return { behavior: "deny", message: `${tool} is not allowed for this job` };
			const why = check(tool, input);
			return why ? { behavior: "deny", message: why } : { behavior: "allow", updatedInput: input };
		} catch (e) {
			return { behavior: "deny", message: `the check threw (${e?.message ?? e})` };
		}
	};
}

/** The review kind's system prompt: the job's own text and the repository's CLAUDE.md, when there is one. */
export async function systemPromptFor(job) {
	const parts = [];
	if (job.system) parts.push(job.system);
	if (job.kind === "review" && job.cwd) {
		const text = await fs.readFile(path.join(job.cwd, "CLAUDE.md"), "utf8").catch(() => null);
		if (text) parts.push(`The repository's instructions (CLAUDE.md):\n\n${text}`);
	}
	const append = parts.join("\n\n");
	return append ? { type: "preset", preset: "claude_code", append } : undefined;
}

/** The SDK options for one key. Exported for the contract test. */
export function sdkOptions({ config, job, spec, key, cwd, addDirs, home, env, check, abortController, systemPrompt, extraEnv = {} }) {
	const childEnv = { PATH: env.PATH ?? "/usr/bin:/bin", LANG: env.LANG ?? "en_US.UTF-8", HOME: home, CLAUDE_CONFIG_DIR: path.join(home, ".claude"), DISABLE_AUTOUPDATER: "1", ANTHROPIC_API_KEY: key.value };
	for (const name of job.envAllow ?? []) if (env[name] !== undefined) childEnv[name] = env[name];
	// Only the self-test passes extraEnv (its fake origin), in-process.
	Object.assign(childEnv, extraEnv);
	const disallowed = [...SHELL_TOOLS, ...String(job.disallowedTools ?? "").split(",").filter(Boolean)];
	// The job's own list narrows the kind's list; it never widens it.
	const tools = job.allowedTools ? spec.tools.filter((t) => requestedTools(job.allowedTools).includes(t)) : [...spec.tools];
	return {
		cwd,
		additionalDirectories: addDirs,
		model: job.model,
		maxTurns: spec.maxTurns,
		maxBudgetUsd: spec.maxUsd,
		// Only these tools are offered to the model (no Edit, Write, Agent or other tool exists in the run).
		tools,
		// No tool is approved in advance: a listed name would skip canUseTool, so every call meets the hook and then the callback.
		allowedTools: [],
		disallowedTools: [...new Set(disallowed)],
		permissionMode: "default",
		settingSources: [],
		...(systemPrompt ? { systemPrompt } : {}),
		env: childEnv,
		pathToClaudeCodeExecutable: config.claudePath,
		canUseTool: canUseToolFor(tools, check),
		hooks: { PreToolUse: [{ hooks: [preToolUseHook(check)] }] },
		abortController,
	};
}

/**
 * Run one agent step. `d` holds config, keyWalk, fetch, env, now, marker, signal, loadSdk (tests), lockOpts.
 * @returns {Promise<object>} ok | unavailable | unknown { settled? , readOnly? }
 */
export async function runAgent({ step, job, d, event }) {
	const { config } = d;
	const spec = config.kinds[job.kind];
	const env = d.env ?? process.env;
	const owner = await identify(process.pid);
	const held = await reserve(config, { usd: spec.maxUsd, owner, now: d.now, lockOpts: d.lockOpts });
	if (held.refused) return { outcome: "unavailable", detail: `agent: ${held.refused}` };
	// Nothing sent costs nothing; an unknown outcome with no reported cost is charged the full reservation (null).
	let reported = 0;
	try {
		const runDir = path.join(config.stateDir, "agent-runs", held.id);
		const home = path.join(runDir, "home");
		stateFolder(path.join(home, ".claude"));
		const cwd = job.cwd ?? path.join(runDir, "work");
		if (!job.cwd) stateFolder(cwd);
		const addDirs = String(job.addDir ?? "").split(",").filter(Boolean);
		let roots;
		try {
			roots = guardRoots({ cwd, addDirs, home: env.HOME ?? os.homedir() });
		} catch (e) {
			return { outcome: "unavailable", detail: `agent: ${e.message}` };
		}
		const check = (tool, input) => refusal(tool, input, { roots, cwd });
		if (step.engine === "loop") {
			const { runLoop } = await import("./loop.mjs");
			const v = await runLoop({ config, job, spec, keys: await laneKeys(d, step), check, cwd, d, event });
			reported = v.costUsd ?? (v.outcome === "unknown" ? null : 0);
			return v;
		}
		let sdk;
		try {
			sdk = await (d.loadSdk ?? (() => import(pathToFileURL(config.sdkPath).href)))();
		} catch (e) {
			return { outcome: "unavailable", detail: `agent: the SDK did not load (${e?.message ?? e})` };
		}
		const systemPrompt = await systemPromptFor(job);
		for (const key of await laneKeys(d, step)) {
			const abortController = new AbortController();
			const stop = () => abortController.abort();
			d.signal?.addEventListener("abort", stop, { once: true });
			const timer = setTimeout(stop, job.timeoutMs ?? AGENT_TIMEOUT_MS);
			const ran = [];
			let result = null;
			let init = null;
			let failure = null;
			d.marker(`[${config.name}] sending\n`);
			try {
				for await (const m of sdk.query({ prompt: job.prompt, options: sdkOptions({ config, job, spec, key, cwd, addDirs, home, env, check, abortController, systemPrompt }) })) {
					if (m?.type === "assistant") for (const b of m.message?.content ?? []) if (b?.type === "tool_use") ran.push(b.name);
					if (m?.type === "system" && m.subtype === "init") init = m;
					if (m?.type === "result") result = m;
				}
			} catch (e) {
				failure = String(e?.message ?? e);
			} finally {
				clearTimeout(timer);
				d.signal?.removeEventListener("abort", stop);
			}
			if (typeof result?.total_cost_usd === "number") reported += result.total_cost_usd;
			const text = typeof result?.result === "string" ? result.result : "";
			const wrote = ran.some((t) => !READ_ONLY_TOOLS.includes(t));
			if (result && result.subtype === "success" && !result.is_error && !failure && init?.apiKeySource !== "ANTHROPIC_API_KEY") {
				// The run was not paid by the credit key (it ran on a login): mark the lane, and keep the settle rule.
				await setNotCovered(config, (d.now ?? Date.now)());
				await event({ lane: "agent", outcome: "not-covered", detail: `the SDK reported apiKeySource ${init?.apiKeySource ?? "none"}` });
				const detail = `agent: the run was paid by ${init?.apiKeySource ?? "no API key"}, not the credit key; marked`;
				return wrote ? { outcome: "unknown", settled: true, detail, key: key.id } : { outcome: "unknown", readOnly: true, detail, key: key.id };
			}
			if (result && result.subtype === "success" && !result.is_error && !failure) {
				await event({ lane: "agent", outcome: "ok", key: key.id, tokens: result.usage, costUsd: result.total_cost_usd });
				return { outcome: "ok", text, usage: result.usage ?? {}, costUsd: result.total_cost_usd ?? null, stopReason: result.stop_reason ?? null, key: key.id, toolsRan: ran };
			}
			if (result?.stop_reason === "refusal") {
				// A refused error result was billed and is the model's answer: it settles, and no other key or lane gets the job.
				await event({ lane: "agent", outcome: "settled", key: key.id, costUsd: result.total_cost_usd, detail: REFUSED });
				return { outcome: "unknown", settled: true, detail: REFUSED, stopReason: "refusal", key: key.id, costUsd: result.total_cost_usd ?? null };
			}
			const why = [text, ...(Array.isArray(result?.errors) ? result.errors : []), failure].filter(Boolean).join("\n") || (result?.subtype ?? "no result");
			if (ran.length === 0 && USAGE_LIMIT_RE.test(why)) {
				await event({ lane: "agent", outcome: "spent", key: key.id });
				continue;
			}
			if (ran.length === 0 && CREDIT_LOW_RE.test(why)) {
				const still = await probeKey({ key: key.value, model: config.probeModel ?? job.model, fetch: d.fetch, now: d.now });
				if (still.answer === "answers") {
					await setNotCovered(config, (d.now ?? Date.now)());
					await event({ lane: "agent", outcome: "not-covered", detail: "credit too low for an agent run while the key answers text" });
					return { outcome: "unavailable", detail: "agent: the credit does not pay for agent runs; marked, jobs go to the pool" };
				}
				await event({ lane: "agent", outcome: "spent", key: key.id });
				continue;
			}
			if (ran.length === 0 && REJECTED_RE.test(why)) {
				await event({ lane: "agent", outcome: "rejected", key: key.id });
				continue;
			}
			if (typeof result?.total_cost_usd !== "number") reported = null;
			await event({ lane: "agent", outcome: wrote ? "settled" : "unknown", key: key.id, costUsd: result?.total_cost_usd, detail: why.slice(0, 200) });
			if (wrote) return { outcome: "unknown", settled: true, detail: `agent: ${why.slice(0, 300)} after a tool that can change something ran`, key: key.id, costUsd: result?.total_cost_usd ?? null };
			return { outcome: "unknown", readOnly: true, detail: `agent: ${why.slice(0, 300)}; it may be billed`, key: key.id, costUsd: result?.total_cost_usd ?? null };
		}
		return { outcome: "unavailable", detail: "agent: every key is spent or refused" };
	} finally {
		await fs.rm(path.join(config.stateDir, "agent-runs", held.id), { recursive: true, force: true }).catch(() => {});
		await settle({ id: held.id, file: held.file, reportedUsd: reported, lockOpts: d.lockOpts }).catch(() => {});
	}
}

async function laneKeys(d, step) {
	const { keys } = await d.keyWalk.creditKeys({ lane: "agent" });
	// The router takes the step's turn once (and publishes its first key); a direct call takes the next.
	return spreadKeys(keys.filter((k) => step.keys.includes(k.id)), Object.hasOwn(step, "turn") ? step.turn : await d.keyWalk.nextTurn?.(), d.config.keyExpiry);
}
