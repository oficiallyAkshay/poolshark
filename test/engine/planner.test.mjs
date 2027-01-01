import assert from "node:assert/strict";
import { test } from "node:test";
import { agentRefusal, isTextJob, planLanes, poolPossible, requestedTools } from "../../src/engine/planner.mjs";
import { accountRoom, activeAccount, maskEmail, pickPoolAccount, roomOf } from "../../src/engine/room.mjs";
import { KEY_A, KEY_B, testConfig } from "./fixtures/helpers.mjs";

const keys = { source: "vault", keys: [{ id: KEY_A }, { id: KEY_B }] };
const one = { source: "vault", keys: [{ id: KEY_A }] };
const acct = (number, five, seven, extra = {}) => ({ number, usageStatus: "ok", usage: { fiveHour: five === null ? null : { pct: five, resetsAt: "r5" }, sevenDay: { pct: seven, resetsAt: "r7" } }, ...extra });
const pool = (active, ...accounts) => ({ activeAccountNumber: active, accounts });
const roomy = pool(1, acct(1, 10, 20), acct(2, 0, 0));
const config = testConfig();
const plan = (job, over = {}) => planLanes({ config, job, keys, batchKeys: one, agentKeys: one, agentState: { ready: true }, poolList: roomy, ...over });

const full = pool(1, acct(1, 99, 99));

test("a text job with a usable credit key and a pool account with room plans the credit before the pool", () => {
	assert.deepEqual(plan({ kind: "mechanical" }, { keys: one }), { steps: [{ lane: "credit", account: "credit", keys: [KEY_A] }, { lane: "pool", account: 1 }], skipped: [] });
	const none = plan({ kind: "mechanical" }, { poolList: full });
	assert.deepEqual(none.steps, [{ lane: "credit", account: "credit", keys: [KEY_A, KEY_B] }]);
	assert.equal(none.skipped.at(-1), "pool: no account has room");
	assert.deepEqual(plan({ kind: "mechanical" }, { poolList: null }).steps.map((s) => s.lane), ["credit"]);
});

test("a text job keeps credit first on the dev role with a remote service", () => {
	assert.deepEqual(plan({ kind: "mechanical" }, { remote: true }).steps.map((s) => s.lane), ["credit", "remote", "pool"]);
});

test("a --text-only judgment job plans the credit first", () => {
	assert.deepEqual(plan({ kind: "judgment", textOnly: true }).steps.map((s) => s.lane), ["credit", "pool"]);
	assert.equal(plan({ kind: "judgment", textOnly: true }, { poolList: full }).steps[0].lane, "credit");
	assert.equal(isTextJob({ kind: "judgment", textOnly: true, cwd: "/x" }), false);
});

test("a judgment job without the flag keeps its pool tools", () => {
	const p = plan({ kind: "judgment", cwd: "/repo", allowedTools: "Read,Edit" });
	assert.deepEqual(p.steps, [{ lane: "pool", account: 1 }]);
	assert.match(p.skipped[0], /without --text-only keeps its pool tools/);
});

test("a mechanical job without --batchable never plans batch", () => {
	assert.equal(plan({ kind: "mechanical" }).steps.some((s) => s.lane === "batch"), false);
	assert.deepEqual(plan({ kind: "mechanical", batchable: true }).steps.map((s) => s.lane), ["batch", "pool"]);
	assert.deepEqual(plan({ kind: "mechanical", batchable: true }, { poolList: null }).steps[0], { lane: "batch", account: "credit", keys: [KEY_A] });
	const unlisted = planLanes({ config: testConfig({ batchableKinds: [] }), job: { kind: "mechanical", batchable: true }, keys, poolList: null });
	assert.equal(unlisted.steps[0].lane, "credit");
	assert.match(unlisted.skipped[0], /not batchable/);
	assert.match(plan({ kind: "mechanical", batchable: true }, { batchKeys: { source: "vault", keys: [] } }).skipped[0], /batch: no usable key/);
});

test("a listed review kind plans the agent lane, then the pool", () => {
	assert.deepEqual(plan({ kind: "review", cwd: "/repo", allowedTools: "Read,Grep" }).steps, [
		{ lane: "agent", account: "credit", keys: [KEY_A], engine: "sdk" },
		{ lane: "pool", account: 1 },
	]);
	const loop = planLanes({ config: testConfig({ reviewLoop: { enabled: true, model: "m", price: { input: 1, output: 5 }, tokenCap: 100 } }), job: { kind: "review" }, agentKeys: one, poolList: roomy });
	assert.equal(loop.steps[0].engine, "loop");
});

test("an unlisted tool job plans the pool", () => {
	const p = plan({ kind: "review", allowedTools: "Read,Edit" });
	assert.deepEqual(p.steps, [{ lane: "pool", account: 1 }]);
	assert.match(p.skipped[0], /names Edit, which kind review does not list/);
	assert.match(plan({ kind: "mechanical", cwd: "/x" }).skipped[0], /kind mechanical is not listed as agent-ready/);
});

test("a judgment job whose grant names Bash plans the pool", () => {
	const c = testConfig({ kinds: { judgment: { tools: ["Read"], maxTurns: 3, maxUsd: 1 } }, agentReadyKinds: ["judgment"] });
	const p = planLanes({ config: c, job: { kind: "judgment", cwd: "/r", allowedTools: "Read,Bash(git:*)" }, agentKeys: one, agentState: { ready: true }, poolList: roomy });
	assert.deepEqual(p.steps, [{ lane: "pool", account: 1 }]);
	assert.match(p.skipped[0], /names Bash, which the agent lane never runs/);
});

test("the agent lane refuses a repository job, a permission mode, an unready state and no keys", () => {
	assert.match(agentRefusal(config, { kind: "review", repo: "r" }), /repository job/);
	assert.match(agentRefusal(config, { kind: "review", permissionMode: "plan" }), /permission mode/);
	assert.match(agentRefusal(config, { kind: "review", resume: "s" }), /session goes on only on the pool/);
	assert.equal(isTextJob({ kind: "mechanical", resume: "s" }), false, "the credit has no session to go on in");
	assert.equal(agentRefusal(config, { kind: "review" }, { ready: false, reason: "claude 2.0.0 is below the floor" }), "claude 2.0.0 is below the floor");
	assert.equal(agentRefusal(config, { kind: "review" }, { ready: false }), "not ready");
	assert.equal(agentRefusal(config, { kind: "review" }), null);
	assert.match(plan({ kind: "review" }, { agentKeys: { source: "handed", keys: [], reason: "vault down" } }).skipped[0], /agent: no usable key \(the key listing failed: vault down\)/);
});

test("credit is skipped when switched off or keyless", () => {
	assert.equal(plan({ kind: "mechanical" }, { keys: { source: "disabled", keys: [] } }).skipped[0], "credit: switched off");
	assert.equal(plan({ kind: "mechanical" }, { keys: undefined }).skipped[0], "credit: no usable key");
});

test("a credit-only job has no pool step and reads no account list", () => {
	assert.deepEqual(plan({ kind: "mechanical", creditOnly: true }).steps.map((s) => s.lane), ["credit"]);
	assert.equal(poolPossible({ kind: "mechanical", creditOnly: true }), false);
	assert.equal(poolPossible({ kind: "mechanical", repo: "r" }), false);
	assert.equal(poolPossible({ kind: "mechanical" }), true);
});

test("with the dev role the remote step comes first and this machine's pool after it", () => {
	assert.deepEqual(plan({ kind: "judgment" }, { remote: true }).steps, [{ lane: "remote", account: "service" }, { lane: "pool", account: 1 }]);
	assert.deepEqual(plan({ kind: "judgment" }, { remote: true, poolList: null }).steps, [{ lane: "remote", account: "service" }]);
	const blocked = plan({ kind: "judgment", cwd: "/x" }, { remote: true, remoteBlock: "--cwd names a folder on this machine" });
	assert.deepEqual(blocked.steps, [{ lane: "pool", account: 1 }]);
	assert.deepEqual(plan({ kind: "judgment", repo: "r", branch: "b" }, { remote: true }).steps, [{ lane: "remote", account: "service" }], "a repository job never runs on this machine");
	assert.equal(blocked.skipped[0], "remote: --cwd names a folder on this machine");
	assert.match(plan({ kind: "judgment", repo: "r" }).skipped.at(-1), /runs only through the job service/);
});

test("a full active login runs the job on another account with room", () => {
	const full = pool(1, acct(1, 99, 50), acct(2, 10, 60), acct(3, 0, 5));
	assert.deepEqual(plan({ kind: "judgment" }, { poolList: full }).steps, [{ lane: "pool", account: 3, switch: true }]);
	assert.equal(plan({ kind: "judgment" }, { poolList: pool(1, acct(1, 99, 99)) }).skipped.at(-1), "pool: no account has room");
	assert.equal(plan({ kind: "judgment" }, { poolList: null, config: { ...config, cswapPath: "/bin/cswap" } }).skipped.at(-1), "pool: account list unavailable");
	assert.equal(plan({ kind: "judgment" }, { poolList: null }).skipped.at(-1), "pool: no logins are set up: the config names no cswapPath", "a clean machine says nothing is set up, not that a limit is reached");
});

test("a full active login picks the account whose week refills soonest, not the emptiest", () => {
	const at = (n, five, seven, resetsAt) => ({ number: n, usageStatus: "ok", usage: { fiveHour: { pct: five, resetsAt: "2030-01-01T00:00:00Z" }, sevenDay: { pct: seven, resetsAt } } });
	const list = pool(1, at(1, 99, 99, "2030-01-02T00:00:00Z"), at(2, 0, 0, "2030-01-06T00:00:00Z"), at(3, 10, 60, "2030-01-03T00:00:00Z"), at(4, 5, 30, "2030-01-05T00:00:00Z"));
	assert.deepEqual(pickPoolAccount(list), { account: 3, switch: true });
});

test("a login that refills sooner takes the job even while the active one has room", () => {
	const at = (n, seven, resetsAt) => ({ number: n, usageStatus: "ok", usage: { fiveHour: { pct: 0, resetsAt: "2030-01-01T00:00:00Z" }, sevenDay: { pct: seven, resetsAt } } });
	assert.deepEqual(pickPoolAccount(pool(1, at(1, 10, "2030-01-07T00:00:00Z"), at(2, 90, "2030-01-03T00:00:00Z"))), { account: 2, switch: true });
	assert.deepEqual(pickPoolAccount(pool(2, at(1, 0, "2030-01-03T00:00:00Z"), at(2, 50, "2030-01-03T00:00:00Z"))), { account: 2, switch: false }, "a tie stays on the active login");
});

test("the room rule", () => {
	assert.deepEqual(roomOf(acct(1, null, 20)), { eligible: true, reason: null });
	assert.equal(roomOf({ ...acct(1, 1, 1), disabled: true }).reason, "disabled");
	assert.equal(roomOf({ ...acct(1, 1, 1), usageStatus: "signed-out" }).reason, "usage signed-out");
	assert.equal(roomOf({ usageStatus: "stale", usage: {} }).reason, "no usage reading");
	assert.equal(roomOf({ ...acct(1, 1, 1), usageStatus: "ok", usageAgeSeconds: 3600 }).eligible, true, "an old reading still counts");
	assert.equal(roomOf(acct(1, 95, 1)).reason, "no headroom");
	assert.equal(roomOf(undefined).reason, "usage unknown");
	assert.equal(activeAccount({ accounts: [{ number: 4, active: true }] }).number, 4);
	assert.equal(activeAccount(null), null);
	assert.equal(pickPoolAccount({ accounts: [acct(2, 0, 0), acct(1, 0, 0)] }).account, 1, "equal headroom picks the lower number");
});

test("status JSON holds no address", () => {
	const row = accountRoom({ ...acct(5, 30, 10), email: "person@example.com", active: true });
	assert.deepEqual(row, { number: 5, email: "p…@….com", active: true, room: true, headroom: 70, resets_at: "r5", usage_status: "ok" });
	assert.equal(JSON.stringify(row).includes("person"), false);
	assert.equal(maskEmail(null), null);
	assert.equal(maskEmail("no-at"), "…");
	assert.equal(maskEmail("a@localhost"), "a…@…");
	assert.deepEqual(accountRoom({ number: 1 }), { number: 1, email: null, room: false, headroom: null, resets_at: null, usage_status: null });
	assert.equal(accountRoom(acct(2, null, 40)).headroom, 60);
});

test("requested tools drop their patterns", () => {
	assert.deepEqual(requestedTools("Read, Grep(src/**) Bash(git:*)"), ["Read", "Grep", "Bash"]);
	assert.deepEqual(requestedTools(undefined), []);
});
