/**
 * src/engine/keys.mjs: the credit key walk.
 *
 * The names of the credit keys are listed from the vault (names only, a 3-second limit) and kept per Mac in a names
 * file for 10 minutes (1 minute after a failed listing), refreshed under an owner-checked lock, so many calls make one
 * listing. The file records the vault's `id` (its adapters and references), and a file of another setup is listed again. A handed value (one in this process's environment) is used only for a listed name; a listed name that was
 * not handed is read from the vault. A handed value that starts with `encrypted:` is never used. When the listing
 * fails, the handed keys are used as they stand; with none, no credit step is planned.
 *
 * Nothing about a key's answers is remembered here: only names are kept, and every call asks every key live.
 * A job tries the key whose credit expires soonest first (config `keyExpiry`); keys with the same expiry, and keys with
 * none, take turns by one counter per Mac (`key-turn.json`, under its own lock).
 * The vault provider has two calls, `list()` and `read(name)`, both through the vault's local server only; this
 * module never asks for another read path.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { withLock } from "./lock.mjs";
import { KEY_NAMES_FAILED_TTL_MS, KEY_NAMES_TTL_MS, VAULT_TIMEOUT_MS } from "./settings.mjs";
import { redactSecrets } from "./redact.mjs";
import { writeState } from "./state-file.mjs";

export function withTimeout(promise, ms, what = "vault") {
	let timer;
	const limit = new Promise((_, reject) => {
		timer = setTimeout(() => reject(Object.assign(new Error(`${what} did not answer in ${ms} ms`), { name: "TimeoutError" })), ms);
	});
	return Promise.race([Promise.resolve().then(() => promise), limit]).finally(() => clearTimeout(timer));
}

/** A handed value as it may be used: a non-empty plain string, never one that starts with `encrypted:`. */
export function plainValue(v) {
	if (typeof v !== "string") return null;
	const t = v.trim();
	return t && !t.startsWith("encrypted:") ? t : null;
}

const shortReason = (e) => String(e?.message ?? e ?? "error").replace(/\s+/g, " ").slice(0, 120);

/**
 * @param {object} o
 * @param {object} o.config  from loadConfig
 * @param {{list: () => Promise<string[]>, read: (name: string) => Promise<string|null>}|null} o.vault
 * @param {object} [o.env]   the handed environment
 * @param {() => number} [o.now]
 * @param {object} [o.lockOpts]  passed to withLock (tests inject identity and sleep)
 */
export function createKeyWalk({ config, vault, env = process.env, now = Date.now, lockOpts = {} }) {
	const namesFile = path.join(config.stateDir, "key-names.json");
	const lockFile = path.join(config.stateDir, "key-names.lock");
	const turnFile = path.join(config.stateDir, "key-turn.json");
	const turnLock = path.join(config.stateDir, "key-turn.lock");
	const pattern = config.keyPattern;
	const vaultId = vault?.id ?? null;

	async function readNamesFile() {
		try {
			const rec = JSON.parse(await fs.readFile(namesFile, "utf8"));
			const ttl = rec.ok ? KEY_NAMES_TTL_MS : KEY_NAMES_FAILED_TTL_MS;
			const age = now() - rec.at;
			if (!(age >= 0 && age < ttl)) return null;
			if ((rec.vault ?? null) !== vaultId) return null;
			if (rec.ok && !(Array.isArray(rec.names) && rec.names.every((n) => typeof n === "string"))) return null;
			return rec;
		} catch {
			return null;
		}
	}

	async function listFromVault() {
		if (!vault) return { at: now(), vault: vaultId, ok: false, reason: "no vault configured" };
		try {
			const names = await withTimeout(vault.list(), VAULT_TIMEOUT_MS);
			if (!Array.isArray(names)) throw new Error("the vault listing was not a list");
			return { at: now(), vault: vaultId, ok: true, names: [...new Set(names.filter((n) => typeof n === "string" && pattern.test(n)))].sort((a, b) => a.localeCompare(b)) };
		} catch (e) {
			return { at: now(), vault: vaultId, ok: false, reason: shortReason(e) };
		}
	}

	/** The listed credit-key names: `{ ok: true, names }` or `{ ok: false, reason }`. Cached in the names file. */
	async function listedNames() {
		const cached = await readNamesFile();
		if (cached) return cached;
		try {
			return await withLock(
				lockFile,
				async () => {
					const again = await readNamesFile();
					if (again) return again;
					const rec = await listFromVault();
					try {
						writeState(namesFile, JSON.stringify(rec));
					} catch {}
					return rec;
				},
				lockOpts,
			);
		} catch (e) {
			return { ok: false, reason: shortReason(e) };
		}
	}

	async function vaultValue(name) {
		if (!vault) return null;
		try {
			return plainValue(await withTimeout(vault.read(name), VAULT_TIMEOUT_MS));
		} catch {
			return null;
		}
	}

	// Every value this walk handed out, so an error line can be scrubbed of them.
	const seen = new Set();
	const note = (v) => {
		if (v) seen.add(v);
		return v;
	};
	// Where each key's value last came from: "env" for a handed value, else the vault's own word for it (a secret adapter's name).
	const sources = new Map();
	// The listed names whose value was not read on the last creditKeys call: name -> why (the adapter's fixed words), or null when it gave none.
	const unread = new Map();
	const from = (name, isHanded) => sources.set(name, isHanded ? "env" : (vault?.source?.(name) ?? "vault"));
	const handed = (name) => plainValue(env[name]);
	const disabled = () => Boolean(config.disableEnv && env[config.disableEnv]);

	/**
	 * The credit keys for one call, in name order: `{ source, keys: [{ id, value, handed }], reason? }`.
	 * `lane` "agent" or "batch" keeps only the names config lists for that lane. source: vault | handed | disabled.
	 */
	async function creditKeys({ lane } = {}) {
		if (disabled()) return { source: "disabled", keys: [] };
		const listed = await listedNames();
		const allowed = lane === "agent" || lane === "batch" ? new Set(config.laneKeys[lane]) : null;
		const keep = (name) => !allowed || allowed.has(name);
		if (!listed.ok) {
			const names = Object.keys(env)
				.filter((n) => pattern.test(n) && handed(n) && keep(n))
				.sort((a, b) => a.localeCompare(b));
			for (const id of names) from(id, true);
			return { source: "handed", reason: listed.reason, keys: names.map((id) => ({ id, value: note(handed(id)), handed: true })) };
		}
		const keys = [];
		unread.clear();
		for (const id of listed.names.filter(keep)) {
			const h = handed(id);
			const value = note(h ?? (await vaultValue(id)));
			if (value) from(id, Boolean(h));
			if (value) keys.push({ id, value, handed: Boolean(h) });
			else unread.set(id, vault?.problem?.(id) ?? null);
		}
		return { source: "vault", keys };
	}

	/** This job's turn: 0, 1, 2 and on per Mac, read and moved on under a lock; a random turn when the lock fails. */
	async function nextTurn() {
		try {
			return await withLock(
				turnLock,
				async () => {
					let n = 0;
					try {
						const rec = JSON.parse(await fs.readFile(turnFile, "utf8"));
						if (Number.isSafeInteger(rec.n) && rec.n >= 0) n = rec.n;
					} catch {}
					writeState(turnFile, JSON.stringify({ n: n + 1 }));
					return n;
				},
				lockOpts,
			);
		} catch {
			return Math.floor(Math.random() * 1_000_000);
		}
	}

	/** One named secret (the browser key, the decision key): handed first, else one vault read. Null when neither has it. */
	async function named(name) {
		if (!name) return null;
		return note(handed(name) ?? (await vaultValue(name)));
	}

	/** One named secret read again from its vault, past any kept copy: a rotated token shows here. Null when the vault gives none. */
	async function reread(name) {
		if (!name || handed(name)) return null;
		vault?.forget?.(name);
		return note(await vaultValue(name));
	}

	/** `[{ name, why }]` for each listed key that was not read, and the 1Password references the key pattern leaves out. Hold no value. */
	const problems = () => [...unread].map(([name, why]) => ({ name, why: why ?? "no key source holds a value for it" }));
	const skipped = () => vault?.skipped?.() ?? [];
	return { problems, skipped, creditKeys, nextTurn, reread, listedNames, vaultValue: async (name) => note(await vaultValue(name)), named, handed, seenValues: () => [...seen], sourceOf: (name) => sources.get(name) ?? null };
}

/**
 * The keys of one job in the order it tries them: soonest expiry first, so no credit runs out unused,
 * then the keys with no known expiry. Keys with the same expiry (or none) start at this job's turn and wrap round in name
 * order, so they take turns. An expiry only orders the keys: it never picks or skips one.
 * @param {Array} keys  in name order
 * @param {number} [turn]  from the walk's nextTurn()
 * @param {Record<string, number>} [expiry]  key name to epoch milliseconds (config.keyExpiry)
 */
export function spreadKeys(keys, turn = 0, expiry = {}) {
	if (keys.length < 2) return keys;
	const t = Number.isSafeInteger(turn) && turn > 0 ? turn : 0;
	const groups = Map.groupBy(keys, (k) => expiry[k.id] ?? Number.POSITIVE_INFINITY);
	return [...groups.keys()]
		.sort((a, b) => a - b)
		.flatMap((at) => {
			const group = groups.get(at);
			const start = t % group.length;
			return [...group.slice(start), ...group.slice(0, start)];
		});
}

