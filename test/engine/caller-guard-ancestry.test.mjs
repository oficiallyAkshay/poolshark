// A worker session is held by fact: the processes above a call carry the config's environment name, read from /proc on Linux and from ps elsewhere.
import assert from "node:assert/strict";
import { test } from "node:test";
import { heldSession, readAncestry, widening } from "../../src/engine/caller-guard.mjs";

const NAME = "HELD_SESSION_FLAG";

test("ancestry-on-linux: each process above the call is read from /proc with its command line and environment, and the walk stops at the init process", () => {
	const files = {
		"/proc/30/stat": "30 (node) S 20 30 30 0",
		"/proc/30/cmdline": "node\0--debug-file\0/state/runs/r-7/debug.log\0",
		"/proc/30/environ": `PATH=/bin\0${NAME}=1\0`,
		"/proc/20/stat": "20 (zsh) S 1 20 20 0",
		"/proc/20/cmdline": "zsh\0",
		"/proc/20/environ": "HOME=/h\0",
	};
	const chain = readAncestry({ pid: 30, platform: "linux", readFile: (f) => { if (!(f in files)) throw new Error("ENOENT"); return files[f]; } });
	assert.deepEqual(chain, [
		{ pid: 30, args: "node --debug-file /state/runs/r-7/debug.log", env: ["PATH=/bin", `${NAME}=1`] },
		{ pid: 20, args: "zsh", env: ["HOME=/h"] },
	]);
});

test("ancestry-with-ps: on another system the arguments and the environment come from two ps reads, and a process that cannot be read ends the walk", () => {
	const rows = { 40: { plain: "35 node run.mjs", withEnv: `35 node run.mjs HOME=/h ${NAME}=1` }, 35: { plain: "1 login", withEnv: "1 login USER=x" } };
	const run = (_cmd, args) => {
		const at = Number(args.at(-1));
		if (!rows[at]) throw new Error("no such process");
		return `${args.includes("-E") ? rows[at].withEnv : rows[at].plain}\n`;
	};
	const chain = readAncestry({ pid: 40, platform: "darwin", run });
	assert.deepEqual(chain, [
		{ pid: 40, args: "node run.mjs", env: ["HOME=/h", `${NAME}=1`] },
		{ pid: 35, args: "login", env: ["USER=x"] },
	]);
	assert.deepEqual(readAncestry({ pid: 99, platform: "darwin", run }), [], "an unreadable first process leaves no chain");
});

test("held-by-an-ancestor: a call whose own environment lacks the name is still held when a process above it carries it, with the run folder named in that chain", () => {
	const ancestry = () => [{ pid: 7, args: "claude --debug-file /state/runs/run-9/x", env: [`${NAME}=1`] }];
	const held = heldSession({ config: { workerSessionEnv: NAME }, env: {}, ancestry, cwd: "/w" });
	assert.deepEqual(held, { by: `${NAME} in the environment of process 7 above it`, caller: "run:run-9", cwd: "/w" });
	assert.equal(heldSession({ config: { workerSessionEnv: NAME }, env: {}, ancestry: () => [{ pid: 8, args: "zsh", env: ["A=1"] }] }), null);
});

test("ancestry-that-throws-frees-nobody-by-guess: a failed read leaves only the call's own environment to decide", () => {
	const boom = () => { throw new Error("ps failed"); };
	assert.equal(heldSession({ config: { workerSessionEnv: NAME }, env: {}, ancestry: boom }), null);
	assert.equal(heldSession({ config: { workerSessionEnv: NAME }, env: { [NAME]: "1" }, ancestry: boom }).by, `${NAME} in its environment`);
});

test("narrowing-names-a-folder-that-does-not-exist-yet: a held session under a planning caller may name its own folder, even one no disk entry backs, and never the home folder", () => {
	const held = () => ({ by: `${NAME} in its environment`, caller: null, cwd: "/no/such/work-folder" });
	const job = (cwd) => ({ caller: "plan:p1", kind: "judgment", cwd });
	const cfg = { kinds: {}, agentReadyKinds: [] };
	assert.equal(widening(job("/no/such/work-folder"), cfg, { held, home: "/no/such" }), null, "its own folder narrows nothing");
	assert.match(widening(job("/no/such"), cfg, { held, home: "/no/such" }) ?? "", /cannot pass --cwd/, "a folder above it is refused");
});
