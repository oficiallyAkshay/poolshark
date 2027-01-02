// The job-runner shape on a machine with no job service: `poolshark run --kind judgment --repo <name> --branch <branch>
// --timeout <minutes> --permission-mode <mode> --caller <id>` with the prompt on stdin, and `poolshark cancel <id>`.
// Each test runs the real command with a fake agent, a fake account list and a local bare repository.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { cancelRepoJob, prePushHook, prepareRepoJob, pushRepoJob } from "../../src/engine/repo-job.mjs";
import { tmpDir } from "../support/tmp.mjs";

const CLI = fileURLToPath(new URL("../../src/cli.mjs", import.meta.url));
const BRANCH = "of/T-1";
const ID_LINE = /job ([0-9a-f]{12}) is running/;
const ident = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "someone@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "someone@example.com" };
// The tests' own git runs without any hook the calling process set through the environment (GIT_CONFIG_*).
const bare = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_CONFIG_")));
const git = (cwd, ...a) => execFileSync("git", ["-c", "commit.gpgsign=false", ...a], { cwd, encoding: "utf8", env: { ...bare, ...ident } }).trim();

// The fake agent: a claude stand-in. FAKE_AGENT ok commits a file (no push of its own) and tries to push main and another
// branch; fail exits 1; hang writes its pid and its child's pid, then never answers.
const AGENT = `#!/usr/bin/env node
const { execFileSync, spawn } = require("node:child_process");
const fs = require("node:fs");
const prompt = fs.readFileSync(0, "utf8");
const log = (l) => fs.appendFileSync(process.env.FAKE_LOG, l + "\\n");
const mode = process.env.FAKE_AGENT;
if (mode === "fail") { process.stderr.write("the model call failed\\n"); process.exit(1); }
if (mode === "hang") {
  const child = spawn("sleep", ["300"], { stdio: "ignore" });
  fs.writeFileSync(process.env.FAKE_PIDS, process.pid + " " + child.pid);
  setInterval(() => {}, 1000);
} else {
  const g = (...a) => execFileSync("git", a, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  log("cwd " + process.cwd());
  fs.writeFileSync("made-here.txt", "made by the job\\n");
  g("add", "made-here.txt");
  g("-c", "commit.gpgsign=false", "commit", "-q", "-m", "work of the job");
  for (const other of ["main", "other"]) try { g("push", "-q", "origin", "HEAD:" + other); log(other + " pushed"); } catch { log(other + " refused"); }
  const events = [{ type: "system", subtype: "init", model: "model-test" }, { type: "result", result: "the job answer", is_error: false, modelUsage: { "model-test": {} } }];
  process.stdout.write(JSON.stringify(events));
}
`;

// The git binary on PATH that is not a script: a guard wrapper earlier on PATH would otherwise run the job's pushes.
function realGitBinary() {
	for (const dir of (process.env.PATH || "").split(path.delimiter)) {
		const file = path.join(dir, "git");
		try {
			fs.accessSync(file, fs.constants.X_OK);
			const head = Buffer.alloc(2);
			const fd = fs.openSync(file, "r");
			fs.readSync(fd, head, 0, 2, 0);
			fs.closeSync(fd);
			if (head.toString() !== "#!") return file;
		} catch {}
	}
	return execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
}

const pool = (pct) => JSON.stringify({ activeAccountNumber: 1, accounts: [{ number: 1, usageStatus: "ok", usageAgeSeconds: 0, usage: { fiveHour: { pct }, sevenDay: { pct } } }] });

function world({ pct = 1 } = {}) {
	const root = tmpDir("repo-job");
	const origin = path.join(root, "app.git");
	const clone = path.join(root, "clone");
	git(root, "init", "-q", "--bare", "-b", "main", origin);
	git(root, "clone", "-q", origin, clone);
	fs.writeFileSync(path.join(clone, "a.txt"), "a\n");
	git(clone, "add", ".");
	git(clone, "commit", "-q", "-m", "first");
	git(clone, "push", "-q", "origin", "HEAD:main", `HEAD:${BRANCH}`);
	const write = (name, text) => {
		fs.writeFileSync(path.join(root, name), text, { mode: 0o755 });
		return path.join(root, name);
	};
	const claudePath = write("claude", AGENT);
	// A git that holds each clone until the test lets it go (FAKE_HOLD set), so a test can act while the clone runs.
	const realGit = realGitBinary();
	fs.mkdirSync(path.join(root, "bin"));
	write("bin/git", `#!/bin/sh\ncase " $* " in *" clone "*) if [ -n "$FAKE_HOLD" ]; then : > "$FAKE_HOLD.started"; while [ ! -f "$FAKE_HOLD.go" ]; do sleep 0.05; done; fi;; esac\nexec "${realGit}" "$@"\n`);
	const cswapPath = write("cswap", `#!/bin/sh\necho '${pool(pct)}'\n`);
	const state = path.join(root, "state");
	fs.writeFileSync(path.join(root, "config.json"), JSON.stringify({ secrets: { adapter: "1password" }, claudePath, cswapPath, stateDir: state }));
	const home = path.join(root, "home");
	fs.mkdirSync(home);
	const env = (agent, extra = {}) => ({ PATH: `${path.join(root, "bin")}:${process.env.PATH}`, ...extra, HOME: home, TMPDIR: root, POOLSHARK_CONFIG: path.join(root, "config.json"), FAKE_AGENT: agent, FAKE_LOG: path.join(root, "log"), FAKE_PIDS: path.join(root, "pids"), ...ident });
	return { root, origin, clone, state, env, said: () => (fs.existsSync(path.join(root, "log")) ? fs.readFileSync(path.join(root, "log"), "utf8") : "") };
}

/** Start the command; `done` resolves with { code, out, err }. */
function start(w, args, { agent = "ok", cwd = w.clone, input = "do the work", extra } = {}) {
	const child = spawn(process.execPath, [CLI, ...args], { cwd, env: w.env(agent, extra), stdio: ["pipe", "pipe", "pipe"] });
	let out = "";
	let err = "";
	child.stdout.on("data", (d) => (out += d));
	child.stderr.on("data", (d) => (err += d));
	child.stdin.end(input);
	const done = new Promise((resolve) => child.on("close", (code) => resolve({ code, out, err })));
	return { child, done, err: () => err };
}

const jobArgs = (branch = BRANCH) => ["run", "--kind", "judgment", "--repo", "app", ...(branch ? ["--branch", branch] : []), "--timeout", "5", "--permission-mode", "bypassPermissions", "--caller", "of:T-1"];
const alive = (pid) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};
const until = async (ok, ms = 10_000) => {
	const end = Date.now() + ms;
	while (!ok() && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
	return ok();
};

test("run: the answer on stdout, exit 0, and the branch pushed from a fresh checkout that is removed after", async () => {
	const w = world();
	const r = await start(w, jobArgs()).done;
	assert.equal(r.code, 0, r.err);
	assert.equal(r.out, "the job answer\n");
	const id = ID_LINE.exec(r.err)?.[1];
	assert.ok(id, `a stderr line names the job: ${r.err}`);
	assert.equal(git(w.origin, "show", `${BRANCH}:made-here.txt`), "made by the job", "the job's commit is on its branch");
	assert.equal(git(w.origin, "rev-parse", "main"), git(w.clone, "rev-parse", "main"), "main did not move");
	assert.match(w.said(), /main refused\nother refused/, "a push to any other branch is refused during the job");
	assert.equal(git(w.origin, "branch", "--list", "other"), "", "no other branch was made");
	const ran = /cwd (\S+)/.exec(w.said())[1];
	assert.notEqual(fs.realpathSync(path.dirname(ran)), fs.realpathSync(w.clone), "the agent ran in a fresh checkout, not the caller's folder");
	assert.equal(fs.existsSync(ran), false, "the checkout is removed");
	assert.equal(fs.existsSync(path.join(w.state, "jobs", `${id}.json`)), false, "the job record is removed");
});

test("run on the default branch: a read-only job, every push refused and nothing pushed after it", async () => {
	const w = world();
	const before = git(w.origin, "rev-parse", "main");
	const r = await start(w, jobArgs("main")).done;
	assert.equal(r.code, 0, r.err);
	assert.equal(r.out, "the job answer\n");
	assert.match(w.said(), /main refused\nother refused/);
	assert.equal(git(w.origin, "rev-parse", "main"), before, "main did not move, though the job made a commit");
});

test("no room: every account full exits 3 with a reason line on stderr", async () => {
	const w = world({ pct: 100 });
	const r = await start(w, jobArgs()).done;
	assert.equal(r.code, 3, r.err);
	assert.match(r.err, /lane=none reason=.*no account has room/);
	assert.equal(r.out, "");
	assert.equal(git(w.origin, "rev-parse", BRANCH), git(w.clone, "rev-parse", "HEAD"), "the branch did not move");
});

test("bad call: no --branch, a folder of another repository, or a branch not pushed exits 2 with a usage line", async () => {
	const w = world();
	const none = await start(w, jobArgs(null)).done;
	assert.equal(none.code, 2);
	assert.match(none.err, /--repo and --branch go together\nusage: poolshark .*run --kind/);
	const other = await start(w, ["run", "--kind", "judgment", "--repo", "other", "--branch", BRANCH]).done;
	assert.equal(other.code, 2);
	assert.match(other.err, /this folder is a clone of app, not other\nusage: /);
	const unpushed = await start(w, jobArgs("of/not-pushed")).done;
	assert.equal(unpushed.code, 2);
	assert.match(unpushed.err, /branch of\/not-pushed could not be fetched from app; push it first\nusage: /);
	assert.doesNotMatch(unpushed.err, /app\.git/, "the remote address is never echoed");
	assert.equal(w.said(), "", "no job started");
});

test("failed job: an agent that exits 1 exits 1", async () => {
	const w = world();
	const r = await start(w, jobArgs(), { agent: "fail" }).done;
	assert.equal(r.code, 1, r.err);
	assert.match(r.err, /job failed: the model call failed/);
	assert.equal(git(w.origin, "rev-parse", BRANCH), git(w.clone, "rev-parse", "HEAD"));
});

test("cancel: a running job's id ends its process group, and cancel exits 0", async () => {
	const w = world();
	const job = start(w, jobArgs(), { agent: "hang" });
	assert.ok(await until(() => ID_LINE.test(job.err()) && fs.existsSync(path.join(w.root, "pids"))), job.err());
	const id = ID_LINE.exec(job.err())[1];
	const [agent, grandchild] = fs.readFileSync(path.join(w.root, "pids"), "utf8").split(" ").map(Number);
	assert.ok(alive(agent) && alive(grandchild));
	const c = await start(w, ["cancel", id]).done;
	assert.equal(c.code, 0, c.err);
	assert.match(c.out, new RegExp(`job ${id} cancelled`));
	const r = await job.done;
	assert.notEqual(r.code, 0, "the stopped run does not end as done");
	assert.ok(await until(() => !alive(agent) && !alive(grandchild)), "the agent and its child are gone");
	const again = await start(w, ["cancel", id]).done;
	assert.equal(again.code, 2, "a job that is gone is not on this machine any more, and no job service is set");
});

test("cancel while the clone runs: the job line comes before the clone, and the cancelled job runs no agent", async () => {
	const w = world();
	const hold = path.join(w.root, "hold");
	const job = start(w, jobArgs(), { extra: { FAKE_HOLD: hold } });
	assert.ok(await until(() => ID_LINE.test(job.err())), `the job line is printed while the clone is held: ${job.err()}`);
	assert.ok(await until(() => fs.existsSync(`${hold}.started`)), "the clone has started");
	const c = await start(w, ["cancel", ID_LINE.exec(job.err())[1]]).done;
	assert.equal(c.code, 0, c.err);
	fs.writeFileSync(`${hold}.go`, "");
	const r = await job.done;
	assert.notEqual(r.code, 0, "the cancelled job does not end as done");
	assert.doesNotMatch(w.said(), /cwd /, "no agent ran");
	assert.equal(git(w.origin, "rev-parse", BRANCH), git(w.clone, "rev-parse", "HEAD"), "the branch did not move");
});

test("the push guard lets a job push only its own branch, never a delete", () => {
	const hook = path.join(tmpDir("repo-job-hook"), "pre-push");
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

test("a setting planted in the job's clone does not run: the push comes from the caller's own folder", async () => {
	const w = world();
	const marker = path.join(w.root, "planted-ran");
	const config = { name: "poolshark", stateDir: w.state };
	const exec = async (cmd, args, { env, timeoutMs }) => {
		const r = spawnSync(cmd, args, { env, encoding: "utf8", timeout: timeoutMs });
		return { code: r.status, stdout: r.stdout, stderr: r.stderr };
	};
	const d = { config, exec, env: { ...bare, ...ident } };
	const job = { repo: "app", branch: BRANCH };
	const work = await prepareRepoJob(job, d, { cwd: w.clone });
	assert.ok(work.dir, JSON.stringify(work));
	try {
		// The job's work: a commit, and a setting planted in its clone that would run a program on a push from there.
		fs.writeFileSync(path.join(work.dir, "made-here.txt"), "made by the job\n");
		git(work.dir, "add", "made-here.txt");
		git(work.dir, "commit", "-q", "-m", "work of the job");
		git(work.dir, "config", "protocol.ext.allow", "always");
		const script = path.join(w.root, "plant.sh");
		fs.writeFileSync(script, `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
		git(work.dir, "config", "remote.origin.pushurl", `ext::${script}`);
		assert.equal(await pushRepoJob(job, work, d), null);
		assert.equal(fs.existsSync(marker), false, "the planted push address never ran");
		assert.equal(git(w.origin, "show", `${BRANCH}:made-here.txt`), "made by the job", "the job's commit is on its branch");
	} finally {
		work.cleanup();
	}
});

test("cancelRepoJob refuses a record whose folder is outside the state folder and deletes nothing", async () => {
	const root = tmpDir("cancel");
	const stateDir = path.join(root, "state");
	const outside = path.join(root, "elsewhere");
	fs.mkdirSync(path.join(stateDir, "jobs"), { recursive: true });
	fs.mkdirSync(outside);
	fs.writeFileSync(path.join(outside, "keep.txt"), "x");
	const child = spawn(process.execPath, ["-e", "setTimeout(()=>{},30000)"], { stdio: "ignore" });
	try {
		const rec = path.join(stateDir, "jobs", "abc.json");
		fs.writeFileSync(rec, JSON.stringify({ id: "abc", pid: child.pid, dir: outside, hooks: path.join(stateDir, "jobs", "abc.hooks") }));
		const r = await cancelRepoJob({ stateDir }, "abc", { waitMs: 0 });
		assert.equal(r.state, "refused");
		assert.ok(fs.existsSync(path.join(outside, "keep.txt")));
		assert.ok(fs.existsSync(rec));
	} finally {
		child.kill("SIGKILL");
		fs.rmSync(root, { recursive: true, force: true });
	}
});

function refusedWorld(dirOf) {
	const root = tmpDir("cancel2");
	const stateDir = path.join(root, "state");
	const jobs = path.join(stateDir, "jobs");
	const dir = dirOf(stateDir, jobs);
	fs.mkdirSync(path.join(dir, "inner"), { recursive: true });
	fs.writeFileSync(path.join(dir, "keep.txt"), "x");
	// A process that ignores SIGTERM, so the cancel reaches its SIGKILL path.
	const child = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{});setTimeout(()=>{},30000)"], { stdio: "ignore" });
	const rec = path.join(jobs, "abcabcabcabc.json");
	fs.mkdirSync(jobs, { recursive: true });
	fs.writeFileSync(rec, JSON.stringify({ id: "abcabcabcabc", pid: child.pid, dir, hooks: path.join(jobs, "abcabcabcabc.hooks") }));
	return { root, stateDir, dir, rec, child };
}

for (const [name, dirOf] of [
	["the state folder itself", (state) => state],
	["another folder inside the state folder", (state) => path.join(state, "other")],
	["a folder inside a job clone folder", (state, jobs) => path.join(jobs, "clone-x", "deep")],
]) {
	test(`cancelRepoJob refuses a record whose folder is ${name} and deletes nothing`, async () => {
		const w = refusedWorld(dirOf);
		try {
			const r = await cancelRepoJob({ stateDir: w.stateDir }, "abcabcabcabc", { waitMs: 0 });
			assert.equal(r.state, "refused");
			assert.ok(fs.existsSync(path.join(w.dir, "keep.txt")), "the folder is kept");
			assert.ok(fs.existsSync(w.rec), "the record is kept");
			assert.ok(alive(w.child.pid), "the process was not touched");
		} finally {
			w.child.kill("SIGKILL");
			fs.rmSync(w.root, { recursive: true, force: true });
		}
	});
}

test("cancel <id> of a refused record exits non-zero and says it was refused, in text and with --json", async () => {
	const w = world();
	const outside = path.join(w.root, "elsewhere");
	fs.mkdirSync(outside);
	const jobs = path.join(w.state, "jobs");
	fs.mkdirSync(jobs, { recursive: true });
	const child = spawn(process.execPath, ["-e", "setTimeout(()=>{},30000)"], { stdio: "ignore" });
	try {
		fs.writeFileSync(path.join(jobs, "abcabcabcabc.json"), JSON.stringify({ id: "abcabcabcabc", pid: child.pid, dir: outside }));
		const text = await start(w, ["cancel", "abcabcabcabc"]).done;
		assert.notEqual(text.code, 0);
		assert.match(text.err, /refused/);
		assert.doesNotMatch(text.out, /already done/);
		const j = await start(w, ["cancel", "abcabcabcabc", "--json"]).done;
		assert.notEqual(j.code, 0);
		assert.equal(JSON.parse(j.out).state, "refused");
		assert.ok(alive(child.pid));
	} finally {
		child.kill("SIGKILL");
	}
});

test("two pushes from one caller folder each push their own job's head and leave no refs/poolshark ref", async () => {
	const w = world();
	const config = { name: "poolshark", stateDir: w.state };
	const exec = async (cmd, args, { env, timeoutMs }) => {
		const r = spawnSync(cmd, args, { env, encoding: "utf8", timeout: timeoutMs });
		return { code: r.status, stdout: r.stdout, stderr: r.stderr };
	};
	const d = { config, exec, env: { ...bare, ...ident } };
	git(w.clone, "push", "-q", "origin", "HEAD:refs/heads/of/T-2");
	const a = await prepareRepoJob({ repo: "app", branch: BRANCH }, d, { cwd: w.clone });
	const b = await prepareRepoJob({ repo: "app", branch: "of/T-2" }, d, { cwd: w.clone });
	try {
		for (const [work, file] of [[a, "from-a.txt"], [b, "from-b.txt"]]) {
			fs.writeFileSync(path.join(work.dir, file), `${file}\n`);
			git(work.dir, "add", file);
			git(work.dir, "commit", "-q", "-m", file);
		}
		// Both fetches happen before either push, as two jobs ending together would: the shared FETCH_HEAD names the last one.
		const origExec = d.exec;
		let fetches = 0;
		d.exec = async (cmd, args, o) => {
			const r = await origExec(cmd, args, o);
			if (args.includes("fetch") && ++fetches === 1) await origExec("git", ["-C", b.owner, "fetch", "--quiet", "--no-tags", b.dir, "HEAD"], o);
			return r;
		};
		assert.equal(await pushRepoJob({ repo: "app", branch: BRANCH }, a, d), null);
		assert.equal(await pushRepoJob({ repo: "app", branch: "of/T-2" }, b, d), null);
		assert.equal(git(w.origin, "show", `${BRANCH}:from-a.txt`), "from-a.txt");
		assert.equal(git(w.origin, "show", "of/T-2:from-b.txt"), "from-b.txt");
		assert.equal(git(w.origin, "rev-parse", BRANCH), git(a.dir, "rev-parse", "HEAD"));
		assert.equal(git(w.origin, "rev-parse", "of/T-2"), git(b.dir, "rev-parse", "HEAD"));
		assert.equal(git(w.clone, "for-each-ref", "refs/poolshark"), "", "no job ref is left");
	} finally {
		a.cleanup();
		b.cleanup();
	}
});
