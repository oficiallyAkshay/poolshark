// `doctor`: the four checks a run makes before it finds no lane, one line each, exit 0 only when all pass. It changes nothing.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { test } from "node:test";
import { main } from "../../src/engine/cli.mjs";
import { EXIT } from "../../src/engine/settings.mjs";
import { capture, fakeVault, lockOpts, testConfig, tmpDir } from "./fixtures/helpers.mjs";
import { standInService } from "./fixtures/stand-in-service.mjs";

const TOKEN = "made-up-service-token";
const roomy = { activeAccountNumber: 1, accounts: [{ number: 1, usageStatus: "ok", usage: { fiveHour: { pct: 10 }, sevenDay: { pct: 10 } } }, { number: 2, usageStatus: "ok", usage: { fiveHour: { pct: 99 }, sevenDay: { pct: 10 } } }] };
const full = { activeAccountNumber: 1, accounts: [{ number: 1, usageStatus: "ok", usage: { fiveHour: { pct: 99 }, sevenDay: { pct: 10 } } }] };

const liveService = (t, poolList = roomy) => standInService(t, { token: TOKEN, poolList });

async function closedPort() {
	const server = http.createServer();
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address();
	await new Promise((resolve) => server.close(resolve));
	return port;
}

/** Every file under a folder, for the check that doctor writes nothing. */
const filesUnder = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true }).sort() : []);

async function doctor(argv, { url, vaultValues = { TEST_SERVICE_TOKEN: TOKEN }, remote = true, poolList = null } = {}) {
	const dir = tmpDir("doctor");
	const config = testConfig({ role: remote ? "dev" : "production", ...(remote ? { remote: { url, tokenField: "TEST_SERVICE_TOKEN" } } : {}) }, dir);
	const out = capture();
	const fetches = [];
	const fetch = (u, init) => (fetches.push({ url: String(u), method: init?.method ?? "GET" }), globalThis.fetch(u, init));
	const code = await main(["doctor", ...argv], { config, deps: { vault: fakeVault({ values: vaultValues }), env: {}, lockOpts, fetch, readPoolList: async () => poolList }, io: out.io });
	return { code, lines: out.stdout.trim().split("\n"), stdout: out.stdout, fetches, files: filesUnder(dir) };
}

test("doctor: all four checks pass, exit 0, and it only reads", async (t) => {
	const { url } = await liveService(t);
	const r = await doctor([], { url });
	assert.equal(r.code, EXIT.OK);
	assert.equal(r.lines.length, 4);
	assert.deepEqual(r.lines.map((l) => /^(ok  |FAIL) (\w+):/.exec(l)?.slice(1)), [["ok  ", "service"], ["ok  ", "token"], ["ok  ", "repos"], ["ok  ", "accounts"]]);
	assert.match(r.lines[2], /holds 1 repository: app/);
	assert.match(r.lines[3], /1 of 2 accounts on the job service have room/);
	assert.ok(r.fetches.every((f) => f.method === "GET"), "only GET requests");
	assert.deepEqual(r.files, [], "nothing is written to the state folder");
	const json = await doctor(["--json", "--repo", "app"], { url });
	assert.equal(json.code, EXIT.OK);
	assert.deepEqual(JSON.parse(json.stdout).checks.map((c) => [c.name, c.ok]), [["service", true], ["token", true], ["repos", true], ["accounts", true]]);
});

test("doctor: a service that does not answer fails the service check with one next step", async () => {
	const r = await doctor([], { url: `http://127.0.0.1:${await closedPort()}` });
	assert.equal(r.code, EXIT.NO_LANE);
	assert.equal(r.lines.length, 4);
	assert.match(r.lines[0], /^FAIL service: .*Next: start the job service/);
	assert.match(r.lines[1], /^ok   token: /);
	assert.match(r.lines[2], /^FAIL repos: .*Next: start the job service/);
});

test("doctor: an empty token store fails the token check with one next step", async (t) => {
	const { url } = await liveService(t);
	const r = await doctor([], { url, vaultValues: {} });
	assert.equal(r.code, EXIT.NO_LANE);
	assert.equal(r.lines.length, 4);
	assert.match(r.lines[0], /^ok   service: /);
	assert.match(r.lines[1], /^FAIL token: .*Next: add the job service token/);
});

test("doctor: a repository the service does not hold fails the repos check with one next step", async (t) => {
	const { url } = await liveService(t);
	const r = await doctor(["--repo", "other"], { url });
	assert.equal(r.code, EXIT.NO_LANE);
	assert.equal(r.lines.length, 4);
	assert.match(r.lines[2], /^FAIL repos: repository other is not one of app.*Next: add the repository/);
	assert.match(r.lines[3], /^ok   accounts: /);
});

test("doctor: no account with room fails the accounts check with one next step", async (t) => {
	const { url } = await liveService(t, full);
	const r = await doctor([], { url });
	assert.equal(r.code, EXIT.NO_LANE);
	assert.equal(r.lines.length, 4);
	assert.match(r.lines[3], /^FAIL accounts: none of 1 accounts on the job service has room\. Next: wait until an account has room/);
});

test("doctor: a draining service fails the service check with one next step", async (t) => {
	const svc = await liveService(t);
	svc.drain();
	const r = await doctor([], { url: svc.url });
	assert.equal(r.code, EXIT.NO_LANE);
	assert.match(r.lines[0], /^FAIL service: .*Next: wait a minute/);
});

test("doctor: with no job service, the service checks are not needed and the accounts are this machine's", async () => {
	const ok = await doctor([], { remote: false, poolList: roomy });
	assert.equal(ok.code, EXIT.OK);
	assert.match(ok.lines[3], /^ok   accounts: 1 of 2 accounts on this machine have room/);
	const none = await doctor([], { remote: false, poolList: full });
	assert.equal(none.code, EXIT.NO_LANE);
	assert.match(none.lines[3], /Next: wait until an account has room/);
});

test("doctor: a stray argument is a usage error", async () => {
	const r = await doctor(["--bogus"], { remote: false });
	assert.equal(r.code, EXIT.USAGE);
});

test("doctor: a service that answers its health check as not ready names what is missing, not 'does not answer'", async (t) => {
	const server = http.createServer((req, res) => {
		res.writeHead(503, { "content-type": "application/json" });
		res.end(JSON.stringify({ ok: false, draining: false, failed: ["git does not start"] }));
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise((resolve) => server.close(resolve)));
	const r = await doctor([], { url: `http://127.0.0.1:${server.address().port}` });
	assert.equal(r.code, EXIT.NO_LANE);
	assert.match(r.lines[0], /^FAIL service: .*answers but is not ready: git does not start\. Next: /);
	assert.doesNotMatch(r.lines[0], /does not answer/);
});

test("doctor: no logins and an unreadable account list each get their own next step, not 'wait'", async (t) => {
	const none = await doctor([], { remote: false, poolList: null });
	assert.equal(none.code, EXIT.NO_LANE);
	assert.match(none.lines[3], /^FAIL accounts: .*Next: add the account switcher path \(cswapPath\) to the config file/);
	assert.doesNotMatch(none.lines[3], /wait until/);
	const { url } = await liveService(t, null);
	const bad = await doctor([], { url });
	assert.match(bad.lines[3], /^FAIL accounts: the job service could not read its account list\. Next: run the account list command by hand/);
});
