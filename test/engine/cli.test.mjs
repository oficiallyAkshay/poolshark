import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { entry, main, readStdin } from "../../src/engine/cli.mjs";
import { EXIT } from "../../src/engine/settings.mjs";
import { BROWSER, KEY_A, apiError, capture, fakeFetch, fakeVault, json, lockOpts, message, rawConfig, testConfig, tmpDir } from "./fixtures/helpers.mjs";

const NOW = Date.parse("2026-11-16T10:00:00Z");
const deps = (over = {}) => ({ vault: fakeVault({ names: [KEY_A], values: { [KEY_A]: "a", [BROWSER]: "br" } }), env: {}, now: () => NOW, lockOpts, sleep: async () => {}, ...over });

test("help prints the config's help text; no command or an unknown one is a usage error", async () => {
	const config = testConfig({ help: "the help" });
	for (const word of ["help", "--help", "-h"]) {
		const out = capture();
		assert.equal(await main([word], { config, deps: deps(), io: out.io }), EXIT.OK);
		assert.equal(out.stdout, "the help\n");
	}
	const none = capture();
	assert.equal(await main([], { config, io: none.io }), EXIT.USAGE);
	assert.match(none.stderr, /^\[lanes\] a command is needed/);
	const odd = capture();
	assert.equal(await main(["fly"], { config, deps: deps(), io: odd.io }), EXIT.USAGE);
	assert.match(odd.stderr, /unknown command fly/);
});

test("the api command refuses any origin flag or environment value", async () => {
	const config = testConfig();
	const out = capture();
	assert.equal(await main(["api", "--origin", "http://localhost:9"], { config, deps: deps(), io: out.io }), EXIT.USAGE);
	assert.match(out.stderr, /api takes no arguments/);
	const fetch = fakeFetch(() => json(200, message("x")));
	const run = capture();
	run.stdinText = JSON.stringify({ v: 1, caller: "c", path: "/v1/messages", body: { model: "m" }, timeout_ms: 10_000, deadline: NOW + 9000 });
	const env = { ANTHROPIC_BASE_URL: "http://localhost:9", ANTHROPIC_API_URL: "http://localhost:9", HTTPS_PROXY: "", API_ORIGIN: "http://localhost:9" };
	assert.equal(await main(["api"], { config, deps: deps({ fetch, env }), io: run.io }), EXIT.OK);
	assert.equal(fetch.calls[0].url, "https://api.anthropic.com/v1/messages");
});

test("keys --json prints {until} or null", async () => {
	const config = testConfig();
	const spent = fakeFetch(() => apiError(402, "billing_error", "credit balance is too low"));
	const out = capture();
	assert.equal(await main(["keys", "--json"], { config, deps: deps({ fetch: spent }), io: out.io }), EXIT.OK);
	assert.equal(out.stdout, '{"until":null}\n');
	assert.deepEqual(spent.calls.map((c) => c.key).sort(), ["a", "br"]);
	const fine = capture();
	await main(["keys", "--json"], { config, deps: deps({ fetch: fakeFetch(() => json(200, {})) }), io: fine.io });
	assert.equal(fine.stdout, "null\n");
	const words = capture();
	await main(["keys"], { config, deps: deps({ fetch: fakeFetch(() => json(200, {})) }), io: words.io });
	assert.equal(words.stdout, "not every key is spent\n");
	const dated = capture();
	await main(["keys"], { config, deps: deps({ fetch: fakeFetch(() => apiError(429, "rate_limit_error", "reached your specified API usage limits; regain access on 2026-12-01")) }), io: dated.io });
	assert.equal(dated.stdout, "every key is spent until 2026-12-01T00:00:00.000Z\n");
	const undated = capture();
	await main(["keys"], { config, deps: deps({ fetch: spent }), io: undated.io });
	assert.equal(undated.stdout, "every key is spent\n");
	const bad = capture();
	assert.equal(await main(["keys", "--all"], { config, deps: deps(), io: bad.io }), EXIT.USAGE);
});

test("keys with no credit key says so and names how keys are found; --json prints a keys count of 0", async () => {
	const config = testConfig();
	const none = (over = {}) => deps({ vault: fakeVault({ names: [], values: { [BROWSER]: "br" } }), fetch: fakeFetch(() => json(200, {})), ...over });
	const words = capture();
	assert.equal(await main(["keys"], { config, deps: none(), io: words.io }), EXIT.OK);
	assert.equal(words.stdout, `no credit key found: credit keys are environment names that match ${config.keyPattern.source}\n`);
	const out = capture();
	assert.equal(await main(["keys", "--json"], { config, deps: none(), io: out.io }), EXIT.OK);
	assert.deepEqual(JSON.parse(out.stdout), { keys: 0 });
});

test("a usage error on a known command prints the error and only that command's usage line", async () => {
	const config = testConfig({ help: "usage: lanes run --kind <kind>\n       lanes keys [--json]\n       lanes collect <id> | wait <id>\n       lanes help\nexit codes: 0 done" });
	const bad = capture();
	assert.equal(await main(["keys", "--all"], { config, deps: deps(), io: bad.io }), EXIT.USAGE);
	assert.equal(bad.stderr, "[lanes] unknown argument --all\nusage: lanes keys [--json]\nrun `lanes help` for every command\n");
	const wait = capture();
	assert.equal(await main(["wait"], { config, deps: deps(), io: wait.io }), EXIT.USAGE);
	assert.equal(wait.stderr, "[lanes] wait needs a job id (12 hex characters)\nusage: lanes collect <id> | wait <id>\nrun `lanes help` for every command\n");
	const odd = capture();
	assert.equal(await main(["fly"], { config, deps: deps(), io: odd.io }), EXIT.USAGE);
	assert.equal(odd.stderr, "[lanes] unknown command fly\nusage: lanes <command> [options]\nrun `lanes help` for every command\n");
});

function fakeProc({ argv, stdin = "", env = {} }) {
	const proc = new EventEmitter();
	proc.argv = ["node", "bin", ...argv];
	proc.env = env;
	proc.stdin = Readable.from([stdin]);
	proc.out = "";
	proc.err = "";
	proc.stdout = { write: (chunk, cb) => ((proc.out += chunk), cb?.()) };
	proc.stderr = { write: (t) => (proc.err += t) };
	return proc;
}

test("entry checks the config, runs the command and sets the exit code", async () => {
	const dir = tmpDir();
	const help = fakeProc({ argv: ["help"] });
	assert.equal(await entry(rawConfig(dir, { help: "words" }), {}, help), EXIT.OK);
	assert.equal(help.exitCode, EXIT.OK);
	assert.equal(help.out, "words\n");
	assert.equal(help.listenerCount("SIGTERM"), 0, "the SIGTERM handler is removed after the run");
	const broken = fakeProc({ argv: ["help"] });
	assert.equal(await entry({ name: "Bad" }, {}, broken), EXIT.USAGE);
	assert.match(broken.err, /config name/);
});

test("entry turns SIGTERM into an abort: an api call before the send exits 10", async () => {
	const dir = tmpDir();
	const envelope = JSON.stringify({ v: 1, caller: "c", path: "/v1/messages", body: { model: "m" }, timeout_ms: 600_000, deadline: Date.now() + 500_000 });
	const proc = fakeProc({ argv: ["api"], stdin: envelope });
	const marks = [];
	const vault = {
		list: async () => {
			proc.emit("SIGTERM");
			return [KEY_A];
		},
		read: async () => "a",
	};
	const fetch = fakeFetch(() => json(200, message("x")));
	const code = await entry(rawConfig(dir), { vault, fetch, lockOpts, writeSync: (_fd, buf) => (marks.push(String(buf)), buf.length) }, proc);
	assert.equal(code, EXIT.REFUSED);
	assert.equal(fetch.calls.length, 0);
	assert.match(marks.join(""), /refused, not billed/);
});

test("SIGTERM to a run that is running a pool job ends it with one line that names the signal and its time", async () => {
	const dir = tmpDir();
	const proc = fakeProc({ argv: ["run", "--kind", "judgment", "--", "a job a restart ends"] });
	const clock = { t: NOW };
	const exec = async () => {
		proc.emit("SIGTERM");
		// The clock moves on after the signal: the line must carry the time of the signal, not the time the run ended.
		clock.t = NOW + 60_000;
		return { code: 143, stdout: "", stderr: "", aborted: true };
	};
	const roomy = { activeAccountNumber: 1, accounts: [{ number: 1, usageStatus: "ok", usage: { fiveHour: { pct: 1 }, sevenDay: { pct: 1 } } }] };
	const code = await entry(rawConfig(dir, { claudePath: "/bin/claude-test" }), { vault: fakeVault({ names: [KEY_A], values: { [KEY_A]: "a" } }), lockOpts, now: () => clock.t, exec, readPoolList: async () => roomy }, proc);
	assert.equal(code, EXIT.FAILED);
	const lines = proc.err.split("\n").filter((l) => l.includes("SIGTERM"));
	assert.deepEqual(lines, ["[lanes] job failed: lanes got SIGTERM at 2026-11-16T10:00:00.000Z (a host restart or its caller)"]);
});

test("entry reports a thrown error as a failure and the default marker writes to stderr", async () => {
	const dir = tmpDir();
	const proc = fakeProc({ argv: ["keys"] });
	const vault = {
		list: async () => [],
		read: async () => {
			throw new Error("x");
		},
	};
	const code = await entry(rawConfig(dir, { browserKey: BROWSER }), { vault, fetch: null }, proc);
	assert.equal(code, EXIT.OK, "no browser key and no credit keys: nothing to probe");
	const failing = fakeProc({ argv: ["keys"] });
	const bomb = {
		list: async () => [KEY_A],
		read: async () => "a",
	};
	const thrown = await entry(
		rawConfig(dir),
		{
			vault: bomb,
			lockOpts,
			fetch: () => {
				throw new Error("boom");
			},
			writeSync: undefined,
		},
		failing,
	);
	assert.equal(thrown, EXIT.OK, "a probe error is an answer, not a crash");
	const crash = fakeProc({ argv: ["keys"] });
	crash.stdout.write = () => {
		throw new Error("closed stdout");
	};
	assert.equal(await entry(rawConfig(dir), { vault: bomb, lockOpts, fetch: fakeFetch(() => json(200, {})) }, crash), EXIT.FAILED);
	assert.match(crash.err, /fatal: closed stdout/);
});

test("readStdin reads a whole stream, skips a terminal, and stops early on an idle optional pipe", async () => {
	assert.equal(await readStdin(Readable.from(["a", "b"])), "ab");
	assert.equal(await readStdin({ isTTY: true }), "");
	const idle = new Readable({ read() {} });
	assert.equal(await readStdin(idle, { optional: true, waitMs: 10 }), "");
	const late = new Readable({ read() {} });
	const got = readStdin(late, { optional: true, waitMs: 10 });
	late.push("x");
	late.push(null);
	assert.equal(await got, "x");
});

test("seed and credit-running are unknown commands: exit 2 with the help text", async () => {
	for (const command of ["seed", "credit-running"]) {
		const out = capture();
		assert.equal(await main([command], { config: testConfig(), deps: deps(), io: out.io }), EXIT.USAGE);
		assert.match(out.stderr, new RegExp(`unknown command ${command}`));
		assert.match(out.stderr, /usage:/);
		assert.ok(out.stderr.trim().split("\n").length <= 9, "a cause line and a short usage");
		assert.match(out.stderr, /help` for every command/);
	}
});

test("C-FLG-2: the caller guard is a plug-in; the public package ships none, and a plugged guard refuses with exit 10 and a run line", async () => {
	const config = testConfig();
	const argv = ["run", "--kind", "judgment", "--caller", "run:job-7", "--cwd", "/tmp", "--", "look at it"];
	const asked = [];
	const callerGuard = async (job, ctx) => (asked.push({ caller: job.caller, cwd: job.cwd, hasConfig: ctx.config === config }), { refused: "a board session cannot pass --cwd" });
	const out = capture();
	assert.equal(await main(argv, { config, deps: deps({ callerGuard }), io: out.io }), EXIT.REFUSED);
	assert.deepEqual(asked, [{ caller: "run:job-7", cwd: "/tmp", hasConfig: true }]);
	assert.equal(out.stderr, "[lanes] refused: a board session cannot pass --cwd\n");
	const runs = fs.readdirSync(config.stateDir).filter((f) => f.startsWith("runs")).map((f) => fs.readFileSync(path.join(config.stateDir, f), "utf8")).join("");
	assert.equal(JSON.parse(runs.trim().split("\n").at(-1)).exit_code, EXIT.REFUSED, "a refused job still writes a run line");
	const free = capture();
	assert.equal(await main([...argv.slice(0, 7), "--dry-run", "--json", "--", "look at it"], { config: testConfig(), deps: deps({ readPoolList: async () => null }), io: free.io }) === EXIT.REFUSED, false, "with no guard plugged in, nothing refuses the caller");
	assert.doesNotMatch(free.stderr, /refused/);
});

test("collect, wait, cancel, doctor and self-test read flags with the one reader: a value on --json is refused", async () => {
	const config = testConfig();
	for (const argv of [["collect", "abc123", "--json=x"], ["wait", "0123456789ab", "--json=x"], ["cancel", "0123456789ab", "--json=x"], ["doctor", "--json=x"], ["self-test", "--json=x"]]) {
		const bad = capture();
		assert.equal(await main(argv, { config, deps: deps(), io: bad.io }), EXIT.USAGE, argv.join(" "));
		assert.match(bad.stderr, /--json takes no value/, argv.join(" "));
	}
	const role = capture();
	assert.equal(await main(["self-test", "--role=prod"], { config, deps: deps(), io: role.io }), EXIT.USAGE);
	assert.match(role.stderr, /--role must be production or dev/);
});
