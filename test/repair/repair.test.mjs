// The faults a machine repairs by itself: one test for each row of the repair list makes the fault and sees it repaired,
// then the limit (3 repairs of one fault in an hour, one alarm) and the healthy machine (no fault, nothing changed).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { loadSetup } from "../../src/cli.mjs";
import { pickPoolAccount, roomOf } from "../../src/engine/room.mjs";
import { noteRemote, readHold, remoteHeldUntil } from "../../src/engine/remote-hold.mjs";
import { FAULTS, MAX_REPAIRS_PER_HOUR, repairRows, runRepairs } from "../../src/repair/index.mjs";
import { readState } from "../../src/update/index.mjs";
import { readEventsSync, testConfig, tmpDir } from "../engine/fixtures/helpers.mjs";

const T0 = Date.UTC(2031, 5, 1, 12);
const MIN = 60_000;
const GONE = () => {
	throw Object.assign(new Error("no such process"), { code: "ESRCH" });
};

/** Everything a repair reads or changes, made up: a healthy machine unless a test breaks one part. */
function machine(over = {}) {
	const dir = tmpDir("repair");
	let at = T0;
	const config = testConfig({ role: "dev", remote: { url: "http://service.invalid:1", tokenField: "TEST_SERVICE_TOKEN" }, ...(over.remote ? { remote: over.remote } : {}) }, dir);
	const m = {
		dir,
		config,
		d: {
			stateDir: config.stateDir,
			eventsDir: config.eventsDir,
			now: () => at,
			config,
			env: {},
			fetch: async () => ({ status: 200, json: async () => ({ ok: true }) }),
			run: async () => ({ code: 0, stdout: "", stderr: "" }),
			readPoolList: async () => ({ activeAccountNumber: 1, accounts: [{ number: 1, usageStatus: "ok", usageAgeSeconds: 5, usage: { fiveHour: { pct: 10 }, sevenDay: { pct: 10 } } }] }),
			readLogins: async () => [{ number: 1, accessToken: "tkn", expiresAt: T0 + 24 * 60 * MIN }],
			versionsHome: path.join(dir, "home"),
			disk: () => ({ freeBytes: 500 * 1024 ** 3, totalBytes: 1000 * 1024 ** 3 }),
			kill: GONE,
			...over,
		},
		tick: (ms) => {
			at += ms;
		},
		events: () => readEventsSync(config),
	};
	delete m.d.remote;
	return m;
}
const row = (rows, fault) => rows.find((r) => r.fault === fault);
const states = (rows) => Object.fromEntries(rows.map((r) => [r.fault, r.state]));

test("a healthy machine reports no fault and changes nothing", async () => {
	const m = machine();
	const before = fs.existsSync(m.config.stateDir) ? fs.readdirSync(m.config.stateDir, { recursive: true }) : [];
	const rows = await runRepairs(m.d, { fix: false });
	assert.equal(rows.length, FAULTS.length);
	assert.ok(rows.every((r) => r.state === "ok"), JSON.stringify(rows));
	assert.deepEqual(repairRows(rows).map((r) => [r.name, r.ok, r.detail]), [["repairs", true, `no fault found in ${FAULTS.length} checks`]]);
	assert.deepEqual(fs.existsSync(m.config.stateDir) ? fs.readdirSync(m.config.stateDir, { recursive: true }) : [], before, "a check writes nothing");
	// A repair run on a healthy machine writes no event and no repair record either.
	assert.ok((await runRepairs(m.d, { fix: true })).every((r) => r.state === "ok"));
	assert.deepEqual(m.events(), []);
	assert.equal(fs.existsSync(path.join(m.config.stateDir, "repairs.json")), false);
});

test("a check without --fix lists the fault and repairs nothing", async () => {
	const m = machine({ settingsFault: "config file x is not readable JSON" });
	const rows = await runRepairs(m.d, { fix: false });
	assert.equal(row(rows, "settings-broken").state, "found");
	assert.deepEqual(m.events(), []);
	assert.deepEqual(repairRows(rows).map((r) => [r.name, r.ok, r.code]), [["settings-broken", false, "repair-found"]]);
});

test("the job service stops: it starts again, with one event, and nothing is sent twice", async () => {
	const restart = ["service-program", "start"];
	const m = machine({ remote: { url: "http://service.invalid:1", tokenField: "TEST_SERVICE_TOKEN", restart } });
	let up = false;
	const ran = [];
	m.d.fetch = async () => {
		if (!up) throw new TypeError("fetch failed");
		return { status: 200, json: async () => ({ ok: true }) };
	};
	m.d.run = async (file, args) => (ran.push([file, ...args]), (up = true), { code: 0, stdout: "" });
	const rows = await runRepairs(m.d, { fix: true });
	assert.equal(row(rows, "service-stopped").state, "repaired");
	assert.deepEqual(ran, [restart], "the restart command ran once and nothing else was started");
	assert.deepEqual(m.events().map((e) => [e.type, e.fault, e.result]), [["repair", "service-stopped", "repaired"]]);
	assert.equal(states(await runRepairs(m.d, { fix: true }))["service-stopped"], "ok");
});

test("a new version does not start: the old one comes back and the new one is not tried again", async () => {
	const m = machine();
	const home = m.d.versionsHome;
	const cli = (v) => path.join(home, "versions", v, "node_modules", "poolshark", "src", "cli.mjs");
	for (const v of ["1.2.0", "1.3.0"]) {
		fs.mkdirSync(path.dirname(cli(v)), { recursive: true });
		fs.writeFileSync(cli(v), "");
	}
	fs.writeFileSync(path.join(home, "versions", "current.json"), JSON.stringify({ current: "1.3.0", previous: "1.2.0", failed: [] }));
	m.d.run = async (file, args) => ({ code: args[0] === cli("1.3.0") ? 1 : 0, stdout: "" });
	const rows = await runRepairs(m.d, { fix: true });
	assert.equal(row(rows, "version-broken").state, "repaired");
	assert.deepEqual(readState(home).current, "1.2.0");
	assert.deepEqual(readState(home).failed, ["1.3.0"]);
	assert.equal(states(await runRepairs(m.d, { fix: true }))["version-broken"], "ok");
});

test("the service machine cannot be reached: jobs run here, the wait grows, and the client goes back by itself", async () => {
	const m = machine();
	let reachable = false;
	m.d.fetch = async () => {
		if (!reachable) throw new TypeError("fetch failed");
		return { status: 200, json: async () => ({ ok: true }) };
	};
	const stateDir = m.config.stateDir;
	let rows = await runRepairs(m.d, { fix: true });
	assert.equal(row(rows, "service-unreachable").state, "repaired");
	assert.equal(readHold(stateDir).failures, 1);
	assert.equal(remoteHeldUntil(stateDir, T0 + 30_000), T0 + MIN, "a job inside the wait runs here and does not ask the service");
	// Inside the wait the fault is held, not repaired again.
	m.tick(30_000);
	assert.equal(row(await runRepairs(m.d, { fix: true }), "service-unreachable").state, "held");
	// After the wait it is asked again: still out of reach, so the wait doubles.
	m.tick(40_000);
	rows = await runRepairs(m.d, { fix: true });
	assert.equal(row(rows, "service-unreachable").state, "repaired");
	assert.equal(readHold(stateDir).failures, 2);
	assert.equal(readHold(stateDir).retryAt - (T0 + 70_000), 2 * MIN);
	// The service answers: the hold goes away with no step by hand.
	reachable = true;
	m.tick(3 * MIN);
	assert.equal(states(await runRepairs(m.d, { fix: true }))["service-unreachable"], "ok");
	assert.equal(readHold(stateDir), null);
	assert.deepEqual(m.events().map((e) => e.fault), ["service-unreachable", "service-unreachable"]);
});

test("the wait on a service that stays down grows 1, 2, 4 minutes and stops at an hour", () => {
	const dir = tmpDir("hold");
	let now = T0;
	const waits = [];
	for (let i = 0; i < 9; i++) {
		const h = noteRemote(dir, false, now);
		waits.push((h.retryAt - now) / MIN);
		now = h.retryAt;
	}
	assert.deepEqual(waits, [1, 2, 4, 8, 16, 32, 60, 60, 60]);
	assert.equal(noteRemote(dir, true, now), null);
	assert.equal(readHold(dir), null);
});

test("a login has expired: it is skipped, the others serve, one notice is given, and it is used again after the next sign-in", async () => {
	const m = machine();
	const logins = [
		{ number: 1, accessToken: "tkn-1", expiresAt: T0 - MIN },
		{ number: 2, accessToken: "tkn-2", expiresAt: T0 + 600 * MIN },
	];
	m.d.readLogins = async () => logins;
	assert.equal(row(await runRepairs(m.d, { fix: true }), "login-expired").state, "repaired");
	const notices = () => m.events().filter((e) => e.type === "warning" && e.kind === "login-expired");
	assert.equal(notices().length, 1);
	assert.doesNotMatch(JSON.stringify(m.events()), /tkn-/, "no token in an event");
	// The next ticks give no second notice.
	m.tick(15 * MIN);
	assert.equal(states(await runRepairs(m.d, { fix: true }))["login-expired"], "ok");
	assert.equal(notices().length, 1);
	// The pool skips the expired login and serves from the other one.
	const list = { activeAccountNumber: 1, accounts: [1, 2].map((number) => ({ number, expired: number === 1, usageStatus: "ok", usageAgeSeconds: 5, usage: { fiveHour: { pct: 10 }, sevenDay: { pct: 10 } } })) };
	assert.equal(roomOf(list.accounts[0]).eligible, false);
	assert.deepEqual(pickPoolAccount(list), { account: 2, switch: true });
	// After the next sign-in it has a new expiry and is used again; when that one lapses, there is a new notice.
	logins[0] = { number: 1, accessToken: "tkn-1b", expiresAt: T0 + 60 * MIN };
	assert.equal(states(await runRepairs(m.d, { fix: true }))["login-expired"], "ok");
	list.accounts[0].expired = false;
	assert.deepEqual(pickPoolAccount(list), { account: 1, switch: false });
	m.tick(120 * MIN);
	assert.equal(row(await runRepairs(m.d, { fix: true }), "login-expired").state, "repaired");
	assert.equal(notices().length, 2);
});

test("a lock left by a dead process is released after the check that the process is gone; a live one stays", async () => {
	const m = machine();
	const claims = path.join(m.config.stateDir, "claims");
	fs.mkdirSync(claims, { recursive: true });
	const dead = path.join(claims, "account-1.lock");
	const live = path.join(claims, "account-2.lock");
	const guard = path.join(claims, "account-3.lock.take");
	fs.writeFileSync(dead, JSON.stringify({ pid: 4_000_001, start: "s", boot: "b", at: T0 }));
	fs.writeFileSync(guard, JSON.stringify({ pid: 4_000_002, start: "s", boot: "b" }));
	fs.writeFileSync(live, JSON.stringify({ pid: 4_000_003, start: "s", boot: "b", at: T0 }));
	m.d.kill = (pid) => {
		if (pid === 4_000_003) return true;
		return GONE();
	};
	m.d.identify = async (pid) => ({ pid, start: "s", boot: "b" });
	assert.equal(row(await runRepairs(m.d, { fix: false }), "stale-lock").state, "found");
	assert.ok(fs.existsSync(dead), "a check releases nothing");
	assert.equal(row(await runRepairs(m.d, { fix: true }), "stale-lock").state, "repaired");
	assert.equal(fs.existsSync(dead), false);
	assert.equal(fs.existsSync(guard), false);
	assert.equal(fs.existsSync(live), true, "a lock whose process is alive is never touched");
	assert.equal(states(await runRepairs(m.d, { fix: true }))["stale-lock"], "ok");
});

test("a broken settings file: the last good settings stay in use, with the fault named", async () => {
	const dir = tmpDir("settings");
	const env = { POOLSHARK_STATE_DIR: dir };
	fs.writeFileSync(path.join(dir, "config.json"), "{ not json");
	assert.throws(() => loadSetup(env, { home: dir }), /not readable JSON/, "with no last good settings the fault stops the command");
	fs.writeFileSync(path.join(dir, "config.last-good.json"), JSON.stringify({ updates: "off" }));
	const s = loadSetup(env, { home: dir });
	assert.equal(s.updates, "off", "the last good settings are in use");
	assert.match(s.settingsFault, /not readable JSON/);
	const m = machine({ settingsFault: s.settingsFault });
	const r = row(await runRepairs(m.d, { fix: true }), "settings-broken");
	assert.equal(r.state, "repaired");
	assert.match(r.detail, /not readable JSON/);
	assert.deepEqual(m.events().map((e) => [e.fault, e.result]), [["settings-broken", "repaired"]]);
	// A file that is missing is not a broken one: it still stops.
	assert.throws(() => loadSetup(env, { home: dir, configFile: path.join(dir, "absent.json") }), /does not exist/);
});

test("an account reading that is old or failed is unread, never room, and is read again", async () => {
	const old = { number: 1, usageStatus: "stale", usageAgeSeconds: 3 * 3600, usage: { fiveHour: { pct: 1 }, sevenDay: { pct: 1 } } };
	const stale = { ...old, number: 2, usageAgeSeconds: 16 * 60 };
	const failed = { ...old, number: 3, usageStatus: "error", usageAgeSeconds: 0 };
	for (const a of [old, stale, failed]) assert.equal(roomOf(a).eligible, false, `account ${a.number} has no room`);
	assert.equal(roomOf({ ...stale, usageAgeSeconds: 60 }).eligible, true, "a young stale reading still counts");
	assert.equal(roomOf({ ...stale, usageStatus: "ok", usageAgeSeconds: 3600 }).eligible, true, "the tool's own ok still counts");
	assert.equal(pickPoolAccount({ activeAccountNumber: 1, accounts: [old, stale, failed] }), null);
	const m = machine();
	let reads = 0;
	m.d.readPoolList = async () => ({ activeAccountNumber: 1, accounts: reads++ < 1 ? [old, stale, failed] : [1, 2, 3].map((number) => ({ ...old, number, usageStatus: "ok", usageAgeSeconds: 4 })) });
	const rows = await runRepairs(m.d, { fix: true });
	assert.equal(row(rows, "reading-old").state, "repaired");
	assert.ok(reads >= 2, "the list was read again");
	assert.deepEqual(m.events().map((e) => [e.fault, e.result]), [["reading-old", "repaired"]]);
});

test("a nearly full disk: finished job folders go, a folder with unpushed work and a running one stay", async () => {
	const m = machine();
	const jobs = path.join(m.config.stateDir, "jobs");
	const git = (cwd, ...args) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "pipe", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" } });
	const origin = path.join(m.dir, "origin");
	fs.mkdirSync(origin);
	git(origin, "init", "-q", "-b", "work");
	fs.writeFileSync(path.join(origin, "a.txt"), "a");
	git(origin, "add", "a.txt");
	git(origin, "commit", "-q", "-m", "first");
	fs.mkdirSync(jobs, { recursive: true });
	const clone = (id, suffix) => {
		const dir = path.join(jobs, `clone-${id}-${suffix}`);
		git(m.dir, "clone", "-q", origin, dir);
		return dir;
	};
	const finished = clone("aaaaaaaaaaaa", "x1");
	const unpushed = clone("bbbbbbbbbbbb", "x2");
	const running = clone("cccccccccccc", "x3");
	const dirty = clone("dddddddddddd", "x4");
	fs.writeFileSync(path.join(unpushed, "b.txt"), "b");
	git(unpushed, "add", "b.txt");
	git(unpushed, "commit", "-q", "-m", "work not pushed");
	fs.writeFileSync(path.join(dirty, "c.txt"), "uncommitted");
	fs.writeFileSync(path.join(jobs, "aaaaaaaaaaaa.json"), JSON.stringify({ id: "aaaaaaaaaaaa", pid: 4_000_009 }));
	fs.writeFileSync(path.join(jobs, "cccccccccccc.json"), JSON.stringify({ id: "cccccccccccc", pid: process.pid }));
	fs.mkdirSync(path.join(jobs, "aaaaaaaaaaaa.hooks"));
	m.d.kill = (pid) => (pid === process.pid ? true : GONE());
	m.d.run = async (file, args) => {
		try {
			return { code: 0, stdout: execFileSync(file, args, { stdio: "pipe", encoding: "utf8" }) };
		} catch (e) {
			return { code: e.status ?? 1, stdout: "" };
		}
	};
	m.d.disk = () => (fs.existsSync(finished) ? { freeBytes: 100 * 1024 ** 2, totalBytes: 1000 * 1024 ** 3 } : { freeBytes: 500 * 1024 ** 3, totalBytes: 1000 * 1024 ** 3 });
	assert.equal(row(await runRepairs(m.d, { fix: false }), "disk-low").state, "found");
	assert.ok(fs.existsSync(finished), "a check removes nothing");
	const r = row(await runRepairs(m.d, { fix: true }), "disk-low");
	assert.equal(r.state, "repaired");
	assert.equal(fs.existsSync(finished), false, "the finished job folder is removed");
	assert.equal(fs.existsSync(path.join(jobs, "aaaaaaaaaaaa.hooks")), false);
	assert.equal(fs.existsSync(path.join(jobs, "aaaaaaaaaaaa.json")), false);
	for (const kept of [unpushed, running, dirty]) assert.equal(fs.existsSync(kept), true, `${path.basename(kept)} is kept`);
});

test("a fault that comes back stops after 3 repairs in an hour, with one alarm and no loop", async () => {
	const m = machine({ settingsFault: "config file x is not readable JSON" });
	const seen = [];
	for (let i = 0; i < 6; i++) {
		seen.push(row(await runRepairs(m.d, { fix: true }), "settings-broken"));
		m.tick(5 * MIN);
	}
	assert.deepEqual(seen.map((r) => r.state), ["repaired", "repaired", "repaired", "stopped", "stopped", "stopped"]);
	assert.equal(MAX_REPAIRS_PER_HOUR, 3);
	const alarms = m.events().filter((e) => e.type === "alarm");
	assert.equal(alarms.length, 1, "one alarm, not one for each tick");
	assert.match(alarms[0].reason, /came back 3 times in an hour/);
	assert.equal(seen.filter((r) => r.alarm).length, 1);
	assert.equal(m.events().filter((e) => e.type === "repair").length, 3);
	// An hour after the first repair, one repair is allowed again.
	m.tick(60 * MIN);
	assert.equal(row(await runRepairs(m.d, { fix: true }), "settings-broken").state, "repaired");
});

test("a repair that fails is one event, and a fault in a check does not stop the others", async () => {
	const m = machine({ remote: { url: "http://service.invalid:1", tokenField: "TEST_SERVICE_TOKEN", restart: ["service-program"] } });
	m.d.fetch = async () => {
		throw new TypeError("fetch failed");
	};
	m.d.run = async () => ({ code: 7, stdout: "" });
	m.d.readLogins = async () => {
		throw new Error("accounts program missing");
	};
	const rows = await runRepairs(m.d, { fix: true });
	assert.equal(row(rows, "service-stopped").state, "failed");
	assert.equal(row(rows, "login-expired").state, "ok", "logins that cannot be read are not a repaired fault");
	assert.equal(row(rows, "service-unreachable").state, "repaired", "the other faults were still repaired");
	assert.deepEqual(m.events().filter((e) => e.fault === "service-stopped").map((e) => e.result), ["failed"]);
});

test("a job while the job service is held runs here and asks the service nothing; after the wait the service is asked again", async () => {
	const { main } = await import("../../src/engine/cli.mjs");
	const { capture, fakeVault, lockOpts } = await import("../engine/fixtures/helpers.mjs");
	const dir = tmpDir("held-run");
	const config = testConfig({ role: "dev", remote: { url: "http://service.invalid:1", tokenField: "TEST_SERVICE_TOKEN" } }, dir);
	const roomy = { activeAccountNumber: 1, accounts: [{ number: 1, usageStatus: "ok", usageAgeSeconds: 1, usage: { fiveHour: { pct: 1 }, sevenDay: { pct: 1 } } }] };
	const asked = [];
	const fetch = async (u) => (asked.push(String(u)), Promise.reject(new TypeError("fetch failed")));
	let now = T0;
	const dry = async () => {
		const out = capture();
		await main(["run", "--kind", "judgment", "--dry-run", "--", "p"], { config, deps: { vault: fakeVault({ values: { TEST_SERVICE_TOKEN: "made-up" } }), env: {}, lockOpts, fetch, now: () => now, readPoolList: async () => roomy }, io: out.io });
		return out.stdout + out.stderr;
	};
	noteRemote(config.stateDir, false, T0);
	assert.ok(readHold(config.stateDir));
	const held = await dry();
	assert.equal(asked.length, 0, "the held service is not asked");
	assert.match(held, /pool/);
	now = T0 + 2 * MIN;
	await dry();
	assert.ok(asked.length > 0, "after the wait the service is asked again");
	assert.equal(readHold(config.stateDir).failures, 2, "and a failed ask makes the wait longer");
});

test("doctor --fix repairs now; doctor alone lists and changes nothing", async () => {
	const { main } = await import("../../src/engine/cli.mjs");
	const { capture, fakeVault, lockOpts } = await import("../engine/fixtures/helpers.mjs");
	const calls = [];
	const rows = [{ name: "settings-broken", ok: false, code: "repair-found", detail: "found: made-up fault" }];
	for (const argv of [["doctor"], ["doctor", "--fix"]]) {
		const out = capture();
		await main(argv, { config: testConfig({}), deps: { vault: fakeVault(), env: {}, lockOpts, readPoolList: async () => null, repairRows: async (fix) => (calls.push(fix), rows) }, io: out.io });
		assert.match(out.stdout, /FAIL settings-broken: found: made-up fault\. Next: run doctor --fix/);
	}
	assert.deepEqual(calls, [false, true]);
});

test("the remote setting may name a restart command, and refuses one that is no list of text", () => {
	const remote = { url: "http://host:1", tokenField: "TEST_TOKEN", restart: ["service-program", "start"] };
	assert.deepEqual([...testConfig({ remote, role: "dev" }).remote.restart], ["service-program", "start"]);
	for (const restart of ["service-program start", [], [1], [""]]) assert.throws(() => testConfig({ remote: { ...remote, restart }, role: "dev" }), /remote\.restart/);
});

test("a repair and an alarm are checked events", async () => {
	const { appendEvent, readEvents } = await import("../../src/engine/events.mjs");
	const dir = tmpDir("events");
	assert.equal(await appendEvent(dir, { type: "repair", fault: "disk-low", action: "removed 2 job folders", result: "repaired", detail: "1 kept" }, T0), true);
	assert.equal(await appendEvent(dir, { type: "alarm", fault: "disk-low", reason: "came back 3 times in an hour" }, T0), true);
	assert.equal(await appendEvent(dir, { type: "repair", fault: "Bad Fault", action: "x", result: "repaired" }, T0), false);
	assert.deepEqual((await readEvents(dir, T0)).map((e) => [e.type, e.fault]), [["repair", "disk-low"], ["alarm", "disk-low"]]);
});

test("a tick repairs a broken settings file by keeping the last good one, and gives one repair event", async () => {
	const { run } = await import("../../src/cli.mjs");
	const dir = tmpDir("tick-repair");
	const env = { POOLSHARK_STATE_DIR: dir };
	const proc = (argv) => {
		const p = { argv: ["node", "poolshark", ...argv], env, out: "", err: "", exitCode: undefined, stdin: { isTTY: false } };
		p.stdout = { write: (t, cb) => ((p.out += t), cb?.()) };
		p.stderr = { write: (t) => (p.err += t) };
		p.once = () => {};
		p.removeListener = () => {};
		return p;
	};
	const deps = { env, now: () => T0, fetch: async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => "{}" }), home: dir, updateExec: async () => ({ code: 1, stdout: "", stderr: "" }), disk: () => ({ freeBytes: 9e11, totalBytes: 1e12 }) };
	fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ updates: "off" }));
	const first = proc(["tick", "--json"]);
	assert.equal(await run(first, deps), 0);
	assert.equal(JSON.parse(first.out).repairs, undefined, "a healthy tick reports no repair");
	assert.ok(fs.existsSync(path.join(dir, "config.last-good.json")), "the settings that loaded cleanly are kept");
	fs.writeFileSync(path.join(dir, "config.json"), "{ broken");
	const second = proc(["tick", "--json"]);
	assert.equal(await run(second, { ...deps, now: () => T0 + 15 * MIN }), 0);
	const repairs = JSON.parse(second.out).repairs;
	assert.deepEqual(repairs.map((r) => [r.fault, r.state]), [["settings-broken", "repaired"]]);
	const lines = fs.readdirSync(path.join(dir, "events")).flatMap((f) => fs.readFileSync(path.join(dir, "events", f), "utf8").split("\n").filter(Boolean)).map((l) => JSON.parse(l));
	assert.deepEqual(lines.filter((e) => e.type === "repair").map((e) => [e.fault, e.result]), [["settings-broken", "repaired"]]);
});
