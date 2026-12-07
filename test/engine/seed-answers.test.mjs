// The owner's seed (runSeed, seedVerdict): what the caller is told for each answer the job service can give, and when the request never left.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runSeed, seedVerdict } from "../../src/engine/remote.mjs";

const deps = (fetch) => ({ config: { name: "lane-service", remote: { url: "http://service:8000/", tokenField: "T" } }, keyWalk: { named: async () => "service-token" }, fetch, now: () => 0, sleep: async () => {}, stderr: () => {} });
const job = { repo: "o/r", source: "/src", branch: "main" };

test("seed-verdict-names-an-answer-that-is-not-seeded: a 200 that is not seeded and a status no seed rule names are each a failure with the service's own words", () => {
	const queued = seedVerdict(200, { state: "queued" });
	assert.deepEqual([queued.ok, queued.state, queued.status], [false, "failed", 200]);
	assert.match(queued.reason, /state queued, not seeded/);
	const refused = seedVerdict(200, { state: "refused", error: "the repository exists" });
	assert.deepEqual([refused.state, refused.reason], ["refused", "the repository exists"]);
	const odd = seedVerdict(404, null);
	assert.deepEqual([odd.ok, odd.state, odd.status], [false, "failed", 404]);
	assert.match(odd.reason, /answered 404/);
});

test("seed-answer-with-no-json-body: a service answer that is not JSON still ends as a failure carrying its status", async () => {
	const fetch = async () => ({ status: 502, json: async () => { throw new SyntaxError("Unexpected token"); } });
	const v = await runSeed(deps(fetch), job);
	assert.deepEqual([v.ok, v.state, v.status], [false, "failed", 502]);
});

test("seed-request-that-never-left-says-nothing-was-sent: an unreachable service is a failure that names it, and an answer lost after the request left may have started the seed", async () => {
	const refusedConn = async () => { throw Object.assign(new Error("connect"), { cause: { code: "ECONNREFUSED" } }); };
	const down = await runSeed(deps(refusedConn), job);
	assert.deepEqual([down.ok, down.state, down.status], [false, "failed", null]);
	assert.match(down.reason, /unreachable \(ECONNREFUSED\); nothing was sent/);
	const lost = async () => { throw Object.assign(new Error("reset"), { cause: { code: "ECONNRESET" } }); };
	const after = await runSeed(deps(lost), job);
	assert.deepEqual([after.ok, after.state], [false, "unknown"]);
	assert.match(after.reason, /may be running there/);
});
