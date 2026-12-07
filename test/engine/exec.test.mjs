import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { exec } from "../../src/engine/exec.mjs";
import { tmpDir } from "./fixtures/helpers.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const alive = (pid) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};
const waitFor = async (check, ms = 10_000) => {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (check()) return true;
		await new Promise((r) => setTimeout(r, 25));
	}
	return false;
};

test("a child's output, input and exit code come back", async () => {
	const seen = [];
	const r = await exec("sh", ["-c", "cat; echo err >&2; exit 3"], { input: "hello", onStdout: (d) => seen.push(String(d)) });
	assert.equal(r.code, 3);
	assert.equal(r.stdout, "hello");
	assert.equal(r.stderr, "err\n");
	assert.deepEqual(seen, ["hello"]);
});

test("a timeout stops the whole group; a missing program exits 127", async () => {
	const r = await exec("sh", ["-c", "sleep 30"], { timeoutMs: 100, killGraceMs: 100 });
	assert.equal(r.timedOut, true);
	assert.notEqual(r.code, 0);
	const missing = await exec("/no/such/program", []);
	assert.equal(missing.code, 127);
	assert.match(missing.stderr, /ENOENT/);
});

test("an abort stops the child; an abort before the start stops it at once", async () => {
	const ac = new AbortController();
	const running = exec("sh", ["-c", "sleep 30"], { signal: ac.signal, killGraceMs: 100 });
	setTimeout(() => ac.abort(), 50);
	assert.equal((await running).aborted, true);
	const early = await exec("sh", ["-c", "sleep 30"], { signal: AbortSignal.abort(), killGraceMs: 100 });
	assert.equal(early.aborted, true);
});

test("a child that ignores SIGTERM is killed after the grace", async () => {
	const r = await exec("sh", ["-c", "trap '' TERM; sleep 30"], { timeoutMs: 100, killGraceMs: 100 });
	assert.equal(r.timedOut, true);
});

test("a spawn that throws is a failed run, not a crash", async () => {
	const r = await exec("sh", [], { cwd: "/no/such/folder" });
	assert.equal(r.code, null);
	const bad = await exec("sh", [], { node: "\0bad" });
	assert.equal(bad.code, null);
	assert.ok(bad.stderr.length > 0);
});

test("SIGKILL of the command ends its pool child's grandchild", async () => {
	const pidFile = path.join(tmpDir("exec"), "grandchild.pid");
	const parent = spawn(process.execPath, [path.join(here, "fixtures", "run-exec.mjs"), pidFile], { stdio: "ignore" });
	assert.ok(await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8").trim() !== ""), "the grandchild started");
	const grandchild = Number(fs.readFileSync(pidFile, "utf8").trim());
	assert.equal(alive(grandchild), true);
	parent.kill("SIGKILL");
	assert.ok(await waitFor(() => !alive(grandchild)), "the grandchild died with the command");
});

const inGroup = (pgid) =>
	String(execFileSync("ps", ["-A", "-o", "pgid="], { encoding: "utf8" }))
		.split("\n")
		.filter((l) => Number(l.trim()) === pgid).length;
const jobGroups = new Set();
after(() => {
	for (const g of jobGroups) {
		try {
			process.kill(-g, "SIGKILL");
		} catch {}
	}
});

test("a job that ends, is stopped or times out leaves no child process in its group", async () => {
	// The run's server ignores SIGTERM and holds the output open. Its end, a stop and a timeout each leave no process in its group, at once.
	const leaves = path.join(here, "fixtures", "leaves-servers.mjs");
	for (const how of ["ends", "stop", "timeout"]) {
		const stop = new AbortController();
		const run = exec(process.execPath, [leaves, how === "ends" ? "800" : "0"], { timeoutMs: how === "timeout" ? 1500 : 30_000, killGraceMs: 300, signal: stop.signal });
		if (how === "stop") setTimeout(() => stop.abort(), 1500);
		const r = await run;
		jobGroups.add(r.pid);
		await waitFor(() => inGroup(r.pid) === 0, 3000);
		assert.equal(inGroup(r.pid), 0, `${how}: no process is left in the run's group`);
		if (how === "ends") assert.deepEqual([r.code, r.stdout, r.timedOut], [0, "done", false]);
		else assert.equal(how === "stop" ? r.aborted : r.timedOut, true);
	}
});
