/**
 * src/engine/find-claude.mjs: the installed claude program and its agent SDK, found the way a shell finds a command.
 * The `poolshark` command fills `claudePath` and `sdkPath` from here when the config names none (src/cli.mjs loadSetup),
 * so the self-test and the agent runner read one value. A config value always wins.
 */
import fs from "node:fs";
import path from "node:path";

const SDK = path.join("@anthropic-ai", "claude-agent-sdk");
export const NAME_IT = "install Claude Code (npm install -g @anthropic-ai/claude-code) or name it as claudePath in config.json";
export const NAME_SDK = "install the agent SDK (npm install -g @anthropic-ai/claude-agent-sdk) or name it as sdkPath in config.json";

const runnable = (file) => {
	try {
		fs.accessSync(file, fs.constants.X_OK);
		return fs.statSync(file).isFile();
	} catch {
		return false;
	}
};

/** The SDK's entry file in a node_modules folder, or null. */
function sdkIn(modules) {
	try {
		const dir = path.join(modules, SDK);
		const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
		const entry = path.join(dir, pkg.exports?.["."]?.default ?? pkg.exports?.["."]?.import ?? pkg.main ?? "sdk.mjs");
		return fs.existsSync(entry) ? entry : null;
	} catch {
		return null;
	}
}

/**
 * `{ claudePath, sdkPath }`, each an absolute path or null. claude is the first runnable `claude` on `env.PATH`; the SDK sits
 * in the global node_modules folder beside the real claude program (an npm global install), or in the one of that PATH folder's prefix.
 */
export function findClaude(env) {
	const dirs = String(env?.PATH ?? "").split(path.delimiter).filter((d) => path.isAbsolute(d));
	const claudePath = dirs.map((d) => path.join(d, "claude")).find(runnable) ?? null;
	if (!claudePath) return { claudePath: null, sdkPath: null };
	const real = fs.realpathSync(claudePath);
	const parts = real.split(path.sep);
	const at = parts.lastIndexOf("node_modules");
	const candidates = [at > 0 ? parts.slice(0, at + 1).join(path.sep) : null, path.join(path.dirname(path.dirname(claudePath)), "lib", "node_modules")];
	const sdkPath = candidates.filter(Boolean).map(sdkIn).find(Boolean) ?? null;
	return { claudePath, sdkPath };
}
