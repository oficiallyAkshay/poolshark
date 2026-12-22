import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { createService, machineHealth, overLimit } from "../../src/service/index.mjs";
import { testConfig, tmpDir } from "../engine/fixtures/helpers.mjs";

const TOKEN = "made-up-service-token";
const ID = "00000000000b";
const auth = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
const okRun = () => Promise.resolve({ code: 0, stdout: JSON.stringify({ result: "fine" }), stderr: "", aborted: false, timedOut: false });

async function start({ service = {}, machine, health, exec = okRun } = {}) {
	const config = testConfig({ service: { port: 1, tokenField: "TEST_SERVED_TOKEN", maxConcurrent: 2, repos: { app: "/clones/app" }, ...service } }, tmpDir("mach"));
	const s = createService({ config, token: TOKEN, command: ["node", "cli.mjs"], env: {}, exec, machine, health });
	await new Promise((resolve) => s.server.listen(0, "127.0.0.1", resolve));
	const url = `http://127.0.0.1:${s.server.address().port}`;
	const call = async (method, p, body, headers = auth) => {
		const res = await fetch(`${url}${p}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
		return { status: res.status, json: await res.json().catch(() => null) };
	};
	return { call, stop: () => new Promise((resolve) => s.server.close(resolve)) };
}

test("a machine over its load or memory limit refuses a new job with the reason and does not mark the id seen", async () => {
	let m = { load: 3.2, freeMemMb: 4000 };
	const svc = await start({ service: { maxLoad: 2, minFreeMemMb: 500 }, machine: () => m });
	const job = { jobId: ID, kind: "judgment", prompt: "go" };
	const busy = await svc.call("POST", "/run", job);
	assert.deepEqual([busy.status, busy.json.code], [429, "machine-busy"]);
	assert.match(busy.json.error, /load limit/);
	m = { load: 0.1, freeMemMb: 100 };
	assert.match((await svc.call("POST", "/run", job)).json.error, /free memory limit/);
	m = { load: 0.1, freeMemMb: 4000 };
	assert.equal((await svc.call("POST", "/run", job)).status, 202, "the same id is taken once the machine has room");
	await svc.stop();
});

test("overLimit has no limit when none is set", () => {
	assert.equal(overLimit({ maxLoad: null, minFreeMemMb: null }, { load: 99, freeMemMb: 0 }), null);
});

test("a wrong token is refused with 401, and health is not served healthy when a program or the disk fails", async () => {
	const svc = await start({ health: async () => ["claude does not start"] });
	assert.equal((await svc.call("POST", "/run", { jobId: ID }, { authorization: "Bearer wrong" })).status, 401);
	const h = await svc.call("GET", "/health", undefined, {});
	assert.deepEqual([h.status, h.json.ok, h.json.failed], [503, false, ["claude does not start"]]);
	await svc.stop();
});

test("machineHealth names git, claude and the state folder when each fails, and never starts claude", async () => {
	const dir = tmpDir("health");
	const config = testConfig({ service: { port: 1, tokenField: "TEST_SERVED_TOKEN" }, claudePath: process.execPath }, dir);
	const started = [];
	const exec = async (program) => (started.push(program), { code: 0 });
	assert.deepEqual(await machineHealth({ config, exec }), []);
	assert.deepEqual(started, ["git"], "the health check starts git only: a start of claude would count as a job's start");
	assert.deepEqual(await machineHealth({ config, exec: async () => Promise.reject(new Error("no")) }), ["git does not start"]);
	const missing = testConfig({ service: { port: 1, tokenField: "TEST_SERVED_TOKEN" }, claudePath: path.join(dir, "no-claude") }, dir);
	assert.deepEqual(await machineHealth({ config: missing, exec }), ["claude cannot be run"]);
	assert.deepEqual(await machineHealth({ config: { ...config, claudePath: null }, env: { PATH: dir }, exec }), ["claude cannot be run"], "no claude on the PATH");
	const blocked = await machineHealth({ config, stateDir: path.join(process.execPath, "x"), exec: async () => ({ code: 0 }) });
	assert.deepEqual(blocked, ["the state folder cannot be written"]);
});

test("a job's steps come with ?steps=1 as they happen", async () => {
	const svc = await start();
	await svc.call("POST", "/run", { jobId: ID, kind: "judgment", prompt: "go" });
	let r;
	for (let i = 0; i < 200; i++) {
		r = await svc.call("GET", `/jobs/${ID}?steps=1`);
		if (r.status !== 202) break;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	assert.deepEqual(r.json.steps.map((s) => s.step), ["queued", "running", "done"]);
	assert.equal((await svc.call("GET", `/jobs/${ID}`)).json.steps, undefined, "no steps unless asked");
	await svc.stop();
});
