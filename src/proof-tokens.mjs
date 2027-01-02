/**
 * src/proof-tokens.mjs: the number of Linear and GitHub asks served from a pool. It reads the lend record (`lend-log.jsonl`) of each
 * place, judges the newest 10 Linear asks and the newest 10 GitHub asks, and writes the result to `proof-tokens.json` for the check
 * that reads it. An ask is one record: `event: "lend"` (a token came from a pool) or `event: "fallback"` (a single login answered;
 * `room` says whether a pool had room). A fallback while a pool had room is not ok. A record holds no token.
 */
import fs from "node:fs";
import path from "node:path";
import { writeState } from "./engine/state-file.mjs";

export const NEWEST = 10;
export const PROOF_DIR = [".outcome-factory", "poolshark"];
export const PROOF_FILE = "proof-tokens.json";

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

/** Reads each place's lend record. Returns { asks, unread }: a place whose folder or record cannot be read is named in `unread`. */
export function readPlaces(places) {
	const asks = [];
	const unread = [];
	for (const p of places) {
		try {
			if (!fs.statSync(p.dir).isDirectory()) throw new Error("not a folder");
			let text = "";
			try {
				text = fs.readFileSync(path.join(p.dir, "lend-log.jsonl"), "utf8");
			} catch (e) {
				if (e?.code !== "ENOENT") throw e; // no record yet: no asks, not a fault
			}
			for (const line of text.split("\n")) {
				const a = parseAsk(line);
				if (a) asks.push(a);
			}
		} catch (e) {
			unread.push(`${p.name}: ${String(e?.code ?? e?.message ?? e).slice(0, 60)}`);
		}
	}
	return { asks, unread };
}

/** The file body: a source that cannot be read gives no number and says why. */
export function proofBody(places, now) {
	const { asks, unread } = readPlaces(places);
	const writtenAt = new Date(now).toISOString();
	if (unread.length) return { writtenAt, value: null, items: [], waiting: `a source cannot be read (${unread.join("; ")})` };
	return { writtenAt, ...judgeAsks(asks) };
}

/**
 * Writes `<home>/.outcome-factory/poolshark/proof-tokens.json` on a machine that has the `.outcome-factory` folder (the engine Mac);
 * on any other machine it writes nothing. Places: the state folder, then each folder of `extra`. Returns the body, or null.
 */
export function writeProofTokens({ home, stateDir, extra = [], now = Date.now() }) {
	if (!fs.existsSync(path.join(home, PROOF_DIR[0]))) return null;
	const places = [{ name: "this machine", dir: stateDir }, ...extra.filter((d) => typeof d === "string" && d).map((dir, i) => ({ name: `place ${i + 2}`, dir }))];
	const body = proofBody(places, now);
	writeState(path.join(home, ...PROOF_DIR, PROOF_FILE), `${JSON.stringify(body)}\n`);
	return body;
}
