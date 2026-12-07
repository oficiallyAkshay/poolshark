/**
 * Lend-a-key mode: `lend(column)` returns one lease { app, secret, lease, lease_ends_at };`report(lease, ...)` records
 * the budget the caller read from reply headers. The next lend prefers the app with the most budget left.
 * State (leases, budgets) lives in one JSON file so the two commands can run as separate processes.
 * The app's token comes from `mint(app, secrets)`; the default mints a Linear client-credentials token
 * with LINEAR_<APP>_CLIENT_ID and LINEAR_<APP>_CLIENT_SECRET read from the secret adapter.
 */
import nodeFs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { orderByBudget } from "./linear-groups.mjs";
import { withLock } from "../engine/lock.mjs";
import { EXIT } from "../engine/settings.mjs";

export const MAX_LEASE_MS = 3_600_000;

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
	});
	if (!res.ok) throw new Error(`token refused for ${app.toLowerCase()}: ${res.status}`);
	const j = await res.json();
	if (!j?.access_token) throw new Error(`no token for ${app.toLowerCase()}`);
	return { token: j.access_token, expiresInMs: Number(j.expires_in) > 0 ? Number(j.expires_in) * 1000 : MAX_LEASE_MS };
}

function readState(fs, file) {
	try {
		const j = JSON.parse(fs.readFileSync(file, "utf8"));
		return { leases: j.leases && typeof j.leases === "object" ? j.leases : {}, budgets: j.budgets && typeof j.budgets === "object" ? j.budgets : {} };
	} catch {
		return { leases: {}, budgets: {} };
	}
}

function writeState(fs, file, state, t) {
	for (const [id, l] of Object.entries(state.leases)) if (l.end + MAX_LEASE_MS < t) delete state.leases[id];
	// (a lease stays one more hour past its end so a late report is told "expired", not "unknown"; both exit 2)
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.tmp`;
	fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
	fs.renameSync(tmp, file);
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
 * deps: { groups (createLinearGroups), secrets, stateFile, mint?, fs?, now? }.
 * Walks the group's apps, most budget first; an app that cannot mint is skipped. Throws when no app can lend.
 */
export async function lend(column, { groups, secrets, stateFile, mint = (app) => mintLinearToken(app, { secrets }), fs = nodeFs, now = () => Date.now() }) {
	const apps = groups.apps(column);
	if (!apps) throw new LendError(`unknown column: ${column || groups.defaultGroup() || "(none)"}`, EXIT.USAGE);
	const t = now();
	const state = readState(fs, stateFile);
	const why = [];
	for (const app of orderByBudget(apps, state.budgets, t)) {
		let m;
		try {
			m = await mint(app, secrets);
		} catch (e) {
			why.push(String(e?.message ?? e));
			continue;
		}
		const lease = crypto.randomBytes(8).toString("hex");
		const end = t + Math.min(MAX_LEASE_MS, m.expiresInMs ?? MAX_LEASE_MS);
		await withLock(`${stateFile}.lock`, async () => {
			const fresh = readState(fs, stateFile); // another lend may have written since
			fresh.leases[lease] = { app, column: column || groups.defaultGroup(), end };
			writeState(fs, stateFile, fresh, t);
		});
		return { app: app.toLowerCase(), secret: m.token, lease, lease_ends_at: new Date(end).toISOString() };
	}
	throw new LendError(`no app can lend in ${column || groups.defaultGroup()}: ${why.join("; ") || "the group is empty"}`, EXIT.NO_LANE);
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
		writeState(fs, stateFile, state, now());
		return { name: l.app.toLowerCase(), remaining: n, resetAt: new Date(reset).toISOString() };
	});
}

function flag(argv, name) {
	const i = argv.indexOf(name);
	return i >= 0 ? argv[i + 1] : undefined;
}

/** `poolshark lend [column]` -> one JSON line. `argv` is what follows `lend`. */
export async function runLend(argv, deps) {
	const column = argv.find((a) => !a.startsWith("--"));
	return JSON.stringify(await lend(column, deps));
}

/** `poolshark report <lease> --remaining <n> --reset-at <time>` -> one JSON line. `argv` is what follows `report`. */
export async function runReport(argv, deps) {
	const lease = argv.find((a) => !a.startsWith("--") && a !== flag(argv, "--remaining") && a !== flag(argv, "--reset-at"));
	const remaining = flag(argv, "--remaining");
	const resetAt = flag(argv, "--reset-at");
	if (!lease || remaining === undefined || resetAt === undefined) throw new LendError("usage: poolshark report <lease> --remaining <n> --reset-at <time>", EXIT.USAGE);
	return JSON.stringify(await report(lease, { remaining, resetAt }, deps));
}
