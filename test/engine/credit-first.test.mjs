import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "../../src/engine/cli.mjs";
import { autoTextOnly, namedFiles } from "../../src/engine/planner.mjs";
import { EXIT } from "../../src/engine/settings.mjs";
import { KEY_A, KEY_B, capture, fakeFetch, fakeVault, lockOpts, testConfig } from "./fixtures/helpers.mjs";

const home = "/srv/sample";
const present = new Set(["/etc/hosts", "/srv/sample/notes.md"]);
const ctx = { exists: (p) => present.has(p), home };
const judgment = (prompt, extra = {}) => ({ kind: "judgment", prompt, ...extra });

test("namedFiles lists the paths in a prompt that exist", () => {
	assert.deepEqual(namedFiles("read /etc/hosts. then ~/notes.md: and /nope/file", ctx), ["/etc/hosts", "~/notes.md"]);
	assert.deepEqual(namedFiles("no paths here, a/b is relative", ctx), []);
});

test("autoTextOnly is true only for a judgment job with nothing to read", () => {
	assert.equal(autoTextOnly(judgment("decide between A and B"), ctx), true);
	assert.equal(autoTextOnly(judgment("a path not on disk /nope/x"), ctx), true);
	assert.equal(autoTextOnly(judgment("read /etc/hosts"), ctx), false, "a path on disk");
	assert.equal(autoTextOnly(judgment("read ~/notes.md"), ctx), false, "a ~/ path");
	assert.equal(autoTextOnly(judgment("see https://example.com/x"), ctx), false, "a web address");
	assert.equal(autoTextOnly(judgment("p", { allowedTools: "Read" }), ctx), false, "a tool flag");
	assert.equal(autoTextOnly(judgment("p", { cwd: "/x" }), ctx), false, "a cwd");
	assert.equal(autoTextOnly({ kind: "mechanical", prompt: "p" }, ctx), false, "a mechanical job");
	assert.equal(autoTextOnly(judgment("p", { textOnly: true }), ctx), false, "already text-only");
});

function setup() {
	const out = capture();
	out.io.stdinOptional = async () => "";
	const deps = {
		vault: fakeVault({ names: [KEY_A, KEY_B], values: { [KEY_A]: "value-a", [KEY_B]: "value-b" } }),
		env: {},
		lockOpts,
		fetch: fakeFetch(() => new Response("{}", { status: 200 })),
		sleep: async () => {},
		exec: async () => ({ code: 0, stdout: "[]", stderr: "" }),
		readPoolList: async () => ({ activeAccountNumber: 1, accounts: [{ number: 1, usageStatus: "ok", usage: { fiveHour: { pct: 1 }, sevenDay: { pct: 1 } } }] }),
		ancestry: () => [],
		exists: ctx.exists,
		home,
	};
	return { out, run: (argv) => main(argv, { config: testConfig(), deps, io: out.io }) };
}

test("a board caller's judgment job with nothing to read plans the credit before the pool", async () => {
	const s = setup();
	assert.equal(await s.run(["run", "--kind", "judgment", "--caller", "run:abc", "--dry-run", "--json", "--", "decide A or B"]), EXIT.OK);
	const plan = JSON.parse(s.out.stdout);
	assert.deepEqual(plan.steps.map((x) => x.lane), ["credit", "pool"], JSON.stringify(plan.skipped));
});

test("a board caller's judgment job that names a file on disk keeps the pool", async () => {
	const s = setup();
	await s.run(["run", "--kind", "judgment", "--caller", "run:abc", "--dry-run", "--json", "--", "review /etc/hosts"]);
	assert.deepEqual(JSON.parse(s.out.stdout).steps.map((x) => x.lane), ["pool"]);
});

test("a session the owner drives keeps the pool", async () => {
	const s = setup();
	await s.run(["run", "--kind", "judgment", "--caller", "me", "--dry-run", "--json", "--", "decide A or B"]);
	assert.deepEqual(JSON.parse(s.out.stdout).steps.map((x) => x.lane), ["pool"]);
});
