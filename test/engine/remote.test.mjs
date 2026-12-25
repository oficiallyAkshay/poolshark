import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "../../src/engine/cli.mjs";
import { otherBranchPushRefusal, pollJob, PROTOCOL_VERSION, remoteBlockReason, remoteVerdict } from "../../src/engine/remote.mjs";
import { EXIT } from "../../src/engine/settings.mjs";
import { KEY_A, capture, fakeFetch, fakeVault, json, lockOpts, testConfig } from "./fixtures/helpers.mjs";

const JOB = "0123456789ab";
const devConfig = (over = {}) => testConfig({ role: "dev", remote: { url: "http://service:8000/", tokenField: "TEST_SERVICE_TOKEN" }, keyPattern: "^NO_CREDIT_[A-Z]+$", ...over });

/** A fake job service. `routes[path]` answers; every request is recorded with its headers and body. */
function service(routes) {
	return fakeFetch((url, init) => {
		const p = new URL(url).pathname;
		const r = routes[`${init.method ?? "GET"} ${p}`];
		if (!r) return json(404, { error: "no route" });
		return typeof r === "function" ? r(init) : r;
	});
}

function setup(fetch, config = devConfig(), vaultValues = { TEST_SERVICE_TOKEN: "service-token" }) {
	const out = capture();
	const clock = { t: Date.parse("2026-11-16T10:00:00Z") };
	const deps = { vault: fakeVault({ values: vaultValues }), env: {}, lockOpts, fetch, now: () => clock.t, sleep: async (ms) => (clock.t += ms), readPoolList: async () => null };
	// The caller makes the job id: each run here names JOB unless it names its own.
	const withId = (argv) => (argv[0] === "run" && !argv.some((a) => a.startsWith("--job-id")) ? ["run", "--job-id", JOB, ...argv.slice(1)] : argv);
	return { out, deps, run: (argv) => main(withId(argv), { config, deps, io: out.io }) };
}

test("a job goes to the service detached and is polled by id, with the token and the protocol version", async () => {
	let polls = 0;
	const fetch = service({
		"POST /run": json(202, { jobId: JOB }),
		[`GET /jobs/${JOB}`]: () => (++polls < 2 ? json(202, {}) : json(200, { jobId: JOB, exitCode: 0, result: "remote answer", account: 2 })),
	});
	const s = setup(fetch);
	assert.equal(await s.run(["run", "--kind", "judgment", "--model", "m", "--timeout", "30", "--", "do it"]), EXIT.OK);
	assert.equal(s.out.stdout, "remote answer\n");
	assert.equal(fetch.calls[0].url, "http://service:8000/health", "the service is asked whether it is ready first");
	const post = fetch.calls[1];
	assert.equal(post.url, "http://service:8000/run");
	assert.equal(post.headers.authorization, "Bearer service-token");
	assert.equal(post.headers["x-protocol-version"], String(PROTOCOL_VERSION));
	assert.deepEqual(post.body, { protocol: PROTOCOL_VERSION, jobId: JOB, kind: "judgment", prompt: "do it", detach: true, model: "m", timeoutMin: 30 });
	assert.match(s.out.stderr, /job 0123456789ab is queued on the job service/);
	assert.match(s.out.stderr, /lane=remote account=2/);
});

test("a production-role command never posts to its own service", async () => {
	const config = testConfig({ role: "production", remote: { url: "http://service:8000", tokenField: "TEST_SERVICE_TOKEN" }, keyPattern: "^NO_CREDIT_[A-Z]+$" });
	assert.equal(config.remote, null);
	const fetch = fakeFetch(() => assert.fail("no request"));
	const out = capture();
	const code = await main(["run", "--kind", "judgment", "--dry-run", "--json", "--", "p"], { config, deps: { vault: fakeVault(), env: {}, lockOpts, fetch, readPoolList: async () => null }, io: out.io });
	assert.equal(code, EXIT.NO_LANE);
	assert.equal(JSON.parse(out.stdout).steps.some((st) => st.lane === "remote"), false);
	assert.equal(fetch.calls.length, 0);
});

test("a repository job carries its repository and branch; a brief that pushes elsewhere is refused", async () => {
	const fetch = service({ "POST /run": json(202, { jobId: JOB }), [`GET /jobs/${JOB}`]: json(200, { jobId: JOB, exitCode: 0, result: "pushed" }) });
	const s = setup(fetch);
	assert.equal(await s.run(["run", "--kind", "judgment", "--repo", "app", "--branch", "feature/x", "--permission-mode", "acceptEdits", "--system", "/dev/null", "--", "fix it"]), EXIT.OK);
	assert.deepEqual([fetch.calls[1].body.repo, fetch.calls[1].body.branch, fetch.calls[1].body.permissionMode], ["app", "feature/x", "acceptEdits"]);
	assert.equal(fetch.calls[1].body.prompt, "fix it", "an empty system file adds nothing");
	const refused = setup(fetch);
	assert.equal(await refused.run(["run", "--kind", "judgment", "--repo", "app", "--branch", "feature/x", "--", "then git push origin main"]), EXIT.USAGE);
	assert.match(refused.out.stderr, /push to branch main/);
	assert.equal(otherBranchPushRefusal("push the fix to another branch", "b"), null, "prose is not a git push command");
	assert.equal(otherBranchPushRefusal("push it to branch release", "b"), null);
	assert.equal(otherBranchPushRefusal("never push to another branch. git push origin b", "b"), null);
	assert.equal(otherBranchPushRefusal("push to the branch and stop", "b"), null);
	assert.equal(otherBranchPushRefusal("git push -u origin HEAD", "b"), null);
});

test("a sentence that mentions git push is no command; a real command still is", () => {
	for (const prose of ["Do not run git push origin main in this job.", "Never git push to main.", "The git push origin main step is done by the engine.", "A git push to main is not allowed here."]) {
		assert.equal(otherBranchPushRefusal(prose, "feature/x"), null, prose);
	}
	for (const cmd of ["git push origin main", "$ git push origin main", "- git push origin main", "1. git push origin HEAD:main", "run `git push origin main`", "build && git push origin main", "then git push origin main"]) {
		assert.match(String(otherBranchPushRefusal(cmd, "feature/x")), /push to branch main/, cmd);
	}
});

test("a redirection after a push is not a branch name", () => {
	for (const tail of ["2>&1 | tail -3", "2>/dev/null", "> out.txt", ">out.txt", ">> out.txt", "&> out.txt", "< in.txt", "2> err.txt"]) {
		assert.equal(otherBranchPushRefusal(`git push origin HEAD:feature/x ${tail}`, "feature/x"), null, tail);
		assert.match(String(otherBranchPushRefusal(`git push origin HEAD:main ${tail}`, "feature/x")), /push to branch main/, tail);
	}
});

test("safeguards that only a local run honours are refused for the service, never dropped", () => {
	const j = (o) => remoteBlockReason({ kind: "judgment", ...o });
	assert.match(j({ denySettings: "/d.json" }), /cannot take --deny-settings/);
	assert.match(j({ disallowedTools: "Write" }), /cannot take/);
	assert.match(j({ envAllow: ["X"] }), /cannot take/);
	assert.match(j({ cwd: "/x" }), /--cwd names a folder/);
	assert.match(j({ permissionMode: "plan" }), /needs --repo/);
	assert.match(j({ allowedTools: "Read" }), /--allowed-tools or --add-dir/);
	assert.match(j({ timeoutMs: 121 * 60_000 }), /over 120 minutes/);
	assert.match(j({ noTools: true }), /cannot switch tools off/);
	assert.match(remoteBlockReason({ kind: "review" }), /takes only mechanical, judgment jobs/);
	assert.equal(j({ repo: "r", cwd: "/x", permissionMode: "plan" }), null);
});

test("a restarting, full or unreachable service is no lane; a new jobs's refusal is a failure", async () => {
	let n = 0;
	const draining = service({ "POST /run": () => (++n === 1 ? json(503, { draining: true }, { "retry-after": "2" }) : json(202, { jobId: JOB })), [`GET /jobs/${JOB}`]: json(200, { jobId: JOB, exitCode: 0, result: "ok" }) });
	assert.equal(await setup(draining).run(["run", "--kind", "judgment", "--", "p"]), EXIT.OK);
	const longDrain = setup(service({ "POST /run": json(503, { draining: true }, { "retry-after": "600" }) }));
	assert.equal(await longDrain.run(["run", "--kind", "judgment", "--", "p"]), EXIT.NO_LANE);
	assert.match(longDrain.out.stderr, /restarting/);
	const still = setup(service({ "POST /run": json(503, { draining: true }, { "retry-after": "1" }) }));
	await still.run(["run", "--kind", "judgment", "--", "p"]);
	assert.match(still.out.stderr, /still restarting/);
	const full = service({ "POST /run": json(429, {}, { "retry-after": "1" }) });
	const f = setup(full);
	assert.equal(await f.run(["run", "--kind", "judgment", "--", "p"]), EXIT.NO_LANE);
	assert.equal(full.calls.length, 5, "the health read, then three capacity retries");
	const noWait = setup(service({ "POST /run": json(429, {}) }));
	assert.equal(await noWait.run(["run", "--kind", "judgment", "--", "p"]), EXIT.NO_LANE);
	const down = setup(
		fakeFetch(() => {
			throw Object.assign(new Error("x"), { cause: { code: "ECONNREFUSED" } });
		}),
	);
	assert.equal(await down.run(["run", "--kind", "judgment", "--", "p"]), EXIT.NO_LANE);
	assert.match(down.out.stderr, /unreachable \(ECONNREFUSED\)/);
	const rejected = setup(service({ "POST /run": json(400, { error: "repo must be one of a, b" }) }));
	assert.equal(await rejected.run(["run", "--kind", "judgment", "--", "p"]), EXIT.FAILED);
	assert.match(rejected.out.stderr, /rejected the job: repo must be one of a, b/);
	const noId = setup(service({ "POST /run": json(202, {}) }));
	assert.equal(await noId.run(["run", "--kind", "judgment", "--", "p2"]), EXIT.SETTLED);
	const failedThere = setup(service({ "POST /run": json(202, { jobId: JOB }), [`GET /jobs/${JOB}`]: json(200, { jobId: JOB, exitCode: 1, reason: "tests failed" }) }));
	assert.equal(await failedThere.run(["run", "--kind", "judgment", "--", "p3"]), EXIT.FAILED, "a job that failed there with a reason is exit 1, never re-run here");
	const noToken = setup(service({}), devConfig(), {});
	assert.equal(await noToken.run(["run", "--kind", "judgment", "--", "p"]), EXIT.NO_LANE);
	assert.match(noToken.out.stderr, /token could not be read/);
});

test("a refused connection is asked again for 15 seconds, so a job sent while the service restarts is taken; a service still down is no lane", async () => {
	let n = 0;
	const back = fakeFetch((url, init) => {
		if ((init.method ?? "GET") === "POST" && ++n <= 2) throw Object.assign(new Error("x"), { cause: { code: "ECONNREFUSED" } });
		return new URL(url).pathname === "/run" ? json(202, { jobId: JOB }) : json(200, { jobId: JOB, exitCode: 0, result: "taken after the restart" });
	});
	const s = setup(back);
	assert.equal(await s.run(["run", "--kind", "judgment", "--", "p"]), EXIT.OK);
	assert.equal(s.out.stdout, "taken after the restart\n");
	assert.equal(n, 3, "two refusals, then the job is sent");
	let tries = 0;
	const down = setup(
		fakeFetch(() => {
			tries++;
			throw Object.assign(new Error("x"), { cause: { code: "ECONNREFUSED" } });
		}),
	);
	assert.equal(await down.run(["run", "--kind", "judgment", "--", "p"]), EXIT.NO_LANE);
	assert.equal(tries, 5, "the health read, the first try and three more, 5 seconds apart");
	let other = 0;
	const unknownHost = setup(
		fakeFetch(() => {
			other++;
			throw Object.assign(new Error("x"), { cause: { code: "ENOTFOUND" } });
		}),
	);
	assert.equal(await unknownHost.run(["run", "--kind", "judgment", "--", "p"]), EXIT.NO_LANE);
	assert.equal(other, 2, "the health read and one try: a host that cannot be found is not asked again");
});

test("an old client is told to rerun the installer", async () => {
	const s = setup(service({ "POST /run": json(426, { error: "protocol too old" }) }));
	assert.equal(await s.run(["run", "--kind", "judgment", "--", "p"]), EXIT.NO_LANE);
	assert.match(s.out.stderr, /rerun the installer/);
});

test("collect, wait and cancel by job id", async () => {
	let state = "running";
	const fetch = service({
		[`GET /jobs/${JOB}`]: () => (state === "running" ? json(202, {}) : state === "lost" ? json(404, {}) : state === "token" ? json(401, {}) : state === "other" ? json(502, { jobId: "other" }) : json(200, { jobId: JOB, exitCode: 0, result: "late answer", messages: [{ at: "t1", text: "hello" }] })),
		[`POST /jobs/${JOB}/cancel`]: () => json(200, { state: state === "done" ? "already-done" : "cancelled" }),
	});
	const go = async (argv) => {
		const s = setup(fetch);
		const code = await s.run(argv);
		return { code, out: s.out };
	};
	assert.equal((await go(["collect", JOB])).code, EXIT.PENDING);
	assert.equal((await go(["wait", JOB, "--batch-timeout", "1m"])).out.stdout, `job ${JOB} pending: collect with lanes collect ${JOB}\n`);
	assert.match((await go(["wait", JOB])).out.stdout, /pending-at-cap/);
	const pendingRec = JSON.parse((await go(["collect", JOB, "--json"])).out.stdout);
	assert.deepEqual([pendingRec.exit_code, pendingRec.collected, pendingRec.lane], [4, true, "remote"]);
	assert.deepEqual(JSON.parse((await go(["wait", "--json", `--batch-timeout=1m`, JOB])).out.stdout), { job_id: JOB, state: "pending", detail: null }, "flag=value, --json and the id in any position");
	assert.equal((await go(["cancel", JOB])).out.stdout, `job ${JOB} cancelled: its worker was stopped; its branch was left as it is\n`);
	assert.equal((await go(["message", JOB, "--", "please", "stop"])).code, EXIT.USAGE, "message is dropped: it is an unknown command");
	state = "done";
	const done = await go(["collect", JOB]);
	assert.equal(done.out.stdout, "late answer\n");
	assert.match(done.out.stderr, /message received t1: hello/);
	const doneRec = JSON.parse((await go(["collect", JOB, "--json"])).out.stdout);
	assert.equal(doneRec.result, "late answer");
	assert.deepEqual(doneRec.messages, [{ at: "t1", text: "hello" }]);
	assert.equal(JSON.parse((await go(["wait", JOB, "--json"])).out.stdout).state, "done");
	assert.match((await go(["wait", JOB])).out.stdout, /done: read it with lanes collect/);
	assert.equal(JSON.parse((await go(["cancel", JOB, "--json"])).out.stdout).state, "already-done");
	assert.match((await go(["cancel", JOB])).out.stdout, /already done/);
	state = "lost";
	assert.match((await go(["wait", JOB])).out.stdout, /lane-lost/);
	assert.equal(JSON.parse((await go(["wait", JOB, "--json"])).out.stdout).state, "lane-lost");
	assert.equal((await go(["collect", JOB])).code, EXIT.FAILED);
	state = "token";
	const tok = await go(["wait", JOB, "--batch-timeout", "1s"]);
	assert.equal(tok.code, EXIT.FAILED);
	assert.match(tok.out.stderr, /refused the token/);
});

test("job commands check their words and need the dev role", async () => {
	const s = setup(service({}));
	for (const argv of [["wait", "nope"], ["wait"], ["wait", JOB, JOB], ["wait", JOB, "--batch-timeout", "13h"], ["cancel", JOB, "--batch-timeout", "1m"]]) assert.equal(await s.run(argv), EXIT.USAGE, argv.join(" "));
	const prod = capture();
	assert.equal(await main(["cancel", JOB], { config: testConfig(), deps: { vault: fakeVault(), env: {}, lockOpts }, io: prod.io }), EXIT.USAGE);
	assert.match(prod.stderr, /not set up to reach/);
	const prodCollect = capture();
	assert.equal(await main(["collect", JOB], { config: testConfig(), deps: { vault: fakeVault(), env: {}, lockOpts }, io: prodCollect.io }), EXIT.USAGE);
	const down = setup(
		fakeFetch(() => {
			throw new Error("down");
		}),
	);
	assert.equal(await down.run(["cancel", JOB]), EXIT.FAILED);
	assert.match(down.out.stderr, /unreachable/);
	const answers = { 404: "no such job", 401: "refused the token", 500: "answered 500" };
	for (const [status, words] of Object.entries(answers)) {
		const c = setup(service({ [`POST /jobs/${JOB}/cancel`]: json(Number(status), {}) }));
		assert.equal(await c.run(["cancel", JOB]), EXIT.FAILED);
		assert.match(c.out.stderr, new RegExp(words));
	}
});

test("service answers become lane verdicts", () => {
	assert.equal(remoteVerdict(401, null).outcome, "unavailable");
	assert.equal(remoteVerdict(429, null).outcome, "unavailable");
	assert.equal(remoteVerdict(500, { error: "boom" }).detail, "the job service answered 500: boom");
	assert.equal(remoteVerdict(200, null).outcome, "unavailable");
	assert.match(remoteVerdict(200, { exitCode: 3, reason: "full" }).detail, /no lane with room \(full\)/);
	assert.match(remoteVerdict(200, { exitCode: 3 }).detail, /no lane with room$/);
	assert.match(remoteVerdict(200, { exitCode: 1 }).detail, /exit 1/);
	assert.equal(remoteVerdict(200, { exitCode: 0 }).text, "");
	assert.equal(KEY_A.length > 0, true);
});

test("an unreachable poll or a stray answer is asked again until the job's own answer comes", async () => {
	let n = 0;
	const fetch = fakeFetch((url) => {
		if (!url.includes("/jobs/")) return json(404, {});
		n++;
		if (n === 1) throw new Error("network changed");
		if (n === 2) return json(502, { error: "bad gateway" });
		return json(200, { jobId: JOB, exitCode: 0, result: "after a blip" });
	});
	const s = setup(fetch);
	assert.equal(await s.run(["collect", JOB, "--batch-timeout", "5m"]), EXIT.OK);
	assert.equal(s.out.stdout, "after a blip\n");
	assert.equal(n, 3);
});

test("a timeout after the request left is settled, never no lane", async () => {
	const s = setup(
		fakeFetch(() => {
			throw new DOMException("timed out", "TimeoutError");
		}),
	);
	assert.equal(await s.run(["run", "--kind", "judgment", "--", "timeout case"]), EXIT.SETTLED);
	assert.match(s.out.stderr, /may be running there/);
	const lost = setup(service({ "POST /run": json(202, { jobId: JOB }), [`GET /jobs/${JOB}`]: json(404, {}) }));
	assert.equal(await lost.run(["run", "--kind", "judgment", "--", "lost case"]), EXIT.SETTLED, "a lost job is an unknown outcome");
});

test("a timed-out or stopped request names the error, never its numeric code", async () => {
	const timedOut = setup(fakeFetch(() => { throw new DOMException("timed out", "TimeoutError"); }));
	await timedOut.run(["run", "--kind", "judgment", "--", "timeout name"]);
	assert.match(timedOut.out.stderr, /after the request left \(TimeoutError\)/);
	const stopped = setup(fakeFetch(() => { throw new DOMException("stopped", "AbortError"); }));
	await stopped.run(["run", "--kind", "judgment", "--", "stop name"]);
	assert.match(stopped.out.stderr, /after the request left \(stopped\)/);
	assert.doesNotMatch(timedOut.out.stderr + stopped.out.stderr, /\((20|23)\)/);
});

test("a 404 poll says when it was polled, so a lost job's time is not mistaken for the loss", async () => {
	const at = Date.parse("2026-11-16T10:00:00Z");
	const v = await pollJob({ fetch: service({ [`GET /jobs/${JOB}`]: json(404, {}) }), now: () => at, sleep: async () => {} }, { url: "http://service:8000", token: "t" }, JOB, at + 60_000);
	assert.equal(v.laneLost, true);
	assert.match(v.detail, / \(polled at 2026-11-16T10:00:00\.000Z\)$/);
});

test("an abort stops polling before a fetch and after a sleep, and a sleep that is not stubbed ends at once on the abort", async (t) => {
	const remote = { url: "http://service:8000", token: "t" };
	const running = () => service({ [`GET /jobs/${JOB}`]: json(202, {}) });
	const before = new AbortController();
	before.abort();
	const fetchBefore = running();
	assert.deepEqual(await pollJob({ fetch: fetchBefore, signal: before.signal }, remote, JOB, Date.now() + 60_000), { outcome: "error", jobId: JOB, aborted: true, detail: "stopped" });
	assert.equal(fetchBefore.calls.length, 0, "no request after the abort");
	const mid = new AbortController();
	const fetchMid = running();
	const v = await pollJob({ fetch: fetchMid, signal: mid.signal, sleep: async () => mid.abort() }, remote, JOB, Date.now() + 60_000);
	assert.equal(v.aborted, true);
	assert.equal(fetchMid.calls.length, 1, "no request after the sleep that the abort cut");
	const slow = new AbortController();
	// The sleep is a long poll wait, so only the abort can end it before the test times out. It starts when it listens for the abort.
	let asleep;
	const sleeping = new Promise((resolve) => (asleep = resolve));
	const listen = slow.signal.addEventListener.bind(slow.signal);
	t.mock.method(slow.signal, "addEventListener", (type, ...rest) => {
		listen(type, ...rest);
		if (type === "abort") asleep();
	});
	const poll = pollJob({ fetch: running(), signal: slow.signal }, remote, JOB, Date.now() + 120_000);
	await sleeping;
	slow.abort();
	assert.equal((await poll).aborted, true);
});

test("a SIGTERM during the wait before a resend sends the job no more: exit 10, with line 1 first", async () => {
	const at = "2026-11-16T10:00:01.000Z";
	for (const [label, refusal] of [
		["draining", () => new Response(JSON.stringify({ draining: true }), { status: 503, headers: { "retry-after": "5" } })],
		["at capacity", () => json(429, {})],
	]) {
		const ac = new AbortController();
		const fetch = service({ "POST /run": refusal });
		const out = capture();
		const deps = { vault: fakeVault({ values: { TEST_SERVICE_TOKEN: "service-token" } }), env: {}, lockOpts, fetch, sleep: async () => ac.abort(Object.assign(new Error("SIGTERM"), { at })), signal: ac.signal, readPoolList: async () => null };
		assert.equal(await main(["run", "--kind", "judgment", "--", `sigterm while ${label}`], { config: devConfig(), deps, io: out.io }), EXIT.REFUSED, label);
		assert.equal(fetch.calls.length, 2, `${label}: the health read and one send, no second send`);
		assert.equal(out.stderr.includes(`job failed: lanes got SIGTERM at ${at} (a host restart or its caller); stopped before any billable send`), true, out.stderr);
	}
});

test("a client that gets SIGTERM while it polls settles at exit 5 with line 1 alone", async () => {
	const at = "2026-11-16T10:00:01.000Z";
	const ac = new AbortController();
	const fetch = service({ "POST /run": json(202, { jobId: JOB }), [`GET /jobs/${JOB}`]: () => (ac.abort(Object.assign(new Error("SIGTERM"), { at })), json(202, {})) });
	const out = capture();
	const deps = { vault: fakeVault({ values: { TEST_SERVICE_TOKEN: "service-token" } }), env: {}, lockOpts, fetch, now: () => Date.parse("2026-11-16T10:00:00Z"), signal: ac.signal, readPoolList: async () => null };
	assert.equal(await main(["run", "--job-id", JOB, "--kind", "judgment", "--", "sigterm while polling"], { config: devConfig(), deps, io: out.io }), EXIT.SETTLED);
	assert.match(out.stderr, new RegExp(`\\[lanes\\] settled: lanes got SIGTERM at ${at.replaceAll(".", "\\.")} \\(a host restart or its caller\\)\\. It may be billed; do not re-run\\n`));
	assert.equal(fetch.calls.filter((c) => c.url.includes("/jobs/")).length, 1, "polling stopped at the abort");
});

test("a --repo job with a branch that is not pushed exits 2 before anything starts", async () => {
	const git = (answers) => async (cmd, args) => {
		const key = args.slice(2).join(" ");
		const hit = Object.entries(answers).find(([k]) => key.startsWith(k));
		return hit ? hit[1] : { code: 0, stdout: "0\n" };
	};
	const run = async (answers) => {
		const fetch = service({ "POST /run": json(202, { jobId: JOB }), [`GET /jobs/${JOB}`]: json(200, { jobId: JOB, exitCode: 0, result: "ok" }) });
		const out = capture();
		const code = await main(["run", "--job-id", JOB, "--kind", "judgment", "--repo", "app", "--branch", "b", "--cwd", "/clone", "--", "work"], { config: devConfig(), deps: { vault: fakeVault({ values: { TEST_SERVICE_TOKEN: "t" } }), env: {}, lockOpts, fetch, sleep: async () => {}, exec: git(answers) }, io: out.io });
		return { code, out, fetch };
	};
	const noUpstream = await run({ "rev-parse --abbrev-ref": { code: 128, stdout: "" } });
	assert.equal(noUpstream.code, EXIT.USAGE);
	assert.match(noUpstream.out.stderr, /has not been pushed \(no upstream\)/);
	assert.equal(noUpstream.fetch.calls.length, 0);
	assert.match((await run({ "rev-list": { code: 0, stdout: "2\n" } })).out.stderr, /not pushed yet/);
	assert.match((await run({ "rev-parse --is-inside-work-tree": { code: 128 } })).out.stderr, /not a git repository/);
	assert.equal((await run({ "rev-parse --verify": { code: 1 } })).code, EXIT.OK, "a branch only on the remote is fine");
	assert.equal((await run({})).code, EXIT.OK);
});

test("a --repo dry run gives the service's repository refusal", async () => {
	const go = async (repos) => {
		const s = setup(service({ "GET /repos": repos === "broken" ? json(500, {}) : json(200, { repos }) }));
		const code = await s.run(["run", "--kind", "judgment", "--repo", "app", "--branch", "b", "--dry-run", "--", "p"]);
		return { code, out: s.out };
	};
	const refused = await go(["web", "docs"]);
	assert.equal(refused.code, EXIT.FAILED);
	assert.match(refused.out.stderr, /repo must be one of web, docs/);
	assert.equal((await go(["app"])).code, EXIT.OK);
	assert.equal((await go("broken")).code, EXIT.OK, "a service with no /repos answer changes nothing");
	const down = setup(fakeFetch((u) => (u.endsWith("/repos") ? Promise.reject(new Error("down")) : json(200, {}))));
	assert.equal(await down.run(["run", "--kind", "judgment", "--repo", "app", "--branch", "b", "--dry-run", "--", "p"]), EXIT.OK);
	const noToken = setup(service({}), devConfig(), {});
	assert.equal(await noToken.run(["run", "--kind", "judgment", "--repo", "app", "--branch", "b", "--dry-run", "--", "p"]), EXIT.OK);
});

// Duties a caller needs from the job service: the caller's job id, local runs only for a job the service never
// acknowledged, and callers set to local only.
const roomy = { activeAccountNumber: 1, accounts: [{ number: 1, usageStatus: "ok", usage: { fiveHour: { pct: 1 }, sevenDay: { pct: 1 } } }] };

function localSetup(fetch, config = devConfig()) {
	const s = setup(fetch, config);
	const local = { runs: 0 };
	s.deps.readPoolList = async () => roomy;
	s.deps.lanes = { pool: async () => (local.runs++, { outcome: "ok", text: "local answer", account: 1 }) };
	return { ...s, local };
}

test("the caller makes the job id; the service gets it, and an id it has seen is never run again, there or here", async () => {
	const fetch = service({ "POST /run": json(409, { seen: true, jobId: JOB }) });
	const s = localSetup(fetch);
	assert.equal(await s.run(["run", "--kind", "judgment", "--", "p"]), EXIT.SETTLED);
	assert.equal(fetch.calls[1].body.jobId, JOB);
	assert.match(s.out.stderr, /already seen job 0123456789ab; read it with lanes collect 0123456789ab/);
	assert.equal(s.local.runs, 0, "a seen id never runs on this machine");
	const made = setup(service({ "POST /run": (init) => json(202, { jobId: JSON.parse(init.body).jobId }) }));
	await main(["run", "--kind", "judgment", "--", "p"], { config: devConfig(), deps: made.deps, io: made.out.io });
	assert.match(made.out.stderr, /job [0-9a-f]{12} is queued/, "with no --job-id the client makes one");
	assert.equal(await s.run(["run", "--job-id", "XYZ", "--kind", "judgment", "--", "p"]), EXIT.USAGE);
});

test("a job runs on this machine only when the service never acknowledged it", async () => {
	const down = localSetup(fakeFetch(() => { throw Object.assign(new Error("x"), { cause: { code: "ECONNREFUSED" } }); }));
	assert.equal(await down.run(["run", "--kind", "judgment", "--", "p"]), EXIT.OK);
	assert.equal(down.out.stdout, "local answer\n");
	const full = localSetup(service({ "POST /run": json(429, {}) }));
	assert.equal(await full.run(["run", "--kind", "judgment", "--", "p"]), EXIT.OK, "a service at capacity took nothing");
	assert.equal(full.local.runs, 1);
	const noLaneThere = localSetup(service({ "POST /run": json(202, { jobId: JOB }), [`GET /jobs/${JOB}`]: json(200, { jobId: JOB, exitCode: 3, reason: "no room" }) }));
	assert.equal(await noLaneThere.run(["run", "--kind", "judgment", "--", "p2"]), EXIT.FAILED);
	assert.equal(noLaneThere.local.runs, 0, "an acknowledged job is the service's");
	const lostAnswer = localSetup(fakeFetch((url) => { if (url.endsWith("/health")) return json(200, { ok: true }); throw Object.assign(new Error("x"), { name: "TimeoutError" }); }));
	assert.equal(await lostAnswer.run(["run", "--kind", "judgment", "--", "p3"]), EXIT.SETTLED);
	assert.equal(lostAnswer.local.runs, 0, "a request that left with no answer may be running there");
	assert.match(lostAnswer.out.stderr, /may be running there/);
	const repo = localSetup(fakeFetch(() => { throw Object.assign(new Error("x"), { cause: { code: "ECONNREFUSED" } }); }));
	assert.equal(await repo.run(["run", "--kind", "judgment", "--repo", "app", "--branch", "b", "--", "p4"]), EXIT.NO_LANE);
	assert.equal(repo.local.runs, 0, "a repository job runs only on the service");
});

test("a caller set to local only never sends a job to the service", async () => {
	const fetch = service({ "POST /run": json(202, { jobId: JOB }) });
	const s = localSetup(fetch, devConfig({ localOnlyCallers: ["nightly"] }));
	assert.equal(await s.run(["run", "--kind", "judgment", "--caller", "nightly:42", "--", "p"]), EXIT.OK);
	assert.equal(s.out.stdout, "local answer\n");
	assert.equal(fetch.calls.some((c) => c.url.endsWith("/run")), false);
	const plan = localSetup(fetch, devConfig({ localOnlyCallers: ["nightly"] }));
	await plan.run(["run", "--kind", "judgment", "--caller", "nightly", "--dry-run", "--json", "--", "p"]);
	const planned = JSON.parse(plan.out.stdout);
	assert.equal(planned.skipped[0], "remote: caller nightly runs only on this machine");
	assert.deepEqual(planned.steps, [{ lane: "pool", account: 1 }]);
	const other = localSetup(fetch, devConfig({ localOnlyCallers: ["nightly"] }));
	await other.run(["run", "--kind", "judgment", "--caller", "nightlyx", "--dry-run", "--json", "--", "p"]);
	assert.equal(JSON.parse(other.out.stdout).steps[0].lane, "remote", "only the name itself or <name>:... is local only");
});

test("a stop aborts a pending POST /run, and every other request to the service carries the stop signal too", async () => {
	const { runRemote, jobAction, remoteRepoRefusal, pollJob, serviceHealth } = await import("../../src/engine/remote.mjs");
	const stop = new AbortController();
	const seen = [];
	// The service never answers: each request ends only when its signal aborts.
	const fetch = (url, init) => {
		seen.push({ path: new URL(url).pathname, signal: init.signal });
		return new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true }));
	};
	const d = { config: devConfig(), keyWalk: { named: async () => "service-token" }, fetch, signal: stop.signal, sleep: async () => {} };
	const pending = [runRemote({ job: { kind: "judgment", prompt: "p", jobId: JOB }, d }), jobAction(d, { url: "http://service:8000", token: "t" }, JOB, "cancel"), remoteRepoRefusal({ repo: "r" }, d), pollJob(d, { url: "http://service:8000", token: "t" }, JOB, Date.now() + 60_000), serviceHealth("http://service:8000", fetch, stop.signal)];
	await new Promise((r) => setImmediate(r));
	assert.deepEqual(seen.map((s) => s.path).sort(), ["/health", `/jobs/${JOB}`, `/jobs/${JOB}/cancel`, "/repos", "/run"]);
	stop.abort(new Error("SIGTERM"));
	for (const s of seen) assert.equal(s.signal.aborted, true, `the stop aborts ${s.path} at once, not after the poll timeout`);
	const [run, action, repos, poll, health] = await Promise.all(pending);
	assert.equal(run.jobId, JOB, "a stopped POST /run may have left: the job is settled, read it with collect");
	assert.match(action.error, /unreachable/);
	assert.equal(repos, null);
	assert.equal(poll.aborted, true, "a stopped poll ends as stopped");
	assert.deepEqual(health, { reachable: false, draining: false }, "a stopped health request ends at once as not reachable");
});
