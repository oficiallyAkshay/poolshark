import assert from "node:assert/strict";
import { test } from "node:test";
import { parseRunArgs } from "../../src/engine/args.mjs";
import { createKeyWalk } from "../../src/engine/keys.mjs";
import { planLanes } from "../../src/engine/planner.mjs";
import { runJob } from "../../src/engine/router.mjs";
import { ConfigError, DEFAULT_COLUMN, EXIT, loadConfig } from "../../src/engine/settings.mjs";
import { KEY_A, KEY_B, apiError, fakeFetch, fakeVault, lockOpts, rawConfig, testConfig, tmpDir } from "./fixtures/helpers.mjs";

const keys = { source: "vault", keys: [{ id: KEY_A }, { id: KEY_B }] };
const acct = (n, five, seven) => ({ number: n, usageStatus: "ok", usage: { fiveHour: { pct: five, resetsAt: "r5" }, sevenDay: { pct: seven, resetsAt: "r7" } } });
const roomy = { activeAccountNumber: 1, accounts: [acct(1, 10, 20)] };
const dry = { activeAccountNumber: 1, accounts: [acct(1, 99, 99)] };
const lanesOf = (p) => p.steps.map((s) => s.lane);
const plan = (over = {}, config = testConfig()) => planLanes({ config, job: { kind: "mechanical" }, keys, poolList: roomy, ...over });

const col = (...kinds) => ({ tiers: kinds.map((kind) => ({ kind })) });
const badConfig = (over, field) => assert.throws(() => loadConfig(rawConfig(tmpDir(), over)), (e) => e instanceof ConfigError && e.field === field && /^config /.test(e.message));

test("the default Claude column is credit keys, then the pool, then a reset", () => {
	assert.equal(DEFAULT_COLUMN, "claude-text");
	assert.deepEqual(testConfig().columns[DEFAULT_COLUMN], [{ kind: "credit-keys" }, { kind: "pool", source: "claude-accounts" }, { kind: "reset", source: "claude-accounts" }]);
	assert.deepEqual(Object.keys(testConfig().columns), ["claude-text", "claude-agent", "linear-pages", "linear-workers"]);
});

test("kindColumns names the column a kind runs in; a job's own column wins; an unknown column is refused at load", () => {
	const config = testConfig({ columns: { "pool-first": col("pool", "credit-keys") }, kindColumns: { mechanical: "pool-first" } });
	assert.deepEqual(lanesOf(plan({}, config)), ["pool", "credit"]);
	assert.deepEqual(lanesOf(plan({ job: { kind: "mechanical", column: DEFAULT_COLUMN } }, config)), ["credit", "pool"]);
	badConfig({ kindColumns: { mechanical: "nope" } }, "kindColumns.mechanical");
	badConfig({ kindColumns: { Mech: DEFAULT_COLUMN } }, "kindColumns.Mech");
});

test("a lend column plans no run step and says to use lend; a lend tier never mixes with another tier", () => {
	const p = plan({ job: { kind: "mechanical", column: "linear-pages" } });
	assert.deepEqual(p.steps, []);
	assert.match(p.skipped[0], /lends keys: use poolshark lend linear-pages/);
	badConfig({ sources: { g: { type: "app-group" } }, columns: { mix: { tiers: [{ kind: "lend", source: "g" }, { kind: "pool" }] } } }, "columns.mix");
});

test("the config load check refuses each fault with one line naming the field (C-CFG-4)", () => {
	badConfig({ columns: { a: { tiers: [{ kind: "teleport" }] } } }, "columns.a");
	badConfig({ columns: { a: { tiers: [{ kind: "pool", source: "ghost" }] } } }, "columns.a.tiers");
	badConfig({ columns: { a: { tiers: [] } } }, "columns.a.tiers");
	badConfig({ sources: { s: { type: "mystery" } } }, "sources.s.type");
	badConfig({ sources: { s: { type: "claude-accounts", accountsCommand: "rel/accounts" } } }, "sources.s.accountsCommand");
	badConfig({ sources: { s: { type: "app-group", file: "g.json" } } }, "sources.s.file");
	badConfig({ sources: { s: { type: "app-group", apps: [{ name: "a", secret: "lower" }] } } }, "sources.s.apps");
	const org = { name: "o", adminKey: "ADMIN_O", planUsd: 100, grantDay: 5, keys: ["KEY_O"] };
	const credit = (o) => ({ sources: { c: { type: "console-credit", orgs: [o] } } });
	badConfig(credit({ ...org, adminKey: "bad key" }), "sources.c.orgs[0].adminKey");
	badConfig(credit({ ...org, keys: ["bad key"] }), "sources.c.orgs[0].keys");
	badConfig(credit({ ...org, planUsd: -1 }), "sources.c.orgs[0].planUsd");
	assert.doesNotThrow(() => loadConfig(rawConfig(tmpDir(), credit({ ...org, planUsd: 0 }))), "an org with no paid plan loads");
	badConfig(credit({ ...org, grantDay: 32 }), "sources.c.orgs[0].grantDay");
	badConfig(credit({ ...org, grantDay: 1.5 }), "sources.c.orgs[0].grantDay");
	badConfig({ sources: { c: { type: "console-credit", orgs: [org, { ...org, adminKey: "ADMIN_P" }] } } }, "sources.c.orgs[1]");
	badConfig({ sources: { c: { type: "console-credit" } } }, "sources.c.orgs");
	badConfig({ sources: { a: { type: "app-group", apps: [{ name: "x", secret: "S_X" }] }, b: { type: "app-group", apps: [{ name: "x", secret: "S_X" }] } } }, "sources.b.apps");
	badConfig({ kinds: { k: { tools: ["Bash"], maxTurns: 1, maxUsd: 1 } } }, "kinds.k.tools");
	badConfig({ agentReadyKinds: ["ghost"] }, "agentReadyKinds");
	const good = { sources: { claude: { type: "claude-accounts", accountsCommand: "/opt/accounts" }, c: { type: "console-credit", orgs: [org] }, "linear-pages": { type: "app-group", apps: [{ name: "x", secret: "S_X" }] }, "linear-workers": { type: "app-group", apps: [{ name: "x", secret: "S_X" }] } }, columns: { mine: { tiers: [{ kind: "credit-keys" }, { kind: "pool", source: "claude" }, { kind: "reset", source: "claude" }] } } };
	assert.doesNotThrow(() => loadConfig(rawConfig(tmpDir(), good)), "a page and a worker group may share an app, and a full config loads");
});

test("a dry pool with a reset ready plans the credit, then the reset", () => {
	const p = plan({ poolList: dry, resetReady: true });
	assert.deepEqual(lanesOf(p), ["credit", "reset"]);
	assert.deepEqual(p.steps[1], { lane: "reset", account: "claim" });
	assert.equal(p.skipped.at(-1), "pool: no account has room");
});

test("no reset step while the pool has room, no reset is ready, or the pool could not be read", () => {
	assert.deepEqual(lanesOf(plan({ resetReady: true })), ["credit", "pool"]);
	assert.deepEqual(lanesOf(plan({ poolList: dry })), ["credit"]);
	assert.deepEqual(lanesOf(plan({ poolList: null, resetReady: true })), ["credit"]);
	assert.deepEqual(lanesOf(plan({ poolList: dry, resetReady: true, job: { kind: "mechanical", creditOnly: true } })), ["credit"]);
});

test("a configured column sets the order of its tiers, and a job names its column", () => {
	const config = testConfig({ columns: { "pool-first": col("pool", "credit-keys"), "pool-only": col("pool", "reset") } });
	assert.deepEqual(lanesOf(plan({ job: { kind: "mechanical", column: "pool-first" } }, config)), ["pool", "credit"]);
	assert.deepEqual(lanesOf(plan({ job: { kind: "mechanical", column: "pool-only" }, poolList: dry, resetReady: true }, config)), ["reset"]);
	assert.deepEqual(lanesOf(plan({ job: { kind: "mechanical" } }, config)), ["credit", "pool"], "the default column stays when the config adds others");
});

test("a configured column replaces the default one of the same name", () => {
	const config = testConfig({ columns: { [DEFAULT_COLUMN]: col("pool") } });
	assert.deepEqual(lanesOf(plan({}, config)), ["pool"]);
});

test("a job that names a column the config lacks gets no lane and the reason", () => {
	const p = plan({ job: { kind: "mechanical", column: "missing" } });
	assert.deepEqual(p, { steps: [], skipped: ["column missing is not configured"] });
});

test("a column with an empty tier list, an unknown tier, a repeated tier, a reset before the pool or a bad name is refused at load", () => {
	const bad = (columns, field) => assert.throws(() => loadConfig(rawConfig(tmpDir(), { columns })), (e) => e instanceof ConfigError && e.field === field);
	bad({ a: col() }, "columns.a.tiers");
	bad({ a: col("credit-keys", "teleport") }, "columns.a");
	bad({ a: col("credit-keys", "credit-keys") }, "columns.a");
	bad({ a: col("reset") }, "columns.a");
	bad({ a: col("reset", "pool") }, "columns.a");
	bad({ "Bad Name": col("credit-keys") }, "columns.Bad Name");
	bad({ a: ["credit-keys"] }, "columns.a.tiers");
	bad(["credit-keys"], "columns");
});

test("--column is checked against the configured columns", () => {
	const config = testConfig({ columns: { fast: col("pool") } });
	assert.equal(parseRunArgs(["--kind", "mechanical", "--column", "fast", "--", "p"], config).column, "fast");
	assert.match(parseRunArgs(["--kind", "mechanical", "--column", "nope", "--", "p"], config).error, /--column must be one of claude-text, claude-agent, linear-pages, linear-workers, fast/);
});

function deps({ fetch, lanes, poolList }) {
	const vault = fakeVault({ names: [KEY_A, KEY_B], values: { [KEY_A]: "value-a", [KEY_B]: "value-b" } });
	const config = testConfig({ claudePath: "/bin/claude-test" });
	const now = Date.parse("2026-11-16T10:00:00Z");
	const execCalls = [];
	return {
		config,
		keyWalk: createKeyWalk({ config, vault, env: {}, now: () => now, lockOpts }),
		fetch,
		exec: async (cmd, args) => (execCalls.push({ cmd, args }), { code: 0, stdout: JSON.stringify([{ type: "system", subtype: "init", model: "model-main" }, { type: "result", result: "from pool", is_error: false, total_cost_usd: 0.01, modelUsage: { "model-main": {} } }]), stderr: "" }),
		env: { PATH: "/bin" },
		now: () => now,
		sleep: async () => {},
		marker: () => {},
		lanes,
		readPoolList: async () => poolList,
		execCalls,
	};
}
const spent = () => fakeFetch(() => apiError(402, "billing_error", "credit balance is too low"));

test("the router runs the claim when credit and pool are dry, then retries the pool on the claimed account", async () => {
	const claims = [];
	let list = dry;
	const lanes = { reset: async ({ step }) => (claims.push(step), (list = roomy), { outcome: "claimed", account: 1 }) };
	const d = deps({ fetch: spent(), lanes, poolList: dry });
	d.readPoolList = async () => list;
	const r = await runJob({ kind: "mechanical", prompt: "p" }, d);
	assert.equal(r.exitCode, EXIT.OK);
	assert.equal(r.result, "from pool");
	assert.equal(r.record.lane, "pool");
	assert.equal(claims.length, 1);
	assert.deepEqual(d.execCalls.map((c) => c.cmd), ["/bin/claude-test"]);
});

test("a refused claim ends with no lane, and the reason names the claim", async () => {
	const lanes = { reset: async () => ({ outcome: "refused", detail: "no reset ends soon enough" }) };
	const r = await runJob({ kind: "mechanical", prompt: "p" }, deps({ fetch: spent(), lanes, poolList: dry }));
	assert.equal(r.exitCode, EXIT.NO_LANE);
	assert.match(r.reason, /reset claim: refused \(no reset ends soon enough\)/);
});

test("a claim that may have been spent settles the job and never repeats", async () => {
	let calls = 0;
	const lanes = { reset: async () => (calls++, { outcome: "unknown", settled: true, detail: "the claim reply was lost" }) };
	const d = deps({ fetch: spent(), lanes, poolList: dry });
	const first = await runJob({ kind: "mechanical", prompt: "p" }, d);
	assert.equal(first.exitCode, EXIT.SETTLED);
	const second = await runJob({ kind: "mechanical", prompt: "p" }, d);
	assert.equal(second.exitCode, EXIT.SETTLED);
	assert.equal(calls, 1, "the identical request is not sent to the claim again");
});

test("with no reset lane given, a dry pool plans no reset and the run ends with no lane", async () => {
	const r = await runJob({ kind: "mechanical", prompt: "p" }, deps({ fetch: spent(), poolList: dry }));
	assert.equal(r.exitCode, EXIT.NO_LANE);
	assert.doesNotMatch(r.reason, /reset/);
});
