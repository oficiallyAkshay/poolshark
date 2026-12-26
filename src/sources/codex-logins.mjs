/**
 * src/sources/codex-logins.mjs: the Codex logins of one person, and the room each has.
 *
 * A login is one Codex home folder (`CODEX_HOME`) that `codex login` filled: its `auth.json` is the login. poolshark never
 * reads that file's contents, never refreshes it and never signs in: it only checks that the file is there.
 * Room comes only from what Codex itself wrote: the newest `rate_limits` record in the login's own session files
 * (`<home>/sessions/**.jsonl`, the `token_count` event), with `used_percent`, `window_minutes` and `resets_at` for each
 * window. A window with no reset time, or whose reset time has passed, is not read: Codex has reported nothing about the
 * window that is open now. A login with no reading is "not read", never a guess; it still takes a job, after the logins
 * that are known to have room, because only a run makes Codex report.
 */
import nodeFs from "node:fs";
import path from "node:path";

export const NOT_READ = "not read";
export const NO_LOGIN = "no login";
/** How many of the newest session files are searched for a reading. */
export const FILES_SEARCHED = 5;

/** The session files under `dir`, newest name first (Codex names folders and files by date and time). */
function* newestFiles(dir, fs, depth = 0) {
	let entries;
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return;
	}
	entries.sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
	for (const e of entries) {
		const full = path.join(dir, e.name);
		if (e.isDirectory() && depth < 3) yield* newestFiles(full, fs, depth + 1);
		else if (e.isFile() && e.name.endsWith(".jsonl")) yield full;
	}
}

/** One window as Codex reported it: `{ used_pct, window_minutes, resets_at }`, or null. `resets_at` is a time or null. */
function windowOf(w, readAtMs) {
	if (!w || typeof w.used_percent !== "number") return null;
	// Newer records hold `resets_at` (seconds since 1970); older ones hold `resets_in_seconds` from the record's own time.
	const atMs = Number.isFinite(w.resets_at) ? w.resets_at * 1000 : Number.isFinite(w.resets_in_seconds) && Number.isFinite(readAtMs) ? readAtMs + w.resets_in_seconds * 1000 : null;
	return { used_pct: w.used_percent, window_minutes: Number.isFinite(w.window_minutes) ? w.window_minutes : null, resets_at: atMs === null ? null : new Date(atMs).toISOString() };
}

/** The newest limits record in a login's session files: `{ read_at, primary, secondary }`, or null when Codex wrote none. */
export function readLimits(home, fs = nodeFs) {
	let searched = 0;
	for (const file of newestFiles(path.join(home, "sessions"), fs)) {
		if (++searched > FILES_SEARCHED) break;
		let lines;
		try {
			lines = fs.readFileSync(file, "utf8").split("\n");
		} catch {
			continue;
		}
		for (let i = lines.length - 1; i >= 0; i--) {
			if (!lines[i].includes('"rate_limits"')) continue;
			try {
				const rec = JSON.parse(lines[i]);
				const limits = rec?.payload?.rate_limits ?? rec?.msg?.rate_limits ?? rec?.rate_limits;
				if (!limits || typeof limits !== "object") continue;
				const readAtMs = Date.parse(rec.timestamp);
				const primary = windowOf(limits.primary, readAtMs);
				const secondary = windowOf(limits.secondary, readAtMs);
				if (!primary && !secondary) continue;
				return { read_at: Number.isFinite(readAtMs) ? new Date(readAtMs).toISOString() : null, primary, secondary };
			} catch {
				// A line that is not a record: the one before it may be.
			}
		}
	}
	return null;
}

/**
 * One login's row: `{ login, state, headroom, resets_at, read_at, primary, secondary }`. `state` is `room`, `full`,
 * `not read` or `no login`. `headroom` is 100 minus the fuller open window, or null when none was read.
 */
export function loginRow(login, nowMs, fs = nodeFs) {
	const row = { login: login.name, state: NOT_READ, headroom: null, resets_at: null, read_at: null, primary: null, secondary: null };
	if (!fs.existsSync(path.join(login.home, "auth.json"))) return { ...row, state: NO_LOGIN };
	const limits = readLimits(login.home, fs);
	if (!limits) return row;
	Object.assign(row, { read_at: limits.read_at, primary: limits.primary, secondary: limits.secondary });
	// Only a window that is still open says anything about now.
	const open = [limits.primary, limits.secondary].filter((w) => w?.resets_at && Date.parse(w.resets_at) > nowMs);
	if (open.length === 0) return row;
	const full = open.filter((w) => w.used_pct >= 100);
	if (full.length > 0) return { ...row, state: "full", headroom: 0, resets_at: full.map((w) => w.resets_at).sort().at(-1) };
	return { ...row, state: "room", headroom: 100 - Math.max(...open.map((w) => w.used_pct)) };
}

/** Every login's row, in config order. */
export function readCodexLogins(config, nowMs, fs = nodeFs) {
	return (config.codex?.logins ?? []).map((l) => loginRow(l, nowMs, fs));
}

/** The logins that may take a job now, the one with the most room first, then the ones not read (config order kept among equals). */
export function orderLogins(rows) {
	const rank = (r) => (r.state === "room" ? r.headroom : -1);
	return rows.filter((r) => r.state === "room" || r.state === NOT_READ).sort((a, b) => rank(b) - rank(a));
}

/** One row in words, for `status` and for a skipped line. */
export function loginLabel(r) {
	const window = (w) => (w ? `${w.window_minutes ?? "?"}-minute window ${Math.round(w.used_pct)}% used` : null);
	if (r.state === NO_LOGIN) return "no login (no auth.json in its home)";
	if (r.state === NOT_READ) return r.read_at ? `not read (Codex last reported at ${r.read_at}, and those windows have ended)` : "not read (Codex has reported no limits here)";
	return [r.state === "full" ? `full until ${r.resets_at}` : `room, headroom ${Math.round(r.headroom)}%`, window(r.primary), window(r.secondary)].filter(Boolean).join(", ");
}
