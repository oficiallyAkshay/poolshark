import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "../../src/engine/cli.mjs";
import { EXIT } from "../../src/engine/settings.mjs";
import { capture, fakeFetch, fakeVault, json, lockOpts, preSocket, testConfig } from "./fixtures/helpers.mjs";

const JOB = "0123456789ab";
const config = () => testConfig({ role: "dev", remote: { urls: ["http://one:8000", "http://two:8000"], tokenField: "TEST_SERVICE_TOKEN" }, keyPattern: "^NO_CREDIT_[A-Z]+$", sources: { codex: { type: "codex-logins", logins: [] } } });

function run(handler, argv = ["run", "--kind", "judgment", "--", "p"]) {
	const out = capture();
	const clock = { t: Date.parse("2026-11-16T10:00:00Z") };
	const fetch = fakeFetch(handler);
	const deps = { vault: fakeVault({ values: { TEST_SERVICE_TOKEN: "t" } }), env: {}, lockOpts, fetch, now: () => clock.t, sleep: async (ms) => (clock.t += ms), readPoolList: async () => null };
	return main(["run", "--job-id", JOB, ...argv.slice(1)], { config: config(), deps, io: out.io }).then((code) => ({ code, out, fetch }));
}

const answer = (host) => (url, init) => {
	const u = new URL(url);
	if (u.pathname === "/run") return json(202, { jobId: JOB });
	return json(200, { jobId: JOB, exitCode: 0, result: `from ${host}`, steps: [{ at: "x", step: "running" }, { at: "y", step: "done" }] });
};

test("a lost service machine: the job goes to the next listed machine, once", async () => {
	const { code, out, fetch } = await run((url, init) => {
		if (new URL(url).host === "one:8000") throw preSocket("ECONNREFUSED");
		return answer("two")(url, init);
	});
	assert.equal(code, EXIT.OK);
	assert.equal(out.stdout, "from two\n");
	const posts = fetch.calls.filter((c) => new URL(c.url).pathname === "/run");
	assert.deepEqual(posts.map((c) => new URL(c.url).host), ["one:8000", "two:8000"]);
	assert.match(out.stderr, /job 0123456789ab: done/, "the steps are told as they come");
});

test("a full machine, then a machine that has room", async () => {
	const { code, out } = await run((url, init) => (new URL(url).host === "one:8000" ? json(429, { code: "machine-busy", error: "the machine is over its load limit" }, { "retry-after": "30" }) : answer("two")(url, init)));
	assert.equal(code, EXIT.OK);
	assert.equal(out.stdout, "from two\n");
});

test("a machine that took the job is never swapped for another one when it goes away", async () => {
	const { code, fetch } = await run((url, init) => {
		const u = new URL(url);
		if (u.pathname === "/run") return json(202, { jobId: JOB });
		if (u.host === "one:8000") throw preSocket("ECONNREFUSED");
		return json(200, { jobId: JOB, exitCode: 0, result: "x" });
	});
	assert.notEqual(code, EXIT.OK);
	assert.equal(fetch.calls.filter((c) => new URL(c.url).pathname === "/run").length, 1, "the id is sent to one machine only");
});

test("a wrong token on every machine names the token, and the job runs nowhere", async () => {
	const { code, out } = await run(() => json(401, { error: "the token is wrong" }));
	assert.equal(code, EXIT.NO_LANE);
	assert.match(out.stderr, /refused the token/);
	assert.match(out.stderr, /1 other service machine/);
});

test("the same job id sent twice is refused by the machine that saw it and never run again", async () => {
	const { code, out, fetch } = await run(() => json(409, { seen: true, jobId: JOB }));
	assert.equal(code, EXIT.SETTLED);
	assert.match(out.stderr, /already seen job/);
	assert.equal(fetch.calls.filter((c) => new URL(c.url).pathname === "/run").length, 1, "a seen id is not tried on the next machine");
});

test("a Codex job goes only to the machine whose health lists codex", async () => {
	const { code, out, fetch } = await run(
		(url, init) => {
			const u = new URL(url);
			if (u.pathname === "/health") return u.host === "one:8000" ? json(429, { ok: false }) : json(200, { ok: true, providers: ["claude", "codex"] });
			if (u.pathname === "/run") return u.host === "one:8000" ? json(422, { error: "provider codex is not run here" }) : json(202, { jobId: JOB });
			return answer("two")(url, init);
		},
		["run", "--provider", "codex", "--kind", "judgment", "--", "p"],
	);
	assert.equal(code, EXIT.OK);
	assert.equal(out.stdout, "from two\n");
	assert.deepEqual(fetch.calls.filter((c) => new URL(c.url).pathname === "/run").map((c) => new URL(c.url).host), ["two:8000"]);
});
