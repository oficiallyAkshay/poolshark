import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { main } from "../../src/engine/cli.mjs";
import { matchedLine, readPatterns } from "../../src/engine/job-rules.mjs";
import { EXIT } from "../../src/engine/settings.mjs";
import { capture, fakeFetch, fakeVault, json, lockOpts, testConfig, tmpDir } from "./fixtures/helpers.mjs";

const JOB = "0123456789ab";
const run = (config, argv, extra = {}) => {
	const out = capture();
	const deps = { vault: fakeVault(), env: {}, lockOpts, fetch: fakeFetch(() => json(404, {})), readPoolList: async () => null, ...extra };
	return main(argv, { config, deps, io: out.io }).then((code) => ({ code, out }));
};

test("readPatterns skips blank and comment lines and names a bad line by number", () => {
	assert.deepEqual(readPatterns("# c\n\nfoo\\d\n").patterns.map((p) => p.line), [3]);
	assert.match(readPatterns("ok\n(\n").error, /^line 2 of the private words file is not a pattern$/);
	assert.equal(matchedLine(readPatterns("zeta\nALPHA").patterns, "an alpha word"), 2);
	assert.equal(matchedLine(readPatterns("zeta").patterns, "nothing"), null);
});

test("a job whose text matches the private words file is refused and the line says only the line number", async () => {
	const dir = tmpDir();
	const file = path.join(dir, "words.txt");
	fs.writeFileSync(file, "# made-up\nplum-secret-\\d+\n");
	const config = testConfig({ privateWordsFile: file, keyPattern: "^NO_CREDIT_[A-Z]+$" }, dir);
	const r = await run(config, ["run", "--kind", "judgment", "--model", "m", "--", "tell about PLUM-SECRET-42 now"]);
	assert.equal(r.code, EXIT.REFUSED);
	assert.match(r.out.stderr, /refused: the job text matches line 2 of the private words file/);
	assert.doesNotMatch(r.out.stderr, /plum|PLUM/);
});

test("a private words file that cannot be read refuses the job", async () => {
	const dir = tmpDir();
	const config = testConfig({ privateWordsFile: path.join(dir, "missing.txt"), keyPattern: "^NO_CREDIT_[A-Z]+$" }, dir);
	const r = await run(config, ["run", "--kind", "judgment", "--model", "m", "--", "plain words"]);
	assert.equal(r.code, EXIT.REFUSED);
	assert.match(r.out.stderr, /private words file cannot be read/);
});

test("with requireModel on, a job with no model is refused; a job with a model is not", async () => {
	const config = testConfig({ requireModel: true, keyPattern: "^NO_CREDIT_[A-Z]+$" });
	const r = await run(config, ["run", "--kind", "judgment", "--", "hello"]);
	assert.equal(r.code, EXIT.REFUSED);
	assert.match(r.out.stderr, /refused: the job names no model/);
	const ok = await run(config, ["run", "--kind", "judgment", "--model", "m", "--dry-run", "--", "hello"]);
	assert.doesNotMatch(ok.out.stderr, /names no model/);
});

test("without requireModel a job with no model is not refused for it", async () => {
	const config = testConfig({ keyPattern: "^NO_CREDIT_[A-Z]+$" });
	const r = await run(config, ["run", "--kind", "judgment", "--dry-run", "--", "hello"]);
	assert.doesNotMatch(r.out.stderr, /names no model/);
});

test("a service that refuses the token is asked once more with the token read again", async () => {
	const config = testConfig({ role: "dev", remote: { url: "http://service:8000/", tokenField: "TEST_SERVICE_TOKEN" }, keyPattern: "^NO_CREDIT_[A-Z]+$" });
	const vault = fakeVault({ values: { TEST_SERVICE_TOKEN: "old-token" } });
	vault.forget = () => {
		vault.values.TEST_SERVICE_TOKEN = "new-token";
	};
	const fetch = fakeFetch((url, init) => {
		const p = new URL(url).pathname;
		if (p === "/run") return init.headers.authorization === "Bearer new-token" ? json(202, { jobId: JOB }) : json(401, { error: "bad token" });
		if (p === `/jobs/${JOB}`) return json(200, { jobId: JOB, exitCode: 0, result: "ok" });
		return json(200, {});
	});
	const r = await run(config, ["run", "--job-id", JOB, "--kind", "judgment", "--model", "m", "--", "p"], { vault, fetch });
	assert.equal(r.code, EXIT.OK, r.out.stderr);
	assert.equal(fetch.calls.filter((c) => c.url.endsWith("/run")).length, 2, "one refused send, one send with the new token");
});

test("a token that stays refused is read again once, never more", async () => {
	const config = testConfig({ role: "dev", remote: { url: "http://service:8000/", tokenField: "TEST_SERVICE_TOKEN" }, keyPattern: "^NO_CREDIT_[A-Z]+$" });
	const vault = fakeVault({ values: { TEST_SERVICE_TOKEN: "old-token" } });
	let reads = 0;
	vault.forget = () => {
		vault.values.TEST_SERVICE_TOKEN = `t${++reads}`;
	};
	const fetch = fakeFetch((url) => (new URL(url).pathname === "/run" ? json(401, { error: "bad" }) : json(200, {})));
	await run(config, ["run", "--job-id", JOB, "--kind", "judgment", "--model", "m", "--", "p"], { vault, fetch });
	assert.equal(fetch.calls.filter((c) => c.url.endsWith("/run")).length, 2);
});

test("run takes --steps, which the engine's remote slots send: the job's steps already go to stderr", async () => {
	const config = testConfig({ keyPattern: "^NO_CREDIT_[A-Z]+$" });
	const r = await run(config, ["run", "--kind", "judgment", "--model", "m", "--steps", "--dry-run", "--", "hello"]);
	assert.doesNotMatch(r.out.stderr, /unknown argument/);
});
