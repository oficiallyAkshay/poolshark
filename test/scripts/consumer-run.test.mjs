import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { consumerRun, PACKAGE_DIR, parseArgs } from "../../scripts/consumer-run.mjs";
import { tmpDir } from "../support/tmp.mjs";

const tmp = () => tmpDir("consumer-run-test");

function fixtureConsumer(testSource) {
	const dir = tmp();
	fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "fixture-consumer", version: "1.0.0", private: true, type: "module" }));
	fs.writeFileSync(path.join(dir, "suite.test.mjs"), testSource);
	return dir;
}

test("parseArgs takes the consumer, the test command and --keep, and refuses the rest", () => {
	assert.deepEqual(parseArgs(["--consumer", "/c", "--test", "node x.mjs", "--keep"], {}), { consumer: "/c", testCommand: "node x.mjs", keep: true });
	assert.equal(parseArgs([], { POOLSHARK_CONSUMER: "/env" }).consumer, "/env");
	assert.match(parseArgs([], {}).error, /--consumer/);
	assert.match(parseArgs(["--consumer"], {}).error, /needs a value/);
	assert.match(parseArgs(["--what"], {}).error, /unknown argument/);
});

test("a consumer folder with no package.json exits 2 before anything runs", () => {
	const calls = [];
	const r = consumerRun({ consumer: tmp(), run: (...a) => (calls.push(a), { status: 0, stdout: "" }) });
	assert.equal(r.code, 2);
	assert.equal(calls.length, 0);
});

test("a failed pack or a failed install ends with exit 1 and no suite run", () => {
	const consumer = fixtureConsumer("");
	const seen = [];
	const packFails = consumerRun({ consumer, tmp: tmp(), run: (cmd, args) => (seen.push(args[0]), { status: 1, stdout: "", stderr: "no" }) });
	assert.equal(packFails.code, 1);
	assert.deepEqual(seen, ["pack"]);
	const badJson = consumerRun({ consumer, tmp: tmp(), run: () => ({ status: 0, stdout: "not json", stderr: "" }) });
	assert.equal(badJson.code, 1);
	const order = [];
	const installFails = consumerRun({
		consumer,
		tmp: tmp(),
		run: (cmd, args) => (order.push(args[0]), args[0] === "pack" ? { status: 0, stdout: JSON.stringify([{ filename: "p.tgz" }]), stderr: "" } : { status: 1, stdout: "", stderr: "offline miss" }),
	});
	assert.equal(installFails.code, 1);
	assert.deepEqual(order, ["pack", "install"]);
	assert.ok(installFails.log.some((l) => /offline miss/.test(l)));
});

test("the suite's own exit code comes back, and the work folder is removed unless kept", () => {
	const consumer = fixtureConsumer("");
	const run = (cmd, args) => (args[0] === "pack" ? { status: 0, stdout: JSON.stringify([{ filename: "p.tgz" }]), stderr: "" } : cmd === "npm" ? { status: 0, stdout: "", stderr: "" } : { status: 7, stdout: "out", stderr: "err" });
	const r = consumerRun({ consumer, tmp: tmp(), run });
	assert.equal(r.code, 7);
	assert.equal(r.work, null);
	const kept = consumerRun({ consumer, tmp: tmp(), run, keep: true });
	assert.ok(fs.existsSync(kept.work));
});

test("the tarball installs offline into a copy of a consumer, whose suite imports poolshark and runs its command", () => {
	const consumer = fixtureConsumer(
		[
			'import test from "node:test";',
			'import assert from "node:assert/strict";',
			'import fs from "node:fs";',
			'import path from "node:path";',
			'import { createRequire } from "node:module";',
			'import { spawnSync } from "node:child_process";',
			'test("poolshark is installed and its command runs", () => {',
			'  const pkg = createRequire(import.meta.url)("poolshark/package.json");',
			'  assert.equal(pkg.name, "poolshark");',
			'  const bin = path.resolve("node_modules/.bin/poolshark");',
			"  assert.ok(fs.existsSync(bin));",
			'  const r = spawnSync(bin, ["help"], { encoding: "utf8", env: { ...process.env, POOLSHARK_STATE_DIR: path.resolve("state") } });',
			"  assert.equal(r.status, 0, r.stderr);",
			"  assert.match(r.stdout, /poolshark tick/);",
			"});",
			"",
		].join("\n"),
	);
	const r = consumerRun({ consumer, tmp: tmp() });
	assert.equal(r.code, 0, r.log.join("\n"));
	assert.ok(r.tarball.endsWith(".tgz"));
	// The consumer's own folder was not changed.
	assert.deepEqual(fs.readdirSync(consumer).sort(), ["package.json", "suite.test.mjs"]);
});

test("a failing consumer suite fails the run", () => {
	const consumer = fixtureConsumer('import test from "node:test";\ntest("breaks", () => { throw new Error("on purpose"); });\n');
	assert.equal(consumerRun({ consumer, tmp: tmp() }).code, 1);
});

test("run as a command it prints the usage error and exits 2", () => {
	const r = spawnSync(process.execPath, [path.join(PACKAGE_DIR, "scripts", "consumer-run.mjs")], { encoding: "utf8", env: { ...process.env, POOLSHARK_CONSUMER: "" } });
	assert.equal(r.status, 2);
	assert.match(r.stderr, /--consumer/);
});
