#!/usr/bin/env node
/**
 * scripts/acceptance-machines.mjs: the several-machines acceptance run. Two clean machines on one network:
 *   client   a clean `node:22` container. It installs the packed Pool Shark file as a user does and sets `remote`.
 *   receiver the job receiver of Outcome Factory, as its guide (docs/guides/cell.md) says: the published cell image of the
 *            released engine, started with its settings (CELL_TOKEN, a login, the private list command). It is not built here.
 * The Claude program inside the receiver is a stand-in, and every account, token and word is made up. The run sends a job
 * through `remote` (run), reads a detached job (wait, collect), cancels one, and stops the receiver during a job. A job must
 * end once and never start twice. What it must have seen is judged by scripts/machines/verdict.mjs.
 * Needs docker and the network. It changes nothing outside its own containers and a temporary folder.
 *   CELL_IMAGE            the image to run (default: the cell version of the newest release of the engine's repository)
 *   OUTCOME_FACTORY_REPO  owner/name of the engine's repository (default: outcome-factory under GITHUB_REPOSITORY_OWNER)
 *   MACHINES_FAULT        resend | no-restart: take the dedupe step, or the failover step, out of the run, to see it fail
 */
import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { JOBS, verdict } from "./machines/verdict.mjs";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tag = crypto.randomBytes(3).toString("hex");
const NET = `psm-${tag}`;
const NAMES = { client: `psm-client-${tag}`, receiver: `psm-receiver-${tag}` };
const work = fs.mkdtempSync(path.join(os.homedir(), ".ps-machines-"));
const FAULT = process.env.MACHINES_FAULT ?? "";
const SERVICE_TOKEN = `made-up-service-${tag}`;
const CLAUDE_TOKEN = `made-up-claude-${tag}`;
const LOGIN_IN_IMAGE = "/home/node/.claude/.credentials.json";
const ids = { run: "00000000a001", waited: "00000000a002", cancelled: "00000000a003", failover: "00000000a004", other: "00000000a005" };
const STAND_IN_IN_IMAGE = "/opt/claude-stand-in.mjs";
const CLAUDE_IN_IMAGE = "/usr/local/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe";

const docker = (args, opts = {}) => spawnSync("docker", args, { encoding: "utf8", ...opts });
const must = (r, what) => {
	if (r.status !== 0) throw new Error(`${what} failed (exit ${r.status}):\n${r.stdout ?? ""}${r.stderr ?? ""}`);
	return r.stdout ?? "";
};
const say = (m) => process.stdout.write(`[${new Date().toISOString()}] ${m}\n`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// The limit is time on the clock, not a count of tries: a slow try uses up the time it takes.
const waitFor = async (what, check, seconds = 60) => {
	const end = Date.now() + seconds * 1000;
	while (Date.now() < end) {
		if (await check()) return;
		await sleep(1000);
	}
	throw new Error(`timed out after ${seconds} seconds waiting for: ${what}`);
};

/** Run a script on the client as the user `node`; `out` is its standard output, `all` both outputs. */
function onClient(script, { detach = false } = {}) {
	const args = ["exec", ...(detach ? ["-d"] : []), "-u", "node", "-e", `POOLSHARK_SERVICE_TOKEN=${SERVICE_TOKEN}`, NAMES.client, "bash", "-lc", script];
	const r = docker(args);
	return { code: r.status, out: (r.stdout ?? "").trim(), all: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim() };
}
const onReceiver = (script) => docker(["exec", NAMES.receiver, "sh", "-c", script]);

/** How many times each job started on the receiver: the stand-in program writes one line for each start. */
function startCounts() {
	const text = onReceiver("cat /tmp/claude-starts.log 2>/dev/null || true").stdout ?? "";
	const counts = {};
	for (const line of text.split("\n").filter(Boolean)) counts[line] = (counts[line] ?? 0) + 1;
	return counts;
}

function prepareWork(claudeVersion) {
	const packed = JSON.parse(execFileSync("npm", ["pack", "--json", "--pack-destination", work], { cwd: repo, encoding: "utf8" }));
	fs.renameSync(path.join(work, packed[0].filename), path.join(work, "poolshark.tgz"));
	// The program sits at a path that ends in .exe, which Node refuses to run as a script: a shell wrapper starts the stand-in.
	fs.writeFileSync(path.join(work, "claude-stand-in.mjs"), fs.readFileSync(path.join(repo, "scripts", "machines", "claude"), "utf8").replace("__CLAUDE_VERSION__", claudeVersion));
	fs.writeFileSync(path.join(work, "claude"), `#!/bin/sh\nexec node ${STAND_IN_IN_IMAGE} "$@"\n`);
	fs.chmodSync(path.join(work, "claude"), 0o755);
	// The receiver runs on a login of its own, a made-up login file. A login handed to the account switcher (CELL_CLAUDE_TOKENS)
	// needs a usage reading from the real service before it has room, which a made-up login never gets.
	fs.writeFileSync(path.join(work, "login.json"), JSON.stringify({ claudeAiOauth: { accessToken: CLAUDE_TOKEN } }));
	execFileSync("chmod", ["-R", "a+rX", work]);
}

/** The image the engine's guide names: its cell version, from the newest release of the engine's repository. */
async function cellImage() {
	if (process.env.CELL_IMAGE) return process.env.CELL_IMAGE;
	const slug = process.env.OUTCOME_FACTORY_REPO || (process.env.GITHUB_REPOSITORY_OWNER ? `${process.env.GITHUB_REPOSITORY_OWNER}/outcome-factory` : "");
	if (!slug) throw new Error("set CELL_IMAGE, or OUTCOME_FACTORY_REPO (owner/name), or run where GITHUB_REPOSITORY_OWNER is set");
	const latest = await fetch(`https://github.com/${slug}/releases/latest`, { redirect: "manual" });
	const release = /\/releases\/tag\/([^/?#]+)/.exec(latest.headers.get("location") ?? "")?.[1];
	if (!release) throw new Error(`no release of ${slug} was found`);
	const version = (await (await fetch(`https://raw.githubusercontent.com/${slug}/${release}/cell/VERSION`)).text()).trim();
	if (!/^\d+(\.\d+){0,2}$/.test(version)) throw new Error(`the cell version of ${slug} ${release} is not a number: ${version.slice(0, 40)}`);
	return `ghcr.io/${slug.split("/")[0].toLowerCase()}/outcome-factory-cell:${version}`;
}

const addressOf = () => must(docker(["inspect", "-f", `{{(index .NetworkSettings.Networks "${NET}").IPAddress}}`, NAMES.receiver]), "inspect").trim();
let lastHealth = "";
// A receiver that stopped never answers: the wait ends at once and says so, with its log, in place of asking a dead address.
const receiverRunning = () => (docker(["inspect", "-f", "{{.State.Running}}", NAMES.receiver]).stdout ?? "").trim() === "true";
const receiverUp = () => {
	if (!receiverRunning()) {
		const log = docker(["logs", "--tail", "60", NAMES.receiver]);
		throw new Error(`the receiver stopped before it answered /health\n--- receiver log\n${log.stdout ?? ""}${log.stderr ?? ""}`);
	}
	const r = onClient(`node -e "fetch('http://${address}:8000/health',{signal:AbortSignal.timeout(5000)}).then(async r=>{const t=await r.text();console.log(t);process.exit(JSON.parse(t).ok?0:1)},()=>process.exit(1))"`);
	lastHealth = r.out.slice(0, 400);
	return r.code === 0;
};
let address = "";

async function main() {
	const image = await cellImage();
	say(`receiver image: ${image}`);
	must(docker(["pull", image]), "pull the cell image");
	// The program list of the image names the Claude version the receiver checks at start.
	const tools = JSON.parse(must(docker(["run", "--rm", "--entrypoint", "cat", image, "/app/cell/tools.json"]), "read the tool list of the image"));
	prepareWork(tools.claudeCode);

	must(docker(["network", "create", NET]), "network create");
	// The first machine: clean, with a user that can write its npm folder (as on a Mac with a user-level Node).
	must(docker(["run", "-d", "--name", NAMES.client, "--network", NET, "-v", `${work}:/work:ro`, "node:22-bookworm-slim", "sleep", "infinity"]), "start the client");
	must(docker(["exec", "-u", "root", NAMES.client, "chown", "-R", "node", "/usr/local/lib/node_modules", "/usr/local/bin"]), "prepare the client");
	// The second machine: the receiver, started with its settings and the stand-in program in place of Claude.
	const env = { CELL_TOKEN: SERVICE_TOKEN, GH_TOKEN: `made-up-github-${tag}`, CELL_CALL_SLOTS: "2", CELL_SPILLPROOF_LIST_COMMAND: "printf 'made-up-private-word\\n'" };
	must(docker(["run", "-d", "--name", NAMES.receiver, "--network", NET, "-v", `${path.join(work, "claude")}:${CLAUDE_IN_IMAGE}:ro`, "-v", `${path.join(work, "claude-stand-in.mjs")}:${STAND_IN_IN_IMAGE}:ro`, "-v", `${path.join(work, "login.json")}:${LOGIN_IN_IMAGE}:ro`, ...Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]), image]), "start the receiver");
	address = addressOf();

	// Install the packed file as a user does, and point `remote` at the receiver.
	const pkg = JSON.parse(fs.readFileSync(path.join(repo, "package.json"), "utf8"));
	const installed = onClient("npm install -g /work/poolshark.tgz >/dev/null && poolshark --version");
	if (installed.code !== 0 || installed.out !== pkg.version) throw new Error(`the packed file did not install ${pkg.version}:\n${installed.all}`);
	const config = JSON.stringify({ role: "dev", secrets: { adapter: "env" }, remote: { url: `http://${address}:8000`, tokenField: "POOLSHARK_SERVICE_TOKEN" } });
	const configured = onClient(`mkdir -p ~/.poolshark && printf '%s' '${config}' > ~/.poolshark/config.json`);
	if (configured.code !== 0) throw new Error(`the client settings were not written:\n${configured.all}`);
	say("the receiver starts: it installs Pool Shark and Spillproof first");
	try {
		await waitFor("the receiver to answer /health with ok", receiverUp, 600);
	} catch (e) {
		const log = docker(["logs", "--tail", "60", NAMES.receiver]);
		throw new Error(`${e.message}\n--- last /health answer: ${lastHealth || "none"}\n--- receiver log\n${log.stdout}${log.stderr}`);
	}

	const o = { failover: {} };

	// run: a job goes through `remote` and ends on the second machine.
	const run = onClient(`poolshark run --kind judgment --job-id ${ids.run} --json -- "${JOBS.run} say hello"`);
	let record = {};
	try { record = JSON.parse(run.out); } catch { /* the verdict reports it */ }
	o.run = { code: run.code, lane: record.lane, text: record.result ?? run.out };
	say(`run: exit ${run.code}, lane ${record.lane}`);
	// A run that failed says why here, with the receiver's last lines: the verdict gives only the exit code.
	if (run.code !== 0) say(`run output:\n${run.all}\n--- receiver log\n${(() => { const l = docker(["logs", "--tail", "40", NAMES.receiver]); return `${l.stdout ?? ""}${l.stderr ?? ""}`; })()}`);

	// dedupe: the same id again is refused. The fault `resend` takes this step out: it sends the job again under a new id.
	const again = FAULT === "resend"
		? onClient(`poolshark run --kind judgment --job-id ${ids.other} -- "${JOBS.run} say hello"`)
		: onClient(`poolshark run --kind judgment --job-id ${ids.run} -- "${JOBS.run} say hello"`);
	o.resend = { code: again.code, out: again.all };
	say(`dedupe: exit ${again.code}`);

	// wait and collect: a detached job is read with each.
	const sent = onClient(`poolshark run --detach --kind judgment --job-id ${ids.waited} -- "${JOBS.waited} take your time"`);
	// A detached send returns with exit 4 and the job id once the service took the job (docs/contract.md, --detach).
	if (sent.code !== 4) throw new Error(`the detached job was not sent (exit ${sent.code}, not 4):\n${sent.all}`);
	const waited = onClient(`poolshark wait ${ids.waited}`);
	o.waited = { code: waited.code, out: waited.all };
	const collected = onClient(`poolshark collect ${ids.waited}`);
	o.collected = { code: collected.code, out: collected.all };
	say(`wait: exit ${waited.code}; collect: exit ${collected.code}`);

	// cancel: a job that is running is stopped.
	const slow = onClient(`poolshark run --detach --kind judgment --job-id ${ids.cancelled} -- "${JOBS.cancelled} take your time"`);
	if (slow.code !== 4) throw new Error(`the job to cancel was not sent (exit ${slow.code}, not 4):\n${slow.all}`);
	await waitFor(`${JOBS.cancelled} to start on the receiver`, () => startCounts()[JOBS.cancelled] === 1, 60);
	const cancelled = onClient(`poolshark cancel ${ids.cancelled}`);
	const afterCancel = onClient(`poolshark collect ${ids.cancelled}`);
	o.cancel = { cancelCode: cancelled.code, cancelOut: cancelled.all, collectCode: afterCancel.code, collectOut: afterCancel.all };
	say(`cancel: exit ${cancelled.code}; collect: exit ${afterCancel.code}`);

	// failover: the receiver is lost during a job. The fault `no-restart` takes this step out.
	onClient(`code=0; poolshark run --kind judgment --job-id ${ids.failover} -- "${JOBS.failover} take your time" > /tmp/job.out 2>&1 || code=$?; echo $code > /tmp/job.code`, { detach: true });
	await waitFor(`${JOBS.failover} to start on the receiver`, () => startCounts()[JOBS.failover] === 1, 60);
	if (FAULT !== "no-restart") {
		must(docker(["kill", NAMES.receiver]), "stop the receiver");
		o.failover.killed = true;
		must(docker(["start", NAMES.receiver]), "start the receiver again");
		if (addressOf() !== address) throw new Error("the receiver came back on another address");
		await waitFor("the receiver to answer after it came back", receiverUp, 600);
		o.failover.restarted = true;
	}
	await waitFor("the client to end its run", () => onClient("test -s /tmp/job.code").code === 0, 240);
	o.failover.runCode = Number(onClient("cat /tmp/job.code").out);
	const read = onClient(`poolshark collect ${ids.failover}`);
	o.failover.collectCode = read.code;
	o.failover.collectOut = read.all;
	o.failover.waitCode = onClient(`poolshark wait ${ids.failover}`).code;
	const resent = onClient(`poolshark run --kind judgment --job-id ${ids.failover} -- "${JOBS.failover} take your time"`);
	o.failover.resendCode = resent.code;
	o.failover.resendOut = resent.all;
	o.failover.cancelCode = onClient(`poolshark cancel ${ids.failover}`).code;
	say(`failover: run exit ${o.failover.runCode}, collect ${o.failover.collectCode}, wait ${o.failover.waitCode}, resend ${o.failover.resendCode}`);

	o.starts = startCounts();
	say(`starts on the receiver: ${JSON.stringify(o.starts)}`);
	const faults = verdict(o);
	if (faults.length) throw new Error(`the run saw faults:\n- ${faults.join("\n- ")}\n--- last client output\n${read.all}`);
	say("acceptance-machines: every job ended once on the second machine, and none started twice.");
}

try {
	await main();
} catch (e) {
	process.stderr.write(`acceptance-machines FAILED: ${e.message}\n`);
	process.exitCode = 1;
} finally {
	for (const name of Object.values(NAMES)) docker(["rm", "-f", name]);
	docker(["network", "rm", NET]);
	fs.rmSync(work, { recursive: true, force: true });
}
