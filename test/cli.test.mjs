import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HELP, loadAccounts, loadSetup, makeSecrets, makeVault, resetLane, takeConfigFlag } from "../src/cli.mjs";
import { runWithKeys as run } from "./support/env-secrets.mjs";
import { tmpDir } from "./support/tmp.mjs";

function setup(config) {
	const dir = tmpDir("poolshark-cli");
	if (config) fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify(config));
	return dir;
}

function fakeProc(argv, env) {
	const p = { argv: ["node", "poolshark", ...argv], env, out: "", err: "", exitCode: undefined };
	p.stdout = { write: (t, cb) => ((p.out += t), cb?.()) };
	p.stderr = { write: (t) => (p.err += t) };
	p.stdin = { isTTY: true };
	p.once = () => {};
	p.removeListener = () => {};
	return p;
}

const HOUR = 3_600_000;
const NOW = Date.UTC(2030, 0, 10);
const accountsSource = { type: "claude-accounts", beta: "beta-1", claudeVersion: "2.1.0", accountsCommand: "/opt/accounts" };
const usageBody = (pct) => ({ seven_day: { utilization: pct, resets_at: new Date(NOW + 60 * HOUR).toISOString() }, cedar_ember: { eligible: true, grants: [{ id: "g1", resets_left: 1, ends_at: new Date(NOW + 10 * 24 * HOUR).toISOString(), usable_now: true, clears: ["seven_day"] }] } });
const account = { number: 1, email: "a@b.invalid", organizationUuid: "org-1", accessToken: "tkn", expiresAt: NOW + 24 * HOUR };
const exec = async () => JSON.stringify([account]);

function resetFetch(pct, posts = []) {
	return async (url, o = {}) => {
		const reply = (status, body) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
		if (o.method === "POST") return posts.push(String(url)), reply(200, { result: "reset" });
		return reply(200, usageBody(pct));
	};
}

test("loadSetup fills the defaults and sets the source, claims and adapter settings apart from the engine config", () => {
	const dir = setup({ sources: { a: accountsSource, c: { type: "console-credit", orgs: [] }, g: { type: "app-group", file: "/x/g.json" } }, claims: { enabled: false }, secrets: { adapter: "1password" }, defaultModel: "m-1" });
	const s = loadSetup({ POOLSHARK_STATE_DIR: dir }, { home: "/nobody" });
	assert.equal(s.raw.name, "poolshark");
	assert.equal(s.raw.defaultModel, "m-1");
	assert.equal(s.raw.stateDir, dir);
	assert.equal(s.raw.eventsDir, path.join(dir, "events"));
	assert.deepEqual(Object.keys(s.raw.sources), ["a", "c", "g"], "the engine's load check sees the sources");
	assert.equal(s.claimsEnabled, false);
	assert.equal(s.adapter, "1password");
	assert.equal(s.accountsSource.beta, "beta-1");
	assert.deepEqual(s.creditSource.orgs, []);
	assert.equal(s.groupsSource.file, "/x/g.json");
});

test("the example config in the README passes the load check and turns resets on", () => {
	const readme = fs.readFileSync(new URL("../README.md", import.meta.url), "utf8");
	const block = /## Set it up[\s\S]*?```json\n([\s\S]*?)```/.exec(readme)?.[1];
	assert.ok(block, "the README holds a json example under Set it up");
	const s = loadSetup({ POOLSHARK_STATE_DIR: setup(JSON.parse(block)) });
	assert.equal(s.accountsSource.type, "claude-accounts");
	assert.equal(s.creditSource.orgs.length, 1);
	assert.deepEqual(s.raw.kindColumns, { judgment: "claude-text" });
	const sample = /accountsCommand[\s\S]*?```json\n([\s\S]*?)```/.exec(readme)?.[1];
	assert.deepEqual(Object.keys(JSON.parse(sample)[0]), ["number", "email", "organizationUuid", "accessToken", "expiresAt"]);
});

test("loadSetup: claims are on and the adapter is 1password by default; a bad value is refused", () => {
	const s = loadSetup({ POOLSHARK_STATE_DIR: setup() });
	assert.equal(s.claimsEnabled, true);
	assert.equal(s.adapter, "1password");
	assert.throws(() => loadSetup({ POOLSHARK_STATE_DIR: setup({ secrets: { adapter: "vault9" } }) }), /secrets\.adapter/);
	assert.throws(() => loadSetup({ POOLSHARK_STATE_DIR: setup({ claims: { enabled: "yes" } }) }), /claims\.enabled/);
});

test("a missing default config file is all defaults; a broken or missing named file is refused", () => {
	const dir = setup();
	assert.equal(loadSetup({ POOLSHARK_STATE_DIR: dir }).raw.name, "poolshark");
	assert.throws(() => loadSetup({ POOLSHARK_STATE_DIR: dir }, { configFile: path.join(dir, "absent.json") }), /absent\.json does not exist/);
	assert.throws(() => loadSetup({ POOLSHARK_STATE_DIR: dir, POOLSHARK_CONFIG: path.join(dir, "absent.json") }), /absent\.json does not exist/);
	assert.throws(() => loadSetup({ POOLSHARK_STATE_DIR: dir }, { setup: dir }), /config file \S+config\.json does not exist/);
	fs.writeFileSync(path.join(dir, "config.json"), "{nope");
	assert.throws(() => loadSetup({ POOLSHARK_STATE_DIR: dir }), /not readable JSON/);
	fs.writeFileSync(path.join(dir, "config.json"), "[]");
	assert.throws(() => loadSetup({ POOLSHARK_STATE_DIR: dir }), /config \(root\): must be an object/);
});

test("a config fault exits 2 with one line `config <field>: <why>` on every command that reads the config", async () => {
	const dir = setup({ columns: { a: { tiers: [{ kind: "pool", source: "ghost" }] } } });
	for (const argv of [["status"], ["tick"], ["credit"], ["lend", "x"]]) {
		const proc = fakeProc(argv, {});
		assert.equal(await run(proc, { env: { POOLSHARK_STATE_DIR: dir } }), 2, argv[0]);
		assert.equal(proc.err, '[poolshark] config columns.a.tiers: source "ghost" is not in sources\n');
	}
});

test("status --json through the command reports credit_orgs, resets and the stale tick warning", async () => {
	const dir = setup({ sources: { a: accountsSource } });
	fs.writeFileSync(path.join(dir, "credit-left.json"), JSON.stringify({ at: "x", orgs: [{ org: "o1", state: "ok" }] }));
	fs.writeFileSync(path.join(dir, "last-tick.json"), JSON.stringify({ at: new Date(NOW - 2 * HOUR).toISOString() }));
	const env = { POOLSHARK_STATE_DIR: dir };
	const proc = fakeProc(["status", "--json", "--pool-only"], env);
	assert.equal(await run(proc, { env, now: () => NOW }), 0);
	const st = JSON.parse(proc.out);
	assert.deepEqual(st.credit_orgs, [{ org: "o1", state: "ok" }]);
	assert.deepEqual(st.warnings, [`tick has not run since ${new Date(NOW - 2 * HOUR).toISOString()}`]);
	const full = fakeProc(["status", "--json"], env);
	await run(full, { env, now: () => NOW, fetch: resetFetch(50), exec });
	assert.deepEqual(JSON.parse(full.out).resets.map((r) => [r.account, r.grant, r.usable]), [[1, "g1", true]]);
});

test("--config is taken out of the arguments before the command, in both spellings, and never after --", () => {
	assert.deepEqual(takeConfigFlag(["--config", "/c.json", "status"]), { file: "/c.json", argv: ["status"] });
	assert.deepEqual(takeConfigFlag(["status", "--config=/c.json", "--json"]), { file: "/c.json", argv: ["status", "--json"] });
	assert.deepEqual(takeConfigFlag(["run", "--", "--config", "x"]), { file: null, argv: ["run", "--", "--config", "x"] });
	assert.throws(() => takeConfigFlag(["status", "--config"]), /needs a file/);
});

test("the vault lists the names the secrets list that match the key pattern, never the environment's, and reads them through the secrets", async () => {
	const v = makeVault({ names: () => ["ANTHROPIC_API_KEY_B", "ANTHROPIC_API_KEY_A", "OTHER"], get: async (n) => `v-${n}` }, "^ANTHROPIC_API_KEY_[A-Z0-9_]+$", { ANTHROPIC_API_KEY_C: "1", HOME: "/h" });
	assert.deepEqual(await v.list(), ["ANTHROPIC_API_KEY_A", "ANTHROPIC_API_KEY_B"]);
	assert.equal(await v.read("ANTHROPIC_API_KEY_A"), "v-ANTHROPIC_API_KEY_A");
	assert.equal(await makeSecrets("1password", { X_KEY: "1" }).get("X_KEY"), null, "a key in the environment is not read");
	assert.equal(makeSecrets("1password", {}).name, "1password");
});

test("an engine command goes to the engine: help prints the poolshark help and exits 0, --config included", async () => {
	const dir = setup();
	const file = path.join(dir, "other.json");
	fs.writeFileSync(file, "{}");
	const proc = fakeProc(["--config", file, "help"], {});
	const code = await run(proc, { env: { POOLSHARK_STATE_DIR: dir } });
	assert.equal(code, 0);
	assert.equal(proc.out, `${HELP}\n`);
});

test("help <command> and <command> --help print only that command's lines; help alone and an unknown name print the whole block", async () => {
	const dir = setup();
	const out = async (args) => {
		const proc = fakeProc(args, {});
		assert.equal(await run(proc, { env: { POOLSHARK_STATE_DIR: dir } }), 0);
		return proc.out;
	};
	const update = await out(["update", "--help"]);
	assert.match(update, /^usage: poolshark update /);
	assert.doesNotMatch(update, /poolshark run|poolshark status|exit codes/);
	const runHelp = await out(["help", "run"]);
	assert.match(runHelp, /^usage: poolshark \[--config <file>\] run --kind/);
	assert.doesNotMatch(runHelp, /poolshark update|poolshark tick/);
	const resets = await out(["help", "resets"]);
	assert.match(resets, /resets requests/);
	assert.doesNotMatch(resets, /poolshark update|poolshark run/);
	assert.equal(await out(["help"]), `${HELP}\n`);
	assert.equal(await out(["help", "nosuch"]), `${HELP}\n`);
});

test("--version and -v print the package version and exit 0, before any config is read", async () => {
	const { version } = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
	for (const flag of ["--version", "-v"]) {
		const proc = fakeProc([flag], {});
		assert.equal(await run(proc, { env: { POOLSHARK_CONFIG: "/nonexistent/config.json" } }), 0);
		assert.equal(proc.out, `${version}\n`);
	}
});

test("the help text uses plain words: no internal rule numbers", () => {
	assert.doesNotMatch(HELP, /rule \d/);
	assert.match(HELP, /poolshark help \| --version/);
});

test("an unknown command exits 2 with the usage; a bad config file exits 2 before any command runs", async () => {
	const proc = fakeProc(["frobnicate"], {});
	assert.equal(await run(proc, { env: { POOLSHARK_STATE_DIR: setup() } }), 2);
	assert.match(proc.err, /unknown command frobnicate/);
	assert.ok(proc.err.trim().split("\n").length <= 9, "a cause line and no more than 8 usage lines");
	const resets = fakeProc(["resets", "bogus"], {});
	assert.equal(await run(resets, { env: { POOLSHARK_STATE_DIR: setup() } }), 2);
	assert.match(resets.err, /usage: poolshark resets list/);
	assert.doesNotMatch(resets.err, /poolshark run --kind|poolshark tick/);
	const dir = setup();
	fs.writeFileSync(path.join(dir, "config.json"), "{nope");
	const bad = fakeProc(["status"], {});
	assert.equal(await run(bad, { env: { POOLSHARK_STATE_DIR: dir } }), 2);
	assert.match(bad.err, /not readable JSON/);
	assert.equal(await run(fakeProc(["status", "--config"], {}), { env: {} }), 2);
});

test("lend returns a lease and report records the budget with no output; an unknown lease and a bad number exit 2, an unknown column exits 2, no app exits 3", async () => {
	const dir = setup({});
	fs.writeFileSync(path.join(dir, "linear-pools.json"), JSON.stringify({ groups: { pages: ["ALPHA"] }, default: "pages" }));
	const env = { POOLSHARK_STATE_DIR: dir, LINEAR_ALPHA_CLIENT_ID: "id", LINEAR_ALPHA_CLIENT_SECRET: "sec", LINEAR_TOKEN_URL: "https://tokens.invalid/t" };
	const fetch = async () => ({ ok: true, json: async () => ({ access_token: "tok-1", expires_in: 600 }) });
	const lendProc = fakeProc(["lend", "pages"], env);
	assert.equal(await run(lendProc, { env, fetch }), 0, lendProc.err);
	const lease = JSON.parse(lendProc.out);
	assert.equal(lease.app, "alpha");
	assert.equal(lease.secret, "tok-1");
	assert.ok(lease.lease_ends_at);
	const rep = fakeProc(["report", lease.lease, "--remaining", "40", "--reset-at", "2030-01-01T00:00:00Z"], env);
	assert.equal(await run(rep, { env, fetch }), 0);
	assert.equal(rep.out, "");
	const bad = fakeProc(["report", "nope", "--remaining", "1", "--reset-at", "2030-01-01T00:00:00Z"], env);
	assert.equal(await run(bad, { env, fetch }), 2);
	assert.match(bad.err, /unknown lease/);
	for (const form of [["--remaining=40", "--reset-at=2030-01-01T00:00:00Z"], ["--remaining=40", "--reset-at", "2030-01-01T00:00:00Z"]]) {
		const eq = fakeProc(["report", lease.lease, ...form], env);
		assert.equal(await run(eq, { env, fetch }), 0, `${form.join(" ")}: ${eq.err}`);
		assert.equal(eq.out, "");
		const unknown = fakeProc(["report", "nope", ...form], env);
		assert.equal(await run(unknown, { env, fetch }), 2);
		assert.equal(unknown.err, bad.err, "the = form reaches the same check as the space form");
	}
	const num = fakeProc(["report", lease.lease, "--remaining", "x", "--reset-at", "2030-01-01T00:00:00Z"], env);
	assert.equal(await run(num, { env, fetch }), 2);
	const none = fakeProc(["lend", "pages"], env);
	assert.equal(await run(none, { env, fetch: async () => ({ ok: false, status: 401 }) }), 3);
	assert.match(none.err, /no app can lend/);
	const col = fakeProc(["lend", "nope"], env);
	assert.equal(await run(col, { env, fetch }), 2);
	assert.match(col.err, /unknown column: nope/);
});

test("C-FLG-2: a caller guard passed to run() as an engine provider refuses before any lane with exit 10", async () => {
	const dir = setup({});
	const env = { POOLSHARK_STATE_DIR: dir };
	const asked = [];
	const callerGuard = async (job) => (asked.push(job.caller), { refused: "this caller may not run here" });
	const p = fakeProc(["run", "--kind", "judgment", "--caller", "run:job-7", "--", "look at it"], env);
	assert.equal(await run(p, { env, engine: { callerGuard } }), 10);
	assert.deepEqual(asked, ["run:job-7"]);
	assert.match(p.err, /refused: this caller may not run here/);
});

test("C-LND-8: the contract's example config with its group file lends from linear-pages", async () => {
	const contract = fs.readFileSync(new URL("../docs/contract.md", import.meta.url), "utf8");
	const config = JSON.parse(/## 3\. The column config[\s\S]*?```\n([\s\S]*?)```/.exec(contract)[1]);
	const pools = JSON.parse(/C-LND-8[\s\S]*?```\n([\s\S]*?)```/.exec(contract)[1]);
	const dir = setup(config);
	fs.writeFileSync(path.join(dir, "linear-pools.json"), JSON.stringify(pools));
	const app = pools.groups["linear-pages"][0];
	const env = { POOLSHARK_STATE_DIR: dir, [`LINEAR_${app}_CLIENT_ID`]: "id", [`LINEAR_${app}_CLIENT_SECRET`]: "sec", LINEAR_TOKEN_URL: "https://tokens.invalid/t" };
	const fetch = async () => ({ ok: true, json: async () => ({ access_token: "tok-1", expires_in: 600 }) });
	const p = fakeProc(["lend", "linear-pages"], env);
	assert.equal(await run(p, { env, fetch }), 0, p.err);
	assert.equal(JSON.parse(p.out).app, app.toLowerCase());
});

test("lend on a group whose name starts with github mints a GitHub App installation token, and never asks the Linear endpoint", async () => {
	const { privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
	const dir = setup({});
	fs.writeFileSync(path.join(dir, "linear-pools.json"), JSON.stringify({ groups: { pages: ["ALPHA"], "github-reads": ["ENGINE"] }, default: "pages" }));
	const env = { POOLSHARK_STATE_DIR: dir, GITHUB_APP_ENGINE_ID: "123", GITHUB_APP_ENGINE_PRIVATE_KEY: privateKey.export({ type: "pkcs1", format: "pem" }), GITHUB_APP_ENGINE_INSTALLATION_ID: "77" };
	const asked = [];
	const fetch = async (url, o = {}) => {
		asked.push(`${o.method ?? "GET"} ${url}`);
		return { ok: true, status: 201, json: async () => ({ token: "ghs_lent", expires_at: new Date(Date.now() + 3_600_000).toISOString() }) };
	};
	const proc = fakeProc(["lend", "github-reads"], env);
	assert.equal(await run(proc, { env, fetch }), 0, proc.err);
	const lease = JSON.parse(proc.out);
	assert.equal(lease.app, "engine");
	assert.equal(lease.secret, "ghs_lent");
	assert.deepEqual(asked, ["POST https://api.github.com/app/installations/77/access_tokens"]);
	const rep = fakeProc(["report", lease.lease, "--remaining", "4000", "--reset-at", "2030-01-01T00:00:00Z"], env);
	assert.equal(await run(rep, { env, fetch }), 0, rep.err);
	// --keep: two runs of the command give one token; the second only asks whether GitHub still takes it.
	const kept = [];
	for (let i = 0; i < 2; i++) {
		const p = fakeProc(["lend", "github-reads", "--keep", "engine"], env);
		assert.equal(await run(p, { env, fetch }), 0, p.err);
		kept.push(JSON.parse(p.out));
	}
	assert.deepEqual(kept[1], kept[0]);
	assert.deepEqual(asked.slice(1), ["POST https://api.github.com/app/installations/77/access_tokens", "GET https://api.github.com/rate_limit"]);
});

test("a write group is lent by name for named repositories: GitHub is asked for those repositories and permissions, the record holds no token, a lend with no name never returns it, and doctor shows each app's permissions", async () => {
	const { privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
	const pem = privateKey.export({ type: "pkcs1", format: "pem" });
	const dir = setup({});
	fs.writeFileSync(path.join(dir, "linear-pools.json"), JSON.stringify({ groups: { "github-reads": ["READER"], "github-merges": ["MERGER"] }, default: "github-merges", write: ["github-merges"] }));
	const env = { POOLSHARK_STATE_DIR: dir, GITHUB_APP_READER_ID: "1", GITHUB_APP_READER_PRIVATE_KEY: pem, GITHUB_APP_READER_INSTALLATION_ID: "10", GITHUB_APP_MERGER_ID: "2", GITHUB_APP_MERGER_PRIVATE_KEY: pem, GITHUB_APP_MERGER_INSTALLATION_ID: "20" };
	const asked = [];
	const fetch = async (url, o = {}) => {
		asked.push({ url, body: o.body ? JSON.parse(o.body) : null });
		if (url.endsWith("/app")) {
			const id = JSON.parse(Buffer.from(o.headers.Authorization.split(".")[1], "base64url")).iss;
			return { ok: true, status: 200, json: async () => ({ permissions: id === "1" ? { contents: "read", metadata: "read" } : { contents: "write", pull_requests: "write" } }) };
		}
		return { ok: true, status: 201, json: async () => ({ token: "ghs_lent_secret", expires_at: new Date(Date.now() + 3_600_000).toISOString() }) };
	};
	const none = fakeProc(["lend"], env);
	assert.equal(await run(none, { env, fetch }), 0, none.err);
	assert.equal(JSON.parse(none.out).app, "reader", "no name: the read group, never the write one");
	const bare = fakeProc(["lend", "github-merges", "--caller", "engine"], env);
	assert.equal(await run(bare, { env, fetch }), 2);
	assert.match(bare.err, /name the repositories with --repo/);
	assert.equal(asked.filter((a) => a.url.includes("/20/")).length, 0, "no token was asked for before the refusal");
	const p = fakeProc(["lend", "github-merges", "--repo", "owner/scratch", "--permissions", "contents=write,pull_requests=write", "--caller", "engine"], env);
	assert.equal(await run(p, { env, fetch, now: () => NOW }), 0, p.err);
	assert.equal(JSON.parse(p.out).secret, "ghs_lent_secret");
	assert.deepEqual(asked.at(-1), { url: "https://api.github.com/app/installations/20/access_tokens", body: { repositories: ["scratch"], permissions: { contents: "write", pull_requests: "write" } } });
	const log = fs.readFileSync(path.join(dir, "lend-log.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
	assert.deepEqual(log.filter((r) => r.repositories.length).map((r) => [r.caller, r.group, r.repositories]), [["engine", "github-merges", ["owner/scratch"]]], "the read lend before it is a record too, with no repository");
	for (const f of fs.readdirSync(dir)) assert.ok(!fs.readFileSync(path.join(dir, f), "utf8").includes("ghs_lent_secret"), `${f} holds no token`);
	assert.ok(!p.err.includes("ghs_lent_secret"));
	const doc = fakeProc(["doctor", "--json"], env);
	await run(doc, { env, fetch });
	const rows = JSON.parse(doc.out).checks.filter((c) => c.name.startsWith("github-app"));
	assert.deepEqual(rows.map((r) => [r.name, r.warn ?? false]), [["github-app reader", false], ["github-app merger", false]]);
	assert.match(rows[1].detail, /in write group github-merges: contents=write, pull_requests=write/);
});

test("gh install turns the merge step on only for a named caller and a write group that holds an app", async () => {
	const b = ghBox();
	const dir = setup({});
	fs.writeFileSync(path.join(dir, "linear-pools.json"), JSON.stringify({ groups: { "github-reads": ["READER"], "github-merges": ["MERGER"], "github-plain": ["PLAIN"] }, default: "github-reads", write: ["github-merges"] }));
	const env = { POOLSHARK_STATE_DIR: dir, PATH: path.dirname(b) };
	const wrap = path.join(dir, "bin", "gh");
	for (const args of [["--merge-group", "github-merges"], ["--merge-caller", "engine", "--merge-group", "github-plain"], ["--merge-caller", "engine", "--merge-group", "github-nope"], ["--merge-caller", "bad name"]]) {
		const p = fakeProc(["gh", "install", "--bin", b, ...args], env);
		assert.equal(await run(p, { env }), 2, args.join(" "));
		assert.equal(fs.existsSync(wrap), false);
	}
	const ok = fakeProc(["gh", "install", "--bin", b, "--merge-caller", "engine"], env);
	assert.equal(await run(ok, { env }), 0, ok.err);
	const text = fs.readFileSync(wrap, "utf8");
	assert.ok(text.includes("MERGE_CALLER='engine'") && text.includes("MERGE_GROUP='github-merges'"));
	const plain = fakeProc(["gh", "install", "--bin", b], env);
	assert.equal(await run(plain, { env }), 0, plain.err);
	assert.ok(!fs.readFileSync(wrap, "utf8").includes("MERGE_CALLER"), "install with no merge flag turns the step off");
});

function ghBox() {
	const d = tmpDir("poolshark-ghbin");
	const real = path.join(d, "gh");
	fs.writeFileSync(real, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
	return real;
}

test("tick reads the credit through the secrets, writes credit-left.json and last-tick.json; credit prints it as text or JSON", async () => {
	const dir = setup({ sources: { console: { type: "console-credit", orgs: [{ name: "org-a", adminKey: "ADMIN_A", planUsd: 200, grantDay: 1, keys: ["ANTHROPIC_API_KEY_A"] }] } } });
	const env = { POOLSHARK_STATE_DIR: dir, ADMIN_A: "admin-secret" };
	const seen = [];
	const fetch = async (url, o) => {
		seen.push(o?.headers?.["x-api-key"]);
		return { ok: true, status: 200, json: async () => ({ data: [], has_more: false }), text: async () => JSON.stringify({ data: [], has_more: false }) };
	};
	const proc = fakeProc(["tick", "--json"], env);
	assert.equal(await run(proc, { env, fetch, now: () => NOW }), 0);
	const res = JSON.parse(proc.out);
	assert.equal(res.at, new Date(NOW).toISOString());
	assert.deepEqual(res.claimed, []);
	assert.equal(res.readings[0].org, "org-a");
	assert.ok(seen.length > 0 && seen.every((k) => k === "admin-secret"));
	assert.doesNotMatch(proc.out, /admin-secret/);
	assert.ok(fs.existsSync(path.join(dir, "credit-left.json")));
	assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "last-tick.json"), "utf8")), { at: res.at });
	const text = fakeProc(["tick"], env);
	assert.equal(await run(text, { env, fetch, now: () => NOW }), 0);
	assert.match(text.out, /^tick at /);
	const asJson = fakeProc(["credit", "--json"], env);
	assert.equal(await run(asJson, { env, fetch }), 0);
	assert.equal(JSON.parse(asJson.out).orgs[0].org, "org-a");
	const asText = fakeProc(["credit"], env);
	assert.equal(await run(asText, { env, fetch }), 0);
	assert.match(asText.out, /^credit left \(read /);
	assert.match(asText.out, /org-a:/);
});

test("an org with a plan amount of 0 beside a paid org: tick, credit and status still run and both orgs are listed", async () => {
	const orgs = [{ name: "org-free", adminKey: "ADMIN_F", planUsd: 0, grantDay: 1, keys: ["ANTHROPIC_API_KEY_F"] }, { name: "org-paid", adminKey: "ADMIN_P", planUsd: 200, grantDay: 1, keys: ["ANTHROPIC_API_KEY_P"] }];
	const dir = setup({ sources: { console: { type: "console-credit", orgs } } });
	const env = { POOLSHARK_STATE_DIR: dir, ADMIN_F: "admin-f", ADMIN_P: "admin-p" };
	const fetch = async () => ({ ok: true, status: 200, json: async () => ({ data: [], has_more: false }), text: async () => "{}" });
	const tick = fakeProc(["tick", "--json"], env);
	assert.equal(await run(tick, { env, fetch, now: () => NOW }), 0, tick.err);
	assert.deepEqual(JSON.parse(tick.out).readings.map((r) => [r.org, r.plan_usd, r.left_usd, r.state]), [["org-free", 0, 0, "spent"], ["org-paid", 200, 200, "ok"]]);
	const asText = fakeProc(["credit"], env);
	assert.equal(await run(asText, { env, fetch }), 0, asText.err);
	assert.match(asText.out, /org-free:/);
	assert.match(asText.out, /org-paid:/);
	const status = fakeProc(["status", "--json"], env);
	assert.equal(await run(status, { env, fetch, exec, now: () => NOW }), 0, status.err);
	assert.deepEqual(JSON.parse(status.out).credit_orgs.map((o) => o.org), ["org-free", "org-paid"]);
});

test("credit with no reading yet exits 0 and says so, as text and as JSON (C-EXIT-1)", async () => {
	const proc = fakeProc(["credit"], {});
	assert.equal(await run(proc, { env: { POOLSHARK_STATE_DIR: setup() } }), 0);
	assert.match(proc.out, /no credit reading yet/);
	const asJson = fakeProc(["credit", "--json"], {});
	assert.equal(await run(asJson, { env: { POOLSHARK_STATE_DIR: setup() } }), 0);
	assert.deepEqual(JSON.parse(asJson.out), { at: null, orgs: [], note: "no credit reading yet" });
});

test("tick deletes an old done or unreadable batch intent; a dry run and status keep them", async () => {
	const dir = setup({});
	const env = { POOLSHARK_STATE_DIR: dir };
	const intents = path.join(dir, "batch-intents");
	fs.mkdirSync(intents, { recursive: true });
	const aged = (Date.now() - 25 * HOUR) / 1000;
	for (const [name, text] of [["mac-a-done.json", JSON.stringify({ id: "mac-a-done", state: "done" })], ["mac-a-empty.json", ""], ["mac-a-open.json", JSON.stringify({ id: "mac-a-open", state: "open" })]]) {
		fs.writeFileSync(path.join(intents, name), text);
		fs.utimesSync(path.join(intents, name), aged, aged);
	}
	const all = fs.readdirSync(intents).sort();
	assert.equal(await run(fakeProc(["status", "--json", "--pool-only"], env), { env }), 0);
	assert.deepEqual(fs.readdirSync(intents).sort(), all, "status deletes nothing");
	assert.equal(await run(fakeProc(["tick", "--dry-run"], env), { env }), 0);
	assert.deepEqual(fs.readdirSync(intents).sort(), all, "a dry run deletes nothing");
	assert.equal(await run(fakeProc(["tick"], env), { env }), 0);
	assert.deepEqual(fs.readdirSync(intents), ["mac-a-open.json"]);
});

test("tick exits 0 with a failing accounts program, names the fault in warnings, writes last-tick.json and a warning event (C-EXIT-1, C-EVT-4)", async () => {
	const dir = setup({ sources: { a: accountsSource } });
	const env = { POOLSHARK_STATE_DIR: dir };
	const broken = async () => {
		throw new Error("accounts program exploded");
	};
	const proc = fakeProc(["tick", "--json"], env);
	assert.equal(await run(proc, { env, exec: broken, now: () => NOW, fetch: resetFetch(50) }), 0, proc.err);
	const res = JSON.parse(proc.out);
	assert.deepEqual(res.claimed, []);
	assert.equal(res.warnings.length, 1);
	assert.equal(res.warnings[0].kind, "logins-not-read");
	assert.match(res.warnings[0].detail, /accounts program exploded/);
	assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "last-tick.json"), "utf8")), { at: res.at });
	const events = fs.readFileSync(path.join(dir, "events", "2030-01-10.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
	assert.deepEqual(events, [{ at: res.at, type: "warning", kind: "logins-not-read", detail: res.warnings[0].detail }]);
	const text = fakeProc(["tick"], env);
	assert.equal(await run(text, { env, exec: broken, now: () => NOW, fetch: resetFetch(50) }), 0);
	assert.match(text.out, /warning: .*accounts program exploded/);
});


test("resets list prints the rows; resets claim claims one reset on the named login, by --grant", async () => {
	const dir = setup({ sources: { a: accountsSource } });
	const env = { POOLSHARK_STATE_DIR: dir };
	const base = { env, exec, now: () => NOW };
	const list = fakeProc(["resets", "list", "--json"], env);
	assert.equal(await run(list, { ...base, fetch: resetFetch(50) }), 0);
	assert.deepEqual(JSON.parse(list.out).resets.map((r) => r.grant), ["g1"]);
	const text = fakeProc(["resets", "list"], env);
	assert.equal(await run(text, { ...base, fetch: resetFetch(50) }), 0);
	assert.match(text.out, /#1 /);
	const posts = [];
	const claim = fakeProc(["resets", "claim", "1", "--grant", "g1", "--json"], env);
	assert.equal(await run(claim, { ...base, fetch: resetFetch(99, posts) }), 0);
	assert.equal(JSON.parse(claim.out).outcome, "reset");
	assert.equal(posts.length, 1);
	assert.equal(await run(fakeProc(["resets", "claim", "9"], env), { ...base, fetch: resetFetch(99) }), 2);
	assert.equal(await run(fakeProc(["resets"], env), { ...base, fetch: resetFetch(99) }), 2);
});

test("resets claim takes --grant=<id> exactly as --grant <id>, and refuses a second --grant", async () => {
	const dir = setup({ sources: { a: accountsSource } });
	const env = { POOLSHARK_STATE_DIR: dir };
	const base = { env, exec, now: () => NOW };
	const claim = async (...flags) => {
		const posts = [];
		const proc = fakeProc(["resets", "claim", "1", ...flags, "--json"], env);
		const code = await run(proc, { ...base, fetch: resetFetch(99, posts) });
		// The request id is new on each claim; everything else must match.
		return { code, out: proc.out.replace(/"request_id":"[^"]*",?/, ""), err: proc.err, posts };
	};
	for (const grant of ["g1", "other-grant"]) assert.deepEqual(await claim(`--grant=${grant}`), await claim("--grant", grant), grant);
	assert.equal(JSON.parse((await claim("--grant=g1")).out).outcome, "reset");
	assert.notEqual((await claim("--grant=other-grant")).out, (await claim()).out, "the grant is used, not the default");
	const twice = await claim("--grant", "g1", "--grant=other-grant");
	assert.equal(twice.code, 2);
	assert.match(twice.err, /--grant is given twice/);
	assert.equal(twice.posts.length, 0);
});

test("resets without a configured accounts source exits 2 and says so", async () => {
	const proc = fakeProc(["resets", "list"], {});
	assert.equal(await run(proc, { env: { POOLSHARK_STATE_DIR: setup() } }), 2);
	assert.match(proc.err, /accountsCommand/);
});

test("tick runs rule 2 on the logins; --dry-run and claims.enabled false claim nothing", async () => {
	const posts = [];
	const soon = { ...usageBody(10) };
	soon.cedar_ember.grants[0].ends_at = new Date(NOW + 10 * 60_000).toISOString();
	const fetch = async (url, o = {}) => (o.method === "POST" ? (posts.push(url), { ok: true, status: 200, text: async () => JSON.stringify({ result: "reset" }) }) : { ok: true, status: 200, text: async () => JSON.stringify(soon) });
	const env = { POOLSHARK_STATE_DIR: setup({ sources: { a: accountsSource } }) };
	const dry = fakeProc(["tick", "--dry-run", "--json"], env);
	assert.equal(await run(dry, { env, exec, now: () => NOW, fetch }), 0);
	assert.deepEqual(JSON.parse(dry.out).claimed, []);
	assert.equal(posts.length, 0);
	const live = fakeProc(["tick", "--json"], env);
	assert.equal(await run(live, { env, exec, now: () => NOW, fetch }), 0);
	assert.equal(JSON.parse(live.out).claimed.length, 1);
	assert.equal(posts.length, 1);
	const off = { POOLSHARK_STATE_DIR: setup({ sources: { a: accountsSource }, claims: { enabled: false } }) };
	const offProc = fakeProc(["tick", "--json"], off);
	assert.equal(await run(offProc, { env: off, exec, now: () => NOW, fetch }), 0);
	assert.deepEqual(JSON.parse(offProc.out).claimed, []);
	assert.equal(posts.length, 1);
});

// The 0.8.0 mark of a running pool job: `pool-busy/<account>.<pid>.0`. Nothing reads it now; the tests plant it with a live process id.
const plantOldMark = (dir, account) => {
	fs.mkdirSync(path.join(dir, "pool-busy"), { recursive: true });
	fs.writeFileSync(path.join(dir, "pool-busy", `${account}.${process.pid}.0`), "");
};
const soonFetch = (posts, endsInMs) => {
	const soon = { ...usageBody(10) };
	soon.cedar_ember.grants[0].ends_at = new Date(NOW + endsInMs).toISOString();
	return async (url, o = {}) => (o.method === "POST" ? (posts.push(url), { ok: true, status: 200, text: async () => JSON.stringify({ result: "reset" }) }) : { ok: true, status: 200, text: async () => JSON.stringify(soon) });
};

test("tick claims a rule 2 claim on an account a live process marked with the old busy mark", async () => {
	const posts = [];
	const dir = setup({ sources: { a: accountsSource } });
	const env = { POOLSHARK_STATE_DIR: dir };
	plantOldMark(dir, 1);
	const proc = fakeProc(["tick", "--json"], env);
	assert.equal(await run(proc, { env, exec, now: () => NOW, fetch: soonFetch(posts, 10 * 60_000) }), 0);
	assert.equal(JSON.parse(proc.out).claimed.length, 1);
	assert.equal(posts.length, 1);
});

test("tick still claims nothing for a reset that ends in more than 30 minutes, old busy mark or not", async () => {
	const posts = [];
	const dir = setup({ sources: { a: accountsSource } });
	const env = { POOLSHARK_STATE_DIR: dir };
	plantOldMark(dir, 1);
	const proc = fakeProc(["tick", "--json"], env);
	assert.equal(await run(proc, { env, exec, now: () => NOW, fetch: soonFetch(posts, 40 * 60_000) }), 0);
	assert.deepEqual(JSON.parse(proc.out).claimed, []);
	assert.equal(posts.length, 0);
});

test("ask mode: with the old busy mark, an open or a rejected request sends nothing", async () => {
	const posts = [];
	const dir = setup({ sources: { a: accountsSource }, claims: { mode: "ask" } });
	const env = { POOLSHARK_STATE_DIR: dir };
	plantOldMark(dir, 1);
	const go = async (...args) => {
		const proc = fakeProc(args, env);
		const code = await run(proc, { env, exec, now: () => NOW, fetch: soonFetch(posts, 10 * 60_000) });
		return { code, out: proc.out };
	};
	const first = JSON.parse((await go("tick", "--json")).out);
	assert.equal(first.requested.length, 1);
	assert.deepEqual(first.claimed, []);
	assert.equal(posts.length, 0, "an open request sends nothing");
	assert.equal((await go("resets", "reject", first.requested[0])).code, 0);
	assert.deepEqual(JSON.parse((await go("tick", "--json")).out).claimed, []);
	assert.equal(posts.length, 0, "a rejected request sends nothing");
});

test("ask mode: with the old busy mark, an approved request is claimed once", async () => {
	const posts = [];
	const dir = setup({ sources: { a: accountsSource }, claims: { mode: "ask" } });
	const env = { POOLSHARK_STATE_DIR: dir };
	plantOldMark(dir, 1);
	const go = async (...args) => {
		const proc = fakeProc(args, env);
		const code = await run(proc, { env, exec, now: () => NOW, fetch: soonFetch(posts, 10 * 60_000) });
		return { code, out: proc.out };
	};
	const first = JSON.parse((await go("tick", "--json")).out);
	assert.equal((await go("resets", "approve", first.requested[0])).code, 0);
	assert.equal(JSON.parse((await go("tick", "--json")).out).claimed.length, 1);
	assert.equal(posts.length, 1);
});

test("tick shows state paused by limit for an org whose key last refused with the limit text", async () => {
	const dir = setup({ sources: { console: { type: "console-credit", orgs: [{ name: "org-a", adminKey: "ADMIN_A", planUsd: 200, grantDay: 1, keys: ["ANTHROPIC_API_KEY_A"] }] } } });
	fs.writeFileSync(path.join(dir, "credit-refusals.json"), JSON.stringify({ ANTHROPIC_API_KEY_A: "You have reached your specified API usage limits." }));
	const env = { POOLSHARK_STATE_DIR: dir, ADMIN_A: "admin-secret" };
	const fetch = async () => ({ ok: true, status: 200, json: async () => ({ data: [], has_more: false }), text: async () => "{}" });
	const proc = fakeProc(["tick", "--json"], env);
	assert.equal(await run(proc, { env, fetch, now: () => NOW }), 0);
	assert.equal(JSON.parse(proc.out).readings[0].state, "paused by limit");
});

test("tick --dry-run --json lists the due rule 2 claim in planned, with claims on and with claims off, and sends no POST", async () => {
	const posts = [];
	const soon = { ...usageBody(10) };
	soon.cedar_ember.grants[0].ends_at = new Date(NOW + 10 * 60_000).toISOString();
	const fetch = async (url, o = {}) => (o.method === "POST" ? (posts.push(url), { ok: true, status: 200, text: async () => JSON.stringify({ result: "reset" }) }) : { ok: true, status: 200, text: async () => JSON.stringify(soon) });
	for (const claims of [{ enabled: true }, { enabled: false }]) {
		const env = { POOLSHARK_STATE_DIR: setup({ sources: { a: accountsSource }, claims }) };
		const dry = fakeProc(["tick", "--dry-run", "--json"], env);
		assert.equal(await run(dry, { env, exec, now: () => NOW, fetch }), 0);
		const res = JSON.parse(dry.out);
		assert.deepEqual(res.planned, [{ account: 1, grant: "g1", rule: 2 }], `claims ${claims.enabled}`);
		assert.deepEqual(res.claimed, []);
	}
	assert.equal(posts.length, 0);
	const off = { POOLSHARK_STATE_DIR: setup({ sources: { a: accountsSource }, claims: { enabled: false } }) };
	const live = fakeProc(["tick", "--json"], off);
	assert.equal(await run(live, { env: off, exec, now: () => NOW, fetch }), 0);
	assert.equal(JSON.parse(live.out).planned, undefined, "a tick that is not a dry run keeps its shape");
	assert.equal(posts.length, 0);
});

test("claims.enabled false still lets resets claim work by hand", async () => {
	const env = { POOLSHARK_STATE_DIR: setup({ sources: { a: accountsSource }, claims: { enabled: false } }) };
	const proc = fakeProc(["resets", "claim", "1", "--json"], env);
	assert.equal(await run(proc, { env, exec, now: () => NOW, fetch: resetFetch(99) }), 0);
	assert.equal(JSON.parse(proc.out).outcome, "reset");
});

test("a login program that fails ends resets with exit 1", async () => {
	const env = { POOLSHARK_STATE_DIR: setup({ sources: { a: accountsSource } }) };
	const proc = fakeProc(["resets", "list"], env);
	assert.equal(await run(proc, { env, exec: async () => "not json" }), 1);
	assert.match(proc.err, /resets failed/);
});

test("loadAccounts refuses a missing program and a non-array answer", async () => {
	await assert.rejects(loadAccounts({}), /accountsCommand/);
	await assert.rejects(loadAccounts(accountsSource, async () => "{}"), /JSON array/);
	assert.deepEqual(await loadAccounts(accountsSource, async () => "[]"), []);
});

test("the reset lane claims on a dry column, refuses with the reason, settles on a lost reply and refuses when logins cannot be read", async () => {
	const mk = (fetch) => ({ beta: "b", claudeVersion: "2.1.0", stateDir: setup(), eventsDir: path.join(setup(), "events"), now: () => NOW, fetch });
	const accounts = async () => [account];
	assert.deepEqual(await resetLane(mk(resetFetch(99)), accounts)(), { outcome: "claimed", account: 1 });
	const low = await resetLane(mk(resetFetch(10)), accounts)();
	assert.equal(low.outcome, "refused");
	assert.match(low.detail, /95%/);
	const lost = async (url, o = {}) => {
		if (o.method === "POST") throw new Error("socket closed");
		return { ok: true, status: 200, text: async () => JSON.stringify(usageBody(99)) };
	};
	const unknown = await resetLane(mk(lost), accounts)();
	assert.equal(unknown.outcome, "unknown");
	assert.equal(unknown.settled, true);
	const unread = await resetLane(mk(resetFetch(99)), async () => Promise.reject(new Error("no program")))();
	assert.equal(unread.outcome, "refused");
	assert.match(unread.detail, /logins not read/);
});

test("the engine's own commands still run with the reset lane wired: status prints JSON", async () => {
	const env = { POOLSHARK_STATE_DIR: setup({ sources: { a: accountsSource } }) };
	const proc = fakeProc(["status", "--json"], env);
	assert.equal(await run(proc, { env, now: () => NOW }), 0);
	assert.ok(JSON.parse(proc.out));
});

test("--help, -h and help on tick, credit, resets, lend and report print that command's own usage, exit 0 and run nothing", async () => {
	for (const command of ["tick", "credit", "resets", "lend", "report"]) {
		for (const flag of ["--help", "-h"]) {
			const dir = setup({ sources: { a: accountsSource } });
			const env = { POOLSHARK_STATE_DIR: dir };
			const proc = fakeProc([command, flag], env);
			const fetch = async () => assert.fail(`${command} ${flag} called the network`);
			assert.equal(await run(proc, { env, fetch, exec, now: () => NOW }), 0, `${command} ${flag}: ${proc.err}`);
			assert.ok(proc.out.startsWith(`usage: poolshark ${command} `) || proc.out.includes(` ${command} `), `${command} ${flag}`);
			assert.ok(proc.out.length < HELP.length / 2, `${command} ${flag} prints only its own lines`);
			assert.deepEqual(fs.readdirSync(dir), ["config.json"], `${command} ${flag} wrote nothing`);
		}
	}
});

test("help lists every command of contract section 2.1", () => {
	const contract = fs.readFileSync(new URL("../docs/contract.md", import.meta.url), "utf8");
	const table = /### 2\.1 Commands\n([\s\S]*?)\n\n/.exec(contract)[1];
	const names = [...table.matchAll(/^\| `([a-z-]+)/gm)].map((m) => m[1]);
	assert.ok(names.length >= 14, `the table has ${names.length} commands`);
	for (const name of names) assert.match(HELP, new RegExp(`poolshark (\\[--config <file>\\] )?(.*\\| )?${name}\\b`), name);
});

test("a tick with a revoked admin key warns credit-not-read, exits 0, and status lists the warning", async () => {
	const dir = setup({ sources: { console: { type: "console-credit", orgs: [{ name: "org-a", adminKey: "ADMIN_A", planUsd: 200, grantDay: 1, keys: ["ANTHROPIC_API_KEY_A"] }] } } });
	const env = { POOLSHARK_STATE_DIR: dir, ADMIN_A: "revoked-value" };
	const fetch = async () => ({ ok: false, status: 401, json: async () => ({ error: { message: "invalid x-api-key" } }), text: async () => JSON.stringify({ error: { message: "invalid x-api-key" } }) });
	const proc = fakeProc(["tick", "--json"], env);
	assert.equal(await run(proc, { env, fetch, now: () => NOW }), 0, proc.err);
	const res = JSON.parse(proc.out);
	assert.equal(res.readings[0].state, "not read");
	assert.deepEqual(res.warnings.map((w) => w.kind), ["credit-not-read"]);
	assert.match(res.warnings[0].detail, /^org-a: /);
	const text = fakeProc(["tick"], { POOLSHARK_STATE_DIR: setup(JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8"))), ADMIN_A: "revoked-value" });
	await run(text, { env: text.env, fetch, now: () => NOW });
	assert.match(text.out, /warning: org-a: credit not read/);
	const status = fakeProc(["status", "--json", "--pool-only"], env);
	assert.equal(await run(status, { env, now: () => NOW }), 0);
	assert.deepEqual(JSON.parse(status.out).warnings, ["credit not read: org-a"]);
});

test("C-CMD-3, C-CMD-4: an unknown argument on tick, credit, resets, lend and report exits 2 with that command's usage line and runs nothing", async () => {
	const report = ["report", "lease-1", "--remaining", "5", "--reset-at", "2030-01-10T05:00:00Z"];
	const cases = [
		[["tick", "--nope"], /^usage: poolshark tick /m],
		[["tick", "--json", "extra"], /^usage: poolshark tick /m],
		[["credit", "--nope"], /^usage: poolshark credit /m],
		[["resets", "list", "--nope"], /^usage: poolshark resets /m],
		[["resets", "claim", "1", "--grant", "g1", "--nope"], /^usage: poolshark resets /m],
		[["lend", "--nope"], /^usage: poolshark lend /m],
		[["lend", "col-a", "col-b"], /^usage: poolshark lend /m],
		[[...report, "--nope"], /^usage: poolshark report /m],
	];
	const snapshot = (dir) => fs.readdirSync(dir, { recursive: true }).sort().map((f) => [f, fs.statSync(path.join(dir, f)).isFile() ? fs.readFileSync(path.join(dir, f), "utf8") : "dir"]);
	for (const [argv, line] of cases) {
		const dir = setup({ sources: { a: accountsSource } });
		fs.writeFileSync(path.join(dir, "lend-state.json"), JSON.stringify({ leases: {} }));
		const before = snapshot(dir);
		const env = { POOLSHARK_STATE_DIR: dir };
		const proc = fakeProc(argv, env);
		const fetch = async () => assert.fail(`${argv.join(" ")} called the network`);
		const execNone = async () => assert.fail(`${argv.join(" ")} read the logins`);
		assert.equal(await run(proc, { env, fetch, exec: execNone, now: () => NOW }), 2, `${argv.join(" ")}: ${proc.err}`);
		assert.match(proc.err, /unknown argument/, argv.join(" "));
		assert.match(proc.err, line, argv.join(" "));
		assert.equal(proc.out, "", argv.join(" "));
		assert.deepEqual(snapshot(dir), before, `${argv.join(" ")} left the state folder unchanged`);
	}
});

test("plain status prints each warning, and plain credit gives the reason an org was not read", async () => {
	const dir = setup({});
	fs.writeFileSync(path.join(dir, "credit-left.json"), JSON.stringify({ at: new Date(NOW).toISOString(), orgs: [{ org: "org-a", left_usd: null, state: "not read", detail: "admin key not available" }] }));
	const env = { POOLSHARK_STATE_DIR: dir };
	const status = fakeProc(["status", "--pool-only"], env);
	assert.equal(await run(status, { env, now: () => NOW }), 0, status.err);
	assert.match(status.out, /^warning: tick has never run$/m);
	assert.match(status.out, /^warning: credit not read: org-a$/m);
	const credit = fakeProc(["credit"], env);
	assert.equal(await run(credit, { env, now: () => NOW }), 0, credit.err);
	assert.match(credit.out, /org-a: not read left, state not read \(admin key not available\)/);
});

test("loadSetup: claims.mode is auto, ask or off; the older claims.enabled reads as auto or off, and mode wins", () => {
	const modeOf = (claims) => loadSetup({ POOLSHARK_STATE_DIR: setup(claims === undefined ? {} : { claims }) }).claimsMode;
	assert.deepEqual([undefined, { enabled: true }, { enabled: false }, { mode: "auto" }, { mode: "ask" }, { mode: "off" }, { mode: "ask", enabled: false }].map(modeOf), ["auto", "auto", "off", "auto", "ask", "off", "ask"]);
	assert.equal(loadSetup({ POOLSHARK_STATE_DIR: setup({ claims: { mode: "off" } }) }).claimsEnabled, false);
	assert.throws(() => modeOf({ mode: "maybe" }), /claims\.mode: "maybe" is not one of auto, ask, off/);
	assert.throws(() => modeOf({}), /claims\.enabled/);
	assert.throws(() => modeOf({ mode: "ask", enabled: "yes" }), /claims\.enabled/);
	assert.throws(() => loadSetup({ POOLSHARK_STATE_DIR: setup({ sources: { a: { ...accountsSource, api: "http://claims.example.com" } } }) }), /api: must be an https address/);
	assert.equal(loadSetup({ POOLSHARK_STATE_DIR: setup({ sources: { a: { ...accountsSource, api: "http://127.0.0.1:8123" } } }) }).accountsSource.api, "http://127.0.0.1:8123");
});

test("ask mode through the command: tick, the reset lane and resets claim send nothing without a yes; approve lets one claim go", async () => {
	const posts = [];
	const body = usageBody(97);
	body.cedar_ember.grants[0].ends_at = new Date(NOW + 10 * 60_000).toISOString();
	const fetch = async (url, o = {}) => (o.method === "POST" ? (posts.push(String(url)), { ok: true, status: 200, text: async () => JSON.stringify({ result: "reset" }) }) : { ok: true, status: 200, text: async () => JSON.stringify(body) });
	const dir = setup({ sources: { a: accountsSource }, claims: { mode: "ask" } });
	const env = { POOLSHARK_STATE_DIR: dir };
	const base = { env, exec, now: () => NOW, fetch };
	const go = async (...argv) => {
		const proc = fakeProc(argv, env);
		const code = await run(proc, base);
		return { code, out: proc.out, err: proc.err };
	};
	// Rule 2 through tick: a request, no claim.
	const first = JSON.parse((await go("tick", "--json")).out);
	assert.equal(first.requested.length, 1);
	assert.deepEqual(first.claimed, []);
	// Rule 1 through the reset lane: its own request, no claim.
	const { makeContext } = await import("../src/resets/index.mjs");
	const lane = resetLane(makeContext({ beta: "beta-1", claudeVersion: "2.1.0", stateDir: dir, fetch, now: () => NOW, mode: "ask" }), async () => [account]);
	const refused = await lane();
	assert.equal(refused.outcome, "refused");
	assert.match(refused.detail, /reset request [a-f0-9]{10} waits for an answer/);
	// By hand: refused in ask mode.
	const hand = await go("resets", "claim", "1", "--grant", "g1");
	assert.equal(hand.code, 1);
	assert.match(hand.out, /needs an approved request/);
	assert.equal(posts.length, 0);

	const listed = JSON.parse((await go("resets", "requests", "--json")).out);
	assert.equal(listed.mode, "ask");
	assert.deepEqual(listed.requests.map((q) => [q.rule, q.state]).sort(), [[1, "open"], [2, "open"]]);
	assert.match((await go("resets", "requests")).out, /open  rule 2  account #1 .*\n.*\n.*poolshark resets approve [a-f0-9]{10} \| poolshark resets reject/);
	const status = JSON.parse((await go("status", "--json", "--pool-only")).out);
	assert.equal(status.reset_requests.length, 2);
	assert.match((await go("status", "--pool-only")).out, /^reset request [a-f0-9]{10}: rule \d on account 1, answer before /m);

	const two = listed.requests.find((q) => q.rule === 2).id;
	const one = listed.requests.find((q) => q.rule === 1).id;
	const yes = await go("resets", "approve", two);
	assert.equal(yes.code, 0);
	assert.match(yes.out, /approved: tick claims it in the reset's last 30 minutes/);
	assert.equal((await go("resets", "reject", one)).code, 0);
	assert.equal((await lane()).detail, `reset request ${one} was rejected`);
	assert.equal(JSON.parse((await go("tick", "--json")).out).claimed.length, 1);
	assert.equal(posts.length, 1);
	const again = await go("resets", "approve", two);
	assert.equal(again.code, 1);
	assert.match(again.err, /is claimed; nothing is sent/);
	await go("tick", "--json");
	assert.equal(posts.length, 1);
	assert.equal((await go("resets", "approve", "nope")).code, 1);
	assert.equal((await go("resets", "approve")).code, 2);
	assert.equal((await go("resets", "reject", two, "--nope")).code, 2);
});

test("no line of the help or of an unknown-command usage is longer than 80 characters", async () => {
	const longest = (t) => Math.max(...t.split("\n").map((l) => l.length));
	const help = fakeProc(["--help"], { POOLSHARK_STATE_DIR: setup() });
	assert.equal(await run(help, { env: help.env }), 0);
	assert.ok(longest(help.out) <= 80, `help has a line of ${longest(help.out)} characters`);
	const bogus = fakeProc(["bogus"], { POOLSHARK_STATE_DIR: setup() });
	assert.equal(await run(bogus, { env: bogus.env }), 2);
	assert.ok(longest(bogus.err) <= 80, `unknown command has a line of ${longest(bogus.err)} characters`);
	const tick = fakeProc(["tick", "--bogus"], { POOLSHARK_STATE_DIR: setup() });
	await run(tick, { env: tick.env });
	assert.ok(longest(tick.err) <= 80, `tick usage has a line of ${longest(tick.err)} characters`);
});

test("the help and the run usage line name every run flag that takes a value", async () => {
	const flags = ["--kind", "--model", "--cwd", "--permission-mode", "--allowed-tools", "--add-dir", "--system", "--max-tokens", "--batch-timeout", "--timeout", "--repo", "--branch", "--caller", "--deny-settings", "--disallowed-tools", "--env-allow", "--batch-jobs", "--column", "--job-id", "--provider"];
	const bad = fakeProc(["run", "--kind", "mechanical", "--bogus"], { POOLSHARK_STATE_DIR: setup() });
	assert.equal(await run(bad, { env: bad.env }), 2);
	for (const flag of flags) {
		assert.match(HELP, new RegExp(`${flag} [<a-z]`), flag);
		assert.match(bad.err, new RegExp(`${flag} [<a-z]`), `run usage: ${flag}`);
	}
});

test("gh calls prints the totals of the call log, the login's share and the first line, and says when the window is longer than the log", async () => {
	const dir = setup({});
	const env = { POOLSHARK_STATE_DIR: dir, PATH: "/usr/bin:/bin" };
	const logs = path.join(dir, "gh-calls");
	fs.mkdirSync(logs);
	const now = Date.now();
	const at = (s) => Math.floor((now - s * 1000) / 1000);
	fs.writeFileSync(path.join(logs, "20300101"), [`${at(1000)} rest login -`, `${at(300)} rest app:reader -`, `${at(200)} pr-read login refused`, `${at(100)} merge merge -`, `${at(50)} write own -`].join("\n") + "\n");
	const plain = fakeProc(["gh", "calls", "--since", "10m"], env);
	assert.equal(await run(plain, { env, now: () => now }), 0, plain.err);
	assert.match(plain.out, /: 4\n/);
	assert.match(plain.out, /rest: 1/);
	assert.match(plain.out, /login share: 25%/);
	assert.match(plain.out, /the log's first line is at /);
	assert.doesNotMatch(plain.out, /incomplete/);
	const json = fakeProc(["gh", "calls", "--since", "24h", "--json"], env);
	assert.equal(await run(json, { env, now: () => now }), 0, json.err);
	const j = JSON.parse(json.out);
	assert.deepEqual([j.total, j.complete, j.loginPercent, j.byToken], [5, false, 40, { "app:reader": 1, login: 2, merge: 1, own: 1 }]);
	for (const args of [["gh", "calls", "--since", "soon"], ["gh", "calls", "--bin", "x"]]) assert.equal(await run(fakeProc(args, env), { env }), 2, args.join(" "));
});

test("gh check reads one pull request through the wrapper and passes only when the call log shows a lent app token", async () => {
	const dir = setup({});
	const env = { POOLSHARK_STATE_DIR: dir, PATH: "/usr/bin:/bin" };
	const logs = path.join(dir, "gh-calls");
	const now = Date.now();
	const day = path.join(logs, "20300101");
	const ranWith = [];
	const ghRun = (line) => (file, args) => {
		ranWith.push([file, args]);
		fs.mkdirSync(logs, { recursive: true });
		if (line) fs.writeFileSync(day, `${Math.floor(now / 1000)} ${line}\n`);
		return { status: 0 };
	};
	const go = async (args, deps) => {
		const p = fakeProc(["gh", "check", ...args], env);
		const code = await run(p, { env, now: () => now, ...deps });
		return { code, p };
	};
	const good = await go(["acme/widgets", "7"], { ghRun: ghRun("pr-read app:reader -") });
	assert.equal(good.code, 0, good.p.err);
	assert.match(good.p.out, /^ok: pull request read with a lent token \(app:reader\)/);
	assert.deepEqual(ranWith[0][0], path.join(dir, "bin", "gh"));
	assert.deepEqual(ranWith[0][1].slice(0, 5), ["pr", "view", "7", "--repo", "acme/widgets"]);
	const login = await go(["acme/widgets", "7", "--json"], { ghRun: ghRun("pr-read login nolend") });
	assert.equal(login.code, 1);
	assert.deepEqual([JSON.parse(login.p.out).ok, JSON.parse(login.p.out).why], [false, "nolend"]);
	fs.rmSync(logs, { recursive: true });
	assert.equal((await go(["acme/widgets", "7"], { ghRun: ghRun("") })).code, 1, "no log line");
	assert.equal((await go(["acme/widgets", "7"], { ghRun: () => ({ status: 1 }) })).code, 1, "read failed");
	assert.equal((await go(["acme/widgets", "x"], {})).code, 2);
	assert.equal((await go(["acme"], {})).code, 2);
});

test("a resets subcommand with missing arguments shows only its own usage, with no stray bar", async () => {
	const cases = [
		[["resets", "approve"], "usage: poolshark resets approve <id> [--json]"],
		[["resets", "reject"], "usage: poolshark resets reject <id> [--json]"],
		[["resets", "claim"], "usage: poolshark resets claim <account> [--grant <id>] [--json]"],
		[["resets", "approve", "--nope"], "usage: poolshark resets approve <id> [--json]"],
	];
	for (const [argv, line] of cases) {
		const dir = setup({ sources: { a: accountsSource } });
		const proc = fakeProc(argv, { POOLSHARK_STATE_DIR: dir });
		assert.equal(await run(proc, { env: proc.env, now: () => NOW }), 2, `${argv.join(" ")}: ${proc.err}`);
		assert.ok(proc.err.split("\n").includes(line), `${argv.join(" ")}: ${proc.err}`);
		assert.doesNotMatch(proc.err, /usage: \||^usage:.*(resets list|resets requests|reject.*approve|approve.*reject)/m, argv.join(" "));
	}
});

test("a command that is not tick sends the daily report once when the numbers are on, so an install in use reports every day", async () => {
	const dir = setup();
	fs.writeFileSync(path.join(dir, "telemetry.json"), '{"metrics":true}\n');
	const env = { POOLSHARK_STATE_DIR: dir };
	const posts = [];
	const fetch = async (url, o) => (String(url).includes("posthog") ? (posts.push(JSON.parse(o.body)), { ok: true }) : { ok: true, status: 200, text: async () => "{}", json: async () => ({}) });
	for (const t of [NOW, NOW + HOUR]) assert.equal(await run(fakeProc(["status", "--json"], env), { env, fetch, now: () => t }), 0);
	assert.equal(posts.length, 1);
	assert.equal(posts[0].batch[0].event, "daily_report");
	assert.deepEqual(Object.keys(posts[0].batch[0].properties).filter((k) => !k.startsWith("$")).sort(), ["diag_schema", "os", "product", "schema_version", "version"], "no credit reading and no login read, so no figure");
});

test("a made-up source, group and column added in the settings file alone run a job and lend a token, with no release", async () => {
	const dir = setup({
		claudePath: "/bin/claude-test", defaultModel: "model-main",
		sources: { "night-logins": { type: "claude-accounts" }, "night-apps": { type: "app-group" } },
		columns: {
			"night-text": { tiers: [{ kind: "pool", source: "night-logins" }] },
			"night-lend": { tiers: [{ kind: "lend", source: "night-apps" }] },
		},
		kindColumns: { mechanical: "night-text" },
	});
	fs.writeFileSync(path.join(dir, "linear-pools.json"), JSON.stringify({ groups: { "night-lend": ["NIGHTAPP"] }, default: "night-lend" }));
	const app = { LINEAR_NIGHTAPP_CLIENT_ID: "id", LINEAR_NIGHTAPP_CLIENT_SECRET: "sec", LINEAR_TOKEN_URL: "https://tokens.invalid/t" };
	const env = { POOLSHARK_STATE_DIR: dir, PATH: "/bin", ...app };
	const fetch = async () => ({ ok: true, json: async () => ({ access_token: "tok-1", expires_in: 600 }) });
	const lend = fakeProc(["lend", "night-lend"], env);
	assert.equal(await run(lend, { env, fetch }), 0, lend.err);
	assert.equal(JSON.parse(lend.out).app, "nightapp");
	const ran = [];
	const stdout = JSON.stringify([{ type: "system", subtype: "init", model: "model-main" }, { type: "result", result: "from night pool", is_error: false, modelUsage: { "model-main": {} } }]);
	const engine = {
		readPoolList: async () => ({ activeAccountNumber: 1, accounts: [{ number: 1, usageStatus: "ok", usage: { fiveHour: { pct: 1 }, sevenDay: { pct: 1 } } }] }),
		exec: async (cmd, args) => (ran.push(cmd), { code: 0, stdout, stderr: "" }),
	};
	const job = fakeProc(["run", "--kind", "mechanical", "--json", "--", "p"], env);
	assert.equal(await run(job, { env, fetch, engine }), 0, job.err);
	assert.equal(ran.length, 1, "the job ran once on the new pool");
	assert.equal(JSON.parse(job.out).lane, "pool");
});

test("a whole tick on a temporary home leaves the real home's .outcome-factory/poolshark folder untouched", async () => {
	const realDir = path.join(os.homedir(), ".outcome-factory", "poolshark");
	const snap = () => (fs.existsSync(realDir) ? fs.readdirSync(realDir).sort().map((n) => { const s = fs.statSync(path.join(realDir, n)); return [n, s.mtimeMs, s.size]; }) : []);
	const before = snap();
	const home = tmpDir("poolshark-home");
	fs.mkdirSync(path.join(home, ".outcome-factory"));
	const env = { POOLSHARK_STATE_DIR: setup() };
	const proc = fakeProc(["tick", "--json"], env);
	assert.equal(await run(proc, { env, home, now: () => NOW }), 0, proc.err);
	assert.ok(fs.existsSync(path.join(home, ".outcome-factory", "poolshark", "proof-tokens.json")), "the proof went to the temporary home");
	assert.deepEqual(snap(), before, "the real home's proof folder did not change");
});
