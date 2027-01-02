/**
 * src/proof-bulk.mjs: the number of the newest 10 bulk jobs that ran through the bulk API and whose result was collected. It reads the
 * run record (`runs-YYYY-MM.jsonl`) of each place, takes the newest 10 records with `batchable: true`, whatever lane they took, and
 * writes the result to `proof-bulk.json` for the check that reads it. A bulk job is ok when it ran on the batch lane, has a batch id
 * and ended with exit code 0 (its result collected). A job sent to the normal API, or one still pending, is not ok. A record holds
 * no prompt, only its hash.
 */
import fs from "node:fs";
import path from "node:path";
import { writeState } from "./engine/state-file.mjs";
import { requireHome } from "./proof-tokens.mjs";

const NEWEST = 10;
const PROOF_DIR = [".outcome-factory", "poolshark"];
const PROOF_FILE = "proof-bulk.json";
const RUNS_RE = /^runs-\d{4}-\d{2}\.jsonl$/;

/** One run-record line to a bulk job { at, ok }, or null for a line that is no bulk job. */
export function parseBulk(line) {
	let r;
	try {
		r = JSON.parse(line);
	} catch {
		return null;
	}
	if (!r || typeof r !== "object" || r.batchable !== true) return null;
	const at = Date.parse(r.ts);
	if (!Number.isFinite(at)) return null;
	return { at, ok: r.lane === "batch" && Boolean(r.batch_id) && r.exit_code === 0 && r.is_error !== true };
}

/** The named rows for the newest `NEWEST` bulk jobs, and the number of ok rows. `waiting` says why there is no number. */
export function judgeBulk(jobs, seen = null) {
	const newest = [...jobs].sort((a, b) => b.at - a.at).slice(0, NEWEST);
	const items = newest.map((j, i) => ({ name: `bulk-${i + 1}`, ok: j.ok }));
	if (newest.length < NEWEST) return { value: null, items, waiting: `too few bulk jobs recorded: ${newest.length} of ${NEWEST}${seen ? ` (${seen.lines} run records in ${seen.files} files, ${seen.lines - seen.bulk} not sent with --batchable)` : ""}` };
	return { value: items.filter((i) => i.ok).length, items, waiting: null };
}

function readPlaces(places) {
	const jobs = [];
	const unread = [];
	const seen = { files: 0, lines: 0, bulk: 0 };
	for (const p of places) {
		try {
			if (!fs.statSync(p.dir).isDirectory()) throw new Error("not a folder");
			for (const f of fs.readdirSync(p.dir).filter((n) => RUNS_RE.test(n))) {
				seen.files += 1;
				for (const line of fs.readFileSync(path.join(p.dir, f), "utf8").split("\n")) {
					if (line.trim()) seen.lines += 1;
					const j = parseBulk(line);
					if (j) (jobs.push(j), (seen.bulk += 1));
				}
			}
		} catch (e) {
			unread.push(`${p.name}: ${String(e?.code ?? e?.message ?? e).slice(0, 60)}`);
		}
	}
	return { jobs, unread, seen };
}

/** The file body: a source that cannot be read gives no number and says why. */
export function bulkBody(places, now) {
	const { jobs, unread, seen } = readPlaces(places);
	const writtenAt = new Date(now).toISOString();
	if (unread.length) return { writtenAt, value: null, items: [], waiting: `a source cannot be read (${unread.join("; ")})` };
	return { writtenAt, ...judgeBulk(jobs, seen) };
}

/** Writes `<home>/.outcome-factory/poolshark/proof-bulk.json` on a machine that has the `.outcome-factory` folder; elsewhere writes nothing. */
export function writeProofBulk({ home, stateDir, extra = [], now = Date.now() }) {
	requireHome(home);
	if (!fs.existsSync(path.join(home, PROOF_DIR[0]))) return null;
	const places = [{ name: "this machine", dir: stateDir }, ...extra.filter((d) => typeof d === "string" && d).map((dir, i) => ({ name: `place ${i + 2}`, dir }))];
	const body = bulkBody(places, now);
	writeState(path.join(home, ...PROOF_DIR, PROOF_FILE), `${JSON.stringify(body)}\n`);
	return body;
}
