/**
 * Lend-a-key mode: `lend(column)` returns one lease { app, secret, lease, lease_ends_at };`report(lease, ...)` records
 * the budget the caller read from reply headers. The next lend prefers the app with the most budget left.
 * State (leases, budgets) lives in one JSON file so the two commands can run as separate processes.
 * The app's token comes from `mint(app, secrets)`; the default mints a Linear client-credentials token
 * with LINEAR_<APP>_CLIENT_ID and LINEAR_<APP>_CLIENT_SECRET read from the secret adapter.
 *
 * A group marked `write` in the group file (linear-groups.mjs) is lent only by name, never as the default, and only for named
 * repositories: `lend` refuses with no repository or no caller, passes the repositories and permissions to the mint (a token
 * GitHub limits to them), and writes one record line (`record`) naming caller, group, repositories and time, never a token.
 */
import nodeFs from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import { orderByBudget } from "./linear-groups.mjs";
import { withLock } from "../engine/lock.mjs";
import { EXIT } from "../engine/settings.mjs";
import { readFlags } from "../engine/flags.mjs";
import { appendState, writeState } from "../engine/state-file.mjs";

export const MAX_LEASE_MS = 3_600_000;
/** A kept token is given again only with this long left, and only while its app is not known to have this few calls left. */
const KEEP_LEAST_MS = 10 * 60_000, KEEP_LEAST_CALLS = 500;

/** A refusal that carries the exit code the contract gives it (C-EXIT-3). */
export class LendError extends Error {
	constructor(message, exitCode) {
		super(message);
		this.exitCode = exitCode;
	}
}

/**
 * Default mint: Linear client credentials. Returns { token, expiresInMs }; throws on a refusal.
 * The token endpoint is the `url` option, else the secret LINEAR_TOKEN_URL (the OAuth token endpoint of the Linear API).
 */
export async function mintLinearToken(app, { secrets, fetch: f = globalThis.fetch, scope = "read", url }) {
	const id = await secrets.get(`LINEAR_${app}_CLIENT_ID`);
	const secret = await secrets.get(`LINEAR_${app}_CLIENT_SECRET`);
	if (!id || !secret) throw new Error(`no client id and secret for ${app.toLowerCase()}`);
	const endpoint = url || (await secrets.get("LINEAR_TOKEN_URL"));
	if (!endpoint) throw new Error("no token endpoint: set LINEAR_TOKEN_URL");
	const res = await f(endpoint, {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({ grant_type: "client_credentials", client_id: id, client_secret: secret, scope }).toString(),
		signal: AbortSignal.timeout(10_000),
	});
	if (!res.ok) throw new Error(`token refused for ${app.toLowerCase()}: ${res.status}`);
	const j = await res.json();
	if (!j?.access_token) throw new Error(`no token for ${app.toLowerCase()}`);
	return { token: j.access_token, expiresInMs: Number(j.expires_in) > 0 ? Number(j.expires_in) * 1000 : MAX_LEASE_MS };
}

const REPO = /^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)?$/;
const PERMISSION = /^([a-z_]+)=(read|write)$/;
const CALLER = /^[A-Za-z0-9_.:@-]{1,80}$/;

/** One line of the lend record file: who lent what, never a token. The file is private (0600). */
export function appendLendRecord(file, record) {
	appendState(file, `${JSON.stringify(record)}\n`);
}

/** `a/b,c/d` -> names, or null when one is not a repository name. Pure. */
function parseRepositories(v) {
	const list = String(v ?? "").split(",").map((x) => x.trim()).filter(Boolean);
	return list.every((r) => REPO.test(r)) ? [...new Set(list)] : null;
}

/** `contents=write,pull_requests=write` -> { contents: "write", ... }, or null when one is not name=read|write. Pure. */
function parsePermissions(v) {
	const out = {};
	for (const part of String(v ?? "").split(",").map((x) => x.trim()).filter(Boolean)) {
		const m = PERMISSION.exec(part);
		if (!m) return null;
		out[m[1]] = m[2];
	}
	return out;
}

function readState(fs, file) {
	try {
		const j = JSON.parse(fs.readFileSync(file, "utf8"));
		return { leases: j.leases && typeof j.leases === "object" ? j.leases : {}, budgets: j.budgets && typeof j.budgets === "object" ? j.budgets : {} };
	} catch {
		return { leases: {}, budgets: {} };
	}
}

/** The kept tokens: `<group> <name>` -> { app, secret, lease, end }. */
function readKept(fs, file) {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8")) ?? {};
	} catch {
		return {};
	}
}

function saveState(file, state, t) {
	for (const [id, l] of Object.entries(state.leases)) if (l.end + MAX_LEASE_MS < t) delete state.leases[id];
	// (a lease stays one more hour past its end so a late report is told "expired", not "unknown"; both exit 2)
	writeState(file, JSON.stringify(state));
}

/** A reset time as epoch ms: an ISO string, epoch seconds or epoch milliseconds. NaN when it is none of them. */
export function parseResetAt(v) {
	const s = String(v).trim();
	if (/^\d+(\.\d+)?$/.test(s)) {
		const n = Number(s);
		return n < 1e12 ? n * 1000 : n;
	}
	return Date.parse(s);
}

/**
 * deps: { groups (createLinearGroups), secrets, stateFile, mint?, record?, works?, fs?, now? }; scope: { caller, repositories, permissions, keep }.
 * keep: a name. The token lent under it is saved beside the state file (for this user only) and lent again to the same name, also after the
 * caller restarts, while it has time and calls left and `works(token)` says the service still takes it. GitHub ties its "not modified"
 * answers to the token, so a caller that restarts often would else pay for every read again. Only for a GitHub App group that reads.
 * Walks the group's apps, most budget first; an app that cannot mint is skipped. Throws when no app can lend.
 * A write group needs a name, a caller and at least one repository; the mint gets { repositories, permissions } as its third argument.
 */
export async function lend(column, { groups, secrets, stateFile, mint = (app) => mintLinearToken(app, { secrets }), record = () => {}, fs = nodeFs, now = () => Date.now(), works = async () => true }, { caller, repositories = [], permissions, keep } = {}) {
	const apps = groups.apps(column);
	const name = column || groups.defaultGroup();
	if (!apps) throw new LendError(`unknown column: ${name || "(none)"}`, EXIT.USAGE);
	const write = groups.isWrite(name);
	if (write) {
		if (!column) throw new LendError(`the group ${name} can write, so it is lent only by name`, EXIT.USAGE);
		if (!repositories.length) throw new LendError(`the group ${name} can write: name the repositories with --repo`, EXIT.USAGE);
		if (!caller) throw new LendError(`the group ${name} can write: name the caller with --caller`, EXIT.USAGE);
	}
	if (keep && (write || !/^github/i.test(name))) throw new LendError(`--keep is for a GitHub App group that only reads, not ${name}`, EXIT.USAGE);
	const scope = write ? { repositories, ...(permissions && Object.keys(permissions).length ? { permissions } : {}) } : {};
	const t = now();
	const state = readState(fs, stateFile);
	const why = [];
	const fellBack = (room) => !write && record({ at: new Date(t).toISOString(), event: "fallback", group: name, room });
	// An app known to be spent (0 left until a reset time still ahead) is not lent. When every app is, nothing is lent and the error names
	// the time the first has room again.
	const spentUntil = (a) => {
		const b = state.budgets[a];
		return b && Number.isFinite(b.remaining) && b.remaining <= 0 && Number.isFinite(b.resetAt) && b.resetAt > t ? b.resetAt : 0;
	};
	if (apps.length && apps.every(spentUntil)) {
		const first = Math.min(...apps.map(spentUntil));
		fellBack(false);
		throw new LendError(`no app can lend in ${name}: every app is spent until ${new Date(first).toISOString()} (until_epoch=${Math.ceil(first / 1000)})`, EXIT.NO_LANE);
	}
	const keptFile = path.join(path.dirname(stateFile), "lend-kept.json");
	const keptKey = `${name} ${keep}`;
	if (keep) {
		const k = readKept(fs, keptFile)[keptKey];
		const b = k && state.budgets[k.app];
		const low = b && Number.isFinite(b.remaining) && b.remaining < KEEP_LEAST_CALLS && Number.isFinite(b.resetAt) && b.resetAt > t;
		if (k?.secret && apps.includes(k.app) && state.leases[k.lease] && k.end - t > KEEP_LEAST_MS && !low && (await works(k.secret).catch(() => false)))
			return { app: k.app.toLowerCase(), secret: k.secret, lease: k.lease, lease_ends_at: new Date(k.end).toISOString() };
	}
	for (const app of orderByBudget(apps, state.budgets, t).filter((a) => !spentUntil(a))) {
		let m;
		try {
			m = await mint(app, secrets, scope);
		} catch (e) {
			why.push(String(e?.message ?? e));
			continue;
		}
		const lease = crypto.randomBytes(8).toString("hex");
		const end = t + Math.min(MAX_LEASE_MS, m.expiresInMs ?? MAX_LEASE_MS);
		await withLock(`${stateFile}.lock`, async () => {
			const fresh = readState(fs, stateFile); // another lend may have written since
			fresh.leases[lease] = { app, column: name, end };
			saveState(stateFile, fresh, t);
			if (keep) writeState(keptFile, JSON.stringify({ ...Object.fromEntries(Object.entries(readKept(fs, keptFile)).filter(([, k]) => k.end > t)), [keptKey]: { app, secret: m.token, lease, end } }));
		});
		record({ at: new Date(t).toISOString(), event: "lend", group: name, app: app.toLowerCase(), caller, repositories, ...(scope.permissions ? { permissions: scope.permissions } : {}), lease });
		return { app: app.toLowerCase(), secret: m.token, lease, lease_ends_at: new Date(end).toISOString() };
	}
	fellBack(apps.some((a) => !spentUntil(a))); // apps not spent but none could mint: a pool had room
	throw new LendError(`no app can lend in ${name}: ${why.join("; ") || "the group is empty"}`, EXIT.NO_LANE);
}

/** Records the budget of the app a lease was lent from. Throws (exit 2) on an unknown or expired lease or a bad number. */
export async function report(lease, { remaining, resetAt }, { stateFile, fs = nodeFs, now = () => Date.now() }) {
	const n = Number(remaining);
	if (!Number.isInteger(n) || n < 0) throw new LendError("remaining must be a whole number, zero or more", EXIT.USAGE);
	const reset = parseResetAt(resetAt);
	if (!Number.isFinite(reset)) throw new LendError("reset-at must be a time", EXIT.USAGE);
	return withLock(`${stateFile}.lock`, async () => {
		const state = readState(fs, stateFile);
		const l = state.leases[lease];
		if (!l) throw new LendError(`unknown lease: ${lease}`, EXIT.USAGE);
		if (l.end <= now()) throw new LendError(`expired lease: ${lease}`, EXIT.USAGE);
		state.budgets[l.app] = { remaining: n, resetAt: reset, at: now() };
		saveState(stateFile, state, now());
		return { name: l.app.toLowerCase(), remaining: n, resetAt: new Date(reset).toISOString() };
	});
}

/** `poolshark lend [group] [--repo a/b,c/d] [--permissions contents=write] [--caller name] [--keep name]` -> one JSON line. `argv` is what follows `lend`. */
export async function runLend(argv, deps) {
	const read = readFlags(argv, { values: ["repo", "permissions", "caller", "keep"], plain: 1 });
	const usage = "usage: poolshark lend [group] [--repo <owner/name,...>] [--permissions <name=read|write,...>] [--caller <name>] [--keep <name>]";
	if (read.error) throw new LendError(`${read.error}\n${usage}`, EXIT.USAGE);
	const { repo, permissions, caller, keep } = read.flags;
	const repositories = repo === undefined ? [] : parseRepositories(repo);
	const perms = permissions === undefined ? undefined : parsePermissions(permissions);
	if (!repositories || perms === null) throw new LendError(`a repository is owner/name and a permission is name=read or name=write\n${usage}`, EXIT.USAGE);
	if (caller !== undefined && !CALLER.test(caller)) throw new LendError(`a caller is a short name\n${usage}`, EXIT.USAGE);
	if (keep !== undefined && !CALLER.test(keep)) throw new LendError(`a name to keep is a short name\n${usage}`, EXIT.USAGE);
	return JSON.stringify(await lend(read.positionals[0], deps, { caller, repositories, permissions: perms, keep }));
}

/** `poolshark report <lease> --remaining <n> --reset-at <time>` -> one JSON line. `argv` is what follows `report`. */
export async function runReport(argv, deps) {
	const read = readFlags(argv, { values: ["remaining", "reset-at"], plain: 1 });
	const [lease] = read.positionals ?? [];
	const { remaining, "reset-at": resetAt } = read.flags ?? {};
	if (read.error || !lease || remaining === undefined || resetAt === undefined) throw new LendError("usage: poolshark report <lease> --remaining <n> --reset-at <time>", EXIT.USAGE);
	return JSON.stringify(await report(lease, { remaining, resetAt }, deps));
}
