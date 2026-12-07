/**
 * src/engine/plugins.mjs: the plugin ids a Claude home names, read from its own files. The pool lane (lanes/pool.mjs)
 * and the board's session settings turn plugins off by these ids.
 */
import nodeFs from "node:fs";
import path from "node:path";

/**
 * Every plugin id (`name@marketplace`) named in `enabledPlugins` or `plugins` of the home's default login (`~/.claude`) and of each
 * login folder the optional logins file lists, one per line (`settings.json`, `plugins/installed_plugins.json`), and of each of
 * `files`. A file that cannot be read adds nothing. Sorted.
 */
export function pluginIds({ home, loginsFile, files = [] }, fs = nodeFs) {
	let logins = [];
	try {
		if (loginsFile) logins = String(fs.readFileSync(loginsFile, "utf8")).split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#")).map((l) => (l === "~" ? home : l.startsWith("~/") ? path.join(home, l.slice(2)) : l));
	} catch {}
	const all = [...new Set([path.join(home, ".claude"), ...logins])].flatMap((d) => [path.join(d, "settings.json"), path.join(d, "plugins", "installed_plugins.json")]);
	const ids = new Set();
	for (const f of [...all, ...files]) {
		let j = null;
		try {
			j = JSON.parse(fs.readFileSync(f, "utf8"));
		} catch {}
		for (const o of [j?.enabledPlugins, j?.plugins]) if (o && typeof o === "object" && !Array.isArray(o)) for (const id of Object.keys(o)) if (id.includes("@")) ids.add(id);
	}
	return [...ids].sort();
}
