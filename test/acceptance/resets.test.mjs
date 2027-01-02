// The acceptance run of claims.mode "ask" (.github/workflows/acceptance-resets.yml): the real command, as a child process,
// against stand-in accounts and a stand-in claim address on this machine. It checks approve, reject, no answer, a second
// yes and a rule that stopped holding, and counts the claims the stand-in received.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { tmpDir } from "../support/tmp.mjs";

const cli = fileURLToPath(new URL("../../src/cli.mjs", import.meta.url));
const MIN = 60_000;

test("ask mode end to end: only the approved request is claimed, once", async (t) => {
	const dir = tmpDir("poolshark-acceptance");
	const soon = new Date(Date.now() + 10 * MIN).toISOString();
	const far = new Date(Date.now() + 60 * 60 * MIN).toISOString();
	// Four stand-in accounts, each with one weekly reset in its last 30 minutes (rule 2) and room left.
	const left = { tok1: 1, tok2: 1, tok3: 1, tok4: 1 };
	const claims = [];
	const server = http.createServer((req, res) => {
		const token = String(req.headers.authorization ?? "").replace("Bearer ", "");
		let body = "";
		req.on("data", (c) => (body += c));
		req.on("end", () => {
			res.setHeader("content-type", "application/json");
			if (req.method === "POST") {
				const sent = JSON.parse(body);
				claims.push({ route: req.url, token, request_id: sent.request_id, grant: sent.grant_id });
				left[token] = 0;
				return res.end(JSON.stringify({ result: "reset", resets_left: 0 }));
			}
			res.end(JSON.stringify({ seven_day: { utilization: 20, resets_at: far }, cedar_ember: { eligible: true, grants: [{ id: `grant-${token}`, resets_left: left[token], ends_at: soon, usable_now: left[token] > 0, clears: ["seven_day"] }] } }));
		});
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => server.close());

	const accounts = [1, 2, 3, 4].map((n) => ({ number: n, email: `person${n}@example.com`, organizationUuid: `org-${n}`, accessToken: `tok${n}`, expiresAt: Date.now() + 24 * 60 * MIN }));
	const program = path.join(dir, "list-logins");
	fs.writeFileSync(program, `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(JSON.stringify(accounts))});\n`, { mode: 0o755 });
	const state = path.join(dir, "state");
	fs.mkdirSync(state);
	// The 0.8.0 busy mark of a running pool job, held by this live process, on every account: no claim waits for it.
	fs.mkdirSync(path.join(state, "pool-busy"));
	for (const n of [1, 2, 3, 4]) fs.writeFileSync(path.join(state, "pool-busy", `${n}.${process.pid}.0`), "");
	fs.writeFileSync(path.join(state, "config.json"), JSON.stringify({ secrets: { adapter: "1password" }, claims: { mode: "ask" }, sources: { logins: { type: "claude-accounts", beta: "beta-1", claudeVersion: "2.1.0", accountsCommand: program, api: `http://127.0.0.1:${server.address().port}` } } }));
	const run = (...args) =>
		new Promise((resolve) => {
			execFile(process.execPath, [cli, ...args], { env: { PATH: process.env.PATH, HOME: dir, POOLSHARK_STATE_DIR: state }, encoding: "utf8" }, (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr }));
		});
	const requests = async () => JSON.parse((await run("resets", "requests", "--json")).stdout).requests;
	const stateOf = async (n) => (await requests()).find((q) => q.account === n);

	// The first tick makes one request for each account and claims nothing.
	const first = JSON.parse((await run("tick", "--json")).stdout);
	assert.equal(first.requested.length, 4);
	assert.deepEqual(first.claimed, []);
	assert.equal(claims.length, 0);
	const id = Object.fromEntries((await requests()).map((q) => [q.account, q.id]));
	const status = JSON.parse((await run("status", "--json", "--pool-only")).stdout);
	assert.deepEqual(status.reset_requests.map((q) => q.id).sort(), Object.values(id).sort(), "status shows the open requests");

	// Account 1: a yes. Account 2: a no. Account 3: no answer. Account 4: a yes, and then its reset is used elsewhere.
	assert.equal((await run("resets", "approve", id[1])).code, 0);
	assert.equal((await run("resets", "reject", id[2])).code, 0);
	assert.equal((await run("resets", "approve", id[4])).code, 0);
	left.tok4 = 0;

	const second = JSON.parse((await run("tick", "--json")).stdout);
	assert.deepEqual(second.claimed.map((c) => c.account), [1]);
	assert.deepEqual(claims.map((c) => [c.route, c.grant]), [["/api/organizations/org-1/reset_rate_limits", "grant-tok1"]]);

	// A second yes for the claimed request is refused, and a later tick sends nothing more.
	const again = await run("resets", "approve", id[1]);
	assert.equal(again.code, 1);
	assert.match(again.stderr, /is claimed; nothing is sent/);
	await run("tick", "--json");
	assert.equal(claims.length, 1, "one claim in the whole run");

	assert.equal((await stateOf(1)).state, "claimed");
	assert.equal((await stateOf(2)).state, "rejected");
	assert.equal((await stateOf(3)).state, "open");
	const four = await stateOf(4);
	assert.deepEqual([four.state, four.why], ["not-claimed", "the reset is used or ended"]);
	const events = fs.readdirSync(path.join(state, "events")).flatMap((f) => fs.readFileSync(path.join(state, "events", f), "utf8").trim().split("\n").map((l) => JSON.parse(l)));
	assert.equal(events.filter((e) => e.type === "reset-request").length, 4, "one event for each new request");
	assert.equal(events.filter((e) => e.type === "claim").length, 1);
});
