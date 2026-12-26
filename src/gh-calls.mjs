/**
 * src/gh-calls.mjs: `poolshark gh calls --since <window> [--json]`. Reads the call log the gh wrapper writes (one file for each
 * UTC day in `<stateDir>/gh-calls`, one line for each call: `<epoch seconds> <kind> <token> <why or ->`) and totals it by kind and by
 * token. The line holds no token, argument, query text, repository or branch name. The wrapper keeps 7 days.
 */
import fs from "node:fs";
import path from "node:path";

export const KINDS = ["rest", "graphql", "pr-read", "update-branch", "merge", "write", "other"];
const WHY = ["-", "ratelimit", "refused", "nolend"];
const LINE = /^(\d{9,11}) ([a-z-]+) (login|own|merge|app:[a-z0-9._-]+) ([a-z-]+)$/;

/** One log line to { at, kind, token, why }, or null for a line this version does not write. */
export function parseLine(line) {
	const m = LINE.exec(line);
	if (!m || !KINDS.includes(m[2]) || !WHY.includes(m[4])) return null;
	return { at: Number(m[1]), kind: m[2], token: m[3], why: m[4] === "-" ? "" : m[4] };
}

/** Every call the log folder holds, oldest first. A missing or unreadable folder or file holds none. */
export function readCalls(dir) {
	const calls = [];
	let files = [];
	try {
		files = fs.readdirSync(dir).filter((f) => /^\d{8}$/.test(f)).sort();
	} catch {}
	for (const f of files) {
		let text = "";
		try {
			text = fs.readFileSync(path.join(dir, f), "utf8");
		} catch {}
		for (const line of text.split("\n")) {
			const c = parseLine(line);
			if (c) calls.push(c);
		}
	}
	return calls.sort((a, b) => a.at - b.at);
}

const bump = (o, k) => {
	o[k] = (o[k] ?? 0) + 1;
};

/**
 * The totals of the calls in the last `windowMs` before `now` (ms): { since, total, byKind, byToken, byWhy, loginPercent, first,
 * complete }. `first` is the time (ISO) of the first line the log holds; `complete` is false when the window starts before it, or
 * the log is empty, so a short log never reads as a full window.
 */
export function summarize(calls, { windowMs, now }) {
	const from = now - windowMs;
	const inside = calls.filter((c) => c.at * 1000 >= from);
	const byKind = {};
	const byToken = {};
	const byWhy = {};
	for (const c of inside) {
		bump(byKind, c.kind);
		bump(byToken, c.token);
		if (c.why) bump(byWhy, c.why);
	}
	const first = calls.length ? new Date(calls[0].at * 1000).toISOString() : null;
	return {
		since: new Date(from).toISOString(),
		total: inside.length,
		byKind,
		byToken,
		byWhy,
		loginPercent: inside.length ? Math.round(((byToken.login ?? 0) / inside.length) * 1000) / 10 : null,
		first,
		complete: calls.length > 0 && calls[0].at * 1000 <= from,
	};
}

/** The plain text of a summary, for `windowText` (what the user asked, such as "24h"). */
export function summaryText(s, windowText) {
	const rows = (o) => Object.entries(o).sort((a, b) => b[1] - a[1]).map(([k, n]) => `  ${k}: ${n}`);
	return [
		`gh calls since ${s.since} (${windowText}): ${s.total}`,
		...(s.total ? ["by kind:", ...rows(s.byKind), "by token:", ...rows(s.byToken), ...(Object.keys(s.byWhy).length ? ["why the login was used after an app:", ...rows(s.byWhy)] : []), `login share: ${s.loginPercent}%`] : []),
		s.first ? `the log's first line is at ${s.first}` : "the log holds no line",
		...(s.complete ? [] : [`this window is incomplete: the log starts after ${s.since}`]),
	].join("\n");
}

/**
 * `poolshark gh check <owner/name> <number>`: reads one pull request through the installed wrapper, then reads the call log for the
 * line that call wrote. ok only when that call was a pull request read answered by a lent app token (`app:<pool name>`).
 * `run(file, args, { env, encoding })` is spawnSync's shape. Prints no token, title or body: only the kind, the token name and the why.
 */
export function checkLentRead({ wrapper, repo, pr, logDir, env, now, run }) {
	const start = Math.floor(now() / 1000);
	const r = run(wrapper, ["pr", "view", String(pr), "--repo", repo, "--json", "number"], { env: { ...env, GH_POOL: "", GH_PROMPT_DISABLED: "1" }, encoding: "utf8", timeout: 60_000 });
	const fail = (reason) => ({ ok: false, reason, text: `not lent: ${reason}` });
	if (r.error || r.status !== 0) return fail(`the read ended with exit ${r.status ?? "none"}${r.error ? " (the wrapper did not run)" : ""}`);
	const mine = readCalls(logDir).filter((c) => c.at >= start - 1 && c.kind === "pr-read");
	const c = mine[mine.length - 1];
	if (!c) return fail("the wrapper wrote no pull request read line; it is not first on PATH, or the log folder is not this state folder");
	if (!c.token.startsWith("app:")) return { ok: false, token: c.token, why: c.why, reason: c.why || c.token, text: `not lent: the read used ${c.token}${c.why ? ` (${c.why})` : ""}` };
	return { ok: true, kind: c.kind, token: c.token, text: `ok: pull request read with a lent token (${c.token})` };
}
