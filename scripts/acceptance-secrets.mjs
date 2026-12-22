#!/usr/bin/env node
/**
 * scripts/acceptance-secrets.mjs: the acceptance run of the 1Password secret adapter, with a stand-in 1Password.
 *
 * It runs the real `poolshark` command as a child process, once for each case: a job whose key is read by service account
 * (a stand-in `op` program) and by Connect (a stand-in server on a local port), then a missing item, a refused token and
 * an unreachable server in each mode. After every case it searches the command's output and every file of the state folder
 * for the key value and the token. Nothing here talks to 1Password or to a model API; every name and value is made up.
 *
 * Run: node scripts/acceptance-secrets.mjs   (prints one line for each case; exit 1 when a case fails)
 */
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { opCalls, startConnect, writeOp } from "../test/secret-adapters/fixtures/stand-in-1password.mjs";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "src", "cli.mjs");
const model = path.join(root, "test", "secret-adapters", "fixtures", "stand-in-model.mjs");

export const KEY_NAME = "ANTHROPIC_API_KEY_SAMPLE";
export const KEY_VALUE = "made-up-key-value-for-the-stand-in";
export const TOKEN = "made-up-token-for-the-stand-in";
const REF = { vault: "Tools", item: "Model keys", field: "sample" };
const VAULTS = { Tools: { "Model keys": { sample: KEY_VALUE } } };

const files = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : [path.join(dir, e.name)])) : []);

function command(stateDir, env) {
	return new Promise((resolve) => {
		const args = ["--import", model, cli, "run", "--kind", "judgment", "--text-only", "--credit-only", "--caller", "acceptance:job", "--", "say ok"];
		const childEnv = { PATH: process.env.PATH, HOME: stateDir, POOLSHARK_STATE_DIR: stateDir, STAND_IN_KEY_SHA256: crypto.createHash("sha256").update(KEY_VALUE).digest("hex"), ...env };
		execFile(process.execPath, args, { env: childEnv, encoding: "utf8", timeout: 60_000 }, (err, stdout, stderr) => resolve({ code: err ? (err.code ?? 1) : 0, stdout, stderr }));
	});
}

/** One case: its settings block, its environment, and what must hold. Returns { name, ok, why, line }. */
export async function runCase({ name, onePassword, env, want, plant = false }) {
	const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "poolshark-acceptance-"));
	fs.writeFileSync(path.join(stateDir, "config.json"), JSON.stringify({ secrets: { adapter: "1password", onePassword: { cacheSeconds: 60, refs: { [KEY_NAME]: REF }, ...onePassword } } }));
	const res = await command(stateDir, env);
	// `plant` proves the search: a file with the value, written as a leak would write it, must fail the case.
	if (plant) fs.writeFileSync(path.join(stateDir, "planted.txt"), `key=${KEY_VALUE}\n`);
	const written = files(stateDir).map((f) => [path.relative(stateDir, f), fs.readFileSync(f, "utf8")]);
	const events = written.filter(([f]) => f.startsWith("events")).flatMap(([, text]) => text.split("\n").filter(Boolean).map((l) => JSON.parse(l)));
	const faults = [];
	for (const secret of [KEY_VALUE, TOKEN]) {
		if (res.stdout.includes(secret) || res.stderr.includes(secret)) faults.push("a secret is in the command's output");
		for (const [f, text] of written) if (text.includes(secret)) faults.push(`a secret is in the file ${f}`);
	}
	let line;
	if (want.ok) {
		const event = events.find((e) => e.type === "credit" && e.result === "ok");
		line = event ? JSON.stringify(event) : res.stderr.trim().split("\n").at(-1);
		if (res.code !== 0) faults.push(`the job ended with exit ${res.code}`);
		if (res.stdout.trim() !== "stand-in answer") faults.push("the job did not print the answer");
		if (event?.key !== KEY_NAME || event?.key_source !== "1password") faults.push("the event line does not name 1password as the source of the key");
	} else {
		line = res.stderr.split("\n").find((l) => l.includes("1password:")) ?? "";
		if (res.code === 0) faults.push("the job ended with exit 0");
		if (line !== `[poolshark] 1password: ${KEY_NAME} (${want.ref ?? "Tools/Model keys/sample"}) not read: ${want.why}`) faults.push(`the line was ${JSON.stringify(line)}`);
		if (!events.some((e) => e.type === "warning" && e.kind === "secret-not-read" && e.detail.endsWith(want.why))) faults.push("no warning event names the cause");
	}
	fs.rmSync(stateDir, { recursive: true, force: true });
	return { name, ok: faults.length === 0, why: faults.join("; "), line };
}

/** Every case, in order. `log` hears one line for each. Returns the list of results. */
export async function runAcceptance(log = () => {}) {
	const opDir = fs.mkdtempSync(path.join(os.tmpdir(), "poolshark-stand-in-op-"));
	const offDir = fs.mkdtempSync(path.join(os.tmpdir(), "poolshark-stand-in-op-"));
	const opPath = writeOp(opDir, { token: TOKEN, vaults: VAULTS });
	const offlineOp = writeOp(offDir, { token: TOKEN, vaults: VAULTS, offline: true });
	const connect = await startConnect({ token: TOKEN, vaults: VAULTS });
	const dead = await startConnect({ token: TOKEN, vaults: VAULTS });
	await dead.close(); // a local port with nothing behind it
	const sa = (extra = {}) => ({ mode: "service-account", opPath, ...extra });
	const co = (extra = {}) => ({ mode: "connect", connectUrl: connect.url, ...extra });
	const gone = { refs: { [KEY_NAME]: { ...REF, item: "Gone" } } };
	const saEnv = { OP_SERVICE_ACCOUNT_TOKEN: TOKEN };
	const coEnv = { OP_CONNECT_TOKEN: TOKEN };
	const cases = [
		{ name: "service account: a job runs with its key read from 1Password", onePassword: sa(), env: saEnv, want: { ok: true } },
		{ name: "Connect: a job runs with its key read from 1Password", onePassword: co(), env: coEnv, want: { ok: true } },
		{ name: "service account: a missing item", onePassword: sa(gone), env: saEnv, want: { ref: "Tools/Gone/sample", why: "the item was not found" } },
		{ name: "service account: a refused token", onePassword: sa(), env: { OP_SERVICE_ACCOUNT_TOKEN: "another-made-up-token" }, want: { why: "the token was refused" } },
		{ name: "service account: 1Password not reachable", onePassword: sa({ opPath: offlineOp }), env: saEnv, want: { why: "1Password was not reachable" } },
		{ name: "Connect: a missing item", onePassword: co(gone), env: coEnv, want: { ref: "Tools/Gone/sample", why: "the item was not found" } },
		{ name: "Connect: a refused token", onePassword: co(), env: { OP_CONNECT_TOKEN: "another-made-up-token" }, want: { why: "the token was refused (HTTP 401)" } },
		{ name: "Connect: an unreachable server", onePassword: co({ connectUrl: dead.url }), env: coEnv, want: { why: "the Connect server was not reachable" } },
	];
	const results = [];
	try {
		for (const c of cases) {
			const r = await runCase(c);
			results.push(r);
			log(`[${new Date().toISOString()}] ${r.ok ? "pass" : "FAIL"}: ${r.name}${r.ok ? "" : `: ${r.why}`}\n    ${r.line}`);
		}
		// The token reached the stand-in `op` in its environment only, never as an argument.
		const calls = opCalls(opDir);
		const argsClean = calls.length > 0 && calls.every((c) => !c.args.join(" ").includes(TOKEN) && c.envNames.includes("OP_SERVICE_ACCOUNT_TOKEN"));
		results.push({ name: "service account: the token goes to op in its environment, never as an argument", ok: argsClean, why: argsClean ? "" : "the op call held the token in its arguments, or was never made", line: JSON.stringify(calls[0]?.args ?? null) });
		log(`[${new Date().toISOString()}] ${argsClean ? "pass" : "FAIL"}: ${results.at(-1).name}`);
	} finally {
		await connect.close();
		for (const d of [opDir, offDir]) fs.rmSync(d, { recursive: true, force: true });
	}
	return results;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const results = await runAcceptance((line) => console.log(line));
	const failed = results.filter((r) => !r.ok);
	console.log(`${results.length - failed.length} of ${results.length} cases passed`);
	process.exitCode = failed.length === 0 ? 0 : 1;
}
