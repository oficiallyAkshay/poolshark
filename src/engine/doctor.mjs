/**
 * src/engine/doctor.mjs: `doctor`, the check a run makes before it finds no lane, made without a job. Read only: it sends
 * GET requests and reads one secret, and writes nothing.
 *
 * Four checks, one line each, in this order:
 *   service   the job service answers /health and is not draining
 *   token     the job service token can be read
 *   repos     the job service lists its repositories (with --repo, that one is on the list)
 *   accounts  at least one pool account has room: the service's own (GET /room), else this machine's
 * The service is the config's `remote` (the dev role). Without one, jobs run here
 * only: the three service checks pass as not needed. A failed check names its cause with a code of NO_LANE_REASONS, or with `no-logins` or `accounts-unreadable`, which only doctor uses.
 */
import { serviceHealth, serviceHeaders } from "./remote.mjs";
import { NO_LOGINS, noLogins } from "./planner.mjs";
import { roomOf } from "./room.mjs";

const REQUEST_TIMEOUT_MS = 10_000;

/** The job service this machine sends jobs to: `{ url, tokenField }`, or null. */
function doctorTarget(config) {
	return config.remote ? { url: config.remote.url, tokenField: config.remote.tokenField } : null;
}

/** One authorized GET: `{ status, json }`, or `{ error }` when there is no answer. */
async function get(url, token, fetch) {
	try {
		const res = await fetch(url, { headers: serviceHeaders(token), signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
		return { status: res.status, json: await res.json().catch(() => null) };
	} catch (e) {
		return { error: String(e?.cause?.code ?? e?.code ?? e?.name ?? "network error") };
	}
}

/** Why an authorized answer is not the one asked for: a code and a detail. */
const refusal = (r, what) => {
	if (r.error) return { code: "unreachable", detail: `${what} could not be read (${r.error})` };
	if (r.status === 401) return { code: "no-token", detail: "the job service refused the token" };
	return { code: "unreachable", detail: `${what} could not be read (the job service answered ${r.status})` };
};

const pass = (name, detail) => ({ name, ok: true, code: null, detail });
const fail = (name, code, detail) => ({ name, ok: false, code, detail });

/** The free pool accounts in an account list: a check row. */
function accountsRow(list, where) {
	const accounts = Array.isArray(list?.accounts) ? list.accounts : null;
	if (!accounts) return fail("accounts", "accounts-unreadable", `the account list ${where} could not be read`);
	const free = accounts.filter((a) => roomOf(a).eligible).length;
	if (free === 0) return fail("accounts", "accounts-full", `none of ${accounts.length} accounts ${where} has room`);
	return pass("accounts", `${free} of ${accounts.length} accounts ${where} have room`);
}

/**
 * Run the four checks. `d`: { config, keyWalk, fetch, readPoolList }. `repo`: a repository name the list must hold.
 * @returns {Promise<{ ok: boolean, checks: Array<{ name, ok, code, detail }> }>}
 */
export async function doctor(d, { repo } = {}) {
	const target = doctorTarget(d.config);
	const checks = [];
	if (!target) {
		const none = "no job service is set up; jobs run on this machine";
		checks.push(pass("service", none), pass("token", none), repo ? fail("repos", "repo-not-listed", `no job service holds repository ${repo}`) : pass("repos", none));
		const list = await d.readPoolList().catch(() => null);
		checks.push(!list && noLogins(d.config) ? fail("accounts", "no-logins", NO_LOGINS) : accountsRow(list, "on this machine"));
		return { ok: checks.every((c) => c.ok), checks };
	}
	const health = await serviceHealth(target.url, d.fetch, d.signal);
	if (health.failed) checks.push(fail("service", "unreachable", `the job service at ${target.url} answers but is not ready: ${health.failed.join("; ")}`));
	else if (!health.reachable) checks.push(fail("service", "unreachable", `the job service at ${target.url} does not answer`));
	else if (health.draining) checks.push(fail("service", "draining", `the job service at ${target.url} is restarting and takes no new job`));
	else checks.push(pass("service", `the job service at ${target.url} answers`));
	const token = await d.keyWalk.named(target.tokenField);
	checks.push(token ? pass("token", `the job service token ${target.tokenField} is present`) : fail("token", "no-token", `the job service token ${target.tokenField} could not be read`));
	if (!token) {
		checks.push(fail("repos", "no-token", "the repository list needs the token"), fail("accounts", "no-token", "the account room needs the token"));
		return { ok: false, checks };
	}
	const repos = await get(`${target.url}/repos`, token, d.fetch);
	const names = repos.status === 200 && Array.isArray(repos.json?.repos) ? repos.json.repos.filter((r) => typeof r === "string") : null;
	if (!names) {
		const r = refusal(repos, "the repository list");
		checks.push(fail("repos", r.code, r.detail));
	} else if (repo && !names.includes(repo)) checks.push(fail("repos", "repo-not-listed", `repository ${repo} is not one of ${names.join(", ") || "(none)"}`));
	else checks.push(pass("repos", `the job service holds ${names.length} repositor${names.length === 1 ? "y" : "ies"}${names.length ? `: ${names.join(", ")}` : ""}`));
	const room = await get(`${target.url}/room`, token, d.fetch);
	if (room.status === 200 && room.json && typeof room.json === "object") {
		const { accounts, free } = room.json;
		if (!Number.isInteger(accounts)) checks.push(fail("accounts", "accounts-unreadable", "the job service could not read its account list"));
		else if (!(free > 0)) checks.push(fail("accounts", "accounts-full", `none of ${accounts} accounts on the job service has room`));
		else checks.push(pass("accounts", `${free} of ${accounts} accounts on the job service have room`));
	} else {
		const r = room.status === 404 ? { code: "unreachable", detail: "the job service does not report its accounts; update it" } : refusal(room, "the account room");
		checks.push(fail("accounts", r.code, r.detail));
	}
	return { ok: checks.every((c) => c.ok), checks };
}

/** The one next step for each failing code, said for the check that failed. */
const NEXT_STEP = {
	unreachable: "start the job service, or check the url in your config, then run doctor again",
	"no-token": "add the job service token to your key store, then run doctor again",
	"repo-not-listed": "add the repository to the job service, or pick a repository it holds",
	draining: "wait a minute for the job service to finish restarting, then run doctor again",
	"no-logins": "add the account switcher path (cswapPath) to the config file; docs/job-runner.md shows the setting",
	"accounts-unreadable": "run the account list command by hand to see its error, or check that the job service is up, then run doctor again",
	"repair-found": "run doctor --fix to repair it now; the tick repairs it by itself within 15 minutes",
	"repair-failed": "read the detail, then repair it by hand and run doctor again",
	"repair-stopped": "it came back 3 times in an hour and is not repaired again by itself; find why it comes back",
	"accounts-full": "wait until an account has room, or add a login or key to the pool",
};

/** One line per check: `ok   <name>: <detail>` (`warn` in place of `ok` for a row that only tells), or `FAIL <name>: <detail>. Next: <one step>`. */
export function doctorLines(result) {
	return result.checks.map((c) => (c.ok ? `${c.warn ? "warn" : "ok  "} ${c.name}: ${c.detail}` : `FAIL ${c.name}: ${c.detail}. Next: ${NEXT_STEP[c.code] ?? "run doctor again"}`)).join("\n");
}
