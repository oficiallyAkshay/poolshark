/**
 * test/acceptance/update.acceptance.mjs: the real command updates itself (C-UPD-1, C-UPD-4, C-UPD-5, C-UPD-7).
 * Copies of this checkout stand for the published versions 7.0.0 (installed), 7.0.1 (the newest good one) and 7.0.2
 * (planted broken); test/acceptance/stub/npm.mjs stands for npm.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { tmpDir } from "../support/tmp.mjs";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const stub = path.join(repo, "test", "acceptance", "stub", "npm.mjs");
const tmp = tmpDir("ps-update-acc");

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
const env = { ...process.env, POOLSHARK_STATE_DIR: home, POOLSHARK_NPM: stub, STUB_REGISTRY: registry };
delete env.POOLSHARK_NO_FORWARD;
const cli = (...args) => execFileSync(process.execPath, [installed, ...args], { env, encoding: "utf8", timeout: 60_000 });
const cliCode = (...args) => {
	try {
		return { code: 0, out: cli(...args) };
	} catch (e) {
		return { code: e.status, out: e.stdout };
	}
};

test("C-UPD-7 an installed version moves to the newer one, and the next start runs it", { timeout: 60_000 }, () => {
	assert.equal(cli("--version").trim(), "7.0.0");
	const update = JSON.parse(cli("update", "--json"));
	assert.equal(update.action, "installed");
	assert.equal(update.version, "7.0.1");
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
