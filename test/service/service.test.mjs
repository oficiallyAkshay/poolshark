import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { main } from "../../src/engine/cli.mjs";
import { EXIT } from "../../src/engine/settings.mjs";
import { createService, prePushHook } from "../../src/service/index.mjs";
import { capture, fakeVault, lockOpts, testConfig, tmpDir } from "../engine/fixtures/helpers.mjs";

const TOKEN = "made-up-service-token";
const ID = "00000000000a";
const auth = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };

/** A fake `exec`: every run gets a JSON record back; `hold` keeps a run open until its signal aborts. */
function fakeExec({ hold = false, git = {} } = {}) {
	const calls = [];
	const fn = (cmd, args, opts) => {
		calls.push({ cmd, args, opts });
		if (cmd === "git") return Promise.resolve(git[args.find((a) => a === "fetch" || a === "worktree")] ?? { code: 0, stdout: "", stderr: "" });
		const done = { code: 0, stdout: JSON.stringify({ lane: "pool", account: 2, model: "m", result: `answer to: ${opts.input}` }), stderr: "", aborted: false, timedOut: false };
		if (!hold) return Promise.resolve(done);
		return new Promise((resolve) => opts.signal.addEventListener("abort", () => resolve({ code: null, stdout: "", stderr: "", aborted: true, timedOut: false })));
	};
	fn.calls = calls;
	fn.runs = () => calls.filter((c) => c.cmd !== "git");
	return fn;
}

async function start({ exec = fakeExec(), dir = tmpDir("svc"), service = {} } = {}) {
	const config = testConfig({ service: { port: 1, tokenField: "TEST_SERVED_TOKEN", maxConcurrent: 1, repos: { app: "/clones/app" }, ...service } }, dir);
	const s = createService({ config, token: TOKEN, command: ["node", "cli.mjs"], env: {}, exec });
	await new Promise((resolve) => s.server.listen(0, "127.0.0.1", resolve));
	const url = `http://127.0.0.1:${s.server.address().port}`;
	const call = async (method, p, body, headers = auth) => {
		const res = await fetch(`${url}${p}`, { method, headers, ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }) });
		return { status: res.status, json: await res.json().catch(() => null), headers: res.headers };
	};
	const stop = () => new Promise((resolve) => s.server.close(resolve));
	const doneOf = async (id) => {
		for (let i = 0; i < 200; i++) {
			const r = await call("GET", `/jobs/${id}`);
			if (r.status !== 202) return r;
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
		throw new Error("the job did not end");
	};
	return { s, url, call, stop, doneOf, config, dir, exec };
}

test("the service runs a job under the caller's id and refuses that id again, even after a restart", async () => {
	const svc = await start();
	const job = { jobId: ID, kind: "judgment", prompt: "do it", model: "m", timeoutMin: 30, caller: "nightly" };
	assert.deepEqual((await svc.call("POST", "/run", job)).json, { jobId: ID, status: "queued" });
	const done = await svc.doneOf(ID);
	assert.equal(done.status, 200);
	assert.deepEqual([done.json.jobId, done.json.exitCode, done.json.result, done.json.account], [ID, 0, "answer to: do it", 2]);
	assert.deepEqual(svc.exec.runs()[0].args, ["cli.mjs", "run", "--kind", "judgment", "--json", "--caller", "nightly", "--model", "m", "--timeout", "30"]);
	const again = await svc.call("POST", "/run", job);
	assert.equal(again.status, 409);
	assert.equal(again.json.seen, true);
	assert.equal(svc.exec.runs().length, 1, "the job ran once");
	await svc.stop();
	const restarted = await start({ dir: svc.dir });
	assert.equal((await restarted.call("POST", "/run", job)).status, 409, "a restart keeps the ids it has seen");
	assert.equal(restarted.exec.runs().length, 0);
	await restarted.stop();
});

test("a job a restart cut off is stored as failed and never started again", async () => {
	const dir = tmpDir("svc");
	const first = await start({ dir, exec: fakeExec({ hold: true }) });
	await first.call("POST", "/run", { jobId: ID, kind: "mechanical", prompt: "p" });
	await first.stop();
	const second = await start({ dir });
	const r = await second.call("GET", `/jobs/${ID}`);
	assert.equal(r.json.exitCode, 1);
	assert.match(r.json.reason, /restarted while this job ran; it was not started again/);
	assert.equal(second.exec.runs().length, 0);
	await second.stop();
	first.s.jobs.get(ID)?.abort();
});

test("the service checks its token, protocol and body, and answers capacity, drain and cancel", async () => {
	const svc = await start({ exec: fakeExec({ hold: true }) });
	assert.deepEqual((await svc.call("GET", "/health", undefined, {})).json, { ok: true, draining: false });
	assert.equal((await svc.call("POST", "/run", { jobId: ID }, { authorization: "Bearer wrong" })).status, 401);
	assert.equal((await svc.call("GET", "/repos", undefined, { ...auth, "x-protocol-version": "2" })).status, 426);
	assert.deepEqual((await svc.call("GET", "/repos")).json, { repos: ["app"] });
	const bad = { "not json": "{", "no id": { kind: "judgment", prompt: "p" }, "a kind it does not take": { jobId: ID, kind: "review", prompt: "p" }, "no prompt": { jobId: ID, kind: "judgment", prompt: " " }, "a long timeout": { jobId: ID, kind: "judgment", prompt: "p", timeoutMin: 121 }, "a mode with no repo": { jobId: ID, kind: "judgment", prompt: "p", permissionMode: "plan" } };
	for (const [why, body] of Object.entries(bad)) assert.equal((await svc.call("POST", "/run", body)).status, 400, why);
	assert.equal((await svc.call("POST", "/run", { jobId: ID, kind: "judgment", prompt: "p", repo: "other", branch: "b" })).status, 422);
	assert.equal((await svc.call("POST", "/run", { jobId: ID, kind: "judgment", prompt: "p", repo: "app", branch: "main" })).status, 422, "never main");
	assert.equal((await svc.call("POST", "/run", "x".repeat(2 * 1024 * 1024 + 1))).status, 413);
	assert.equal((await svc.call("POST", "/run", { jobId: ID, kind: "judgment", prompt: "p" })).status, 202);
	const full = await svc.call("POST", "/run", { jobId: "00000000000b", kind: "judgment", prompt: "p" });
	assert.deepEqual([full.status, full.headers.get("retry-after")], [429, "30"]);
	assert.equal((await svc.call("GET", "/jobs/00000000000b")).status, 404, "a job refused at capacity is not seen: the caller may send it again");
	assert.equal((await svc.call("GET", `/jobs/${ID}`)).json.status, "running");
	const drained = svc.s.drain();
	const draining = await svc.call("POST", "/run", { jobId: "00000000000c", kind: "judgment", prompt: "p" });
	assert.deepEqual([draining.status, draining.json.draining], [503, true]);
	assert.deepEqual((await svc.call("POST", `/jobs/${ID}/cancel`)).json, { state: "cancelled" });
	await drained;
	const ended = await svc.doneOf(ID);
	assert.deepEqual([ended.json.exitCode, ended.json.reason], [1, "cancelled"]);
	assert.deepEqual((await svc.call("POST", `/jobs/${ID}/cancel`)).json, { state: "already-done" });
	assert.equal((await svc.call("POST", "/jobs/00000000000d/cancel")).status, 404);
	await svc.stop();
});

test("a repository job runs in a worktree of its clone with a push guard for its own branch", async () => {
	const svc = await start();
	await svc.call("POST", "/run", { jobId: ID, kind: "judgment", prompt: "fix it", repo: "app", branch: "feature/x", permissionMode: "acceptEdits" });
	const done = await svc.doneOf(ID);
	assert.equal(done.json.exitCode, 0);
	const git = svc.exec.calls.filter((c) => c.cmd === "git").map((c) => c.args.filter((a) => a !== "-c" && a !== "core.hooksPath=/dev/null"));
	assert.deepEqual(git[0], ["-C", "/clones/app", "fetch", "origin", "feature/x"]);
	assert.deepEqual(git[1].slice(0, 5), ["-C", "/clones/app", "worktree", "add", "--detach"]);
	assert.deepEqual(git[2].slice(0, 5), ["-C", "/clones/app", "worktree", "remove", "--force"], "the worktree is removed after the job");
	const run = svc.exec.runs()[0];
	const dir = run.args[run.args.indexOf("--cwd") + 1];
	assert.equal(run.args.at(-1), "acceptEdits");
	assert.match(run.opts.input, new RegExp(`^Push branch: feature/x\\.[^]*Work path: ${dir}\\.[^]*fix it$`));
	assert.equal(run.opts.env.GIT_CONFIG_KEY_0, "core.hooksPath");
	const missing = await start({ exec: fakeExec({ git: { fetch: { code: 128, stdout: "" } } }) });
	await missing.call("POST", "/run", { jobId: ID, kind: "judgment", prompt: "p", repo: "app", branch: "gone" });
	assert.match((await missing.doneOf(ID)).json.reason, /branch gone could not be fetched/);
	assert.equal(missing.exec.runs().length, 0);
	await svc.stop();
	await missing.stop();
});

test("the push guard lets a job push only its own branch, never a delete", () => {
	const dir = tmpDir("hook");
	const hook = path.join(dir, "pre-push");
	fs.writeFileSync(hook, prePushHook("feature/x"), { mode: 0o700 });
	const push = (line) => {
		try {
			execFileSync(hook, [], { input: `${line}\n`, stdio: ["pipe", "ignore", "ignore"] });
			return 0;
		} catch (e) {
			return e.status;
		}
	};
	const sha = "1".repeat(40);
	assert.equal(push(`refs/heads/feature/x ${sha} refs/heads/feature/x ${sha}`), 0);
	assert.equal(push(`refs/heads/feature/x ${sha} refs/heads/main ${sha}`), 1);
	assert.equal(push(`(delete) ${"0".repeat(40)} refs/heads/feature/x ${sha}`), 1);
});

test("a client and the service together: the job runs there once, and a second send of the same id is refused", async () => {
	const svc = await start();
	const config = testConfig({ role: "dev", remote: { url: svc.url, tokenField: "TEST_SERVICE_TOKEN" }, keyPattern: "^NO_CREDIT_[A-Z]+$" });
	const deps = { vault: fakeVault({ values: { TEST_SERVICE_TOKEN: TOKEN } }), env: {}, lockOpts, sleep: async () => new Promise((r) => setTimeout(r, 5)), readPoolList: async () => null };
	const first = capture();
	assert.equal(await main(["run", "--job-id", ID, "--kind", "judgment", "--", "hello"], { config, deps, io: first.io }), EXIT.OK);
	assert.equal(first.stdout, "answer to: hello\n");
	const second = capture();
	assert.equal(await main(["run", "--job-id", ID, "--kind", "judgment", "--", "hello again"], { config, deps, io: second.io }), EXIT.SETTLED);
	assert.match(second.stderr, /already seen job/);
	assert.equal(svc.exec.runs().length, 1);
	const collected = capture();
	assert.equal(await main(["collect", ID], { config, deps, io: collected.io }), EXIT.OK);
	assert.equal(collected.stdout, "answer to: hello\n");
	await svc.stop();
});

test("serve needs a service block and its token", async () => {
	const out = capture();
	assert.equal(await main(["serve"], { config: testConfig(), deps: { vault: fakeVault(), env: {}, lockOpts }, io: out.io }), EXIT.USAGE);
	assert.match(out.stderr, /needs a "service" block/);
	const noToken = capture();
	assert.equal(await main(["serve"], { config: testConfig({ service: { port: 1, tokenField: "TEST_SERVED_TOKEN" } }), deps: { vault: fakeVault(), env: {}, lockOpts }, io: noToken.io }), EXIT.FAILED);
	assert.equal(await main(["serve", "--port", "1"], { config: testConfig(), deps: { vault: fakeVault(), env: {}, lockOpts }, io: capture().io }), EXIT.USAGE);
	const ac = new AbortController();
	const live = capture();
	const running = main(["serve"], { config: testConfig({ service: { port: 0, tokenField: "TEST_SERVED_TOKEN" } }), deps: { vault: fakeVault({ values: { TEST_SERVED_TOKEN: TOKEN } }), env: {}, lockOpts, signal: ac.signal, selfCommand: ["node", "x"] }, io: live.io });
	for (let i = 0; i < 100 && !/listening/.test(live.stderr); i++) await new Promise((r) => setTimeout(r, 5));
	assert.match(live.stderr, /job service listening on 127\.0\.0\.1:\d+/);
	ac.abort();
	assert.equal(await running, 0);
});

test("a job whose final record write fails frees its slot, takes a new job and drains", async () => {
	const dir = tmpDir("svc");
	const base = fakeExec();
	const exec = async (cmd, args, opts) => {
		const r = await base(cmd, args, opts);
		if (cmd !== "git") {
			const f = path.join(dir, "state", "service", "jobs", `${ID}.json`);
			fs.rmSync(f, { force: true });
			fs.mkdirSync(f);
		}
		return r;
	};
	exec.runs = base.runs;
	const svc = await start({ exec, dir });
	assert.equal((await svc.call("POST", "/run", { jobId: ID, kind: "judgment", prompt: "x" })).status, 202);
	for (let i = 0; i < 200 && svc.s.jobs.size; i++) await new Promise((r) => setTimeout(r, 5));
	assert.equal(svc.s.jobs.size, 0);
	assert.equal((await svc.call("POST", "/run", { jobId: "00000000000b", kind: "judgment", prompt: "y" })).status, 202);
	await svc.s.drain();
	await svc.stop();
});

test("done job records older than the retention age are removed at startup and by prune", async () => {
	const { JOB_RECORD_KEEP_MS } = await import("../../src/service/index.mjs");
	const dir = tmpDir("svc");
	const jobs = path.join(dir, "state", "service", "jobs");
	fs.mkdirSync(jobs, { recursive: true });
	const at = Date.now();
	const rec = (ago) => JSON.stringify({ state: "done", status: 200, body: {}, endedAt: new Date(at - ago).toISOString() });
	fs.writeFileSync(path.join(jobs, "00000000000c.json"), rec(JOB_RECORD_KEEP_MS + 1000));
	fs.writeFileSync(path.join(jobs, "00000000000d.json"), rec(1000));
	const config = testConfig({ service: { port: 1, tokenField: "T", maxConcurrent: 1, repos: {} } }, dir);
	let t = at;
	const s = createService({ config, token: TOKEN, command: ["node"], env: {}, exec: fakeExec(), now: () => t });
	assert.deepEqual(fs.readdirSync(jobs).sort(), ["00000000000d.json"]);
	t = at + JOB_RECORD_KEEP_MS + 5000;
	assert.equal(s.prune(), 1);
	assert.deepEqual(fs.readdirSync(jobs), []);
});
