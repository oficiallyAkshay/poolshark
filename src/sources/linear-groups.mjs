/**
 * Source adapter: Linear app groups. One small live file names the apps of each group:
 *   { "groups": { "linear-pages": ["PAGEAPP1","PAGEAPP2"], "linear-workers": ["WORKAPP1","WORKAPP2"] },
 *     "default": "linear-pages", "workerGroups": ["linear-workers"], "at": "<iso>", "by": "<who>", "reason": "<why>" }
 * The file is looked at most once a minute and read again only when its mtime changed, so an edit is live within a
 * minute with no deploy and no restart. A missing or invalid file means `fallback` (the same shape), else no groups.
 * An app in a worker group never serves a page: it is removed from every group that is not a worker group.
 * A group named in "write" holds apps that can write (a GitHub App that merges): it is never the default, so a lend with no
 * group name never returns it, and `lend` asks the caller to name the repositories (lend.mjs).
 * Names only, never a value. Nothing here throws.
 */
import nodeFs from "node:fs";

export const GROUPS_RECHECK_MS = 60_000;
const NAME = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;
const GROUP = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/;
const text = (v) => (typeof v === "string" ? v.trim().slice(0, 200) : "");

/** Pure. { groups, default, workerGroups, by, reason, at } with upper-case app names, or { why }. */
export function parseGroups(raw) {
	let j;
	try {
		j = JSON.parse(String(raw));
	} catch {
		return { why: "the pool file is not JSON" };
	}
	if (!j || typeof j !== "object" || Array.isArray(j)) return { why: "the pool file is not an object" };
	const g = j.groups;
	if (!g || typeof g !== "object" || Array.isArray(g) || Object.keys(g).length === 0) return { why: "the pool file has no groups" };
	const groups = {};
	for (const [k, list] of Object.entries(g)) {
		if (!GROUP.test(k)) return { why: "the pool file holds a group name that is not a name" };
		if (!Array.isArray(list) || list.length === 0 || !list.every((n) => typeof n === "string" && NAME.test(n.trim()))) return { why: `the group ${k} is not a non-empty list of app names` };
		groups[k] = [...new Set(list.map((n) => n.trim().toUpperCase()))];
	}
	const write = Array.isArray(j.write) ? j.write.filter((k) => typeof k === "string" && groups[k]) : [];
	const readable = Object.keys(groups).filter((k) => !write.includes(k));
	const def = typeof j.default === "string" && readable.includes(j.default) ? j.default : (readable[0] ?? "");
	const wg = Array.isArray(j.workerGroups) ? j.workerGroups.filter((k) => typeof k === "string" && groups[k]) : [];
	return { groups, default: def, workerGroups: wg, write, by: text(j.by), reason: text(j.reason), at: text(j.at) };
}

const EMPTY = { groups: {}, default: "", workerGroups: [], write: [], by: "", reason: "", at: "" };

export function createLinearGroups({ file, fallback = EMPTY, log = () => {}, fs = nodeFs, now = () => Date.now() } = {}) {
	let checkedAt = -Infinity;
	let seenMtime = null;
	let live = { ...fallback, source: "fallback", why: "no pool file" };

	const note = (n) => {
		try {
			log({ event: "info", note: n });
		} catch (e) {
			// A log that fails never changes the pool; it is said once on stderr instead of dropped.
			process.stderr.write(`poolshark: a log line failed: ${String(e?.message ?? e).slice(0, 160)}\n`);
		}
	};
	const useFallback = (why) => {
		live = { ...EMPTY, ...fallback, source: "fallback", why };
	};

	function load() {
		if (!file) return useFallback("no pool file is set");
		let mtime;
		try {
			mtime = fs.statSync(file).mtimeMs;
		} catch {
			seenMtime = null;
			return useFallback("no pool file");
		}
		if (mtime === seenMtime) return;
		let raw;
		try {
			raw = fs.readFileSync(file, "utf8");
		} catch {
			seenMtime = null;
			return useFallback("the pool file cannot be read");
		}
		seenMtime = mtime;
		const p = parseGroups(raw);
		if (p.why) return useFallback(p.why);
		live = { ...p, source: "file", why: "" };
	}

	function read() {
		const t = now();
		if (t - checkedAt >= GROUPS_RECHECK_MS) {
			checkedAt = t;
			const before = JSON.stringify(live);
			load();
			if (JSON.stringify(live) !== before) {
				if (live.source === "file") note(`linear groups from the pool file: ${Object.keys(live.groups).join(", ")} (by ${live.by || "nobody"}: ${live.reason || "no reason given"})`);
				else note(`linear groups: ${live.why}; the fallback is used`);
			}
		}
		return live;
	}

	return {
		read,
		/** The group to lend from when none is named. */
		defaultGroup: () => read().default,
		/** Is this group marked write in the group file? */
		isWrite: (name) => Boolean(name) && (read().write ?? []).includes(name),
		/** The app names of a group, in config order; null for an unknown group. Worker apps are left out of a non-worker group. */
		apps(column) {
			const s = read();
			const name = column || s.default;
			const list = s.groups[name];
			if (!list) return null;
			if (s.workerGroups.includes(name)) return [...list];
			const workers = new Set(s.workerGroups.flatMap((k) => s.groups[k] ?? []));
			return list.filter((a) => !workers.has(a));
		},
	};
}

/**
 * Order apps by budget left, most first. `budgets` maps APP -> { remaining, resetAt (ms) }.
 * An unknown budget, or one whose reset time has passed, ranks first (it is probably full) and keeps config order.
 * An app known to be empty until its reset goes last. The sort is stable. Pure.
 */
export function orderByBudget(apps, budgets, t) {
	const rank = (a) => {
		const b = budgets[a];
		if (!b || !Number.isFinite(b.remaining)) return Infinity;
		if (Number.isFinite(b.resetAt) && b.resetAt <= t) return Infinity;
		return b.remaining > 0 ? b.remaining : -1;
	};
	return apps.map((a, i) => ({ a, i, r: rank(a) })).sort((x, y) => (y.r === x.r ? x.i - y.i : y.r > x.r ? 1 : -1)).map((x) => x.a);
}
