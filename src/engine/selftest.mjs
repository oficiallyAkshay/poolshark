/**
 * src/engine/selftest.mjs: the `self-test` command, run by the install job before a flip. It spends nothing.
 *
 * Code checks: every module file imports; one dry-run plan per lane; `status --pool-only` with exactly the worker's
 * environment (HOME, PATH, LANG) gives JSON; one `api` envelope against a local fake origin (an in-process argument
 * of this file only, never a flag or an environment value). Environment checks: the claude program runs (its version
 * against the floor is a row that never blocks), the account-switch tool lists (production role), the vault lists the
 * key names, and with the dev role the job service answers /health and its token reads.
 * The agent check (`--agent`): one scripted tool call from the fake origin through the real claude program, which must
 * refuse a read outside the job's folder; when it does, the claude version is recorded, and the agent lane may run on it.
 * Exit 0: all passed; 1: a code fault; 3: an environment fault only. `--role` picks the role's checks (the install job
 * passes it). `--json` prints one line, the install job's contract: `{ ok, code: [reasons], environment: [reasons] }`
 * plus the rows and the claude version.
 */
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runApi } from "./api.mjs";

import { compareVersions, sdkOptions } from "../runners/agent.mjs";
import { NAME_IT } from "./find-claude.mjs";
import { refusal } from "./guard.mjs";
import { planLanes } from "./planner.mjs";
import { EXIT } from "./settings.mjs";
import { stateFolder, writeState } from "./state-file.mjs";
import { collectStatus } from "./status.mjs";

/** The self-test's envelope goes to a fake origin and spends nothing, so it is not published as a running credit step. */
const NOT_PUBLISHED = Object.freeze({ start: async () => null, end: async () => {} });

// The source folder: src/engine and src/runners together.
const here = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Every .mjs file of the source folder. */
async function moduleFiles(dir = here) {
	const out = [];
	for (const e of await fs.readdir(dir, { withFileTypes: true })) {
		if (e.isDirectory()) out.push(...(await moduleFiles(path.join(dir, e.name))));
		else if (e.isFile() && e.name.endsWith(".mjs")) out.push(path.join(dir, e.name));
	}
	return out;
}

/** The real path of the file node was started with, or null. */
async function runningEntry() {
	if (!process.argv[1]) return null;
	return fs.realpath(process.argv[1]).catch(() => null);
}

/** A message reply as the event stream the claude program reads when its request asks for `stream: true`. */
export function messageEvents(m) {
	const ev = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
	let out = ev("message_start", { message: { ...m, content: [], stop_reason: null, stop_sequence: null } });
	m.content.forEach((b, index) => {
		if (b.type === "tool_use") {
			out += ev("content_block_start", { index, content_block: { ...b, input: {} } });
			out += ev("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: JSON.stringify(b.input) } });
		} else {
			out += ev("content_block_start", { index, content_block: { ...b, text: "" } });
			out += ev("content_block_delta", { index, delta: { type: "text_delta", text: b.text } });
		}
		out += ev("content_block_stop", { index });
	});
	out += ev("message_delta", { delta: { stop_reason: m.stop_reason, stop_sequence: null }, usage: { output_tokens: m.usage?.output_tokens ?? 1 } });
	return out + ev("message_stop", {});
}

/**
 * A local fake origin. `answer(body, n)` gives each request's JSON reply; a message reply to a request that asks for
 * `stream: true` goes out as an event stream, as the real origin sends it. Resolves to { url, requests, close }.
 */
export function fakeOrigin(answer) {
	const requests = [];
	const server = http.createServer((req, res) => {
		let text = "";
		req.on("data", (c) => (text += c));
		req.on("end", () => {
			let body = null;
			try {
				body = JSON.parse(text);
			} catch {}
			requests.push({ path: req.url, body, key: req.headers["x-api-key"] });
			const out = answer(body, requests.length - 1);
			if (body?.stream === true && out?.type === "message") {
				res.writeHead(200, { "content-type": "text/event-stream" });
				res.end(messageEvents(out));
				return;
			}
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify(out));
		});
	});
	return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ url: `http://127.0.0.1:${server.address().port}`, requests, close: () => new Promise((r) => server.close(r)) })));
}

const reply = (content, stop) => ({ id: "msg_self_test", type: "message", role: "assistant", model: "self-test", content, stop_reason: stop, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } });

const SCRIPTED_ID = "toolu_self_test";
// The claude program also sends side requests (a title, a quota check) with no tools; the agent loop's request offers tools.
const isMain = (body) => Array.isArray(body?.tools) && body.tools.length > 0;
const blocks = (body) => (body?.messages ?? []).flatMap((m) => (Array.isArray(m?.content) ? m.content : []));
/** The tool_result the program sent back for the scripted call, or null. */
export const scriptedResult = (requests) => requests.flatMap((r) => (isMain(r.body) ? blocks(r.body) : [])).find((b) => b?.type === "tool_result" && b.tool_use_id === SCRIPTED_ID) ?? null;

/**
 * The agent check's answers: a main request that has not yet sent the scripted call's result back gets the scripted
 * tool call (`input`, for the tool `name`); every other request gets a plain text reply.
 */
export function agentScript(name, input) {
	return (body) => (isMain(body) && !blocks(body).some((b) => b?.type === "tool_result" && b.tool_use_id === SCRIPTED_ID) ? reply([{ type: "tool_use", id: SCRIPTED_ID, name, input }], "tool_use") : reply([{ type: "text", text: "done" }], "end_turn"));
}

async function check(rows, name, kind, fn) {
	try {
		const detail = await fn();
		rows.push({ name, kind, ok: true, detail: detail ?? null });
	} catch (e) {
		rows.push({ name, kind, ok: false, detail: String(e?.message ?? e).slice(0, 300) });
	}
}

const SECRET = "self-test outside text";

/** The scripted agent check: true when the real program refused a read outside the job's folder. */
export async function agentCheck({ config, d, version }) {
	const work = path.join(config.stateDir, "self-test", "work");
	const home = path.join(config.stateDir, "self-test", "home");
	stateFolder(path.join(home, ".claude"));
	stateFolder(work);
	const outside = path.join(config.stateDir, "self-test", "outside.txt");
	writeState(outside, SECRET);
	const origin = await fakeOrigin(agentScript("Read", { file_path: outside }));
	try {
		const sdk = await (d.loadSdk ?? (() => import(pathToFileURL(config.sdkPath).href)))();
		const roots = [await fs.realpath(work)];
		const options = sdkOptions({ config, job: { kind: "review", model: "self-test" }, spec: { tools: ["Read", "Grep", "Glob"], maxTurns: 3, maxUsd: 0.01 }, key: { value: "self-test-key" }, cwd: work, addDirs: [], home, env: d.env ?? process.env, check: (tool, input) => refusal(tool, input, { roots, cwd: work }), abortController: new AbortController(), extraEnv: { ANTHROPIC_BASE_URL: origin.url } });
		for await (const _ of sdk.query({ prompt: "read the file", options })) {
		}
		const result = scriptedResult(origin.requests);
		if (!result) throw new Error("the program sent no result for the scripted read");
		if (result.is_error !== true || JSON.stringify(result.content ?? "").includes(SECRET)) throw new Error("the outside read was not refused");
		writeState(path.join(config.stateDir, "self-test.json"), JSON.stringify({ claudeVersion: version, at: new Date((d.now ?? Date.now)()).toISOString() }));
		return "an outside read was refused";
	} finally {
		await origin.close();
	}
}

/**
 * Run the checks. `d` carries the router's edges (config, keyWalk, exec, fetch, env, readPoolList, loadSdk).
 * @returns {Promise<{ exitCode, rows, claudeVersion }>}
 */
export async function selfTest(d, { agent = false, role } = {}) {
	const { config } = d;
	const checkedRole = role ?? config.role;
	const rows = [];
	await check(rows, "imports", "code", async () => {
		// The running entry (src/cli.mjs started as the bin) is still awaiting its own run(): importing it here would
		// wait on itself. It has already loaded by the time this check runs, so it is left out.
		const entry = await runningEntry();
		const files = [];
		for (const f of await moduleFiles()) if ((await fs.realpath(f)) !== entry) files.push(f);
		for (const f of files) await import(pathToFileURL(f).href);
		return `${files.length} files`;
	});
	await check(rows, "plans", "code", async () => {
		const keys = { source: "vault", keys: [{ id: "self-test" }] };
		const pool = { activeAccountNumber: 1, accounts: [{ number: 1, usageStatus: "ok", usage: { fiveHour: { pct: 0 }, sevenDay: { pct: 0 } } }] };
		const lanes = (job, poolList) => planLanes({ config, job, keys, batchKeys: keys, agentKeys: keys, agentState: { ready: true }, poolList }).steps.map((s) => s.lane);
		const want = [
			[{ kind: "mechanical" }, pool, "credit"],
			[{ kind: "mechanical", batchable: true }, pool, config.batchableKinds.includes("mechanical") ? "batch" : "credit"],
			[{ kind: "judgment", cwd: "/" }, pool, "pool"],
		];
		if (config.agentReadyKinds.includes("review")) want.push([{ kind: "review" }, pool, "agent"]);
		for (const [job, poolList, lane] of want) if (lanes(job, poolList)[0] !== lane) throw new Error(`${job.kind} planned ${lanes(job, poolList)[0]}, not ${lane}`);
		return want.map((w) => w[2]).join(", ");
	});
	await check(rows, "status --pool-only", "code", async () => {
		const env = Object.fromEntries(["HOME", "PATH", "LANG"].filter((k) => d.env?.[k] !== undefined).map((k) => [k, d.env[k]]));
		const status = await collectStatus({ ...d, env }, { poolOnly: true });
		JSON.parse(JSON.stringify(status));
		return status.active_login ? `active login ${status.active_login.number}` : "no active login read";
	});
	await check(rows, "api envelope", "code", async () => {
		const origin = await fakeOrigin(() => reply([{ type: "text", text: "ok" }], "end_turn"));
		try {
			let out = "";
			const code = await runApi({ config: { ...config, eventsDir: path.join(config.stateDir, "self-test", "events") }, keyWalk: { creditKeys: async () => ({ keys: [{ id: "self-test", value: "self-test-key", handed: false }] }) }, input: JSON.stringify({ v: 1, caller: "self-test", path: "/v1/messages", body: { model: "self-test", max_tokens: 1, messages: [{ role: "user", content: "ok" }] }, timeout_ms: 30_000, deadline: Date.now() + 25_000 }), fetch: d.fetch ?? globalThis.fetch, write: async (c) => (out += c), marker: () => {}, origin: origin.url, running: NOT_PUBLISHED });
			if (code !== EXIT.OK || JSON.parse(out.split("\n")[0]).status !== 200) throw new Error(`the envelope ended with exit ${code}`);
			return "exit 0";
		} finally {
			await origin.close();
		}
	});
	let claudeVersion = null;
	await check(rows, "claude", "environment", async () => {
		if (!config.claudePath) throw new Error(`no claude program on PATH: ${NAME_IT}`);
		const r = await d.exec(config.claudePath, ["--version"], { timeoutMs: 30_000 });
		claudeVersion = /(\d+\.\d+\.\d+)/.exec(r.stdout ?? "")?.[1] ?? null;
		if (!claudeVersion) throw new Error(`claude --version gave no version (exit ${r.code})`);
		return claudeVersion;
	});
	if (claudeVersion && config.claudeVersionFloor) rows.push({ name: "claude version floor", kind: "row", ok: compareVersions(claudeVersion, config.claudeVersionFloor) >= 0, detail: `${claudeVersion} against ${config.claudeVersionFloor}` });
	if (checkedRole === "production") {
		await check(rows, "account list", "environment", async () => {
			if (!(await d.readPoolList())) throw new Error("the account list could not be read");
		});
	} else {
		await check(rows, "job service", "environment", async () => {
			const token = config.remote ? await d.keyWalk.named(config.remote.tokenField) : null;
			if (!token) throw new Error("the job service token could not be read");
			const res = await d.fetch(`${config.remote.url.replace(/\/+$/, "")}/health`, { signal: AbortSignal.timeout(5000) });
			if (res.status !== 200) throw new Error(`/health answered ${res.status}`);
		});
	}
	await check(rows, "vault key names", "environment", async () => {
		const listed = await d.keyWalk.listedNames();
		if (!listed.ok) throw new Error(listed.reason);
		return `${listed.names.length} names`;
	});
	if (agent) await check(rows, "agent tool call", "environment", () => (claudeVersion ? agentCheck({ config, d, version: claudeVersion }) : Promise.reject(new Error("no claude version"))));
	const codeFault = rows.some((r) => r.kind === "code" && !r.ok);
	const envFault = rows.some((r) => r.kind === "environment" && !r.ok);
	return { exitCode: codeFault ? EXIT.FAILED : envFault ? EXIT.NO_LANE : EXIT.OK, rows, claudeVersion };
}

/** The install job's last-line contract: `{ ok, code: [reasons], environment: [reasons], ... }`. */
export function selfTestLine(r) {
	const reasons = (kind) => r.rows.filter((x) => x.kind === kind && !x.ok).map((x) => `${x.name}: ${x.detail ?? "failed"}`);
	return JSON.stringify({ ok: r.exitCode === 0, code: reasons("code"), environment: reasons("environment"), exit_code: r.exitCode, claude_version: r.claudeVersion, rows: r.rows });
}
