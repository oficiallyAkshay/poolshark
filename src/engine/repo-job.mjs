/**
 * src/engine/repo-job.mjs: a repository job (`run --repo --branch`) on a machine with no job service. It is the job-runner
 * shape a caller such as a build engine plugs in: the prompt on stdin, the answer on stdout, exit 0 done, 2 not taken (a
 * call it does not accept), 3 no room, 1 a failed job; `cancel <id>` stops it.
 *
 * The job runs in a fresh clone of the branch, taken from the `origin` of the folder it is started in (that origin's last
 * part must be the --repo name). A pre-push hook lets the job push only that branch, never a delete. After an ok run,
 * commits the agent made and did not push are fetched into the caller's folder and pushed from there to that branch. A job on the default branch (`main` or `master`, a
 * caller's run with no branch of its own) is read only: its hook refuses every push, and nothing is pushed after it. A stderr line `job <id> is running` names the job;
 * `<stateDir>/jobs/<id>.json` holds its process id while it runs, and `cancel <id>` stops that process and its children.
 * The clone, the hook and the record are removed when the job ends.
 */
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { newJobId } from "./remote.mjs";
import { pidAlive } from "./running.mjs";
import { stateFolder, writeState } from "./state-file.mjs";

const GIT_TIMEOUT_MS = 120_000;
const CANCEL_WAIT_MS = 10_000;

/** The pre-push hook: stdin lines are `<local ref> <local sha> <remote ref> <remote sha>`. Only the job's branch, never a delete. */
export function prePushHook(branch) {
	return [
		"#!/bin/sh",
		`allowed="refs/heads/${branch}"`,
		"while read local_ref local_sha remote_ref remote_sha; do",
		'  case "$local_sha" in 0000000000000000000000000000000000000000) echo "push refused: a job never deletes a branch" >&2; exit 1;; esac',
		'  if [ "$remote_ref" != "$allowed" ]; then echo "push refused: this job may push only $allowed" >&2; exit 1; fi',
		"done",
		"exit 0",
		"",
	].join("\n");
}

const jobsDir = (config) => path.join(config.stateDir, "jobs");
const jobFile = (config, id) => path.join(jobsDir(config), `${id}.json`);

/** The repository name of a remote address: its last part without `.git`. */
const repoName = (url) =>
	String(url)
		.trim()
		.replace(/\/+$/, "")
		.split(/[/:]/)
		.pop()
		.replace(/\.git$/, "");

/**
 * Make the job's checkout. Returns `{ usage }` (the call is not taken, exit 2) or the work:
 * `{ id, dir, owner, env, brief, start, cleanup }`. `d`: { config, exec, env }. `announce(id)` runs once the job can be cancelled,
 * before the clone, so a caller that stops the job at once still has its id.
 */
export async function prepareRepoJob(job, d, { cwd, pid = process.pid, announce = () => {} }) {
	const { config } = d;
	const readOnly = job.branch === "main" || job.branch === "master";
	const git = (args, extra = {}) => d.exec("git", args, { env: { ...d.env, GIT_TERMINAL_PROMPT: "0", ...extra }, timeoutMs: GIT_TIMEOUT_MS });
	const origin = await git(["-C", cwd, "remote", "get-url", "origin"]);
	const url = String(origin.stdout ?? "").trim();
	if (origin.code !== 0 || !url) return { usage: `this folder is not a clone of ${job.repo} with an origin remote; run from a clone of it` };
	if (repoName(url) !== job.repo) return { usage: `this folder is a clone of ${repoName(url)}, not ${job.repo}` };
	const id = job.jobId ?? newJobId();
	const jobs = jobsDir(config);
	stateFolder(jobs);
	const dir = fs.mkdtempSync(path.join(jobs, `clone-${id}-`));
	const hooks = path.join(jobs, `${id}.hooks`);
	const cleanup = () => {
		for (const p of [dir, hooks, jobFile(config, id)]) fs.rmSync(p, { recursive: true, force: true });
	};
	writeState(jobFile(config, id), `${JSON.stringify({ id, pid, repo: job.repo, branch: job.branch, dir, hooks })}\n`);
	announce(id);
	// The address is never echoed: it may hold a token.
	const cloned = await git(["-c", "core.hooksPath=/dev/null", "clone", "--quiet", "--no-tags", "--single-branch", "--branch", job.branch, url, dir]);
	if (cloned.code !== 0) {
		cleanup();
		return { usage: `branch ${job.branch} could not be fetched from ${job.repo}; push it first` };
	}
	stateFolder(hooks);
	const hook = readOnly ? `#!/bin/sh\necho "push refused: a job on ${job.branch} pushes nothing" >&2\nexit 1\n` : prePushHook(job.branch);
	fs.writeFileSync(path.join(hooks, "pre-push"), hook, { mode: 0o700 });
	// The hook goes in through the environment, so the job's own git config cannot turn it off.
	const env = { ...d.env, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: hooks };
	const start = String((await git(["-C", dir, "rev-parse", "HEAD"])).stdout ?? "").trim();
	const push = readOnly ? `Branch: ${job.branch}. Push nothing: every push is refused.` : `Push branch: ${job.branch}. This is the only branch you may push; push with \`git push origin HEAD:${job.branch}\`.`;
	const brief = `${push}\nWork path: ${dir}. Do all work there.\n\n`;
	return { id, dir, owner: cwd, env, brief, start, readOnly, cleanup };
}

/**
 * Push the commits the job made and did not push. Returns null, or why the push failed. The commits are fetched into the
 * caller's own folder and pushed from there: git never runs inside the clone the job could edit, so a setting planted in
 * its .git/config runs nothing.
 */
export async function pushRepoJob(job, work, d) {
	if (work.readOnly) return null;
	const git = (args) => d.exec("git", ["-C", work.owner, ...args], { env: { ...work.env, GIT_TERMINAL_PROMPT: "0" }, timeoutMs: GIT_TIMEOUT_MS });
	// Each job fetches into its own ref: FETCH_HEAD is shared by every job started from this folder.
	const ref = `refs/poolshark/${work.id}`;
	const fetched = await git(["fetch", "--quiet", "--no-tags", work.dir, `+HEAD:${ref}`]);
	if (fetched.code !== 0) return `branch ${job.branch} could not be pushed: the job's commits could not be fetched`;
	const head = String((await git(["rev-parse", ref])).stdout ?? "").trim();
	if (!head || head === work.start) {
		await git(["update-ref", "-d", ref]);
		return null;
	}
	const pushed = await git(["push", "--quiet", "origin", `${ref}:refs/heads/${job.branch}`]);
	await git(["update-ref", "-d", ref]);
	if (pushed.code === 0) return null;
	const said = String(pushed.stderr ?? "").split("\n").find((l) => l.trim()) ?? `exit ${pushed.code}`;
	return `branch ${job.branch} could not be pushed: ${said.trim().slice(0, 200)}`;
}

/** Send a signal to the job's process group, else to its process. */
function signal(pid, sig) {
	for (const target of [-pid, pid]) {
		try {
			process.kill(target, sig);
			return;
		} catch {}
	}
}

/**
 * `cancel <id>` of a job on this machine. Returns null when no such job is recorded here, else `{ state }`:
 * "cancelled" (its process stopped: SIGTERM, then SIGKILL after the wait) or "already-done".
 */
export async function cancelRepoJob(config, id, { waitMs = CANCEL_WAIT_MS, sleep = delay } = {}) {
	let rec;
	try {
		rec = JSON.parse(fs.readFileSync(jobFile(config, id), "utf8"));
	} catch {
		return null;
	}
	// A hand-made or old record must never point the recursive delete outside the state folder.
	// Only a job's own clone or hook folder qualifies: a direct child of the jobs folder, never the state folder or a deeper one.
	const inside = (p) => p === undefined || (typeof p === "string" && path.isAbsolute(p) && path.dirname(path.normalize(p)) === jobsDir(config));
	if (!inside(rec?.dir) || !inside(rec?.hooks)) return { state: "refused" };
	const pid = Number(rec?.pid);
	if (!(pid > 1) || !pidAlive(pid)) {
		fs.rmSync(jobFile(config, id), { force: true });
		return { state: "already-done" };
	}
	signal(pid, "SIGTERM");
	for (let waited = 0; pidAlive(pid) && waited < waitMs; waited += 100) await sleep(100);
	if (pidAlive(pid)) {
		signal(pid, "SIGKILL");
		// A killed job cannot tidy up: its clone, hook and record go here.
		for (const p of [rec.dir, rec.hooks]) if (typeof p === "string" && path.isAbsolute(p)) fs.rmSync(p, { recursive: true, force: true });
		fs.rmSync(jobFile(config, id), { force: true });
	}
	return { state: "cancelled" };
}
