// Acceptance: the providers stay apart, both ways, on the real command with stand-in programs (no real login, no network
// beyond this machine). The workflow acceptance-providers.yml runs it on every merge to main and once a night:
//   npm run test:acceptance-providers
// An OpenAI job is checked the same way against a stand-in for the OpenAI API on this machine (the source's `api`).
// The stand-ins are a `claude`, a `codex` and an account-switch program that each write one line to their own log, so
// every check reads which program really started. A job through the job service waits one poll (20 seconds).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../../src/cli.mjs", import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), "providers-acceptance-"));
const children = [];
after(() => {
	for (const c of children) c.kill("SIGKILL");
	fs.rmSync(root, { recursive: true, force: true });
});

const script = (file, body) => fs.writeFileSync(file, `#!/usr/bin/env node\n${body}\n`, { mode: 0o755 });
const account = (pct) => ({ activeAccountNumber: 1, accounts: [{ number: 1, active: true, usageStatus: "ok", usageAgeSeconds: 0, usage: { fiveHour: { pct }, sevenDay: { pct } } }] });

/** One machine: its stand-in programs, its two Codex logins, its config file and the logs of what started. */
function machine(name, extra = {}) {
	const dir = path.join(root, name);
	const bin = path.join(dir, "bin");
	fs.mkdirSync(bin, { recursive: true });
	const log = (program) => path.join(dir, `${program}.log`);
	const started = (program) => (fs.existsSync(log(program)) ? fs.readFileSync(log(program), "utf8").trim().split("\n") : []);
	script(path.join(bin, "claude"), `
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(log("claude"))}, "claude\\n");
process.stdout.write(JSON.stringify([{ type: "system", subtype: "init", model: "stand-in" }, { type: "result", result: "answer from the claude stand-in", is_error: false, modelUsage: { "stand-in": {} } }]));`);
	script(path.join(bin, "cswap"), `process.stdout.write(require("node:fs").readFileSync(${JSON.stringify(path.join(dir, "accounts.json"))}, "utf8"));`);
	// The codex stand-in answers as \`codex exec --json\` does, and writes the limits record Codex writes after a turn. A
	// login whose home holds a file named \`full\` answers with the usage-limit error.
	script(path.join(bin, "codex"), `
const fs = require("node:fs");
const path = require("node:path");
const home = process.env.CODEX_HOME;
const name = path.basename(home);
fs.appendFileSync(${JSON.stringify(log("codex"))}, name + " " + process.argv.slice(2).join(" ") + "\\n");
const say = (e) => process.stdout.write(JSON.stringify(e) + "\\n");
if (fs.existsSync(path.join(home, "full"))) {
	say({ type: "error", message: "You've hit your usage limit." });
	process.exit(1);
}
const day = path.join(home, "sessions", "2099", "01", "01");
fs.mkdirSync(day, { recursive: true });
const reset = Math.floor(Date.now() / 1000) + 3600;
fs.writeFileSync(path.join(day, "rollout-stand-in.jsonl"), JSON.stringify({ timestamp: new Date().toISOString(), type: "event_msg", payload: { type: "token_count", rate_limits: { primary: { used_percent: 25, window_minutes: 300, resets_at: reset }, secondary: null } } }) + "\\n");
say({ type: "thread.started", thread_id: "stand-in" });
say({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: "answer from the codex stand-in on " + name } });
say({ type: "turn.completed", usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } });`);
	const logins = ["first", "second"].map((n) => {
		const home = path.join(dir, "codex-homes", n);
		fs.mkdirSync(home, { recursive: true });
		fs.writeFileSync(path.join(home, "auth.json"), "{}");
		return { name: n, home };
	});
	const config = path.join(dir, "config.json");
	fs.writeFileSync(config, JSON.stringify({ stateDir: path.join(dir, "state"), secrets: { adapter: "env" }, claudePath: path.join(bin, "claude"), cswapPath: path.join(bin, "cswap"), codexPath: path.join(bin, "codex"), sources: { codex: { type: "codex-logins", logins } }, ...extra }));
	const claudeRoom = (pct) => fs.writeFileSync(path.join(dir, "accounts.json"), JSON.stringify(account(pct)));
	claudeRoom(1);
	const full = (login, on = true) => (on ? fs.writeFileSync(path.join(logins.find((l) => l.name === login).home, "full"), "") : fs.rmSync(path.join(logins.find((l) => l.name === login).home, "full"), { force: true }));
	return { dir, config, started, claudeRoom, full };
}

const env = { PATH: process.env.PATH, HOME: root, POOLSHARK_SERVICE_TOKEN: "made-up-token" };

/** Run the real command; resolves with its exit code and output. */
function poolshark(m, words, { input = "", more = {} } = {}) {
	return new Promise((resolve) => {
		const c = spawn(process.execPath, [CLI, "--config", m.config, ...words], { env: { ...env, ...more }, stdio: ["pipe", "pipe", "pipe"] });
		children.push(c);
		let stdout = "";
		let stderr = "";
		c.stdout.on("data", (d) => (stdout += d));
		c.stderr.on("data", (d) => (stderr += d));
		c.on("close", (code) => resolve({ code, stdout, stderr }));
		c.stdin.end(input);
	});
}
const job = (m, ...words) => poolshark(m, ["run", "--kind", "judgment", ...words, "--", "say one word"]);
const lastEvent = (m) => {
	const dir = path.join(m.dir, "state", "events");
	const lines = fs.existsSync(dir) ? fs.readdirSync(dir).flatMap((f) => fs.readFileSync(path.join(dir, f), "utf8").trim().split("\n")) : [];
	return lines.map((l) => JSON.parse(l)).filter((e) => e.type === "provider").at(-1) ?? null;
};

test("on this machine: a Claude job never starts codex, also with every Claude account full", async () => {
	const m = machine("claude-side");
	const ok = await job(m);
	assert.equal(ok.code, 0, ok.stderr);
	assert.match(ok.stdout, /answer from the claude stand-in/);
	m.claudeRoom(100);
	for (const words of [[], ["--provider", "claude"], ["--column", "claude-text"]]) {
		const none = await job(m, ...words);
		assert.equal(none.code, 3, none.stderr);
		assert.match(none.stderr, /lane=none reason=accounts-full/);
	}
	assert.deepEqual(m.started("codex"), [], "the codex stand-in never started, though both Codex logins have room");
	assert.equal(m.started("claude").length, 1);
	assert.equal(lastEvent(m), null);
});

test("on this machine: a Codex job never starts claude, also with every Codex login full", async () => {
	const m = machine("codex-side");
	const ok = await job(m, "--provider", "codex", "--caller", "acceptance");
	assert.equal(ok.code, 0, ok.stderr);
	assert.match(ok.stdout, /answer from the codex stand-in on first/);
	assert.match(ok.stderr, /lane=codex account=first model=default cost=not reported provider=codex asked=flag/);
	assert.deepEqual([lastEvent(m).provider, lastEvent(m).asked, lastEvent(m).login, lastEvent(m).caller], ["codex", "flag", "first", "acceptance"]);
	// Status shows what Codex reported for the login that ran, and "not read" for the one that never ran.
	const status = JSON.parse((await poolshark(m, ["status", "--json", "--pool-only"])).stdout);
	assert.deepEqual(status.codex.map((c) => [c.login, c.state, c.headroom]), [["first", "room", 75], ["second", "not read", null]]);
	// A full login: the second takes over.
	m.full("first");
	const over = await job(m, "--column", "codex");
	assert.equal(over.code, 0, over.stderr);
	assert.match(over.stdout, /on second/);
	assert.equal(lastEvent(m).asked, "column");
	// Every login full: no lane, and claude (which has room) never starts.
	m.full("second");
	const none = await job(m, "--provider", "codex");
	assert.equal(none.code, 3, none.stderr);
	assert.deepEqual(m.started("claude"), [], "the claude stand-in never started");
	// A limit Codex cannot honour is refused before anything starts.
	const before = m.started("codex").length;
	assert.equal((await job(m, "--provider", "codex", "--allowed-tools", "Read")).code, 2);
	assert.equal(m.started("codex").length, before);
});

test("through the job service: each job runs on the provider it asked for, on the service's machine", async () => {
	const server = machine("server", { service: { port: 0, tokenField: "POOLSHARK_SERVICE_TOKEN" } });
	const serve = spawn(process.execPath, [CLI, "--config", server.config, "serve"], { env, stdio: ["ignore", "ignore", "pipe"] });
	children.push(serve);
	const port = await new Promise((resolve, reject) => {
		let text = "";
		serve.stderr.on("data", (d) => {
			text += d;
			const m = /listening on [^:]+:(\d+)/.exec(text);
			if (m) resolve(m[1]);
		});
		serve.on("close", () => reject(new Error(`serve ended: ${text}`)));
	});
	const client = machine("client", { role: "dev", remote: { url: `http://127.0.0.1:${port}`, tokenField: "POOLSHARK_SERVICE_TOKEN" } });
	assert.deepEqual((await (await fetch(`http://127.0.0.1:${port}/health`)).json()).providers, ["claude", "codex"]);
	const [codex, claude] = await Promise.all([job(client, "--provider", "codex", "--json"), job(client, "--json")]);
	assert.equal(codex.code, 0, codex.stderr);
	assert.equal(claude.code, 0, claude.stderr);
	assert.match(JSON.parse(codex.stdout).result, /answer from the codex stand-in on first/);
	assert.match(JSON.parse(claude.stdout).result, /answer from the claude stand-in/);
	assert.deepEqual([JSON.parse(codex.stdout).lane, JSON.parse(claude.stdout).lane], ["remote", "remote"]);
	assert.deepEqual([server.started("codex").length, server.started("claude").length], [1, 1], "one start of each program, each for its own job");
	assert.deepEqual([client.started("codex"), client.started("claude")], [[], []], "nothing ran on the calling machine");
	assert.deepEqual([lastEvent(server).provider, lastEvent(server).asked, lastEvent(server).login], ["codex", "flag", "first"]);
	serve.kill("SIGTERM");
});

test("on this machine: only a job that asks reaches an OpenAI key; a refused key is skipped and a cut answer is not sent again", async () => {
	// The stand-in for the OpenAI API: it records each request's key, and answers as `mode` says.
	const seen = [];
	let mode = "ok";
	const api = http.createServer((req, res) => {
		req.resume();
		req.on("end", () => {
			seen.push(req.headers.authorization);
			if (mode === "refuse-once") {
				mode = "ok";
				res.writeHead(401, { "content-type": "application/json" });
				return res.end(JSON.stringify({ error: { message: "stand-in refusal", code: "invalid_api_key" } }));
			}
			res.writeHead(200, { "content-type": "application/json" });
			if (mode === "cut") {
				res.write('{"id":"resp_stand_in","status":"comp');
				return setTimeout(() => res.destroy(), 50);
			}
			res.end(JSON.stringify({ id: "resp_stand_in", status: "completed", model: "gpt-stand-in", output: [{ type: "message", content: [{ type: "output_text", text: "answer from the openai stand-in" }] }], usage: { input_tokens: 1000, output_tokens: 1000 } }));
		});
	});
	await new Promise((resolve) => api.listen(0, "127.0.0.1", resolve));
	after(() => api.close());
	const names = ["ACCEPTANCE_OPENAI_KEY_FIRST", "ACCEPTANCE_OPENAI_KEY_SECOND"];
	const more = { [names[0]]: "stand-in-value-first", [names[1]]: "stand-in-value-second" };
	const m = machine("openai-side", { sources: { paid: { type: "openai-keys", keys: names, model: "gpt-stand-in", price: { input: 1, output: 3 }, api: `http://127.0.0.1:${api.address().port}` } } });
	const text = (...words) => poolshark(m, ["run", "--kind", "mechanical", ...words], { more });
	// A job that did not ask: with every Claude account full it ends with no lane, and no request reaches the stand-in.
	m.claudeRoom(100);
	for (const words of [[], ["--provider", "claude"], ["--column", "claude-text"]]) assert.equal((await text(...words, "--", "say one word")).code, 3);
	assert.deepEqual(seen, [], "no key left this machine");
	assert.equal(lastEvent(m), null);
	// A job that asks is answered with a key; the run line states the cost and the event line names the provider and the ask.
	const ok = await text("--provider", "openai", "--caller", "acceptance", "--", "say one word");
	assert.equal(ok.code, 0, ok.stderr);
	assert.match(ok.stdout, /answer from the openai stand-in/);
	assert.match(ok.stderr, /lane=openai key=ACCEPTANCE_OPENAI_KEY_FIRST model=gpt-stand-in cost=0\.004 provider=openai asked=flag/);
	assert.deepEqual([lastEvent(m).provider, lastEvent(m).asked, lastEvent(m).lane, lastEvent(m).key, lastEvent(m).caller, lastEvent(m).outcome], ["openai", "flag", "openai", names[0], "acceptance", "ok"]);
	assert.deepEqual(seen, ["Bearer stand-in-value-first"]);
	// A refused key is skipped: the other key answers the same job.
	mode = "refuse-once";
	const over = await text("--column", "openai", "--", "say two words");
	assert.equal(over.code, 0, over.stderr);
	assert.equal(seen.length, 3);
	assert.notEqual(seen[1], seen[2], "the second request went to the other key");
	assert.equal(lastEvent(m).asked, "column");
	// A cut answer may be billed: exit 5, no other key gets it, and the identical job sends nothing.
	mode = "cut";
	const cut = await text("--provider", "openai", "--", "say three words");
	assert.equal(cut.code, 5, cut.stderr);
	assert.match(cut.stderr, /It may be billed; do not re-run/);
	assert.equal(seen.length, 4);
	assert.equal((await text("--provider", "openai", "--", "say three words")).code, 5);
	assert.equal(seen.length, 4, "the identical job sent nothing");
	assert.deepEqual([m.started("claude"), m.started("codex")], [[], []], "no program started");
	assert.equal(/stand-in-value/.test(fs.readdirSync(path.join(m.dir, "state"), { recursive: true }).filter((f) => fs.statSync(path.join(m.dir, "state", f)).isFile()).map((f) => fs.readFileSync(path.join(m.dir, "state", f), "utf8")).join("")), false, "no key value is in the state folder");
});
