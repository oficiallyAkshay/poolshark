/**
 * src/proof-keys.mjs: the number of keys read from 1Password Connect. Each tick asks Connect for every key the settings hold a
 * reference for and writes the result to `proof-keys.json` for the check that reads it. A row is one key, named by its reference
 * name (never a value); it is ok when Connect gave a value. When Connect itself cannot be asked (no token, refused, not reachable)
 * the file holds no number and says why. Nothing read is kept: only names and ok flags are written.
 */
import fs from "node:fs";
import path from "node:path";
import { writeState } from "./engine/state-file.mjs";
import { requireHome } from "./proof-tokens.mjs";

const PROOF_DIR = [".outcome-factory", "poolshark"];
const PROOF_FILE = "proof-keys.json";

/** The file body. `secrets` is the chained adapter: names(), get(name), problem(name), sourceDown(name). */
export async function keysBody(secrets, now) {
	const writtenAt = new Date(now).toISOString();
	const names = [...(secrets.names?.() ?? [])].sort();
	if (names.length === 0) return { writtenAt, value: null, items: [], waiting: "no key reference is set in the settings" };
	const items = [];
	let down = null;
	for (const name of names) {
		let ok = false;
		try {
			ok = Boolean(await secrets.get(name));
		} catch {}
		if (!ok && secrets.sourceDown?.(name)) down ??= secrets.problem?.(name) ?? "Connect could not be asked";
		items.push({ name, ok });
	}
	if (down) return { writtenAt, value: null, items, waiting: `1Password Connect cannot be read (${down})` };
	return { writtenAt, value: items.filter((i) => i.ok).length, items, waiting: null };
}

/** Writes `<home>/.outcome-factory/poolshark/proof-keys.json` on a machine that has the `.outcome-factory` folder (the engine Mac); elsewhere writes nothing. Returns the body, or null. */
export async function writeProofKeys({ home, secrets, now = Date.now() }) {
	requireHome(home);
	if (!fs.existsSync(path.join(home, PROOF_DIR[0]))) return null;
	const body = await keysBody(secrets, now);
	writeState(path.join(home, ...PROOF_DIR, PROOF_FILE), `${JSON.stringify(body)}\n`);
	return body;
}
