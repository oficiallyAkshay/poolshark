import { redactSecrets } from "../engine/redact.mjs";

/**
 * Secret adapter: 1Password Connect (over HTTP). The one place a key is read from.
 *
 * The settings hold references only: `refs` maps a secret name to `{ vault, item, field }`. The one token comes from the
 * environment (`tokenEnv`), so a cloud host needs only that one value. A value that was read is kept in this process's
 * memory for `cacheSeconds` and is never written to a file. Works the same on macOS and Linux.
 *
 * get(name) -> string, or null when the settings hold no reference for the name. A failed read throws a SecretReadError
 * whose message names the reference and the cause and never holds a value or the token.
 */
export const ONE_PASSWORD = "1password";
const DEFAULT_TOKEN_ENV = "OP_CONNECT_TOKEN";
/** Every environment name that can hold the vault token: the default, the retired service-account name (still never handed to a job) and the block's own `tokenEnv`. One mapping, shared with the job environments that strip them. */
export function vaultTokenNames(block) {
	return [...new Set([DEFAULT_TOKEN_ENV, "OP_SERVICE_ACCOUNT_TOKEN", ...(typeof block?.tokenEnv === "string" ? [block.tokenEnv] : [])])];
}
const DEFAULT_CACHE_SECONDS = 60;
const MAX_CACHE_SECONDS = 900;
const READ_TIMEOUT_MS = 10_000;
/** The shape of a 1Password id: 26 lowercase letters and digits. */
const ID_RE = /^[a-z0-9]{26}$/;
class NotFound extends Error {}
const NAME_RE = /^[A-Z][A-Z0-9_]*$/;

class SecretReadError extends Error {
	/** `source` is true when Connect itself could not be asked (no token, refused, not reachable): no key can be read then. */
	constructor(message, source = false) {
		super(message);
		this.name = "SecretReadError";
		this.source = source;
	}
}

/** The first fault in a `secrets.onePassword` block as `[field, why]`, or null. Reads no secret value (C-CFG-5). */
export function onePasswordFault(block) {
	const at = (field, why) => [`secrets.onePassword${field ? `.${field}` : ""}`, why];
	if (block === null || typeof block !== "object" || Array.isArray(block)) return at("", "must be an object when the adapter list names 1password");
	if (block.mode !== undefined && block.mode !== "connect") return at("mode", `${JSON.stringify(block.mode)} is not supported: Connect is the only place a key is read from`);
	if (block.tokenEnv !== undefined && !(typeof block.tokenEnv === "string" && NAME_RE.test(block.tokenEnv))) return at("tokenEnv", "must be an environment name");
	if (block.connectUrl !== undefined && !/^https?:\/\/[^\s/@]+(?:\/[^\s?#]*)?$/.test(String(block.connectUrl))) return at("connectUrl", "must be an http or https address with no credential in it");
	if (block.connectUrl === undefined) return at("connectUrl", "is needed: the Connect server's address");
	const c = block.cacheSeconds;
	if (c !== undefined && !(typeof c === "number" && c >= 0 && c <= MAX_CACHE_SECONDS)) return at("cacheSeconds", `must be a number from 0 to ${MAX_CACHE_SECONDS}`);
	const refs = block.refs;
	if (refs === null || typeof refs !== "object" || Array.isArray(refs)) return at("refs", "must be an object of name to { vault, item, field }");
	for (const [name, ref] of Object.entries(refs)) {
		if (!NAME_RE.test(name)) return at(`refs.${name}`, "the name must be an environment name");
		for (const part of ["vault", "item", "field"]) {
			const v = ref?.[part];
			if (typeof v !== "string" || v.trim() === "" || v.includes("/")) return at(`refs.${name}.${part}`, "must be a name with no slash");
		}
	}
	return null;
}

const refText = (ref) => `${ref.vault}/${ref.item}/${ref.field}`;

/**
 * @param {object} o
 * @param {object} o.settings  the checked `secrets.onePassword` block
 * @param {object} [o.env]     where the token is read
 * @param {Function} [o.fetch]
 * @param {() => number} [o.now]
 */
export function createOnePasswordSecrets({ settings, env = process.env, fetch: fetchFn = globalThis.fetch, now = Date.now }) {
	const { refs } = settings;
	const tokenEnv = settings.tokenEnv ?? DEFAULT_TOKEN_ENV;
	const ttlMs = (settings.cacheSeconds ?? DEFAULT_CACHE_SECONDS) * 1000;
	const cache = new Map(); // name -> { value, at }: memory only
	const flying = new Map(); // name -> the read in progress, so many callers make one read

	const fail = (name, why, token, source = false) => {
		// The cause is fixed words; the redactor is the second guard.
		throw new SecretReadError(redactSecrets(`1password: ${name} (${refText(refs[name])}) not read: ${why}`, { values: [token] }), source);
	};

	async function viaConnect(name, ref, token) {
		const base = String(settings.connectUrl).replace(/\/+$/, "");
		const ask = async (what, pathAndQuery, { soft = false } = {}) => {
			let res;
			try {
				res = await fetchFn(`${base}${pathAndQuery}`, { headers: { authorization: `Bearer ${token}`, accept: "application/json" }, signal: AbortSignal.timeout(READ_TIMEOUT_MS) });
			} catch (e) {
				fail(name, e?.name === "TimeoutError" ? "the Connect server did not answer in time" : "the Connect server was not reachable", token, true);
			}
			if (res.status === 401 || res.status === 403) fail(name, `the token was refused (HTTP ${res.status})`, token, true);
			if (res.status === 404) {
				if (soft) throw new NotFound();
				fail(name, `the ${what} was not found`, token);
			}
			if (!res.ok) fail(name, `the Connect server answered HTTP ${res.status}`, token);
			try {
				return await res.json();
			} catch {
				fail(name, "the Connect server's answer was not JSON", token);
			}
		};
		const named = (key, value) => `?filter=${encodeURIComponent(`${key} eq "${value.replaceAll('"', '\\"')}"`)}`;
		// A vault or an item is given by name or by id, as `op` takes it: the name is asked first, then the id when the text has an id's shape.
		const byId = async (what, pathOf, value) => {
			if (!ID_RE.test(value)) return null;
			try {
				return await ask(what, pathOf(value), { soft: true });
			} catch (e) {
				if (e instanceof NotFound) return null;
				throw e;
			}
		};
		const vault = (await ask("vault", `/v1/vaults${named("name", ref.vault)}`))?.[0] ?? (await byId("vault", (id) => `/v1/vaults/${encodeURIComponent(id)}`, ref.vault));
		if (!vault?.id) fail(name, "the vault was not found", token);
		const item =
			(await ask("item", `/v1/vaults/${encodeURIComponent(vault.id)}/items${named("title", ref.item)}`))?.[0] ??
			(await byId("item", (id) => `/v1/vaults/${encodeURIComponent(vault.id)}/items/${encodeURIComponent(id)}`, ref.item));
		if (!item?.id) fail(name, "the item was not found", token);
		const full = await ask("item", `/v1/vaults/${encodeURIComponent(vault.id)}/items/${encodeURIComponent(item.id)}`);
		const field = (full?.fields ?? []).find((f) => f?.label === ref.field || f?.id === ref.field);
		if (!field) fail(name, "the field was not found", token);
		return typeof field.value === "string" ? field.value : "";
	}

	async function read(name) {
		const token = typeof env[tokenEnv] === "string" ? env[tokenEnv].trim() : "";
		if (!token) fail(name, `the token is not set (environment name ${tokenEnv})`, "", true);
		const value = await viaConnect(name, refs[name], token);
		if (value === "") fail(name, "the field is empty", token);
		if (ttlMs > 0) cache.set(name, { value, at: now() });
		return value;
	}

	return {
		name: ONE_PASSWORD,
		/** The names the settings hold a reference for. */
		names: () => Object.keys(refs),
		/** Drop the kept value, so the next read goes to 1Password. */
		forget: (name) => void cache.delete(name),
		async get(name) {
			if (!Object.hasOwn(refs, name)) return null;
			const kept = cache.get(name);
			if (kept && now() - kept.at >= 0 && now() - kept.at < ttlMs) return kept.value;
			cache.delete(name);
			if (!flying.has(name)) flying.set(name, read(name).finally(() => flying.delete(name)));
			return flying.get(name);
		},
	};
}
