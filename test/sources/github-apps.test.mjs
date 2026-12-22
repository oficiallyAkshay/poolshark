import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { appJwt, githubBudget, mintGithubAppToken, pemOf } from "../../src/sources/github-apps.mjs";
import { lend, report } from "../../src/sources/lend.mjs";
import { createLinearGroups } from "../../src/sources/linear-groups.mjs";
import { createEnvSecrets } from "../../src/secret-adapters/env.mjs";

const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs1", format: "pem" });
const T = Date.parse("2026-12-06T20:00:00Z");

const env = (extra = {}) => createEnvSecrets({ env: { GITHUB_APP_POOL1_ID: "123", GITHUB_APP_POOL1_PRIVATE_KEY: PEM, ...extra } });

function fakeGithub({ installations = [{ id: 77 }], tokenStatus = 201 } = {}) {
	const calls = [];
	const f = async (url, opts = {}) => {
		calls.push({ url, method: opts.method ?? "GET", auth: opts.headers?.Authorization });
		if (url.endsWith("/app/installations?per_page=1")) return { ok: true, status: 200, json: async () => installations };
		if (/\/app\/installations\/\d+\/access_tokens$/.test(url)) return { ok: tokenStatus < 300, status: tokenStatus, json: async () => ({ token: "ghs_fake", expires_at: new Date(T + 3_600_000).toISOString() }) };
		return { ok: false, status: 404, json: async () => ({}) };
	};
	return { f, calls };
}

test("the app token is RS256, signed by the app's key, issued a minute back and ten minutes long", () => {
	const jwt = appJwt("123", PEM, T);
	const [h, b, s] = jwt.split(".");
	assert.equal(JSON.parse(Buffer.from(h, "base64url")).alg, "RS256");
	const body = JSON.parse(Buffer.from(b, "base64url"));
	assert.deepEqual(body, { iat: T / 1000 - 60, exp: T / 1000 + 540, iss: "123" });
	assert.ok(crypto.createVerify("RSA-SHA256").update(`${h}.${b}`).verify(publicKey, Buffer.from(s, "base64url")));
});

test("mint finds the installation, trades the app token for an installation token, and keeps its expiry", async () => {
	const { f, calls } = fakeGithub();
	const m = await mintGithubAppToken("POOL1", { secrets: env(), fetch: f, now: () => T });
	assert.equal(m.token, "ghs_fake");
	assert.equal(m.expiresInMs, 3_600_000);
	assert.deepEqual(calls.map((c) => `${c.method} ${c.url.replace("https://api.github.com", "")}`), ["GET /app/installations?per_page=1", "POST /app/installations/77/access_tokens"]);
	assert.ok(calls.every((c) => c.auth.startsWith("Bearer ")));
});

test("a set installation id skips the lookup", async () => {
	const { f, calls } = fakeGithub();
	await mintGithubAppToken("POOL1", { secrets: env({ GITHUB_APP_POOL1_INSTALLATION_ID: "9" }), fetch: f, now: () => T });
	assert.deepEqual(calls.map((c) => c.url.replace("https://api.github.com", "")), ["/app/installations/9/access_tokens"]);
});

test("a missing key, an app with no installation and a refused token each throw words with no value", async () => {
	await assert.rejects(mintGithubAppToken("POOL2", { secrets: env(), fetch: fakeGithub().f, now: () => T }), /no app id and private key for pool2/);
	await assert.rejects(mintGithubAppToken("POOL1", { secrets: env(), fetch: fakeGithub({ installations: [] }).f, now: () => T }), /not installed/);
	await assert.rejects(mintGithubAppToken("POOL1", { secrets: env(), fetch: fakeGithub({ tokenStatus: 403 }).f, now: () => T }), (e) => /token refused for pool1: 403/.test(e.message) && !e.message.includes("BEGIN"));
});

test("a private key that does not sign throws words with no value", async () => {
	const bad = createEnvSecrets({ env: { GITHUB_APP_POOL1_ID: "123", GITHUB_APP_POOL1_PRIVATE_KEY: "not a key" } });
	await assert.rejects(mintGithubAppToken("POOL1", { secrets: bad, fetch: fakeGithub().f, now: () => T }), /the private key of pool1 does not sign/);
});

test("githubBudget reads the x-ratelimit headers of a reply, or gives null", () => {
	assert.deepEqual(githubBudget(new Headers({ "x-ratelimit-remaining": "4200", "x-ratelimit-reset": "1796590000" })), { remaining: 4200, resetAt: 1796590000 });
	assert.deepEqual(githubBudget({ "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1796590000" }), { remaining: 0, resetAt: 1796590000 });
	assert.equal(githubBudget(new Headers()), null);
});

test("a GitHub app group lends from the app with the most budget left, and skips an app that cannot mint", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gh-lend-"));
	try {
		const groups = createLinearGroups({ file: "", fallback: { groups: { "github-read": ["POOL1", "POOL2", "POOL3"] }, default: "github-read" }, now: () => T });
		const stateFile = path.join(dir, "leases.json");
		const mint = async (app) => {
			if (app === "POOL3") throw new Error("no app id and private key for pool3");
			return { token: `tok-${app}`, expiresInMs: 3_600_000 };
		};
		const deps = { groups, secrets: env(), stateFile, mint, now: () => T };
		const first = await lend("github-read", deps);
		assert.equal(first.app, "pool1");
		await report(first.lease, { remaining: 100, resetAt: String(T / 1000 + 1800) }, { stateFile, now: () => T });
		const second = await lend("github-read", deps);
		assert.equal(second.app, "pool2", "pool1 reported a low budget, so the unknown pool2 goes next");
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("a key the macOS keychain printed as hex, or one with \\n for each line break, still signs", async () => {
	assert.equal(pemOf(Buffer.from(PEM).toString("hex")), PEM.trim());
	assert.equal(pemOf(PEM.trim().replaceAll("\n", "\\n")), PEM.trim());
	assert.equal(pemOf(PEM), PEM.trim());
	const { f } = fakeGithub();
	const m = await mintGithubAppToken("POOL1", { secrets: env({ GITHUB_APP_POOL1_PRIVATE_KEY: Buffer.from(PEM).toString("hex") }), fetch: f, now: () => T });
	assert.equal(m.token, "ghs_fake");
});
