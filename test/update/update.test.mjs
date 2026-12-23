/**
 * test/update/update.test.mjs: the update rules (C-UPD-1 to C-UPD-6) against a made-up npm: no network, no real install.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cliOf, forwardTarget, frozenReason, plan, readState, runUpdate, updatesFault } from "../../src/update/index.mjs";
import { loadSetup } from "../../src/cli.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ps-update-"));

/** A made-up npm and node: `versions` npm lists, and per version what each check answers. Records each call. */
function fakeExec({ versions, bad = {} }) {
	const calls = [];
	const exec = async (file, args, opts) => {
		calls.push([path.basename(file), ...args]);
		if (file === "npm" && args[0] === "view" && args[1] === "poolshark") return { code: 0, stdout: JSON.stringify(versions) };
		if (file === "npm" && args[0] === "view") {
			const v = args[1].split("@")[1];
			const b = bad[v] ?? {};
			return { code: 0, stdout: JSON.stringify({ integrity: `sha512-${v}`, ...(b.noProvenance ? {} : { attestations: { provenance: { predicateType: "https://slsa.dev/provenance/v1" } } }) }) };
		}
		if (file === "npm" && args[0] === "install") {
			const dir = args[2];
			const v = args.at(-1).split("@")[1];
			const pkg = path.join(dir, "node_modules", "poolshark");
			fs.mkdirSync(path.join(pkg, "src"), { recursive: true });
			fs.writeFileSync(path.join(pkg, "src", "cli.mjs"), "");
			fs.writeFileSync(path.join(dir, "node_modules", ".package-lock.json"), JSON.stringify({ packages: { "node_modules/poolshark": { integrity: bad[v]?.otherIntegrity ? "sha512-other" : `sha512-${v}` } } }));
			return { code: 0, stdout: "" };
		}
		// npm audit signatures audits the dependencies of the folder's package.json: none there, and npm exits 1 (npm 11).
		if (file === "npm" && args[0] === "audit") return fs.existsSync(path.join(opts.cwd, "package.json")) ? { code: 0, stdout: "" } : { code: 1, stdout: "", stderr: "npm error found no installed dependencies to audit" };
		if (file === process.execPath) {
			const v = args[0].split(path.sep).at(-5);
			if (args[1] === "self-test") return { code: bad[v]?.selfTest ?? 0, stdout: "{}" };
			if (args[1] === "status") return { code: bad[v]?.start ?? 0, stdout: "{}" };
		}
		throw new Error(`unexpected call ${file} ${args.join(" ")} ${opts?.cwd ?? ""}`);
	};
	return { exec, calls };
}

const setup = (versions, bad) => {
	const home = tmp();
	const root = tmp();
	const kills = [];
	const f = fakeExec({ versions, bad });
	const go = (o = {}) => runUpdate({ home, root, own: "1.2.0", env: {}, exec: f.exec, kill: (pid, sig) => kills.push([pid, sig]), ...o });
	return { home, root, kills, calls: f.calls, go };
};

test("C-UPD-1 update installs the newest fix or feature of the same major version", async () => {
	const s = setup(["1.1.0", "1.2.0", "1.2.1", "1.3.0", "1.4.0-rc.1"]);
	const r = await s.go();
	assert.equal(r.action, "installed");
	assert.equal(r.version, "1.3.0");
	assert.equal(readState(s.home).current, "1.3.0");
	assert.equal(readState(s.home).previous, "1.2.0");
	assert.equal(forwardTarget(s.home, s.root, "1.2.0"), cliOf(s.home, "1.3.0"));
	assert.equal(forwardTarget(s.home, s.root, "1.3.0"), null, "the version in service runs itself");
});

test("C-UPD-1 update --check only says what it would do", async () => {
	const s = setup(["1.2.0", "1.2.1"]);
	const r = await s.go({ mode: "check" });
	assert.match(r.reason, /would install 1\.2\.0 -> 1\.2\.1/);
	assert.equal(readState(s.home).current, null);
	assert.ok(!s.calls.some((c) => c[1] === "install"));
});

test("C-UPD-2 the opt-out installs nothing", async () => {
	const s = setup(["1.2.0", "1.2.1"]);
	const r = await s.go({ setting: "off" });
	assert.equal(r.action, "none");
	assert.equal(readState(s.home).current, null);
	assert.ok(!s.calls.some((c) => c[1] === "install"));
});

test("C-UPD-2 a pinned version is never moved", async () => {
	const s = setup(["1.2.0", "1.2.1"]);
	const r = await s.go({ setting: "1.2.0" });
	assert.equal(r.action, "none");
	assert.match(r.reason, /pin version 1\.2\.0/);
	assert.ok(!s.calls.some((c) => c[1] === "install"));
	assert.equal(updatesFault("1.2.0"), null);
	assert.equal(updatesFault("auto"), null);
	assert.match(updatesFault("sometimes"), /not one of auto, off/);
});

test("C-UPD-2 the settings file takes updates and refuses an unknown value", () => {
	const home = tmp();
	const write = (v) => fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ updates: v }));
	write("off");
	assert.equal(loadSetup({ POOLSHARK_STATE_DIR: home }).updates, "off");
	write("weekly");
	assert.throws(() => loadSetup({ POOLSHARK_STATE_DIR: home }), /config updates: "weekly" is not one of/);
	fs.rmSync(path.join(home, "config.json"));
	assert.equal(loadSetup({ POOLSHARK_STATE_DIR: home }).updates, "auto");
});

test("C-UPD-3 a major version is never installed by itself: status shows a notice", async () => {
	const s = setup(["1.2.0", "2.0.0"]);
	const r = await s.go();
	assert.equal(r.action, "notice");
	assert.equal(readState(s.home).current, null);
	assert.equal(readState(s.home).waiting, "2.0.0");
	assert.ok(!s.calls.some((c) => c[1] === "install"));
	assert.deepEqual(plan({ versions: ["1.2.0", "1.2.3", "2.0.0"], running: "1.2.0" }).version, "1.2.3");
});

test("C-UPD-4 a version that fails a check before the switch leaves the old one in service", async () => {
	for (const [bad, why] of [
		[{ noProvenance: true }, /no provenance/],
		[{ otherIntegrity: true }, /integrity value/],
		[{ selfTest: 1 }, /self-test failed/],
	]) {
		const s = setup(["1.2.0", "1.2.1"], { "1.2.1": bad });
		const r = await s.go();
		assert.equal(r.action, "kept");
		assert.match(r.reason, why);
		assert.equal(readState(s.home).current, null, "the old version stays");
		assert.deepEqual(readState(s.home).failed, ["1.2.1"]);
		assert.equal(fs.existsSync(path.join(s.home, "versions", "1.2.1")), false);
		assert.equal((await s.go()).action, "none", "a failed version is not tried again");
	}
});

test("C-UPD-4 a self-test that finds only an environment fault (exit 3) passes", async () => {
	const s = setup(["1.2.0", "1.2.1"], { "1.2.1": { selfTest: 3 } });
	assert.equal((await s.go()).action, "installed");
});

test("C-UPD-5 a version that does not start goes back to the old one and is not tried again", async () => {
	const s = setup(["1.2.0", "1.2.1"], { "1.2.1": { start: 1 } });
	const r = await s.go();
	assert.equal(r.action, "back");
	assert.equal(readState(s.home).current, null);
	assert.deepEqual(readState(s.home).failed, ["1.2.1"]);
	assert.equal(s.kills.length, 0, "the job service is not touched");
	assert.equal((await s.go()).action, "none");
});

test("C-UPD-5 update --back puts the version before back in service, and the job service drains", async () => {
	const s = setup(["1.2.0", "1.2.1", "1.2.2"]);
	fs.mkdirSync(path.join(s.home, "service"), { recursive: true });
	fs.writeFileSync(path.join(s.home, "service", "serve.pid"), "4242\n");
	await s.go();
	assert.deepEqual(s.kills, [[4242, "SIGTERM"]]);
	const r = await s.go({ own: "1.2.0", mode: "back" });
	assert.equal(r.action, "back");
	assert.equal(readState(s.home).current, null, "the installed command runs itself again");
	assert.deepEqual(readState(s.home).failed, ["1.2.2"]);
	assert.equal(s.kills.length, 2);
	assert.equal((await s.go({ mode: "back" })).ok, false, "nothing left to go back to");
});

test("C-UPD-6 a copy run from a git checkout is never changed", async () => {
	const s = setup(["1.2.0", "1.2.1"]);
	fs.mkdirSync(path.join(s.root, ".git"));
	const r = await s.go();
	assert.match(r.reason, /git checkout/);
	assert.equal(s.calls.length, 0);
	assert.equal(frozenReason(s.root), "it runs from a git checkout");
});

test("C-UPD-6 a copy run from a read-only folder is never changed", { skip: process.getuid?.() === 0 && "root writes every folder" }, async () => {
	const s = setup(["1.2.0", "1.2.1"]);
	fs.chmodSync(s.root, 0o555);
	try {
		const r = await s.go();
		assert.match(r.reason, /read-only folder/);
		assert.equal(s.calls.length, 0);
	} finally {
		fs.chmodSync(s.root, 0o755);
	}
});

test("plan: after a go-back, update says the newer version is not tried again, not that the old one is the newest", () => {
	const r = plan({ versions: ["0.5.2", "0.5.3"], running: "0.5.2", failed: ["0.5.3"] });
	assert.equal(r.action, "none");
	assert.match(r.reason, /0\.5\.3 is not tried again/);
	assert.doesNotMatch(r.reason, /newest allowed/);
});
