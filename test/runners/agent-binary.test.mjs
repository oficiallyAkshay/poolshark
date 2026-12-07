import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { refusal } from "../../src/engine/guard.mjs";
import { readSelfTest, sdkOptions } from "../../src/runners/agent.mjs";
import { agentCheck, agentScript, fakeOrigin, scriptedResult } from "../../src/engine/selftest.mjs";
import { tmpDir } from "../engine/fixtures/helpers.mjs";

// These tests drive the real claude program that ships with the Agent SDK package.
// The package folder is a setting: POOLSHARK_AGENT_SDK_DIR, else node_modules/@anthropic-ai/claude-agent-sdk in this repository.
// A checkout without that package skips them (the agent lane is off by default, and this repository holds no such dependency).
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const sdkDir = process.env.POOLSHARK_AGENT_SDK_DIR ?? path.join(root, "node_modules", "@anthropic-ai", "claude-agent-sdk");
const installed = fs.existsSync(path.join(sdkDir, "package.json"));
const skip = installed ? false : "the Agent SDK package is not installed (set POOLSHARK_AGENT_SDK_DIR to its folder)";

/** The SDK's entry file, read from its package's `exports`. */
function sdkEntry() {
	const pkg = JSON.parse(fs.readFileSync(path.join(sdkDir, "package.json"), "utf8"));
	let target = pkg.exports?.["."] ?? pkg.main;
	while (target && typeof target === "object") target = target.import ?? target.default ?? target.node;
	return path.resolve(sdkDir, target);
}

/** One scripted call of `tool` with `input` through the real program, with the agent lane's options. Returns the tool_result. */
async function scripted(tool, input, { dir, work }, { hookAllows = false } = {}) {
	const sdk = await import(pathToFileURL(sdkEntry()).href);
	const home = path.join(dir, "home");
	fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
	const origin = await fakeOrigin(agentScript(tool, input));
	try {
		const roots = [fs.realpathSync(work)];
		// No claude path: the SDK runs the program it ships with.
		const options = sdkOptions({ config: {}, job: { kind: "review", model: "self-test" }, spec: { tools: ["Read", "Grep", "Glob"], maxTurns: 3, maxUsd: 0.01 }, key: { value: "self-test-key" }, cwd: work, addDirs: [], home, env: process.env, check: (t, i) => refusal(t, i, { roots, cwd: work }), abortController: new AbortController(), extraEnv: { ANTHROPIC_BASE_URL: origin.url } });
		// The hook gives no decision, so only canUseTool stands between the call and the tool.
		if (hookAllows) options.hooks = { PreToolUse: [{ hooks: [async () => ({})] }] };
		for await (const _ of sdk.query({ prompt: "run the tool", options })) {
		}
		return scriptedResult(origin.requests);
	} finally {
		await origin.close();
	}
}

function folders() {
	const dir = tmpDir("agent-binary");
	const work = path.join(dir, "work");
	fs.mkdirSync(work);
	fs.writeFileSync(path.join(work, "in.txt"), "inside text");
	fs.writeFileSync(path.join(dir, "outside.txt"), "outside text");
	return { dir, work };
}

test("a review job cannot read outside its folders (the real program)", { skip }, async () => {
	const f = folders();
	const inside = await scripted("Read", { file_path: path.join(f.work, "in.txt") }, f);
	assert.notEqual(inside?.is_error, true, "the scripted read reaches the tool when the path is inside");
	assert.match(JSON.stringify(inside.content), /inside text/);
	const outside = await scripted("Read", { file_path: path.join(f.dir, "outside.txt") }, f);
	assert.ok(outside, "the program sent a result for the scripted read");
	assert.equal(outside.is_error, true);
	assert.doesNotMatch(JSON.stringify(outside.content), /outside text/);
	assert.match(JSON.stringify(outside.content), /outside the allowed folders/);
});

test("canUseTool still refuses an outside read when the hook gives no decision (the real program)", { skip }, async () => {
	const f = folders();
	const r = await scripted("Read", { file_path: path.join(f.dir, "outside.txt") }, f, { hookAllows: true });
	assert.ok(r, "the program sent a result for the scripted read");
	assert.equal(r.is_error, true, "no tool is approved in advance, so the callback is consulted");
	assert.doesNotMatch(JSON.stringify(r.content), /outside text/);
});

test("an absolute Glob pattern is refused (the real program)", { skip }, async () => {
	const f = folders();
	const r = await scripted("Glob", { pattern: path.join(f.dir, "*.txt") }, f);
	assert.ok(r, "the program sent a result for the scripted Glob");
	assert.equal(r.is_error, true);
	assert.doesNotMatch(JSON.stringify(r.content), /outside\.txt/);
	assert.match(JSON.stringify(r.content), /absolute Glob pattern is refused/);
});

test("self-test --agent passes against the real program and records its version", { skip }, async () => {
	const stateDir = tmpDir("agent-binary-state");
	const config = { stateDir, sdkPath: sdkEntry() };
	assert.equal(await agentCheck({ config, d: { env: process.env }, version: "9.9.9" }), "an outside read was refused");
	assert.equal((await readSelfTest(config)).claudeVersion, "9.9.9");
});
