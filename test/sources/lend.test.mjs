import test, { mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createLinearGroups } from "../../src/sources/linear-groups.mjs";
import { createEnvSecrets } from "../../src/secret-adapters/env.mjs";
import { LendError, appendLendRecord, lend, report, runLend, runReport, mintLinearToken, parseResetAt, MAX_LEASE_MS } from "../../src/sources/lend.mjs";
import { tmpDir } from "../support/tmp.mjs";

const fallback = { groups: { pages: ["PAGEAPP1", "PAGEAPP2"], workers: ["WORKAPP1"] }, default: "pages", workerGroups: ["workers"] };

function rig(fn, { mint } = {}) {
	const dir = tmpDir("lend");
	const clock = { t: Date.parse("2026-12-01T10:00:00Z") };
	const groups = createLinearGroups({ file: "", fallback, now: () => clock.t });
	const minted = [];
	const deps = {
		groups,
		secrets: createEnvSecrets({ env: {} }),
		stateFile: path.join(dir, "state", "leases.json"),
		now: () => clock.t,
		mint: mint ?? (async (app) => (minted.push(app), { token: `tok-${app}`, expiresInMs: 7_200_000 })),
	};
	return Promise.resolve(fn({ deps, clock, minted, dir })).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

test("lend returns one JSON line: app, secret, lease id, lease end capped at one hour", () =>
	rig(async ({ deps, clock }) => {
		const line = await runLend([], deps);
		assert.ok(!line.includes("\n"));
		const j = JSON.parse(line);
		assert.deepEqual(Object.keys(j).sort(), ["app", "lease", "lease_ends_at", "secret"]);
		assert.equal(j.app, "pageapp1");
		assert.equal(j.secret, "tok-PAGEAPP1");
		assert.match(j.lease, /^[0-9a-f]{16}$/);
		assert.equal(j.lease_ends_at, new Date(clock.t + MAX_LEASE_MS).toISOString(), "a two-hour token still ends the lease in one hour");
	}));

test("a token that expires sooner ends the lease sooner", () =>
	rig(async ({ deps, clock }) => {
		const j = await lend("pages", { ...deps, mint: async () => ({ token: "t", expiresInMs: 600_000 }) });
		assert.equal(j.lease_ends_at, new Date(clock.t + 600_000).toISOString());
	}));

test("two parallel lends keep both leases", () =>
	rig(async ({ deps }) => {
		const slow = async (app) => (await new Promise((r) => setTimeout(r, 20)), { token: `t-${app}`, expiresInMs: 600_000 });
		const lends = await Promise.all(Array.from({ length: 6 }, () => lend("pages", { ...deps, mint: slow })));
		const kept = Object.keys(JSON.parse(fs.readFileSync(deps.stateFile, "utf8")).leases);
		assert.equal(new Set(lends.map((l) => l.lease)).size, 6);
		for (const l of lends) assert.ok(kept.includes(l.lease), "every lease is in the state file");
	}));

test("a lend and a report at once keep both writes", () =>
	rig(async ({ deps, clock }) => {
		const a = await lend("pages", deps);
		const [b] = await Promise.all([lend("pages", deps), report(a.lease, { remaining: 7, resetAt: clock.t + 60_000 }, deps)]);
		const st = JSON.parse(fs.readFileSync(deps.stateFile, "utf8"));
		assert.ok(b.lease in st.leases && a.lease in st.leases);
		assert.equal(st.budgets.PAGEAPP1.remaining, 7);
	}));

test("a lend with no app that can mint is a LendError with exit 3; an unknown column is exit 2", () =>
	rig(async ({ deps }) => {
		await assert.rejects(lend("pages", { ...deps, mint: async () => { throw new Error("down"); } }), (e) => e instanceof LendError && e.exitCode === 3);
		await assert.rejects(lend("nope", deps), (e) => e instanceof LendError && e.exitCode === 2);
	}));

test("report refuses an expired lease, a fractional or negative number and a usage fault, all with exit 2", () =>
	rig(async ({ deps, clock }) => {
		const l = await lend("pages", { ...deps, mint: async () => ({ token: "t", expiresInMs: 600_000 }) });
		const code = (e) => e instanceof LendError && e.exitCode === 2;
		await assert.rejects(report(l.lease, { remaining: 1.5, resetAt: "2026-12-01T11:00:00Z" }, deps), code);
		clock.t += 600_000;
		await assert.rejects(report(l.lease, { remaining: 1, resetAt: "2026-12-01T11:00:00Z" }, deps), (e) => code(e) && /expired lease/.test(e.message));
		await assert.rejects(report("nolease", { remaining: 1, resetAt: "2026-12-01T11:00:00Z" }, deps), code);
		await assert.rejects(runReport(["x"], deps), code);
	}));

test("report records the budget and the next lend prefers the app with most budget left", () =>
	rig(async ({ deps, clock }) => {
		const a = await lend("pages", deps);
		const b = await lend("pages", deps);
		assert.equal(a.app, "pageapp1");
		assert.equal(b.app, "pageapp1", "unknown budgets keep the config order");
		await assert.rejects(runReport([a.lease, "--remaining", "10", "--remaining=11", "--reset-at", "2030-01-01T00:00:00Z"], deps), /usage/);
		assert.equal(JSON.parse(await runReport([a.lease, "--remaining=10", `--reset-at=${new Date(clock.t + 60_000).toISOString()}`], deps)).remaining, 10);
		const out = JSON.parse(await runReport([a.lease, "--remaining", "10", "--reset-at", new Date(clock.t + 60_000).toISOString()], deps));
		assert.equal(out.name, "pageapp1");
		assert.equal(out.remaining, 10);
		const c = await lend("pages", deps);
		assert.equal(c.app, "pageapp2", "the first has 10 left, the second is unknown and ranks first");
		await report(c.lease, { remaining: 4000, resetAt: String((clock.t + 60_000) / 1000) }, deps);
		await report(a.lease, { remaining: 20, resetAt: clock.t + 60_000 }, deps);
		assert.equal((await lend("pages", deps)).app, "pageapp2", "most budget first");
		await report(c.lease, { remaining: 5, resetAt: clock.t + 60_000 }, deps);
		assert.equal((await lend("pages", deps)).app, "pageapp1");
		clock.t += 120_000;
		assert.equal((await lend("pages", deps)).app, "pageapp1", "after the reset time the old reading no longer counts");
	}));

test("an app that cannot mint is skipped; none left is an error naming why", () =>
	rig(async ({ deps }) => {
		const mint = async (app) => {
			if (app === "PAGEAPP1") throw new Error("token refused for pageapp1: 401");
			return { token: "t", expiresInMs: 1000 };
		};
		assert.equal((await lend("pages", { ...deps, mint })).app, "pageapp2");
		await assert.rejects(lend("pages", { ...deps, mint: async () => { throw new Error("down"); } }), /no app can lend in pages: down; down/);
	}));

test("an unknown column and bad report input are refused", () =>
	rig(async ({ deps }) => {
		await assert.rejects(lend("nope", deps), /unknown column: nope/);
		await assert.rejects(runReport(["x"], deps), /usage/);
		await assert.rejects(report("nolease", { remaining: 1, resetAt: "2026-12-01T11:00:00Z" }, deps), /unknown lease/);
		const l = await lend("pages", deps);
		await assert.rejects(report(l.lease, { remaining: -1, resetAt: "2026-12-01T11:00:00Z" }, deps), /remaining/);
		await assert.rejects(report(l.lease, { remaining: 1, resetAt: "soon" }, deps), /reset-at/);
	}));

test("the worker group lends its own apps; a page column never lends a worker app", () =>
	rig(async ({ deps, minted }) => {
		assert.equal((await lend("workers", deps)).app, "workapp1");
		await lend("pages", deps);
		assert.deepEqual(minted, ["WORKAPP1", "PAGEAPP1"]);
	}));

test("state file is private and an old lease is dropped", () =>
	rig(async ({ deps, clock }) => {
		const l = await lend("pages", deps);
		assert.equal(fs.statSync(deps.stateFile).mode & 0o077, 0);
		clock.t += 3 * MAX_LEASE_MS;
		await lend("pages", deps);
		assert.ok(!(l.lease in JSON.parse(fs.readFileSync(deps.stateFile, "utf8")).leases));
	}));

test("parseResetAt reads ISO, epoch seconds and epoch milliseconds", () => {
	assert.equal(parseResetAt("2026-12-01T10:00:00Z"), 1796119200000);
	assert.equal(parseResetAt("1796119200"), 1796119200000);
	assert.equal(parseResetAt("1796119200000"), 1796119200000);
	assert.ok(Number.isNaN(parseResetAt("soon")));
});

test("mintLinearToken gives its request a timeout signal, so a stalled endpoint ends in an error", async () => {
	const secrets = createEnvSecrets({ env: { LINEAR_TESTAPP_CLIENT_ID: "id", LINEAR_TESTAPP_CLIENT_SECRET: "sec" } });
	let signal;
	// A fetch that never answers until its signal aborts: only the timeout ends the wait.
	const f = (u, init) =>
		new Promise((resolve, reject) => {
			signal = init.signal;
			signal.addEventListener("abort", () => reject(signal.reason), { once: true });
		});
	const timeout = mock.method(AbortSignal, "timeout", () => {
		const c = new AbortController();
		setTimeout(() => c.abort(new Error("timed out")), 5);
		return c.signal;
	});
	try {
		await assert.rejects(mintLinearToken("TESTAPP", { secrets, fetch: f, url: "https://tokens.example.test/token" }), /timed out/);
	} finally {
		timeout.mock.restore();
	}
	assert.ok(signal instanceof AbortSignal, "the request carries an abort signal");
	assert.equal(timeout.mock.calls[0].arguments[0], 10_000);
});

test("mintLinearToken posts client credentials and reads the expiry; a refusal or missing secret throws", async () => {
	const url = "https://tokens.example.test/token";
	const secrets = createEnvSecrets({ env: { LINEAR_TESTAPP_CLIENT_ID: "id", LINEAR_TESTAPP_CLIENT_SECRET: "sec" } });
	const seen = [];
	const f = async (u, init) => (seen.push({ url: u, body: String(init.body) }), { ok: true, status: 200, json: async () => ({ access_token: "abc", expires_in: 100 }) });
	assert.deepEqual(await mintLinearToken("TESTAPP", { secrets, fetch: f, url }), { token: "abc", expiresInMs: 100_000 });
	assert.equal(seen[0].url, url);
	assert.match(seen[0].body, /grant_type=client_credentials/);
	assert.match(seen[0].body, /client_id=id/);
	await assert.rejects(mintLinearToken("NOBODY", { secrets, fetch: f, url }), /no client id and secret for nobody/);
	await assert.rejects(mintLinearToken("TESTAPP", { secrets, fetch: async () => ({ ok: false, status: 401 }), url }), /token refused for testapp: 401/);
	await assert.rejects(mintLinearToken("TESTAPP", { secrets, fetch: async () => ({ ok: true, json: async () => ({}) }), url }), /no token/);
	const noExpiry = await mintLinearToken("TESTAPP", { secrets, fetch: async () => ({ ok: true, json: async () => ({ access_token: "z" }) }), url });
	assert.equal(noExpiry.expiresInMs, MAX_LEASE_MS);
	await assert.rejects(mintLinearToken("TESTAPP", { secrets, fetch: f }), /no token endpoint/);
	const viaEnv = createEnvSecrets({ env: { LINEAR_TESTAPP_CLIENT_ID: "id", LINEAR_TESTAPP_CLIENT_SECRET: "sec", LINEAR_TOKEN_URL: url } });
	await mintLinearToken("TESTAPP", { secrets: viaEnv, fetch: f });
	assert.equal(seen.at(-1).url, url);
});

const writeFallback = { groups: { "github-reads": ["READER"], "github-merges": ["MERGER"] }, default: "github-reads", write: ["github-merges"] };

function writeRig(fn) {
	const dir = tmpDir("lend-write");
	const clock = { t: Date.parse("2026-12-22T10:00:00Z") };
	const calls = [];
	const records = [];
	const deps = {
		groups: createLinearGroups({ file: "", fallback: writeFallback, now: () => clock.t }),
		secrets: createEnvSecrets({ env: {} }),
		stateFile: path.join(dir, "leases.json"),
		now: () => clock.t,
		mint: async (app, _s, scope) => (calls.push({ app, scope }), { token: `ghs_secret_${app}`, expiresInMs: 3_600_000 }),
		record: (r) => records.push(r),
	};
	return Promise.resolve(fn({ deps, calls, records, dir, clock })).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

test("a lend with no group name never returns a write group, even when the fallback names it the default", () =>
	writeRig(async ({ deps, calls }) => {
		assert.equal((await lend(undefined, deps)).app, "reader");
		assert.deepEqual(calls.map((c) => c.app), ["READER"]);
		const only = createLinearGroups({ file: "", fallback: { groups: { "github-merges": ["MERGER"] }, default: "github-merges", write: ["github-merges"] } });
		await assert.rejects(lend(undefined, { ...deps, groups: only }), (e) => e instanceof LendError && e.exitCode === 2 && /lent only by name/.test(e.message));
		assert.equal(calls.length, 1, "the write group's app was never asked for a token");
	}));

test("a write group is refused with no repository, and with no caller; nothing is minted", () =>
	writeRig(async ({ deps, calls, records }) => {
		await assert.rejects(lend("github-merges", deps, { caller: "engine" }), (e) => e instanceof LendError && e.exitCode === 2 && /--repo/.test(e.message));
		await assert.rejects(lend("github-merges", deps, { caller: "engine", repositories: [] }), /--repo/);
		await assert.rejects(lend("github-merges", deps, { repositories: ["owner/scratch"] }), (e) => e.exitCode === 2 && /--caller/.test(e.message));
		assert.equal(calls.length, 0);
		assert.equal(records.length, 0);
		await assert.rejects(runLend(["github-merges", "--caller", "engine"], deps), /--repo/);
	}));

test("a write lend asks the mint for the named repositories and permissions only", () =>
	writeRig(async ({ deps, calls }) => {
		const j = JSON.parse(await runLend(["github-merges", "--repo", "owner/scratch,owner/other", "--permissions", "contents=write,pull_requests=write", "--caller", "engine"], deps));
		assert.equal(j.app, "merger");
		assert.deepEqual(calls, [{ app: "MERGER", scope: { repositories: ["owner/scratch", "owner/other"], permissions: { contents: "write", pull_requests: "write" } } }]);
		await lend("github-reads", deps);
		assert.deepEqual(calls[1].scope, {}, "a read group's mint is asked for nothing narrower");
	}));

test("a repository, a permission or a caller that is not a name is refused before anything is minted", () =>
	writeRig(async ({ deps, calls }) => {
		for (const bad of [["--repo", "a/b/c"], ["--repo", "x y"], ["--permissions", "contents=admin"], ["--permissions", "contents"], ["--caller", "a b"], ["--bogus", "1"]]) {
			await assert.rejects(runLend(["github-merges", ...bad], deps), (e) => e instanceof LendError && e.exitCode === 2, bad.join(" "));
		}
		assert.equal(calls.length, 0);
	}));

test("the lend record names caller, group, repositories and time, and neither it nor the state file nor any record holds the token", () =>
	writeRig(async ({ deps, records, dir }) => {
		const logFile = path.join(dir, "lend-log.jsonl");
		const withFile = { ...deps, record: (r) => (records.push(r), appendLendRecord(logFile, r)) };
		const j = await lend("github-merges", withFile, { caller: "engine", repositories: ["owner/scratch"], permissions: { contents: "write" } });
		assert.equal(j.secret, "ghs_secret_MERGER");
		assert.equal(records.length, 1);
		assert.deepEqual(records[0], { at: "2026-12-22T10:00:00.000Z", event: "lend", group: "github-merges", app: "merger", caller: "engine", repositories: ["owner/scratch"], permissions: { contents: "write" }, lease: j.lease });
		for (const text of [JSON.stringify(records), fs.readFileSync(logFile, "utf8"), fs.readFileSync(deps.stateFile, "utf8")]) assert.ok(!text.includes("ghs_secret"), "no token in a record or the state file");
		assert.equal(fs.statSync(logFile).mode & 0o077, 0);
	}));

test("a failed mint of a write lend records nothing", () =>
	writeRig(async ({ deps, records }) => {
		const mint = async () => {
			throw new Error("token refused for merger: 422");
		};
		await assert.rejects(lend("github-merges", { ...deps, mint }, { caller: "engine", repositories: ["owner/scratch"] }), (e) => e.exitCode === 3);
		assert.equal(records.length, 0);
	}));

test("with every app of the group spent, lend gives no token and names the time the first has room again", () =>
	rig(async ({ deps, clock, minted }) => {
		const a = await lend("pages", deps);
		await report(a.lease, { remaining: 0, resetAt: clock.t + 3_000_000 }, deps);
		const b = await lend("pages", deps);
		await report(b.lease, { remaining: 0, resetAt: clock.t + 1_800_000 }, deps);
		minted.length = 0;
		await assert.rejects(lend("pages", deps), (e) => {
			assert.ok(e instanceof LendError);
			assert.equal(e.exitCode, 3);
			assert.ok(e.message.includes(`until ${new Date(clock.t + 1_800_000).toISOString()} (until_epoch=${(clock.t + 1_800_000) / 1000})`), e.message);
			return true;
		});
		assert.deepEqual(minted, [], "no token is minted for a spent app");
	}));

test("one spent app is passed over; after the reset time the next lend uses it again", () =>
	rig(async ({ deps, clock }) => {
		const a = await lend("pages", deps);
		await report(a.lease, { remaining: 0, resetAt: clock.t + 600_000 }, deps);
		assert.equal((await lend("pages", deps)).app, "pageapp2");
		const b = await lend("pages", deps);
		await report(b.lease, { remaining: 0, resetAt: clock.t + 900_000 }, deps);
		await assert.rejects(lend("pages", deps), LendError);
		clock.t += 600_001;
		assert.equal((await lend("pages", deps)).app, "pageapp1", "the first app has room again");
	}));

/** A rig with a GitHub App group that reads, one that writes, and the default Linear group. */
function keepRig(fn) {
	const groups = createLinearGroups({ file: "", fallback: { groups: { "github-reads": ["READ1", "READ2"], pages: ["PAGEAPP1"] }, default: "pages" } });
	return rig(async ({ deps, clock, dir }) => {
		let n = 0;
		const asked = [];
		const d = { ...deps, groups, mint: async (app) => ({ token: `tok-${app}-${++n}`, expiresInMs: 3_600_000 }), works: async (t) => (asked.push(t), true) };
		await fn({ deps: d, clock, asked, minted: () => n, kept: path.join(dir, "state", "lend-kept.json") });
	});
}
const MIN = 60_000;

test("a program that lends again with the same --keep name gets the token it had; another name or none gets its own", () =>
	keepRig(async ({ deps, clock, asked, minted, kept }) => {
		const lendNow = async (...argv) => JSON.parse(await runLend(["github-reads", ...argv], deps));
		const first = await lendNow("--keep", "engine");
		clock.t += 20 * MIN;
		assert.deepEqual(await lendNow("--keep", "engine"), first, "the same token, lease and end");
		assert.deepEqual(asked, [first.secret], "GitHub was asked whether it still takes it");
		assert.notEqual((await lendNow("--keep", "other")).secret, first.secret);
		assert.notEqual((await lendNow()).secret, first.secret);
		assert.equal(minted(), 3);
		assert.equal(fs.statSync(kept).mode & 0o777, 0o600, "for this user only");
		assert.ok(!fs.readFileSync(deps.stateFile, "utf8").includes(first.secret), "the lease file holds no token");
		await report(first.lease, { remaining: 4000, resetAt: clock.t + 30 * MIN }, deps);
		assert.deepEqual(await lendNow("--keep", "engine"), first, "a report of plenty left changes nothing");
	}));

test("a kept token near its end, refused by GitHub, or of an app low on calls is replaced by a new one", () =>
	keepRig(async ({ deps, clock }) => {
		const again = (more = {}) => lend("github-reads", { ...deps, ...more }, { keep: "engine" });
		const a = await again();
		clock.t += 51 * MIN;
		const b = await again();
		assert.notEqual(b.secret, a.secret, "nine minutes left");
		const c = await again({ works: async () => false });
		assert.notEqual(c.secret, b.secret, "GitHub refuses it");
		const d = await again({ works: async () => { throw new Error("no answer"); } });
		assert.notEqual(d.secret, c.secret, "GitHub cannot be asked");
		assert.equal((await again()).secret, d.secret);
		await report(d.lease, { remaining: 499, resetAt: clock.t + 30 * MIN }, deps);
		const e = await again();
		assert.notEqual(e.secret, d.secret, "its app is low");
		assert.notEqual(e.app, d.app);
	}));

test("--keep is refused for a Linear group, a write group and a bad name", () =>
	keepRig(async ({ deps }) => {
		const usage = (e) => e instanceof LendError && e.exitCode === 2;
		await assert.rejects(runLend(["pages", "--keep", "engine"], deps), usage);
		await assert.rejects(runLend(["github-reads", "--keep", "two words"], deps), usage);
		const groups = { ...deps.groups, apps: () => ["READ1"], isWrite: () => true, defaultGroup: () => "pages" };
		await assert.rejects(runLend(["github-reads", "--repo", "a/b", "--caller", "engine", "--keep", "engine"], { ...deps, groups }), usage);
	}));
