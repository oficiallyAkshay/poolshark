import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { applyRemote, applyRunning, createPublisher, isRunning, pidAlive, runningFile } from "../../src/engine/running.mjs";
import { lockOpts, testConfig, tmpDir } from "./fixtures/helpers.mjs";

const NOW = Date.parse("2026-11-29T10:00:00Z");
const iso = (ms) => new Date(ms).toISOString();
const job = (over = {}) => ({ id: "aaaaaaaaaaaa", key: "TEST_CREDIT_KEY_A", lane: "credit", started_at: iso(NOW), deadline_at: iso(NOW + 600_000), host: "production", pid: process.pid, ...over });
const read = (file) => JSON.parse(fs.readFileSync(file, "utf8"));

test("a job counts as running on its own Mac while its pid lives, and from the other Mac until its deadline", () => {
	const alive = (pid) => pid === 7;
	assert.equal(isRunning(job({ pid: 7 }), { host: "production", now: NOW, alive }), true);
	assert.equal(isRunning(job({ pid: 8 }), { host: "production", now: NOW, alive }), false);
	assert.equal(isRunning(job({ host: "dev", pid: 8 }), { host: "production", now: NOW + 599_000, alive }), true);
	assert.equal(isRunning(job({ host: "dev", pid: 8 }), { host: "production", now: NOW + 600_000, alive }), false);
	assert.equal(pidAlive(process.pid), true);
	assert.equal(pidAlive(null), false);
	assert.equal(
		pidAlive(5, () => {
			throw Object.assign(new Error("not permitted"), { code: "EPERM" });
		}),
		true,
	);
});

test("a start adds the job and an end removes it, written atomically with mode 600", async () => {
	const file = runningFile(tmpDir());
	await applyRunning(file, { op: "start", job: job() }, { host: "production", now: () => NOW, lockOpts });
	const after = read(file);
	assert.equal(after.updated_at, iso(NOW));
	assert.deepEqual(after.jobs, [job()]);
	assert.equal(fs.statSync(file).mode & 0o777, 0o600);
	await applyRunning(file, { op: "end", id: "aaaaaaaaaaaa" }, { host: "production", now: () => NOW + 1000, lockOpts });
	assert.deepEqual(read(file).jobs, []);
	assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((f) => f.includes(".tmp") || f.endsWith(".lock")), []);
});

test("every write prunes a crashed job of this Mac and an other-Mac job past its deadline", async () => {
	const file = runningFile(tmpDir());
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const crashed = job({ id: "bbbbbbbbbbbb", pid: 999_999 });
	const lateDev = job({ id: "cccccccccccc", host: "dev", deadline_at: iso(NOW - 1) });
	const liveDev = job({ id: "dddddddddddd", host: "dev", deadline_at: iso(NOW + 60_000) });
	fs.writeFileSync(file, JSON.stringify({ updated_at: iso(NOW - 5000), jobs: [crashed, lateDev, liveDev, { id: "bad" }] }));
	await applyRunning(file, { op: "start", job: job() }, { host: "production", now: () => NOW, alive: (pid) => pid === process.pid, lockOpts });
	assert.deepEqual(read(file).jobs.map((j) => j.id), ["dddddddddddd", "aaaaaaaaaaaa"]);
});

test("the service writes a dev Mac's start with host dev and refuses a bad body", async () => {
	const file = runningFile(tmpDir());
	const devJob = { id: "eeeeeeeeeeee", key: "TEST_CREDIT_KEY_B", lane: "agent", started_at: iso(NOW), deadline_at: iso(NOW + 60_000), pid: 4321, host: "production" };
	assert.deepEqual(await applyRemote(file, { op: "start", job: devJob }, { now: () => NOW, lockOpts }), { status: 200, body: { ok: true } });
	assert.deepEqual(read(file).jobs, [{ ...devJob, host: "dev" }]);
	assert.equal((await applyRemote(file, { op: "start", job: { ...devJob, id: "nothex" } }, { now: () => NOW, lockOpts })).status, 400);
	assert.equal((await applyRemote(file, { op: "start", job: { ...devJob, deadline_at: iso(NOW + 14 * 3_600_000) } }, { now: () => NOW, lockOpts })).status, 400);
	assert.equal((await applyRemote(file, { op: "start", job: { ...devJob, lane: "pool" } }, { now: () => NOW, lockOpts })).status, 400);
	assert.equal((await applyRemote(file, { op: "start", job: { ...devJob, key: "lower" } }, { now: () => NOW, lockOpts })).status, 400);
	assert.equal((await applyRemote(file, { op: "start", job: { ...devJob, pid: -1 } }, { now: () => NOW, lockOpts })).status, 400);
	assert.equal((await applyRemote(file, { op: "start", job: null }, { now: () => NOW, lockOpts })).status, 400);
	assert.equal((await applyRemote(file, { op: "stop" }, { now: () => NOW, lockOpts })).status, 400);
	assert.equal((await applyRemote(file, { op: "end", id: 3 }, { now: () => NOW, lockOpts })).status, 400);
	assert.deepEqual(await applyRemote(file, { op: "end", id: "eeeeeeeeeeee" }, { now: () => NOW, lockOpts }), { status: 200, body: { ok: true } });
	assert.deepEqual(read(file).jobs, []);
});

test("on the dev role the publisher posts the start and the end to the job service, and a failed post changes nothing", async () => {
	const dir = tmpDir();
	const config = testConfig({ role: "dev", remote: { url: "http://svc.test:8080/", tokenField: "TEST_SERVICE_TOKEN" } }, dir);
	const posts = [];
	const fetch = async (url, init) => {
		posts.push({ url, init, body: JSON.parse(init.body) });
		return new Response("{}", { status: 200 });
	};
	const pub = createPublisher({ config, keyWalk: { named: async () => "tok-123" }, fetch, now: () => NOW, pid: 55 });
	const id = await pub.start({ lane: "credit", key: "TEST_CREDIT_KEY_A", deadlineMs: 60_000 });
	await pub.end(id);
	assert.equal(posts[0].url, "http://svc.test:8080/credit-running");
	assert.equal(posts[0].init.headers.authorization, "Bearer tok-123");
	assert.deepEqual(posts[0].body, { op: "start", job: { id, key: "TEST_CREDIT_KEY_A", lane: "credit", started_at: iso(NOW), deadline_at: iso(NOW + 60_000 + 120_000), pid: 55 } });
	assert.deepEqual(posts[1].body, { op: "end", id });
	assert.equal(fs.existsSync(runningFile(config.stateDir)), false);
	const down = createPublisher({ config, keyWalk: { named: async () => "tok" }, fetch: async () => { throw new TypeError("fetch failed"); }, now: () => NOW });
	assert.match(await down.start({ lane: "credit", deadlineMs: 1000 }), /^[0-9a-f]{12}$/);
	await down.end("ffffffffffff");
	const noToken = createPublisher({ config, keyWalk: { named: async () => null }, fetch: async () => assert.fail("no post without a token"), now: () => NOW });
	await noToken.start({ lane: "credit", deadlineMs: 1000 });
});

test("on the production role the publisher writes the file itself with this process's pid", async () => {
	const config = testConfig({ role: "production" });
	const pub = createPublisher({ config, fetch: async () => assert.fail("no post on production"), now: () => NOW, lockOpts });
	const id = await pub.start({ lane: "batch", key: null, deadlineMs: 30 * 60_000 });
	const jobs = read(runningFile(config.stateDir)).jobs;
	assert.deepEqual(jobs, [{ id, key: null, lane: "batch", started_at: iso(NOW), deadline_at: iso(NOW + 32 * 60_000), host: "production", pid: process.pid }]);
	await pub.end(id);
	assert.deepEqual(read(runningFile(config.stateDir)).jobs, []);
});
