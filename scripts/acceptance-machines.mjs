#!/usr/bin/env node
/**
 * scripts/acceptance-machines.mjs: the acceptance run of docs/several-machines.md on two clean containers.
 * The first machine (the client) and the second (the server) are `node:22` containers on one network. Every `step=` block of
 * the guide runs in the container it names, in the order of scripts/machines/guide.mjs, with a made-up account (made-up
 * tokens), a stand-in `claude` and a stand-in npm. A job runs on the server; then the server is stopped during a job and
 * the job must end once. Needs docker. It changes nothing outside its own containers and a temporary folder.
 */
import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { GUIDE, ORDER, parseGuide, parseUnit, substitute } from "./machines/guide.mjs";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const IMAGE = process.env.MACHINES_IMAGE || "node:22-bookworm-slim";
const tag = crypto.randomBytes(3).toString("hex");
const NET = `psm-${tag}`;
const NAMES = { client: `psm-client-${tag}`, server: `psm-server-${tag}` };
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ps-machines-"));
const CLAUDE_TOKEN = `made-up-claude-${tag}`;
const JOB_ID = "0123456789ab";

const docker = (args, opts = {}) => spawnSync("docker", args, { encoding: "utf8", ...opts });
const must = (r, what) => {
	if (r.status !== 0) throw new Error(`${what} failed (exit ${r.status}):\n${r.stdout ?? ""}${r.stderr ?? ""}`);
	return r.stdout ?? "";
};
const say = (m) => process.stdout.write(`${m}\n`);

/** Run a script in a machine; as `user`, with these variables. Returns { status, out } (stdout and stderr together). */
function run(machine, script, { user = "node", env = {}, detach = false } = {}) {
	const flags = Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
	const args = ["exec", ...(detach ? ["-d"] : []), "-u", user, ...flags, NAMES[machine], "bash", "-lc", `set -eo pipefail\n${script}`];
	const r = docker(args);
	return { status: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

const waitFor = async (what, check, seconds = 60) => {
	for (let i = 0; i < seconds; i++) {
		if (await check()) return;
		await new Promise((resolve) => setTimeout(resolve, 1000));
	}
	throw new Error(`timed out after ${seconds} seconds waiting for: ${what}`);
};

function prepareWork() {
	const pkg = JSON.parse(fs.readFileSync(path.join(repo, "package.json"), "utf8"));
	const packed = JSON.parse(execFileSync("npm", ["pack", "--json", "--pack-destination", work], { cwd: repo, encoding: "utf8" }));
	fs.renameSync(path.join(work, packed[0].filename), path.join(work, "poolshark.tgz"));
	for (const f of ["claude", "systemctl.sh"]) fs.copyFileSync(path.join(repo, "scripts", "machines", f), path.join(work, f));
	fs.mkdirSync(path.join(work, "stub"));
	fs.copyFileSync(path.join(repo, "test", "acceptance", "stub", "npm.mjs"), path.join(work, "stub", "npm.mjs"));
	// The registry of the stand-in npm: the installed version, and the next patch version made from this checkout.
	const [major, minor, patch] = pkg.version.split(".").map(Number);
	const next = `${major}.${minor}.${patch + 1}`;
	for (const v of [pkg.version, next]) {
		const dir = path.join(work, "registry", v);
		fs.cpSync(path.join(repo, "src"), path.join(dir, "src"), { recursive: true });
		fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ ...pkg, version: v }));
	}
	execFileSync("chmod", ["-R", "a+rX", work]);
	fs.chmodSync(path.join(work, "claude"), 0o755);
	fs.chmodSync(path.join(work, "systemctl.sh"), 0o755);
	fs.chmodSync(path.join(work, "stub", "npm.mjs"), 0o755);
	return { current: pkg.version, next };
}

function startMachines() {
	must(docker(["network", "create", NET]), "network create");
	for (const name of Object.values(NAMES)) must(docker(["run", "-d", "--name", name, "--network", NET, "-v", `${work}:/work:ro`, IMAGE, "sleep", "infinity"]), `start ${name}`);
	// A clean machine: the base programs, a user with sudo, an npm folder this user can write (as on a Mac with a user-level Node).
	for (const machine of Object.keys(NAMES)) {
		must(
			docker(["exec", "-u", "root", NAMES[machine], "bash", "-c", [
				"set -e",
				"apt-get update -qq",
				"DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends sudo curl git ca-certificates systemd procps >/dev/null",
				"echo 'node ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/node",
				"install -m 755 /work/systemctl.sh /usr/local/bin/systemctl",
				"chown -R node /usr/local/lib/node_modules /usr/local/bin /usr/local/share",
			].join("\n")]),
			`prepare ${machine}`,
		);
	}
}

const addressOf = (machine) => must(docker(["inspect", "-f", `{{(index .NetworkSettings.Networks "${NET}").IPAddress}}`, NAMES[machine]]), "inspect").trim();

const blocks = parseGuide().filter((b) => b.step);
const results = [];

/** Run one step of the guide in its machine; `expect` is a pattern its output must hold. */
function step(entry, env, expect) {
	const block = blocks.find((b) => b.step === entry.step && b.on === entry.on);
	if (!block) throw new Error(`the guide has no ${entry.on} step ${entry.step}`);
	const { body, used } = substitute(block.body);
	const r = run(entry.on, body, { env });
	results.push(`${entry.on}:${entry.step}${used.length ? ` (stand-in: ${used.join(", ")})` : ""}`);
	say(`--- ${entry.on}: ${entry.step} -> exit ${r.status}`);
	if (r.status !== 0) throw new Error(`step ${entry.step} failed (exit ${r.status}):\n${r.out}`);
	if (expect && !expect.test(r.out)) throw new Error(`step ${entry.step} did not print ${expect}:\n${r.out}`);
	return r.out;
}

async function main() {
	const { current, next } = prepareWork();
	startMachines();
	const address = addressOf("server");
	const env = { SERVE_ADDRESS: address, CLAUDE_TOKEN, JOB_ID };
	const versionOf = (script, user = "node") => run("client", script, { user, env }).out.trim();
	const entries = new Map(ORDER.map((e) => [e.step, e]));
	const go = (name, expect, more = {}) => step(entries.get(name), { ...env, ...more }, expect);
	const serverVersion = () => run("server", "sudo -u poolshark POOLSHARK_STATE_DIR=/var/lib/poolshark POOLSHARK_CONFIG=/etc/poolshark/config.json /var/lib/poolshark/npm/bin/poolshark --version").out.trim();
	const serverUp = () => run("client", `curl -fsS --max-time 3 "http://${address}:8000/health"`).out.includes('"ok":true');

	// One machine, on the first machine.
	go("install");
	go("version", new RegExp(`^${current}$`, "m"));
	go("install-claude");
	go("one-token");
	go("one-config");
	go("one-check", /answer from the stand-in/);
	go("update-check", new RegExp(next.replaceAll(".", "\\.")));
	go("update", new RegExp(`${next.replaceAll(".", "\\.")}\\s*$`));
	go("update-back", new RegExp(`${current.replaceAll(".", "\\.")}\\s*$`));

	// The second machine serves.
	go("serve-user");
	go("serve-install");
	go("serve-install-claude");
	go("serve-token");
	go("serve-config");
	go("serve-unit");
	const unit = run("server", "cat /etc/systemd/system/poolshark.service").out;
	const verified = run("server", "systemd-analyze verify /etc/systemd/system/poolshark.service", { user: "root" });
	say(`--- server: systemd-analyze verify -> exit ${verified.status}\n${verified.out}`);
	if (verified.status !== 0) throw new Error(`the unit file does not verify:\n${verified.out}`);
	if (!parseUnit(unit).Service?.ExecStart?.[0]?.endsWith("poolshark serve")) throw new Error("the unit does not start poolshark serve");
	go("serve-start");
	await waitFor("the service to answer on the server's address", serverUp);
	go("serve-check", /"ok":true/);

	// A job on the second machine, sent from the first.
	go("client-token", undefined, { SERVICE_TOKEN: run("server", "sudo sed -n 's/^POOLSHARK_SERVICE_TOKEN=//p' /etc/poolshark/env").out.trim() });
	go("client-config");
	const check = go("client-check", /lane=remote/);
	if (!/answer from the stand-in/.test(check)) throw new Error(`the job did not answer:\n${check}`);
	go("client-tick");

	// Update the service while it runs; it drains and starts again on the new version.
	go("serve-update", new RegExp(next.replaceAll(".", "\\.")));
	await waitFor("the service to answer again after the update", serverUp);
	if (serverVersion() !== next) throw new Error(`the server runs ${serverVersion()}, not ${next}, after the update`);
	go("serve-back");
	await waitFor("the service to answer again after going back", serverUp);
	if (serverVersion() !== current) throw new Error(`the server runs ${serverVersion()}, not ${current}, after going back`);

	// The second machine stops during a job: the job ends once, and never starts again.
	run("server", "rm -f /tmp/claude-starts.log");
	// The run is expected to fail (exit 1 or 5): under `set -e` its code is kept with `||`, else the shell stops before it is written.
	run("client", `code=0; poolshark run --job-id ${JOB_ID} --kind judgment -- "a slow job" > /tmp/job.out 2>&1 || code=$?; echo $code > /tmp/job.code`, { detach: true });
	await waitFor("the slow job to start on the server", () => run("server", "grep -c slow /tmp/claude-starts.log").out.trim() === "1", 30);
	must(docker(["kill", NAMES.server]), "stop the server");
	must(docker(["start", NAMES.server]), "start the server again");
	if (addressOf("server") !== address) throw new Error("the server came back on another address");
	must(docker(["exec", "-u", "root", NAMES.server, "systemctl", "start", "poolshark"]), "start at boot (the stand-in systemctl)");
	await waitFor("the service to answer after the machine came back", serverUp);
	// The client kept asking for its job while the machine was away; now it reads the job's end, once.
	await waitFor("the client to end its run", () => run("client", "test -s /tmp/job.code").status === 0, 120);
	const code = run("client", "cat /tmp/job.code").out.trim();
	if (!["1", "5"].includes(code)) throw new Error(`the run ended with exit ${code}, not 1 or 5:\n${run("client", "cat /tmp/job.out").out}`);
	const collected = go("client-collect", /restarted while this job ran/, { JOB_ID });
	say(collected.trim());
	const again = run("client", `poolshark run --job-id ${JOB_ID} --kind judgment -- "a slow job"`);
	if (again.status !== 5 || !/already seen/.test(again.out)) throw new Error(`the same job id was not refused with exit 5:\n${again.status}\n${again.out}`);
	const starts = run("server", "grep -c slow /tmp/claude-starts.log").out.trim();
	if (starts !== "1") throw new Error(`the job started ${starts} times on the server, not once`);

	// Stop and remove.
	go("serve-remove");
	if (run("server", "id poolshark").status === 0) throw new Error("the service user is still there after the removal");
	go("one-remove");
	if (run("client", "command -v poolshark").status === 0) throw new Error("poolshark is still installed on the client after the removal");

	const steps = new Set(results.map((r) => r.split(/[: ]/)[1]));
	const missed = ORDER.filter((e) => !steps.has(e.step));
	if (missed.length) throw new Error(`steps of the guide that did not run: ${missed.map((e) => e.step).join(", ")}`);
	say(`\nacceptance-machines: ${results.length} steps of ${path.relative(repo, GUIDE)} ran on two clean machines; the job ended once.`);
}

try {
	await main();
} catch (e) {
	process.stderr.write(`acceptance-machines FAILED: ${e.message}\n`);
	for (const name of Object.values(NAMES)) process.stderr.write(`--- ${name} unit log\n${docker(["exec", "-u", "root", name, "tail", "-n", "40", "/var/log/poolshark-unit.log"]).stdout ?? ""}`);
	process.exitCode = 1;
} finally {
	for (const name of Object.values(NAMES)) docker(["rm", "-f", name]);
	docker(["network", "rm", NET]);
	fs.rmSync(work, { recursive: true, force: true });
}
