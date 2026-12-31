/**
 * src/repair/index.mjs: the faults a machine that nobody watches repairs by itself. The 15-minute tick runs `repair` with
 * `fix: true`; `poolshark doctor` lists each fault with its state (`fix: false`, it changes nothing) and `doctor --fix`
 * repairs now.
 *
 * Eight faults, each with a check (read only) and a repair:
 *   service-stopped      the job service does not answer and `remote.restart` names how to start it: it is started again
 *   version-broken       the version in service does not start: the one before comes back, the broken one is not tried again
 *   service-unreachable  no job service answers: jobs run here, the service is asked again after a growing wait, and goes back by itself
 *   login-expired        a login has expired: it is skipped (the others serve), one notice is given, and it is used again after the next sign-in
 *   stale-lock           a lock file whose process is gone: released after the check that the process is gone
 *   settings-broken      the settings file is broken: the last good settings stay in use, with the fault named
 *   reading-old          an account reading is old or failed: the account is "unread", never "has room", and is read again
 *   disk-low             the disk is nearly full: finished job folders are removed; a folder with unpushed work is never touched
 *
 * Each repair is one `repair` event (fault, action, result). One fault is repaired at most 3 times in an hour; the next time
 * it stops and gives one `alarm` event with the reason. A repair never claims a reset, spends on a paid key, signs in,
 * loosens a limit or removes work that is not pushed.
 */
import fs from "node:fs";
import path from "node:path";
import { appendEvent } from "../engine/events.mjs";
import { ownerAlive, releaseIfDead } from "../engine/lock.mjs";
import { roomOf } from "../engine/room.mjs";
import { JOB_ID_PART, serviceHealth } from "../engine/remote.mjs";
import { noteRemote, readHold } from "../engine/remote-hold.mjs";
import { pidAlive } from "../engine/running.mjs";
import { stateFolder, writeState } from "../engine/state-file.mjs";
import { cliOf, readState, rollbackBroken } from "../update/index.mjs";
import { expired } from "../resets/index.mjs";

export const MAX_REPAIRS_PER_HOUR = 3;
const HOUR_MS = 60 * 60 * 1000;
/** The disk is nearly full below this share of free space or this many bytes. */
const DISK_MIN_FREE_RATIO = 0.1;
const DISK_MIN_FREE_BYTES = 2 * 1024 ** 3;
const ORPHAN_AGE_MS = 10 * 60 * 1000;
const LOCK_DEPTH = 3;
const JOB_RECORD_RE = new RegExp(`^(${JOB_ID_PART})\\.json$`);
const JOB_CLONE_RE = new RegExp(`^clone-(${JOB_ID_PART})-`);

const budgetFile = (stateDir) => path.join(stateDir, "repairs.json");

function readBudget(stateDir) {
	try {
		const b = JSON.parse(fs.readFileSync(budgetFile(stateDir), "utf8"));
		return b && typeof b === "object" && !Array.isArray(b) ? b : {};
	} catch {
		return {};
	}
}

/**
 * May this fault be repaired now? Counts the repairs of the last hour. At the limit it answers no, and gives the one alarm
 * of that stretch (`alarmedAt`), so a fault that comes back is stopped, never looped.
 */
function takeTurn(d, fault) {
	const now = d.now();
	const all = readBudget(d.stateDir);
	const mine = all[fault] ?? {};
	const at = (Array.isArray(mine.at) ? mine.at : []).filter((t) => Number.isFinite(t) && now - t < HOUR_MS);
	let alarmedAt = at.length > 0 ? mine.alarmedAt : undefined;
	if (at.length >= MAX_REPAIRS_PER_HOUR) {
		const reason = `${fault} came back ${at.length} times in an hour; it is not repaired again until an hour passes with fewer repairs`;
		if (!alarmedAt) {
			alarmedAt = now;
			appendEvent(d.eventsDir, { type: "alarm", fault, reason }, now);
		}
		all[fault] = { at, alarmedAt };
		writeState(budgetFile(d.stateDir), `${JSON.stringify(all)}\n`);
		return { ok: false, reason, alarmed: alarmedAt === now };
	}
	all[fault] = { at: [...at, now] };
	writeState(budgetFile(d.stateDir), `${JSON.stringify(all)}\n`);
	return { ok: true };
}

const healthOf = (url, d) => serviceHealth(url, d.fetch);
const urlsOf = (d) => d.config?.remote?.urls ?? (d.config?.remote?.url ? [d.config.remote.url] : []);

/** Every check returns null (no fault) or the fault in words; every repair returns `{ action, detail }` and throws on failure. */
export const FAULTS = [
	{
		id: "service-stopped",
		label: "the job service answers",
		async check(d) {
			if (!d.config?.remote?.restart) return null;
			const health = await Promise.all(urlsOf(d).map((u) => healthOf(u, d)));
			return health.some((h) => !h.reachable) ? "the job service does not answer" : null;
		},
		async fix(d) {
			const [program, ...args] = d.config.remote.restart;
			const r = await d.run(program, args);
			if (r.code !== 0) throw new Error(`the restart command ended with exit ${r.code}`);
			// A job the service had taken is not sent again: the client reports it lost once (404 on /jobs), never runs it twice.
			return { action: "started the job service again", detail: "a job it had taken is reported lost once, never run twice" };
		},
	},
	{
		id: "version-broken",
		label: "the version in service starts",
		async check(d) {
			const { current } = readState(d.versionsHome);
			if (!current) return null;
			const cli = cliOf(d.versionsHome, current);
			if (!fs.existsSync(cli)) return `version ${current} is in service but its files are gone`;
			const r = await d.run(process.execPath, [cli, "--version"], { env: { ...d.env, POOLSHARK_NO_FORWARD: "1" } });
			return r.code === 0 ? null : `version ${current} does not start (exit ${r.code})`;
		},
		async fix(d) {
			const { current } = readState(d.versionsHome);
			const back = rollbackBroken(d.versionsHome);
			return { action: `went back to ${back ?? "the installed command"}`, detail: `${current} is not tried again` };
		},
	},
	{
		id: "service-unreachable",
		label: "a job service can be reached",
		async check(d) {
			if (!d.config?.remote) return null;
			const hold = readHold(d.stateDir);
			if (hold && d.now() < hold.retryAt) return `the job service has not answered since ${new Date(hold.since).toISOString()}; jobs run here, and it is asked again at ${new Date(hold.retryAt).toISOString()}`;
			const health = await Promise.all(urlsOf(d).map((u) => healthOf(u, d)));
			return health.some((h) => h.reachable) ? null : "no job service answers";
		},
		/** True while a wait is running: the fault is being handled, so it is not repaired again. */
		inWait(d) {
			const hold = readHold(d.stateDir);
			return Boolean(hold && d.now() < hold.retryAt);
		},
		async fix(d) {
			const hold = noteRemote(d.stateDir, false, d.now());
			return { action: "ran jobs here and set a longer wait", detail: `asked again at ${new Date(hold.retryAt).toISOString()}` };
		},
		/** The service answers again: the hold ends and the client goes back by itself. */
		async settle(d) {
			if (d.config?.remote && readHold(d.stateDir) && (await Promise.all(urlsOf(d).map((u) => healthOf(u, d)))).some((h) => h.reachable)) noteRemote(d.stateDir, true, d.now());
		},
	},
	{
		id: "login-expired",
		label: "no login has expired",
		async check(d) {
			const fresh = await newlyExpired(d);
			return fresh.length > 0 ? `${fresh.length} login${fresh.length === 1 ? "" : "s"} expired (${fresh.map((x) => `account ${x.number}`).join(", ")})` : null;
		},
		async fix(d) {
			const fresh = await newlyExpired(d);
			const file = path.join(d.stateDir, "expired-logins.json");
			writeState(file, `${JSON.stringify({ noticed: [...(readNoticed(file)), ...fresh.map((x) => x.key)] })}\n`);
			appendEvent(d.eventsDir, { type: "warning", kind: "login-expired", detail: `${fresh.length === 1 ? `account ${fresh[0].number}` : `${fresh.length} accounts`} expired: skipped until the next sign-in; the others serve` }, d.now());
			return { action: "skipped the login and gave one notice", detail: "it is used again after the next sign-in" };
		},
	},
	{
		id: "stale-lock",
		label: "no lock is left by a dead process",
		async check(d) {
			const dead = await deadLocks(d);
			return dead.length > 0 ? `${dead.length} lock file${dead.length === 1 ? " is" : "s are"} left by a process that is gone` : null;
		},
		async fix(d) {
			let n = 0;
			for (const f of await deadLocks(d)) if ((await releaseIfDead(f, { identifyFn: d.identify, kill: d.kill })) === "released") n++;
			if (n === 0) throw new Error("no lock was released");
			return { action: `released ${n} lock file${n === 1 ? "" : "s"}`, detail: "the process of each was checked to be gone" };
		},
	},
	{
		id: "settings-broken",
		label: "the settings file is sound",
		async check(d) {
			return d.settingsFault ?? null;
		},
		async fix() {
			return { action: "kept the last good settings in use", detail: "edit the settings file to repair the fault" };
		},
	},
	{
		id: "reading-old",
		label: "every account reading is young",
		async check(d) {
			const bad = await unread(d);
			return bad.length > 0 ? `${bad.length} account${bad.length === 1 ? " is" : "s are"} unread (${bad.map((a) => `${a.number}: ${a.why}`).join("; ")}); an unread account is never counted as having room` : null;
		},
		async fix(d) {
			// The list is read again; whatever is still unread stays unread.
			await d.readPoolList();
			if ((await unread(d)).length > 0) throw new Error("the account list was read again and some accounts are still unread");
			return { action: "read the account list again", detail: "every account has a young reading" };
		},
	},
	{
		id: "disk-low",
		label: "the disk has room",
		async check(d) {
			const { freeBytes, totalBytes } = d.disk(d.stateDir);
			return freeBytes < DISK_MIN_FREE_BYTES || freeBytes / totalBytes < DISK_MIN_FREE_RATIO ? `the disk holds ${Math.round(freeBytes / 1024 ** 2)} MB free of ${Math.round(totalBytes / 1024 ** 2)} MB` : null;
		},
		async fix(d) {
			const r = await clearJobFolders(d);
			return { action: `removed ${r.removed} finished job folder${r.removed === 1 ? "" : "s"}`, detail: `${r.kept} kept (running, unpushed or unreadable)` };
		},
	},
];

const readNoticed = (file) => {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8")).noticed ?? [];
	} catch {
		return [];
	}
};

/** The expired logins no notice was given for yet. A new sign-in has a new expiry, so it is a new key. */
async function newlyExpired(d) {
	if (!d.readLogins) return [];
	let logins;
	try {
		logins = await d.readLogins();
	} catch {
		return [];
	}
	const noticed = new Set(readNoticed(path.join(d.stateDir, "expired-logins.json")));
	return logins.filter((a) => expired(a, d.now())).map((a) => ({ number: a.number, key: `${a.number}:${a.expiresAt ?? "none"}` })).filter((x) => !noticed.has(x.key));
}

/** The pool accounts with no young reading (not disabled, not a login that expired), each with its reason. */
async function unread(d) {
	let list = null;
	try {
		list = await d.readPoolList();
	} catch {}
	if (!Array.isArray(list?.accounts)) return [];
	return list.accounts.map((a) => ({ number: a.number, ...roomOf(a) })).filter((a) => !a.eligible && /^usage |^no usage reading/.test(a.reason)).map((a) => ({ number: a.number, why: a.reason }));
}

/** The lock files under the state folder whose owner is gone. */
async function deadLocks(d) {
	const files = [];
	const walk = (dir, depth) => {
		let entries = [];
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch {}
		for (const e of entries) {
			const f = path.join(dir, e.name);
			if (e.isDirectory()) {
				if (depth < LOCK_DEPTH && e.name !== "versions" && e.name !== "jobs") walk(f, depth + 1);
			} else if (/\.lock(\.take)?$/.test(e.name)) files.push(f);
		}
	};
	walk(d.stateDir, 0);
	const dead = [];
	for (const f of files) {
		let raw;
		try {
			raw = fs.readFileSync(f, "utf8");
		} catch {
			continue;
		}
		let owner = null;
		try {
			owner = JSON.parse(raw);
		} catch {}
		if (owner === null || !(await ownerAlive(owner, { identifyFn: d.identify, kill: d.kill }))) dead.push(f);
	}
	return dead;
}

/** Is there work in this clone that is not pushed (or can that not be told)? Uncommitted changes and commits no remote branch holds both count. */
async function hasUnpushed(dir, d) {
	const git = (args) => d.run("git", ["-C", dir, ...args], { env: { ...d.env, GIT_TERMINAL_PROMPT: "0" } });
	const status = await git(["status", "--porcelain"]);
	if (status.code !== 0 || String(status.stdout ?? "").trim() !== "") return true;
	const ahead = await git(["rev-list", "--count", "HEAD", "--not", "--remotes"]);
	return ahead.code !== 0 || String(ahead.stdout ?? "").trim() !== "0";
}

/** Remove the job folders that are finished (no live process) and hold nothing unpushed. Returns `{ removed, kept }`. */
async function clearJobFolders(d) {
	const jobs = path.join(d.stateDir, "jobs");
	let names = [];
	try {
		names = fs.readdirSync(jobs);
	} catch {}
	let removed = 0;
	let kept = 0;
	const records = new Map();
	for (const n of names) {
		const m = JOB_RECORD_RE.exec(n);
		if (!m) continue;
		try {
			records.set(m[1], JSON.parse(fs.readFileSync(path.join(jobs, n), "utf8")));
		} catch {
			records.set(m[1], null);
		}
	}
	for (const n of names) {
		const m = JOB_CLONE_RE.exec(n);
		if (!m) continue;
		const dir = path.join(jobs, n);
		const rec = records.get(m[1]);
		if (rec && pidAlive(rec.pid, d.kill)) {
			kept++;
			continue;
		}
		if (!rec && d.now() - fs.statSync(dir).mtimeMs < ORPHAN_AGE_MS) {
			kept++;
			continue;
		}
		if (await hasUnpushed(dir, d)) {
			kept++;
			continue;
		}
		for (const p of [dir, path.join(jobs, `${m[1]}.hooks`), path.join(jobs, `${m[1]}.json`)]) fs.rmSync(p, { recursive: true, force: true });
		removed++;
	}
	return { removed, kept };
}

/**
 * Check every fault and, with `fix`, repair each one found. `d`: { stateDir, eventsDir, now, config (checked settings), env,
 * fetch, run (program, args, opts: { code, stdout }), readPoolList, readLogins?, settingsFault?, versionsHome, disk,
 * ownerAlive, identify?, kill? }. Returns one row for each fault: `{ fault, label, state, detail, action? }` where state is
 * `ok`, `found` (a check only), `repaired`, `failed` or `held` (a wait is running), `stopped` (3 repairs in the last hour: one alarm was given).
 * Never throws: a fault of the check itself is a `failed` row.
 */
export async function runRepairs(d, { fix = false } = {}) {
	if (fix) stateFolder(d.stateDir);
	const rows = [];
	for (const f of FAULTS) {
		const row = { fault: f.id, label: f.label, state: "ok", detail: "no fault" };
		rows.push(row);
		let found;
		try {
			found = await f.check(d);
		} catch (e) {
			Object.assign(row, { state: "failed", detail: `the check failed: ${String(e?.message ?? e).slice(0, 160)}` });
			continue;
		}
		if (!found) {
			if (fix) await f.settle?.(d).catch(() => {});
			continue;
		}
		Object.assign(row, { state: "found", detail: found });
		if (!fix) continue;
		if (f.inWait?.(d)) {
			row.state = "held";
			continue;
		}
		const turn = takeTurn(d, f.id);
		if (!turn.ok) {
			Object.assign(row, { state: "stopped", detail: `${found}. ${turn.reason}`, alarm: turn.alarmed ? turn.reason : undefined });
			continue;
		}
		let done;
		try {
			done = await f.fix(d);
		} catch (e) {
			const why = String(e?.message ?? e).slice(0, 160);
			appendEvent(d.eventsDir, { type: "repair", fault: f.id, action: "tried to repair", result: "failed", detail: why }, d.now());
			Object.assign(row, { state: "failed", detail: `${found}. Repair failed: ${why}` });
			continue;
		}
		// A repair counts only when the fault is gone, or when it is the kind that is held and not cured (the wait, the last good settings).
		let still = null;
		try {
			still = await f.check(d);
		} catch {}
		const result = still && !HELD.has(f.id) ? "failed" : "repaired";
		appendEvent(d.eventsDir, { type: "repair", fault: f.id, action: done.action, result, detail: done.detail }, d.now());
		Object.assign(row, { state: result, detail: `${found}. ${done.action}: ${done.detail}`, action: done.action });
	}
	return rows;
}

/** Faults a repair holds and does not cure: they stay found until the cause ends. */
const HELD = new Set(["service-unreachable", "settings-broken", "login-expired"]);

const ROW_CODE = { found: "repair-found", failed: "repair-failed", stopped: "repair-stopped" };

/** The `doctor` rows of a repair run: one row when no fault was found, else one row for each fault that was. */
export function repairRows(rows) {
	const faulty = rows.filter((r) => r.state !== "ok");
	if (faulty.length === 0) return [{ name: "repairs", ok: true, code: null, detail: `no fault found in ${rows.length} checks` }];
	return faulty.map((r) => ({ name: r.fault, ok: ROW_CODE[r.state] === undefined, code: ROW_CODE[r.state] ?? null, detail: `${r.state}: ${r.detail}`, ...(ROW_CODE[r.state] === undefined ? { warn: true } : {}) }));
}
