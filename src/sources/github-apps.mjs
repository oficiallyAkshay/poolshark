/**
 * Source adapter: GitHub Apps. Each GitHub App installation has its own REST budget (5,000 calls an hour or more), apart from the
 * person's own token, so a group of apps installed on the same account stacks that budget. Lend-a-key mode (`lend.mjs`) walks the group,
 * most budget first; this file supplies the mint for it.
 *
 *   mintGithubAppToken(app, { secrets, fetch?, now?, api? }) -> { token, expiresInMs }
 *     Reads GITHUB_APP_<APP>_ID and GITHUB_APP_<APP>_PRIVATE_KEY (PEM) from the secret adapter, and GITHUB_APP_<APP>_INSTALLATION_ID
 *     when it is set (else the app's first installation). Signs a ten-minute RS256 app token, then trades it for an installation token
 *     (one hour). Throws on a missing secret or a refusal; a message never holds a value.
 *
 *   githubBudget(headers) -> { remaining, resetAt } | null: the budget a GitHub reply's x-ratelimit headers carry, for `report`.
 */
import crypto from "node:crypto";

export const GITHUB_API = "https://api.github.com";
const b64url = (v) => Buffer.from(v).toString("base64url");

/** An RS256 GitHub App token. `iat` is one minute back for clock drift, as GitHub advises; it lives ten minutes. Pure apart from the key. */
export function appJwt(appId, pem, nowMs) {
	const iat = Math.floor(nowMs / 1000) - 60;
	const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
	const body = b64url(JSON.stringify({ iat, exp: iat + 600, iss: String(appId) }));
	const sig = crypto.createSign("RSA-SHA256").update(`${head}.${body}`).sign(pem).toString("base64url");
	return `${head}.${body}.${sig}`;
}

const HEADERS = { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "poolshark" };

/**
 * The key as PEM text. The macOS keychain prints a value of many lines as hex, and an environment value often holds `\n` in
 * place of each line break: both are read back to the PEM they hold. Any other value is returned as it is.
 */
export function pemOf(value) {
	let v = String(value ?? "").trim();
	if (/^(?:[0-9a-f]{2})+$/i.test(v)) {
		const text = Buffer.from(v, "hex").toString("utf8");
		if (text.startsWith("-----BEGIN")) v = text.trim();
	}
	return v.includes("\\n") ? v.replaceAll("\\n", "\n") : v;
}

export async function mintGithubAppToken(app, { secrets, fetch: f = globalThis.fetch, now = () => Date.now(), api = GITHUB_API }) {
	const id = await secrets.get(`GITHUB_APP_${app}_ID`);
	const pem = await secrets.get(`GITHUB_APP_${app}_PRIVATE_KEY`);
	if (!id || !pem) throw new Error(`no app id and private key for ${app.toLowerCase()}`);
	let jwt;
	try {
		jwt = appJwt(id, pemOf(pem), now());
	} catch {
		throw new Error(`the private key of ${app.toLowerCase()} does not sign`);
	}
	const auth = { ...HEADERS, Authorization: `Bearer ${jwt}` };
	let inst = await secrets.get(`GITHUB_APP_${app}_INSTALLATION_ID`);
	if (!inst) {
		const res = await f(`${api}/app/installations?per_page=1`, { headers: auth });
		if (!res.ok) throw new Error(`installations refused for ${app.toLowerCase()}: ${res.status}`);
		const list = await res.json();
		inst = Array.isArray(list) && list[0]?.id;
		if (!inst) throw new Error(`${app.toLowerCase()} is not installed on any account`);
	}
	const res = await f(`${api}/app/installations/${encodeURIComponent(inst)}/access_tokens`, { method: "POST", headers: auth });
	if (!res.ok) throw new Error(`token refused for ${app.toLowerCase()}: ${res.status}`);
	const j = await res.json();
	if (!j?.token) throw new Error(`no token for ${app.toLowerCase()}`);
	const end = Date.parse(j.expires_at);
	return { token: j.token, expiresInMs: Number.isFinite(end) ? Math.max(0, end - now()) : 3_600_000 };
}

/** The budget of a GitHub reply, from its x-ratelimit headers (a Headers object or a plain object), or null when they are absent. */
export function githubBudget(headers) {
	const get = (k) => (typeof headers?.get === "function" ? headers.get(k) : (headers?.[k] ?? headers?.[k.toLowerCase()]));
	const remaining = Number(get("x-ratelimit-remaining"));
	const reset = Number(get("x-ratelimit-reset"));
	if (!Number.isFinite(remaining) || !Number.isFinite(reset) || get("x-ratelimit-remaining") == null) return null;
	return { remaining, resetAt: reset };
}
