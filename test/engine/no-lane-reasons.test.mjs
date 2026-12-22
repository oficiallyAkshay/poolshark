// Each cause of "no lane" prints its own reason code: `lane=none reason=<code> <sentence>`. The exit codes stay as they were.
import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";
import { main } from "../../src/engine/cli.mjs";
import { EXIT, NO_LANE_REASONS } from "../../src/engine/settings.mjs";
import { createService } from "../../src/service/index.mjs";
import { capture, fakeVault, lockOpts, testConfig, tmpDir } from "./fixtures/helpers.mjs";

const JOB = "0123456789ab";
const TOKEN = "made-up-service-token";
const full = { activeAccountNumber: 1, accounts: [{ number: 1, usageStatus: "ok", usage: { fiveHour: { pct: 99 }, sevenDay: { pct: 40 } } }] };

/** A port nothing listens on: opened, then closed. */
async function closedPort() {
	const server = http.createServer();
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address();
	await new Promise((resolve) => server.close(resolve));
	return port;
}

/** A real job service on a free port, holding the repository `app`. */
async function liveService(t, over = {}) {
	const config = testConfig({ service: { port: 1, tokenField: "TEST_SERVED_TOKEN", repos: { app: "/clones/app" } } }, tmpDir("svc"));
	const s = createService({ config, token: TOKEN, command: ["node", "cli.mjs"], env: {}, exec: async () => ({ code: 0, stdout: "{}", stderr: "" }), ...over });
	await new Promise((resolve) => s.server.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise((resolve) => s.server.close(resolve)));
	return `http://127.0.0.1:${s.server.address().port}`;
}

async function run(argv, { url = "http://127.0.0.1:1", vaultValues = { TEST_SERVICE_TOKEN: TOKEN }, poolList = null, remote = true } = {}) {
	const config = testConfig({ role: remote ? "dev" : "production", ...(remote ? { remote: { url, tokenField: "TEST_SERVICE_TOKEN" } } : {}), keyPattern: "^NO_CREDIT_[A-Z]+$" });
	const out = capture();
	const deps = { vault: fakeVault({ values: vaultValues }), env: {}, lockOpts, fetch: globalThis.fetch, sleep: async () => {}, readPoolList: async () => poolList, exec: async () => ({ code: 0, stdout: "0", stderr: "" }) };
	const code = await main(["run", "--job-id", JOB, ...argv], { config, deps, io: out.io });
	return { code, stderr: out.stderr };
}

const line = (code) => new RegExp(`^\\[lanes\\] lane=none reason=${code} ${NO_LANE_REASONS[code]} \\(`, "m");

test("a client pointed at a closed port: reason=unreachable, exit 3", async () => {
	const r = await run(["--kind", "judgment", "--", "p"], { url: `http://127.0.0.1:${await closedPort()}` });
	assert.equal(r.code, EXIT.NO_LANE);
	assert.match(r.stderr, line("unreachable"));
	assert.equal(r.stderr.split("\n").filter(Boolean).length, 1, "one line");
});

test("an empty token store: reason=no-token, exit 3", async (t) => {
	const r = await run(["--kind", "judgment", "--", "p"], { url: await liveService(t), vaultValues: {} });
	assert.equal(r.code, EXIT.NO_LANE);
	assert.match(r.stderr, line("no-token"));
});

test("a token the service refuses: reason=no-token, exit 3", async (t) => {
	const r = await run(["--kind", "judgment", "--", "p"], { url: await liveService(t), vaultValues: { TEST_SERVICE_TOKEN: "made-up-wrong-token" } });
	assert.equal(r.code, EXIT.NO_LANE);
	assert.match(r.stderr, line("no-token"));
});

test("--repo with a name the service does not hold: reason=repo-not-listed, exit 1 as before", async (t) => {
	const url = await liveService(t);
	const live = await run(["--kind", "judgment", "--repo", "other", "--branch", "b", "--", "p"], { url });
	assert.equal(live.code, EXIT.FAILED);
	assert.match(live.stderr, line("repo-not-listed"));
	assert.doesNotMatch(live.stderr, /job failed|lane=remote/);
	const dry = await run(["--kind", "judgment", "--repo", "other", "--branch", "b", "--dry-run", "--", "p"], { url });
	assert.equal(dry.code, EXIT.FAILED);
	assert.match(dry.stderr, line("repo-not-listed"));
});

test("a draining service: reason=draining, exit 3", async () => {
	const fetch = async (url) => new Response(JSON.stringify(String(url).endsWith("/health") ? { ok: true, draining: true } : { draining: true }), { status: String(url).endsWith("/health") ? 200 : 503 });
	const config = testConfig({ role: "dev", remote: { url: "http://service:8000", tokenField: "TEST_SERVICE_TOKEN" }, keyPattern: "^NO_CREDIT_[A-Z]+$" });
	const out = capture();
	const code = await main(["run", "--job-id", JOB, "--kind", "judgment", "--", "p"], { config, deps: { vault: fakeVault({ values: { TEST_SERVICE_TOKEN: TOKEN } }), env: {}, lockOpts, fetch, readPoolList: async () => null }, io: out.io });
	assert.equal(code, EXIT.NO_LANE);
	assert.match(out.stderr, line("draining"));
});

test("a pool with no room and no credit key: reason=accounts-full, exit 3", async () => {
	const r = await run(["--kind", "judgment", "--", "p"], { remote: false, poolList: full });
	assert.equal(r.code, EXIT.NO_LANE);
	assert.match(r.stderr, line("accounts-full"));
	assert.match(r.stderr, /pool: no account has room/);
});

test("a service at capacity with a full pool here: reason=accounts-full, exit 3", async () => {
	const fetch = async (url) => (String(url).endsWith("/health") ? new Response(JSON.stringify({ ok: true, draining: false })) : new Response(JSON.stringify({ error: "the service is at capacity" }), { status: 429 }));
	const config = testConfig({ role: "dev", remote: { url: "http://service:8000", tokenField: "TEST_SERVICE_TOKEN" }, keyPattern: "^NO_CREDIT_[A-Z]+$" });
	const out = capture();
	const code = await main(["run", "--job-id", JOB, "--kind", "judgment", "--", "p"], { config, deps: { vault: fakeVault({ values: { TEST_SERVICE_TOKEN: TOKEN } }), env: {}, lockOpts, fetch, sleep: async () => {}, readPoolList: async () => full }, io: out.io });
	assert.equal(code, EXIT.NO_LANE);
	assert.match(out.stderr, line("accounts-full"));
});
