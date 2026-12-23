/**
 * src/update/index.mjs: Pool Shark installs its own new versions (docs/contract.md section 12).
 *
 * Each version npm gives is installed beside the others, in <home>/versions/<version>/, where <home> is
 * $POOLSHARK_STATE_DIR, else ~/.poolshark. <home>/versions/current.json names the version in service, the one before it,
 * the versions that failed (never tried again) and the newer major version that waits for a person. The installed
 * command forwards to the version in service when that one is newer than itself (forwardTarget).
 *
 * The setting `updates`: "auto" (default) takes fixes and features, "off" takes nothing, a version ("1.4.2") is a pin
 * that is never moved. A major version is never installed by itself. A copy run from a git checkout or a read-only folder
 * is never changed.
 *
 * Before the switch: npm's integrity value must match the installed copy, the version must carry provenance and pass
 * `npm audit signatures`, and its `self-test` must find no code fault. After the switch the new version must start
 * (`status --pool-only --json`); else the old one is put back and the new one is marked failed. Running processes keep
 * their files: the old folder stays until the next switch. The job service drains and its supervisor starts it again.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { writeState } from "../engine/state-file.mjs";

export const UPDATE_MODES = ["auto", "off"];
const PACKAGE = "poolshark";
const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;

/** -1, 0 or 1. Versions with a tag after the number (1.0.0-rc.1) are never taken, so they are not compared. */
export function compareVersions(a, b) {
	const x = SEMVER.exec(a).slice(1).map(Number);
	const y = SEMVER.exec(b).slice(1).map(Number);
	for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
	return 0;
}
const major = (v) => Number(SEMVER.exec(v)[1]);

/** The fault in an `updates` setting, in words, or null. */
export function updatesFault(value) {
	if (value === undefined || UPDATE_MODES.includes(value) || (typeof value === "string" && SEMVER.test(value))) return null;
	return `${JSON.stringify(value)} is not one of ${UPDATE_MODES.join(", ")} or a version such as 1.4.2`;
}

export const versionsHome = (env, home = os.homedir()) => env.POOLSHARK_STATE_DIR || path.join(home, ".poolshark");
const versionsDir = (home) => path.join(home, "versions");
const stateFile = (home) => path.join(versionsDir(home), "current.json");
export const cliOf = (home, version) => path.join(versionsDir(home), version, "node_modules", PACKAGE, "src", "cli.mjs");

export function readState(home) {
	try {
		const s = JSON.parse(fs.readFileSync(stateFile(home), "utf8"));
		return { current: s.current ?? null, previous: s.previous ?? null, failed: Array.isArray(s.failed) ? s.failed : [], waiting: s.waiting ?? null };
	} catch {
		return { current: null, previous: null, failed: [], waiting: null };
	}
}
const saveState = (home, s) => writeState(stateFile(home), `${JSON.stringify(s)}\n`);

/** Why the copy in `root` is never changed, or null: a git checkout, or a folder this user cannot write. */
export function frozenReason(root) {
	if (fs.existsSync(path.join(root, ".git"))) return "it runs from a git checkout";
	try {
		fs.accessSync(root, fs.constants.W_OK);
	} catch {
		return "it runs from a read-only folder";
	}
	return null;
}

/** The cli file of the version in service when it is newer than the running copy (`own`), else null. */
export function forwardTarget(home, root, own) {
	const { current } = readState(home);
	if (!current || !SEMVER.test(current) || !SEMVER.test(own) || compareVersions(current, own) <= 0 || frozenReason(root)) return null;
	const cli = cliOf(home, current);
	return fs.existsSync(cli) ? cli : null;
}

/**
 * What to do: { action: "none" | "install" | "notice", version?, reason }. `versions` is npm's list; `running` the version
 * in service; `setting` the `updates` value; `failed` the versions that failed their check or start.
 */
export function plan({ versions, running, setting = "auto", failed = [] }) {
	if (setting === "off") return { action: "none", reason: "updates are off" };
	if (SEMVER.test(setting)) return { action: "none", reason: `the settings pin version ${setting}` };
	const newer = versions.filter((v) => SEMVER.test(v) && compareVersions(v, running) > 0 && !failed.includes(v)).sort(compareVersions);
	const same = newer.filter((v) => major(v) === major(running));
	const next = same.at(-1);
	const waiting = newer.filter((v) => major(v) > major(running)).at(-1) ?? null;
	if (next) return { action: "install", version: next, waiting, reason: `${running} -> ${next}` };
	if (waiting) return { action: "notice", version: waiting, waiting, reason: `version ${waiting} is a major version: it waits for a person (npm install -g ${PACKAGE}@${waiting})` };
	const skipped = versions.filter((v) => SEMVER.test(v) && compareVersions(v, running) > 0 && failed.includes(v) && major(v) === major(running)).sort(compareVersions).at(-1);
	if (skipped) return { action: "none", reason: `${running} stays: ${skipped} is not tried again (it was rolled back or did not start); a newer version is installed when one comes out` };
	return { action: "none", reason: `${running} is the newest allowed version` };
}

const defaultExec = (file, args, opts = {}) =>
	new Promise((resolve) => {
		execFile(file, args, { timeout: 300_000, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, ...opts }, (err, stdout, stderr) => resolve({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout, stderr }));
	});

/** The pid in the job service's pid file, or null. */
const servicePid = (stateDir) => {
	const n = Number.parseInt(fs.readFileSync(path.join(stateDir, "service", "serve.pid"), { encoding: "utf8", flag: "r" }), 10);
	return Number.isInteger(n) && n > 0 ? n : null;
};

/** Tell the job service to drain; its supervisor starts it again on the version in service. Returns true when a service heard it. */
export function restartService(stateDir, kill = process.kill) {
	try {
		const pid = servicePid(stateDir);
		if (!pid) return false;
		kill(pid, "SIGTERM");
		return true;
	} catch {
		return false;
	}
}

/**
 * `update`, `update --check`, `update --back` and the tick's check. Resolves with { ok, action, version?, reason, ... }.
 * o: { home, root (the running copy's folder), own (its version), setting, mode: "install" | "check" | "back", stateDir
 * (the job service's), env, exec, kill }.
 */
export async function runUpdate({ home, root, own, setting = "auto", mode = "install", stateDir = home, env = process.env, exec = defaultExec, kill = process.kill }) {
	const frozen = frozenReason(root);
	if (frozen) return { ok: true, action: "none", reason: `this copy is never changed: ${frozen}` };
	const state = readState(home);
	const running = state.current && SEMVER.test(state.current) && compareVersions(state.current, own) > 0 ? state.current : own;
	const npm = env.POOLSHARK_NPM || "npm";
	const childEnv = { ...env, POOLSHARK_NO_FORWARD: "1" };

	if (mode === "back") {
		if (!state.previous || state.current !== running) return { ok: false, action: "none", reason: "there is no version to go back to" };
		// The version before may be the installed command itself (no folder of its own): then no forward is left.
		saveState(home, { ...state, current: fs.existsSync(cliOf(home, state.previous)) ? state.previous : null, previous: null, failed: [...new Set([...state.failed, running])] });
		const restarted = restartService(stateDir, kill);
		return { ok: true, action: "back", version: state.previous, from: running, restarted, reason: `${running} -> ${state.previous}; ${running} is not tried again` };
	}

	const view = await exec(npm, ["view", PACKAGE, "versions", "--json"], { env: childEnv });
	if (view.code !== 0) return { ok: false, action: "none", reason: `npm view failed: ${(view.stderr || "").trim().split("\n")[0].slice(0, 200)}` };
	let versions;
	try {
		versions = [JSON.parse(view.stdout)].flat();
	} catch {
		return { ok: false, action: "none", reason: "npm view did not print a version list" };
	}
	const p = plan({ versions, running, setting, failed: state.failed });
	if (p.waiting !== state.waiting && mode !== "check") saveState(home, { ...state, waiting: p.waiting ?? null });
	if (p.action !== "install" || mode === "check") return { ok: true, ...p, ...(mode === "check" && p.action === "install" ? { reason: `would install ${p.reason}` } : {}) };

	const v = p.version;
	const fail = (why) => {
		saveState(home, { ...readState(home), failed: [...new Set([...state.failed, v])] });
		fs.rmSync(path.join(versionsDir(home), v), { recursive: true, force: true });
		return { ok: false, action: "kept", version: v, reason: `${v} not installed, ${running} stays: ${why}` };
	};
	const dist = await exec(npm, ["view", `${PACKAGE}@${v}`, "dist", "--json"], { env: childEnv });
	let meta;
	try {
		meta = JSON.parse(dist.stdout);
	} catch {
		return { ok: false, action: "none", reason: `npm view ${PACKAGE}@${v} dist did not print JSON` };
	}
	if (typeof meta?.integrity !== "string") return fail("npm gives no integrity value");
	if (!meta?.attestations?.provenance) return fail("the version has no provenance");
	const dir = path.join(versionsDir(home), v);
	fs.rmSync(dir, { recursive: true, force: true });
	// npm audit signatures checks only what the folder's package.json names, so the install saves the package there.
	writeState(path.join(dir, "package.json"), '{ "private": true }\n');
	const install = await exec(npm, ["install", "--prefix", dir, "--ignore-scripts", "--no-audit", "--no-fund", `${PACKAGE}@${v}`], { env: childEnv });
	if (install.code !== 0) return fail(`npm install failed: ${(install.stderr || "").trim().split("\n").at(-1)?.slice(0, 200)}`);
	let lock;
	try {
		lock = JSON.parse(fs.readFileSync(path.join(dir, "node_modules", ".package-lock.json"), "utf8")).packages?.[`node_modules/${PACKAGE}`];
	} catch {}
	if (lock?.integrity !== meta.integrity) return fail("the installed copy does not match npm's integrity value");
	const sigs = await exec(npm, ["audit", "signatures"], { env: childEnv, cwd: dir });
	if (sigs.code !== 0) return fail("npm audit signatures did not verify the signature and provenance");
	// Exit 3 is an environment fault only (no claude program on this machine): the code itself passed.
	const test = await exec(process.execPath, [cliOf(home, v), "self-test", "--json"], { env: childEnv });
	if (test.code !== 0 && test.code !== 3) return fail(`its self-test failed (exit ${test.code})`);

	// The switch. The folder of the version before `running` goes; `running` stays for its jobs and for --back.
	const old = state.current && state.current !== running ? state.current : state.previous;
	saveState(home, { current: v, previous: running, failed: state.failed, waiting: p.waiting ?? null });
	const start = await exec(process.execPath, [cliOf(home, v), "status", "--pool-only", "--json"], { env: childEnv });
	if (start.code !== 0) {
		saveState(home, { ...state, failed: [...new Set([...state.failed, v])], waiting: p.waiting ?? null });
		fs.rmSync(path.join(versionsDir(home), v), { recursive: true, force: true });
		return { ok: false, action: "back", version: running, from: v, reason: `${v} did not start (exit ${start.code}): ${running} is back in service and ${v} is not tried again` };
	}
	if (old && old !== running && old !== v) fs.rmSync(path.join(versionsDir(home), old), { recursive: true, force: true });
	const restarted = restartService(stateDir, kill);
	return { ok: true, action: "installed", version: v, from: running, restarted, reason: `${running} -> ${v}` };
}

/** The status line about a major version that waits, or null. */
export function noticeText(home) {
	const { waiting } = readState(home);
	return waiting ? `version ${waiting} of ${PACKAGE} is a major version: it is not installed by itself (npm install -g ${PACKAGE}@${waiting})` : null;
}
