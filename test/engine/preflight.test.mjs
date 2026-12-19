// What `run` checks before a job starts: the job service is ready, the timeout fits it, the push targets are the job's own
// branch, the pool has room for a whole batch, and a job reads as running only once the service says so.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { main } from "../../src/engine/cli.mjs";
import { otherBranchPushRefusal } from "../../src/engine/remote.mjs";
import { EXIT } from "../../src/engine/settings.mjs";
import { capture, fakeFetch, fakeVault, json, lockOpts, testConfig, tmpDir } from "./fixtures/helpers.mjs";

const JOB = "0123456789ab";
const NOW = Date.parse("2026-11-16T10:00:00Z");
const devConfig = (over = {}) => testConfig({ role: "dev", remote: { url: "http://service:8000/", tokenField: "TEST_SERVICE_TOKEN" }, keyPattern: "^NO_CREDIT_[A-Z]+$", ...over });

function service(routes) {
	return fakeFetch((url, init) => {
		const r = routes[`${init.method ?? "GET"} ${new URL(url).pathname}`];
		if (!r) return json(404, { error: "no route" });
		return typeof r === "function" ? r(init) : r;
	});
}

function dev(fetch) {
	const out = capture();
	const clock = { t: NOW };
	const config = devConfig();
	const deps = { vault: fakeVault({ values: { TEST_SERVICE_TOKEN: "service-token" } }), env: {}, lockOpts, fetch, now: () => clock.t, sleep: async (ms) => (clock.t += ms), readPoolList: async () => null };
	// The caller makes the job id, so the fake service knows it.
	const withId = (argv) => (argv[0] === "run" && !argv.includes("--job-id") ? ["run", "--job-id", JOB, ...argv.slice(1)] : argv);
	return { out, run: (argv) => main(withId(argv), { config, deps, io: out.io }) };
}

const posted = (fetch) => fetch.calls.filter((c) => new URL(c.url).pathname === "/run");
const draining = () => service({ "GET /health": json(200, { ok: true, draining: true }), "POST /run": json(202, { jobId: JOB }) });

test("a draining job service is refused as restarting before the job is sent, in a run and in a dry run, and status says so", async () => {
	for (const extra of [[], ["--dry-run"]]) {
		const fetch = draining();
		const s = dev(fetch);
		assert.equal(await s.run(["run", "--kind", "judgment", ...extra, "--", `p ${extra.join("")}`]), EXIT.NO_LANE, s.out.stderr);
		assert.match(`${s.out.stdout}${s.out.stderr}`, /the job service is restarting/);
		assert.equal(posted(fetch).length, 0, "nothing was sent");
	}
	const status = dev(draining());
	assert.equal(await status.run(["status", "--pool-only"]), EXIT.OK);
	assert.match(status.out.stdout, /remote job service: restarting \(not ready\)/);
	const asJson = dev(draining());
	await asJson.run(["status", "--pool-only", "--json"]);
	assert.deepEqual(JSON.parse(asJson.out.stdout).remote, { reachable: true, restarting: true });
});

test("a timeout over the job service's 120 minutes is refused with that limit named, before any request", async () => {
	for (const extra of [[], ["--dry-run"]]) {
		const fetch = service({});
		const s = dev(fetch);
		assert.equal(await s.run(["run", "--kind", "judgment", "--timeout", "121", ...extra, "--", "p"]), EXIT.USAGE, s.out.stderr);
		assert.match(s.out.stderr, /at most 120 minutes/);
		assert.equal(fetch.calls.length, 0);
	}
});

test("a git push to another branch is refused; the same words quoted, fenced or in prose are not an ask", async () => {
	const quoted = ['The report said "then git push origin main" yesterday.', "Its log held 'git push origin main'.", "It printed “git push origin main” too.", "```", "git push origin main", "```", "> git push origin main", "A reviewer wrote: push it to another branch."].join("\n");
	assert.equal(otherBranchPushRefusal(quoted, "feature/x"), null);
	for (const asked of ["then git push origin main", "push with `git push origin HEAD:main`.", 'git push origin "HEAD:main"', "the 'fix' is: git push origin main, then say 'done'", "```\nx\n```\ngit push origin main"]) {
		assert.match(String(otherBranchPushRefusal(asked, "feature/x")), /push to branch main/, asked);
	}
	const fetch = service({ "POST /run": json(202, { jobId: JOB }), [`GET /jobs/${JOB}`]: json(200, { jobId: JOB, exitCode: 0, result: "done" }) });
	const s = dev(fetch);
	assert.equal(await s.run(["run", "--kind", "judgment", "--repo", "app", "--branch", "feature/x", "--", quoted]), EXIT.OK, s.out.stderr);
});

test("the client says queued after the accept and running only once the service says the job started", async () => {
	const states = ["queued", "queued", "running"];
	const fetch = service({ "POST /run": json(202, { jobId: JOB, status: "queued" }), [`GET /jobs/${JOB}`]: () => (states.length ? json(202, { jobId: JOB, status: states.shift() }) : json(200, { jobId: JOB, exitCode: 0, result: "done" })) });
	const s = dev(fetch);
	let said = "";
	const polledBefore = [];
	s.out.io.stderr = (text) => {
		said += text;
		if (/is running/.test(text)) polledBefore.push(states.length);
	};
	assert.equal(await s.run(["run", "--kind", "judgment", "--", "p"]), EXIT.OK);
	assert.match(said, /job 0123456789ab is queued on the job service/);
	assert.equal(said.match(/job 0123456789ab is running on the job service/g)?.length, 1, said);
	assert.deepEqual(polledBefore, [0], "said only after the answer that reads running");
});

test("wait names a queued job queued, and an answer with no state pending, never running", async () => {
	for (const [body, state] of [
		[{ jobId: JOB, status: "queued" }, "queued"],
		[{ jobId: JOB, status: "running" }, "running"],
		[{}, "pending"],
	]) {
		const s = dev(service({ [`GET /jobs/${JOB}`]: () => json(202, body) }));
		assert.equal(await s.run(["wait", JOB, "--json", "--batch-timeout", "1m"]), EXIT.PENDING);
		assert.equal(JSON.parse(s.out.stdout).state, state);
	}
});

const account = (pct) => ({ number: 1, usageStatus: "ok", usageAgeSeconds: 0, usage: { fiveHour: { pct }, sevenDay: { pct: 10 } } });
const listAt = (pct) => ({ activeAccountNumber: 1, accounts: [account(pct)] });

function pool({ lists, dir = tmpDir(), lane } = {}) {
	const out = capture();
	const config = testConfig({ keyPattern: "^NO_CREDIT_[A-Z]+$" }, dir);
	let reads = 0;
	const clock = { t: NOW };
	const deps = {
		vault: fakeVault(),
		env: {},
		lockOpts,
		fetch: fakeFetch(() => assert.fail("no request")),
		now: () => (clock.t += 1000),
		readPoolList: async () => lists[Math.min(reads++, lists.length - 1)],
		lanes: { pool: lane ?? (async () => ({ outcome: "ok", text: "answer", account: 1 })) },
	};
	return { out, config, dir, reads: () => reads, run: (argv) => main(argv, { config, deps, io: out.io }) };
}

const batch = (n) => ["run", "--kind", "judgment", "--dry-run", "--batch-jobs", String(n), "--", "p"];

test("with no measure of a pool job's use, a batch dry run reports the pool's room and does not refuse", async () => {
	const s = pool({ lists: [listAt(40)] });
	assert.equal(await s.run(batch(500)), EXIT.OK, s.out.stderr);
	assert.match(s.out.stdout, /batch of 500: the pool has 60% headroom; no measure of a job's use yet/);
});

test("a pool job's use is measured from the readings before and after it, and a batch over the headroom is refused with both numbers", async () => {
	const first = pool({ lists: [listAt(40), listAt(44)] });
	assert.equal(await first.run(["run", "--kind", "judgment", "--", "p"]), EXIT.OK, first.out.stderr);
	const s = pool({ lists: [listAt(40)], dir: first.dir });
	assert.equal(await s.run(batch(20)), EXIT.NO_LANE, s.out.stdout);
	assert.match(s.out.stderr, /a batch of 20 jobs needs an estimated 80% of an account, and the pool has 60% headroom/);
	const fits = pool({ lists: [listAt(40)], dir: first.dir });
	assert.equal(await fits.run(batch(10)), EXIT.OK, fits.out.stderr);
	assert.match(fits.out.stdout, /batch of 10: an estimated 40%, the pool has 60% headroom/);
	const asJson = pool({ lists: [listAt(40)], dir: first.dir });
	await asJson.run(["run", "--kind", "judgment", "--dry-run", "--json", "--batch-jobs", "10", "--", "p"]);
	assert.deepEqual(JSON.parse(asJson.out.stdout).batch, { jobs: 10, perJobPct: 4, estimatedPct: 40, headroomPct: 60 });
});

test("a reading taken before the job started is no measure, and a failed read never fails the job", async () => {
	const old = { activeAccountNumber: 1, accounts: [{ ...account(90), usageAgeSeconds: 600 }] };
	const stale = pool({ lists: [listAt(40), old] });
	assert.equal(await stale.run(["run", "--kind", "judgment", "--", "p"]), EXIT.OK);
	assert.equal(stale.reads(), 2, "the room was read again after the job");
	assert.equal(fs.existsSync(path.join(stale.config.stateDir, "pool-use.jsonl")), false);
	const lists = [listAt(40)];
	Object.defineProperty(lists, 1, {
		get() {
			throw new Error("the list tool failed");
		},
	});
	lists.length = 2;
	const broken = pool({ lists });
	assert.equal(await broken.run(["run", "--kind", "judgment", "--", "p"]), EXIT.OK, broken.out.stderr);
	assert.match(broken.out.stderr, /the pool use of this job was not recorded: the list tool failed/);
});

test("a poll answer that cannot be read leaves the job pending, and one line says so however often it is asked", async () => {
	const unread = {
		status: 202,
		json: async () => {
			throw new Error("not JSON");
		},
	};
	const s = dev(service({ [`GET /jobs/${JOB}`]: () => unread }));
	assert.equal(await s.run(["wait", JOB, "--json", "--batch-timeout", "1m"]), EXIT.PENDING);
	assert.equal(JSON.parse(s.out.stdout).state, "pending");
	assert.equal(s.out.stderr.match(/the state of job 0123456789ab could not be read: not JSON/g)?.length, 1, s.out.stderr);
});

test("--batch-jobs is a whole number from 1 and goes with --dry-run only; the job service's pool is not read here", async () => {
	const s = pool({ lists: [listAt(40)] });
	assert.equal(await s.run(["run", "--kind", "judgment", "--batch-jobs", "3", "--", "p"]), EXIT.USAGE);
	assert.match(s.out.stderr, /--batch-jobs goes with --dry-run/);
	assert.equal(await s.run(batch(0)), EXIT.USAGE);
	assert.match(s.out.stderr, /--batch-jobs must be a whole number from 1/);
	const remote = dev(service({}));
	assert.equal(await remote.run(batch(40)), EXIT.OK, remote.out.stderr);
	assert.match(remote.out.stdout, /batch of 40: the pool's room is not read from this machine/);
});
