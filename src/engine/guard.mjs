/**
 * src/engine/guard.mjs: the read-only tools' path check for the agent lane.
 *
 * A tool call may touch only the working folder and the extra folders, checked on resolved paths (links followed), so
 * a link inside an export cannot reach outside. A Glob pattern that is absolute or holds "..", and a Grep glob that
 * holds "..", are refused. A folder that is the home folder or above it is refused as a root. Every check fails
 * closed: an error or an unknown tool is a refusal.
 */
import fs from "node:fs";
import path from "node:path";

// Tools that read and change nothing. Any other tool that runs makes a later failure settle the job.
export const READ_ONLY_TOOLS = Object.freeze(["Read", "Grep", "Glob", "LS", "NotebookRead"]);

const real = (p) => {
	try {
		return fs.realpathSync(p);
	} catch {
		// A path that does not exist yet: resolve its nearest existing parent, so a link above it is still followed.
		const parent = path.dirname(p);
		return parent === p ? p : path.join(real(parent), path.basename(p));
	}
};

/** True when `child` is `root` or inside it. */
export const within = (root, child) => child === root || child.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`);

/** The allowed roots, resolved; throws when a root is the home folder or one of its parents, or is not absolute. */
export function guardRoots({ cwd, addDirs = [], home }) {
	const homeReal = real(home);
	return [cwd, ...addDirs].map((dir) => {
		if (!path.isAbsolute(dir)) throw new Error(`folder ${dir} is not absolute`);
		const r = real(dir);
		if (within(r, homeReal)) throw new Error(`folder ${dir} is the home folder or above it`);
		return r;
	});
}

/** Why a tool call is refused, or null when it may run. `cwd` resolves relative paths. */
export function refusal(tool, input, { roots, cwd }) {
	try {
		if (!READ_ONLY_TOOLS.includes(tool)) return `${tool} is not one of the read-only tools`;
		const inside = (p) => {
			const target = real(path.resolve(cwd, String(p)));
			return roots.some((r) => within(r, target));
		};
		const where = input?.file_path ?? input?.notebook_path ?? input?.path ?? cwd;
		if (!inside(where)) return `${where} is outside the allowed folders`;
		const glob = String(tool === "Glob" ? (input?.pattern ?? "") : (input?.glob ?? ""));
		if (path.isAbsolute(glob) || glob.startsWith("~")) return `an absolute ${tool} pattern is refused`;
		if (glob.split(/[\\/]/).includes("..")) return `a ${tool} pattern with .. is refused`;
		return null;
	} catch (e) {
		return `the path check failed (${e?.message ?? e})`;
	}
}
