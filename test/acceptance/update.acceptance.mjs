/**
 * test/acceptance/update.acceptance.mjs: the real command updates itself (C-UPD-1, C-UPD-4, C-UPD-5, C-UPD-7).
 * Copies of this checkout stand for the published versions 7.0.0 (installed), 7.0.1 (the newest good one) and 7.0.2
 * (planted broken); test/acceptance/stub/npm.mjs stands for npm. The job service of 7.0.0 runs while the update
 * happens: it drains and ends normally on 7.0.0, and the next start runs 7.0.1.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const stub = path.join(repo, "test", "acceptance", "stub", "npm.mjs");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ps-update-acc-"));

/** A copy of this checkout as version `v`; `broken` makes every command of it fail. */
function copy(dir, v, broken = false) {
	fs.cpSync(path.join(repo, "src"), path.join(dir, "src"), { recursive: true });
	const pkg = JSON.parse(fs.readFileSync(path.join(repo, "package.json"), "utf8"));
	fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ ...pkg, version: v }));
	if (broken) fs.writeFileSync(path.join(dir, "src", "cli.mjs"), "#!/usr/bin/env node\nprocess.exit(1);\n");
	return path.join(dir, "src", "cli.mjs");
}

const registry = path.join(tmp, "registry");
const home = path.join(tmp, "home");
fs.mkdirSync(home, { recursive: true });
const installed = copy(path.join(tmp, "installed"), "7.0.0");
copy(path.join(registry, "7.0.0"), "7.0.0");
copy(path.join(registry, "7.0.1"), "7.0.1");
const env = { ...process.env, POOLSHARK_STATE_DIR: home, POOLSHARK_NPM: stub, STUB_REGISTRY: registry, TEST_SERVICE_TOKEN: "made-up-service-token" };
delete env.POOLSHARK_NO_FORWARD;
const cli = (...args) => execFileSync(process.execPath, [installed, ...args], { env, encoding: "utf8", timeout: 60_000 });
const cliCode = (...args) => {
	try {
		return { code: 0, out: cli(...args) };
	} catch (e) {
		return { code: e.status, out: e.stdout };
	}
};

// A job the service runs: a stand-in for claude that answers after a while, so the job is still running at the update.
const bin = path.join(tmp, "bin");
fs.mkdirSync(bin);
fs.writeFileSync(path.join(bin, "claude"), "#!/bin/sh\nsleep 3\necho done\n", { mode: 0o755 });

const request = (port, method, p, body) =>
	new Promise((resolve, reject) => {
		const req = http.request({ host: "127.0.0.1", port, method, path: p, headers: { authorization: "Bearer made-up-service-token", "content-type": "application/json" } }, (res) => {
			let text = "";
			res.on("data", (c) => (text += c));
			res.on("end", () => resolve({ status: res.statusCode, text }));
		});
		req.on("error", reject);
		req.end(body ? JSON.stringify(body) : undefined);
	});

test("C-UPD-7 an installed version moves to the newer one while the job service of the old version runs, and that service ends normally on the old version", { timeout: 60_000 }, async (t) => {
	assert.equal(cli("--version").trim(), "7.0.0");
	fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ service: { port: 0, host: "127.0.0.1", tokenField: "TEST_SERVICE_TOKEN" } }));
	const serve = spawn(process.execPath, [installed, "serve"], { env: { ...env, PATH: `${bin}:${env.PATH}` }, stdio: ["ignore", "ignore", "pipe"] });
	t.after(() => serve.kill("SIGKILL"));
	let err = "";
	serve.stderr.on("data", (c) => (err += c));
	const port = await new Promise((resolve, reject) => setTimeout(() => reject(new Error(`the service did not start:\n${err}`)), 20_000).unref() && serve.stderr.on("data", () => /listening on [^:]+:(\d+)/.test(err) && resolve(Number(/listening on [^:]+:(\d+)/.exec(err)[1]))));
	assert.ok(fs.existsSync(path.join(home, "service", "serve.pid")));
	const health = await request(port, "GET", "/health");
	assert.ok([200, 503].includes(health.status));

	const update = JSON.parse(cli("update", "--json"));
	assert.equal(update.action, "installed");
	assert.equal(update.version, "7.0.1");
	assert.equal(update.restarted, true, "the job service heard the stop signal");
	const code = await new Promise((resolve) => serve.on("exit", resolve));
	assert.equal(code, 0, `the old service drained and ended normally:\n${err}`);
	assert.match(err, /draining/);
	assert.equal(fs.existsSync(path.join(home, "service", "serve.pid")), false);
	// The next start of the installed command runs the new version.
	assert.equal(cli("--version").trim(), "7.0.1");
});

test("C-UPD-4 a planted broken version fails its check and leaves the version in service", () => {
	copy(path.join(registry, "7.0.2"), "7.0.2", true);
	const r = cliCode("update", "--json");
	assert.equal(r.code, 1);
	assert.equal(JSON.parse(r.out).action, "kept");
	assert.match(JSON.parse(r.out).reason, /self-test failed/);
	assert.equal(cli("--version").trim(), "7.0.1");
	assert.equal(JSON.parse(cli("update", "--check", "--json")).action, "none", "the broken version is not tried again");
});

test("C-UPD-5 update --back goes back to the version before", () => {
	const r = JSON.parse(cli("update", "--back", "--json"));
	assert.equal(r.action, "back");
	assert.equal(cli("--version").trim(), "7.0.0");
	assert.equal(JSON.parse(cli("update", "--check", "--json")).action, "none", "the version left is not tried again");
});
