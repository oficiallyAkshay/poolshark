// A made-up source, group and column added by settings alone run a job with no release (C-CFG-1, C-CFG-2).
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseRunArgs } from "../../src/engine/args.mjs";
import { createKeyWalk } from "../../src/engine/keys.mjs";
import { runJob } from "../../src/engine/router.mjs";
import { EXIT } from "../../src/engine/settings.mjs";
import { fakeFetch, fakeVault, json, lockOpts, testConfig, tmpDir } from "./fixtures/helpers.mjs";

const NOW = Date.parse("2027-01-02T10:00:00Z");
const CLAUDE = "/bin/claude-test";
const roomy = { activeAccountNumber: 1, accounts: [{ number: 1, usageStatus: "ok", usage: { fiveHour: { pct: 1 }, sevenDay: { pct: 1 } } }] };
const claudeOk = JSON.stringify([
	{ type: "system", subtype: "init", model: "model-main" },
	{ type: "result", result: "from new pool", is_error: false, modelUsage: { "model-main": {} } },
]);

test("a made-up source, group and column in the settings alone run a job", async () => {
	const dir = tmpDir("newpool");
	const config = testConfig({
		claudePath: CLAUDE,
		sources: {
			"night-logins": { type: "claude-accounts" },
			"night-apps": { type: "app-group" },
		},
		columns: {
			"night-text": { tiers: [{ kind: "pool", source: "night-logins" }, { kind: "reset", source: "night-logins" }] },
			"night-lend": { tiers: [{ kind: "lend", source: "night-apps" }] },
		},
		kindColumns: { mechanical: "night-text" },
	}, dir);
	const calls = [];
	const d = {
		config,
		keyWalk: createKeyWalk({ config, vault: fakeVault(), env: {}, now: () => NOW, lockOpts }),
		fetch: fakeFetch(() => json(500, {})),
		exec: async (cmd, args, opts) => {
			calls.push({ cmd, args, opts });
			return { code: 0, stdout: claudeOk, stderr: "" };
		},
		env: { PATH: "/bin" },
		now: () => NOW,
		sleep: async () => {},
		marker: () => {},
		readPoolList: async () => roomy,
	};
	for (const words of [[], ["--column", "night-text"]]) {
		const res = await runJob({ ...parseRunArgs(["--kind", "mechanical", ...words, "--", "p"], config), prompt: "p" }, d);
		assert.equal(res.exitCode, EXIT.OK, words.join(" "));
		assert.equal(res.record.lane, "pool");
	}
	assert.equal(calls.length, 2, "the job ran on the new pool both times");
});
