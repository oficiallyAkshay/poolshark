/**
 * src/setup/index.mjs: a private setup, loaded from a folder the user names (docs/contract.md, section 3.5).
 *
 * The folder is `--setup <dir>` (before any command), else $POOLSHARK_SETUP. It holds the settings file `config.json`
 * (sources, columns, the secrets adapter and every other setting) and the plug-in modules that file names:
 *   "plugins": { "secrets": "vault.mjs", "accounts": "logins.mjs", "callerGuard": "guard.mjs", "hooks": "hooks.mjs" }
 * Each module exports the point it fills under the point's own name:
 *   secrets      { get(name) -> string | null, list?() -> [names] }   read before the built-in adapters
 *   accounts     async () -> the logins list, in place of the source's accountsCommand
 *   callerGuard  (job, { config, env, cwd, home }) -> null | { refused } | { board: true }
 *   hooks        { request?(event), warning?(event), failedJob?(event) }
 *
 * A plug-in runs only from a folder and a file that nobody else can write to (ownerOnly). A fault is a PluginFault that
 * names the point and its file; the command decides what that fault stops.
 */
import nodeFs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const SETTINGS_FILE = "config.json";
export const HOOK_EVENTS = Object.freeze(["request", "warning", "failedJob"]);
export const HOOK_LIMIT_MS = 5000;

const isFn = (v) => typeof v === "function";
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** What each plug-in point must export, as a check that answers null or the fault in words. */
export const POINTS = Object.freeze({
	secrets: (v) => (isObject(v) && isFn(v.get) && (v.list === undefined || isFn(v.list)) ? null : "must export an object with get(name), and list() when it lists names"),
	accounts: (v) => (isFn(v) ? null : "must export a function that returns the logins list"),
	callerGuard: (v) => (isFn(v) ? null : "must export a function"),
	hooks: (v) => {
		if (!isObject(v)) return "must export an object of event hooks";
		const bad = Object.keys(v).find((k) => !HOOK_EVENTS.includes(k) || !isFn(v[k]));
		return bad === undefined ? null : `${bad} is not a hook function; the events are ${HOOK_EVENTS.join(", ")}`;
	},
});

export class PluginFault extends Error {
	constructor(point, file, why) {
		super(`plug-in ${point} (${file}): ${why}`);
		this.name = "PluginFault";
		this.point = point;
		this.file = file;
	}
}

/** The setup folder as an absolute path, or null when none is named. The flag wins over the environment. */
export function setupDir(env, flag = null) {
	const dir = flag || env.POOLSHARK_SETUP || null;
	return dir ? path.resolve(dir) : null;
}

/**
 * Why `target` may not hold code to run, or null. The file or folder and every folder above it must belong to this user or
 * to root, and must not be writable by its group or by others; a sticky folder (a shared temp folder) passes, since only
 * an entry's owner can replace it there. A system with no user ids (Windows) is not checked.
 */
export function ownerOnly(target, { fs = nodeFs, uid = process.getuid?.() } = {}) {
	if (uid === undefined) return null;
	for (let p = target; ; p = path.dirname(p)) {
		let st;
		try {
			st = fs.statSync(p);
		} catch {
			return `${p} cannot be read`;
		}
		if (st.uid !== uid && st.uid !== 0) return `${p} belongs to another user`;
		if (st.mode & 0o022 && !(st.isDirectory() && st.mode & 0o1000)) return `${p} can be written by others (chmod go-w)`;
		if (path.dirname(p) === p) return null;
	}
}

/** The `plugins` block of the settings file, checked: point name to a file name inside the setup folder. Throws a plain Error. */
export function pluginFiles(user) {
	const block = user?.plugins ?? {};
	if (!isObject(block)) throw new Error("config plugins: must be an object of plug-in point to file");
	for (const [point, file] of Object.entries(block)) {
		if (!Object.hasOwn(POINTS, point)) throw new Error(`config plugins.${point}: no such plug-in point; the points are ${Object.keys(POINTS).join(", ")}`);
		if (typeof file !== "string" || file.length === 0 || path.isAbsolute(file)) throw new Error(`config plugins.${point}: must be a file name inside the setup folder`);
	}
	return { ...block };
}

/** Load one plug-in point from its file and return what it exports. Throws a PluginFault that names the point and the file. */
export async function loadPlugin(dir, point, file, { fs = nodeFs, uid } = {}) {
	const fault = (why) => new PluginFault(point, file, why);
	let real;
	let root;
	try {
		root = fs.realpathSync(dir);
		real = fs.realpathSync(path.join(dir, file));
	} catch {
		throw fault("the file is not found");
	}
	if (!real.startsWith(`${root}${path.sep}`)) throw fault("the file is outside the setup folder");
	const open = ownerOnly(real, { fs, uid });
	if (open) throw fault(`not run: ${open}`);
	let mod;
	try {
		mod = await import(pathToFileURL(real).href);
	} catch (e) {
		throw fault(`did not load: ${String(e?.message ?? e).split("\n")[0].slice(0, 200)}`);
	}
	const value = mod[point] ?? mod.default?.[point];
	if (value === undefined) throw fault(`has no export named ${point}`);
	const bad = POINTS[point](value);
	if (bad) throw fault(bad);
	return value;
}

/**
 * One function that fires an event hook: `fire(event, payload)`. A hook that throws or runs over the time limit is named
 * on `warn` and stops nothing. `hooks` is the loaded point, or a PluginFault, which is named on the first event only.
 */
export function hookRunner(hooks, file, warn, { limitMs = HOOK_LIMIT_MS } = {}) {
	let told = false;
	return async (event, payload) => {
		if (hooks instanceof Error) {
			if (!told) warn(hooks.message);
			told = true;
			return;
		}
		if (!hooks?.[event]) return;
		let timer;
		try {
			await Promise.race([Promise.resolve().then(() => hooks[event](payload)), new Promise((_, reject) => (timer = setTimeout(() => reject(new Error(`no answer in ${limitMs} ms`)), limitMs)))]);
		} catch (e) {
			warn(`plug-in hooks (${file}) ${event}: ${String(e?.message ?? e).slice(0, 200)}`);
		} finally {
			clearTimeout(timer);
		}
	};
}
