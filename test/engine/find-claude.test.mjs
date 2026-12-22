import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadSetup } from "../../src/cli.mjs";
import { findClaude } from "../../src/engine/find-claude.mjs";
import { agentState } from "../../src/runners/agent.mjs";

/** An npm global prefix as `npm install -g` leaves it: bin/claude links into lib/node_modules, the SDK beside it. */
function npmPrefix({ sdk = true } = {}) {
	const prefix = fs.mkdtempSync(path.join(os.tmpdir(), "find-claude-"));
	const mods = path.join(prefix, "lib", "node_modules", "@anthropic-ai");
	fs.mkdirSync(path.join(mods, "claude-code"), { recursive: true });
	fs.writeFileSync(path.join(mods, "claude-code", "cli.js"), "#!/usr/bin/env node\n", { mode: 0o755 });
	fs.mkdirSync(path.join(prefix, "bin"));
	fs.symlinkSync(path.join(mods, "claude-code", "cli.js"), path.join(prefix, "bin", "claude"));
	if (sdk) {
		fs.mkdirSync(path.join(mods, "claude-agent-sdk"));
		fs.writeFileSync(path.join(mods, "claude-agent-sdk", "package.json"), JSON.stringify({ name: "@anthropic-ai/claude-agent-sdk", main: "sdk.mjs" }));
		fs.writeFileSync(path.join(mods, "claude-agent-sdk", "sdk.mjs"), "export {};\n");
	}
	return prefix;
}

test("findClaude finds claude on PATH and the agent SDK beside it, as a shell would", () => {
	const prefix = npmPrefix();
	const found = findClaude({ PATH: ["/nowhere", path.join(prefix, "bin")].join(path.delimiter) });
	assert.equal(found.claudePath, path.join(prefix, "bin", "claude"));
	assert.equal(found.sdkPath, path.join(fs.realpathSync(prefix), "lib", "node_modules", "@anthropic-ai", "claude-agent-sdk", "sdk.mjs"));
	assert.deepEqual(findClaude({ PATH: "/nowhere" }), { claudePath: null, sdkPath: null });
	assert.equal(findClaude({ PATH: path.join(npmPrefix({ sdk: false }), "bin") }).sdkPath, null);
});

test("the several-machines guide's one-machine config gets the installed claude, and a named path still wins", () => {
	const prefix = npmPrefix();
	const state = fs.mkdtempSync(path.join(os.tmpdir(), "find-claude-state-"));
	fs.writeFileSync(path.join(state, "config.json"), JSON.stringify({ ownLogin: true, secrets: { adapter: "env" } }));
	const env = { POOLSHARK_STATE_DIR: state, PATH: path.join(prefix, "bin") };
	const { raw } = loadSetup(env);
	assert.equal(raw.claudePath, path.join(prefix, "bin", "claude"));
	assert.match(raw.sdkPath, /claude-agent-sdk[/\\]sdk\.mjs$/);
	fs.writeFileSync(path.join(state, "config.json"), JSON.stringify({ ownLogin: true, secrets: { adapter: "env" }, claudePath: "/opt/named/claude" }));
	assert.equal(loadSetup(env).raw.claudePath, "/opt/named/claude");
});

test("with no claude found, the agent lane says how to name it", async () => {
	const none = await agentState({ config: { claudePath: null, sdkPath: null }, exec: async () => ({}) });
	assert.match(none.reason, /no claude program on PATH: install Claude Code .* or name it as claudePath in config\.json/);
	const noSdk = await agentState({ config: { claudePath: "/bin/claude", sdkPath: null }, exec: async () => ({}) });
	assert.match(noSdk.reason, /name it as sdkPath in config\.json/);
});
