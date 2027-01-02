/**
 * src/proof-credit.mjs: the number of text jobs that spent credit before a login. It reads the run records (`text-jobs-<month>.jsonl`, one line for each text job)
 * of each place, judges the newest 50 text jobs since the rewrite (a line that holds `text: true`), and writes the result to
 * `proof-credit-first.json` for the check that reads it. A record holds no prompt.
 *
 * A job is not ok when: it ended on a login while a credit key had room (`login-over-credit`), it used Codex or OpenAI unasked
 * (`unasked-provider`), its logins were tried out of plan order (`login-order`), or a reset was claimed against the rules
 * (`reset-rule`: while a credit key was not tried or a login had already answered, or more than once).
 */
import { proofPlaces, readPlaces, writeProofFile } from "./proof-tokens.mjs";

const NEWEST = 50;
const PROOF_FILE = "proof-credit-first.json";
const CREDIT = ["credit", "batch"];
const LOGIN = ["pool", "codex"];

/** One run line to a record { at, lane, attempts, ... }, or null for a line that is no text job of the rewrite. */
export function parseRun(line) {
	let r;
	try {
		r = JSON.parse(line);
	} catch {
		return null;
	}
	const at = Date.parse(r?.ts);
	if (!r || r.text !== true || !Array.isArray(r.attempts) || !Number.isFinite(at)) return null;
	return { at, lane: r.lane, provider: r.provider ?? null, asked: r.provider_asked ?? null, creditKeys: Number(r.credit_keys) || 0, order: Array.isArray(r.login_order) ? r.login_order : [], attempts: r.attempts };
}

/** The names of the rules a job broke (an empty list when it is ok). */
export function faults(j) {
	const out = [];
	const creditTried = j.attempts.some((a) => CREDIT.includes(a.lane));
	const loginLane = LOGIN.includes(j.lane) && j.attempts.some((a) => LOGIN.includes(a.lane) && a.outcome === "ok");
	if (loginLane && j.creditKeys > 0 && !creditTried) out.push("login-over-credit");
	if (j.attempts.some((a) => (a.lane === "codex" || a.lane === "openai") && !j.asked)) out.push("unasked-provider");
	// The pool step that follows a claimed reset is the claim's hand-off, not a pick of the order.
	const tried = j.attempts.filter((a, i) => LOGIN.includes(a.lane) && !(j.attempts[i - 1]?.lane === "reset" && j.attempts[i - 1].outcome === "claimed")).map((a) => a.account);
	let at = -1;
	for (const a of tried) {
		const i = j.order.indexOf(a, at + 1);
		if (i < 0 && !j.order.includes(a)) continue; // a login the reset freed is not in the first plan
		if (i < 0) out.push("login-order");
		else at = i;
	}
	const resets = j.attempts.flatMap((a, i) => (a.lane === "reset" && a.outcome === "claimed" ? [i] : []));
	const early = resets.some((i) => (j.creditKeys > 0 && !j.attempts.slice(0, i).some((a) => CREDIT.includes(a.lane))) || j.attempts.slice(0, i).some((a) => a.outcome === "ok"));
	if (early || resets.length > 1) out.push("reset-rule");
	return [...new Set(out)];
}

/** The named rows for the newest `NEWEST` text jobs and the number of ok rows. `waiting` says why there is no number. */
export function judgeRuns(runs) {
	const newest = runs.slice().sort((a, b) => b.at - a.at).slice(0, NEWEST);
	const items = newest.map((j, i) => ({ name: `job-${i + 1}`, ok: faults(j).length === 0 }));
	const short = [];
	if (newest.length < NEWEST) short.push(`${newest.length} of ${NEWEST} text jobs recorded`);
	if (!newest.some((j) => j.lane === "credit" || j.lane === "batch")) short.push("no job ran on credit");
	if (!newest.some((j) => LOGIN.includes(j.lane) && j.attempts.some((a) => CREDIT.includes(a.lane)))) short.push("no job moved to a login after credit ran out");
	if (short.length) return { value: null, items, waiting: short.join("; ") };
	return { value: items.filter((i) => i.ok).length, items, waiting: null };
}

/** The file body: a source that cannot be read writes no number and says why. */
export function proofBody(places, now) {
	const { records, unread } = readPlaces(places, (n) => /^text-jobs-\d{4}-\d{2}\.jsonl$/.test(n), parseRun);
	const writtenAt = new Date(now).toISOString();
	if (unread.length) return { writtenAt, value: null, items: [], waiting: `a source cannot be read (${unread.join("; ")})` };
	return { writtenAt, ...judgeRuns(records) };
}

/** Writes `<home>/.outcome-factory/poolshark/proof-credit-first.json` on the engine Mac; on any other machine it writes nothing. Returns the body, or null. */
export function writeProofCredit({ home, stateDir, extra = [], now = Date.now() }) {
	return writeProofFile(home, PROOF_FILE, proofBody(proofPlaces(stateDir, extra, home), now));
}
