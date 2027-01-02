/**
 * src/proof-tokens.mjs: the number of Linear and GitHub asks served from a pool. It reads the lend record (`lend-log.jsonl`) of each
 * place, judges the newest 10 Linear asks and the newest 10 GitHub asks, and writes the result to `proof-tokens.json` for the check
 * that reads it. An ask is one record: `event: "lend"` (a token came from a pool) or `event: "fallback"` (a single login answered;
 * `room` says whether a pool had room). A fallback while a pool had room is not ok. A record holds no token.
 */
import fs from "node:fs";
import path from "node:path";
import { writeState } from "./engine/state-file.mjs";

const NEWEST = 10;
const PROOF_DIR = [".outcome-factory", "poolshark"];
const PROOF_FILE = "proof-tokens.json";

const service = (group) => (/^github/i.test(String(group ?? "")) ? "github" : "linear");

/** One lend-log line to an ask { at, service, ok }, or null for a line that is no ask (a write lend, which names repositories, is not a read ask). */
export function parseAsk(line) {
	let r;
	try {
		r = JSON.parse(line);
	} catch {
		return null;
	}
	if (!r || typeof r !== "object" || (r.event !== "lend" && r.event !== "fallback")) return null;
	const at = Date.parse(r.at);
	if (!Number.isFinite(at)) return null;
	if (r.event === "lend") return r.repositories?.length ? null : { at, service: service(r.group), ok: true };
	return { at, service: service(r.group), ok: r.room === false };
}

/** The named rows for the newest `NEWEST` asks of each service, and the number of ok rows. `waiting` says why there is no number. */
export function judgeAsks(asks) {
	const items = [];
	const short = [];
	for (const s of ["linear", "github"]) {
		const newest = asks.filter((a) => a.service === s).sort((a, b) => b.at - a.at).slice(0, NEWEST);
		if (newest.length < NEWEST) short.push(`${s} has ${newest.length} of ${NEWEST} asks`);
		newest.forEach((a, i) => items.push({ name: `${s}-${i + 1}`, ok: a.ok }));
	}
	if (short.length) return { value: null, items, waiting: `too few asks recorded: ${short.join(", ")}` };
	return { value: items.filter((i) => i.ok).length, items, waiting: null };
}

/**
 * Reads the record files of each place that `isFile(name)` accepts and gives each line to `parse` (a line it turns into null is no
 * record). Returns { records, unread }: a place whose folder or record cannot be read is named in `unread`.
 */
export function readPlaces(places, isFile, parse) {
	const records = [];
	const unread = [];
	for (const p of places) {
		try {
			if (!fs.statSync(p.dir).isDirectory()) throw new Error("not a folder");
			for (const name of fs.readdirSync(p.dir).filter(isFile).sort()) {
				for (const line of fs.readFileSync(path.join(p.dir, name), "utf8").split("\n")) {
					const r = parse(line);
					if (r) records.push(r);
				}
			}
		} catch (e) {
			unread.push(`${p.name}: ${String(e?.code ?? e?.message ?? e).slice(0, 60)}`);
		}
	}
	return { records, unread };
}

/** A place written with a leading ~/ (or a bare ~) is that folder under `home`; any other path stays as written. */
const expandHome = (d, home) => (d === "~" ? home : d.startsWith("~/") ? path.join(home, d.slice(2)) : d);

/** The places of a proof: the state folder, then each folder of `extra`. An extra place is named as the setting writes it. */
export const proofPlaces = (stateDir, extra, home) => [{ name: "this machine", dir: stateDir }, ...extra.filter((d) => typeof d === "string" && d).map((d) => ({ name: d, dir: expandHome(d, home) }))];

/** A proof writer never guesses a home folder: the caller names it. */
export function requireHome(home) {
	if (typeof home !== "string" || !home) throw new TypeError("a proof writer needs `home`: the folder that holds .outcome-factory");
	return home;
}

/** Writes a proof body to `<home>/.outcome-factory/poolshark/<file>` on a machine that has the `.outcome-factory` folder; else writes nothing. */
export function writeProofFile(home, file, body) {
	requireHome(home);
	if (!fs.existsSync(path.join(home, PROOF_DIR[0]))) return null;
	writeState(path.join(home, ...PROOF_DIR, file), `${JSON.stringify(body)}\n`);
	return body;
}

/** The file body: a source that cannot be read gives no number and says why. */
export function proofBody(places, now) {
	const { records: asks, unread } = readPlaces(places, (n) => n === "lend-log.jsonl", parseAsk);
	const writtenAt = new Date(now).toISOString();
	if (unread.length) return { writtenAt, value: null, items: [], waiting: `a source cannot be read (${unread.join("; ")})` };
	return { writtenAt, ...judgeAsks(asks) };
}

/**
 * Writes `<home>/.outcome-factory/poolshark/proof-tokens.json` on a machine that has the `.outcome-factory` folder (the engine Mac);
 * on any other machine it writes nothing. Places: the state folder, then each folder of `extra`. Returns the body, or null.
 */
export function writeProofTokens({ home, stateDir, extra = [], now = Date.now() }) {
	requireHome(home);
	if (!fs.existsSync(path.join(home, PROOF_DIR[0]))) return null;
	return writeProofFile(home, PROOF_FILE, proofBody(proofPlaces(stateDir, extra, home), now));
}
