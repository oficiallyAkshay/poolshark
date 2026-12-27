import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createLinearGroups, parseGroups, orderByBudget, GROUPS_RECHECK_MS } from "../../src/sources/linear-groups.mjs";
import { tmpDir } from "../support/tmp.mjs";

const POOL = {
	groups: { "linear-pages": ["PAGEAPP1", "PAGEAPP2", "SHARED"], "linear-workers": ["WORKAPP1", "SHARED"] },
	default: "linear-pages",
	workerGroups: ["linear-workers"],
	by: "owner",
	reason: "test",
};

function rig(fn) {
	const dir = tmpDir("groups");
	const file = path.join(dir, "pool.json");
	const clock = { t: 1_000_000 };
	let mtime = 1_700_000_000;
	const events = [];
	const put = (body) => {
		fs.writeFileSync(file, typeof body === "string" ? body : JSON.stringify(body));
		mtime += 10;
		fs.utimesSync(file, mtime, mtime);
	};
	const fallback = { groups: { "linear-pages": ["BOARD"] }, default: "linear-pages", workerGroups: [], by: "", reason: "", at: "" };
	const g = createLinearGroups({ file, fallback, now: () => clock.t, log: (e) => events.push(e) });
	return Promise.resolve(fn({ put, g, clock, file, events })).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

test("a worker app never serves a page: it is left out of the page group", () =>
	rig(({ put, g }) => {
		put(POOL);
		assert.deepEqual(g.apps("linear-pages"), ["PAGEAPP1", "PAGEAPP2"]);
		assert.deepEqual(g.apps("linear-workers"), ["WORKAPP1", "SHARED"]);
	}));

test("the default group answers when no column is named; an unknown column is null", () =>
	rig(({ put, g }) => {
		put(POOL);
		assert.deepEqual(g.apps(), ["PAGEAPP1", "PAGEAPP2"]);
		assert.equal(g.defaultGroup(), "linear-pages");
		assert.equal(g.apps("nope"), null);
	}));

test("the pool file is read again within a minute, and not before", () =>
	rig(({ put, g, clock, events }) => {
		put(POOL);
		assert.deepEqual(g.apps("linear-pages"), ["PAGEAPP1", "PAGEAPP2"]);
		put({ groups: { "linear-pages": ["ONLY"] }, by: "o", reason: "edit" });
		clock.t += GROUPS_RECHECK_MS - 1000;
		assert.deepEqual(g.apps("linear-pages"), ["PAGEAPP1", "PAGEAPP2"], "looked at most once a minute");
		clock.t += 1000;
		assert.deepEqual(g.apps("linear-pages"), ["ONLY"]);
		assert.equal(events.filter((e) => /from the pool file: linear-pages/.test(e.note)).length, 2);
	}));

test("a missing or invalid file means the fallback, and removing the file brings it back", () =>
	rig(({ put, g, clock, file }) => {
		assert.deepEqual(g.apps("linear-pages"), ["BOARD"]);
		assert.equal(g.read().why, "no pool file");
		for (const body of ["{nope", "[]", "{}", JSON.stringify({ groups: { a: [] } }), JSON.stringify({ groups: { a: ["x y"] } }), JSON.stringify({ groups: { a: [7] } })]) {
			put(body);
			clock.t += GROUPS_RECHECK_MS;
			assert.equal(g.read().source, "fallback", body);
			assert.deepEqual(g.apps("linear-pages"), ["BOARD"], body);
		}
		put(POOL);
		clock.t += GROUPS_RECHECK_MS;
		assert.equal(g.read().source, "file");
		fs.rmSync(file);
		clock.t += GROUPS_RECHECK_MS;
		assert.equal(g.read().source, "fallback");
	}));

test("a reader never throws: no file set, an unreadable file, a log that throws", () => {
	assert.equal(createLinearGroups({ file: "", now: () => 0 }).read().why, "no pool file is set");
	let t = 0;
	const fakeFs = { statSync: () => ({ mtimeMs: 1 }), readFileSync: () => { throw new Error("EACCES"); } };
	const g = createLinearGroups({ file: "/x/p.json", fs: fakeFs, now: () => t, log: () => { throw new Error("log down"); } });
	assert.equal(g.read().why, "the pool file cannot be read");
});

test("parseGroups trims, upper-cases and de-duplicates names; a default that names no group falls to the first", () => {
	const p = parseGroups(JSON.stringify({ groups: { a: [" x ", "X", "y"] }, default: "zzz" }));
	assert.deepEqual(p.groups.a, ["X", "Y"]);
	assert.equal(p.default, "a");
});

test("orderByBudget: most budget first, unknown or reset budgets first in config order, empty ones last", () => {
	const t = 1000;
	const b = { A: { remaining: 10, resetAt: t + 1 }, B: { remaining: 500, resetAt: t + 1 }, C: { remaining: 0, resetAt: t + 1 }, E: { remaining: 3, resetAt: t - 1 } };
	assert.deepEqual(orderByBudget(["A", "B", "C", "D", "E"], b, t), ["D", "E", "B", "A", "C"]);
	assert.deepEqual(orderByBudget(["X", "Y"], {}, t), ["X", "Y"]);
});

test("a group marked write is never the default, even when the file names it", () => {
	const p = parseGroups(JSON.stringify({ groups: { "github-merges": ["MERGER"], "github-reads": ["READER"] }, default: "github-merges", write: ["github-merges", "nope"] }));
	assert.deepEqual(p.write, ["github-merges"]);
	assert.equal(p.default, "github-reads");
	const only = parseGroups(JSON.stringify({ groups: { "github-merges": ["MERGER"] }, write: ["github-merges"] }));
	assert.equal(only.default, "", "a file with only a write group has no default");
});

test("isWrite tells a write group from a read group", () =>
	rig(async ({ put, g }) => {
		put({ groups: { "github-merges": ["MERGER"], "github-reads": ["READER"] }, write: ["github-merges"] });
		assert.equal(g.isWrite("github-merges"), true);
		assert.equal(g.isWrite("github-reads"), false);
		assert.equal(g.isWrite(""), false);
		assert.equal(g.defaultGroup(), "github-reads");
	}));
