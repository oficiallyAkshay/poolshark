/**
 * src/engine/lock.mjs: a short-hold file lock whose record names its owner (process ID, start time, boot
 * time), so a lock left by a killed process is taken over instead of blocking the next call.
 *
 * The lock file is created with link(2), which fails when the name exists, so two processes never both hold it.
 * A lock whose owner is gone (no such process, or a process with the same ID but another start or boot time) is moved
 * aside under a unique name, by one taker at a time and only after the record is read again and still matches the dead
 * one, so a live record is never moved and the name is never freed under it. Nothing here blocks the event loop.
 */
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

/** This process's identity on Linux from /proc, else from `ps` and `sysctl` (macOS). Never throws: unknown fields are null. */
export async function identify(pid, { readFile = fs.readFile, run = runText } = {}) {
	let start = null;
	let boot = null;
	try {
		const stat = await readFile(`/proc/${pid}/stat`, "utf8");
		start = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? null;
		boot = (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim();
	} catch {
		start = (await run("ps", ["-o", "lstart=", "-p", String(pid)])) || null;
		boot = (await run("sysctl", ["-n", "kern.boottime"])) || null;
	}
	return { pid, start, boot };
}

function runText(cmd, args) {
	return new Promise((resolve) => {
		execFile(cmd, args, { timeout: 2000 }, (err, stdout) => resolve(err ? "" : String(stdout).trim()));
	});
}

/** True when the owner a lock record names is still that process (same ID, start and boot time). */
export async function ownerAlive(owner, { identifyFn = identify, kill = process.kill.bind(process) } = {}) {
	if (!owner || !Number.isInteger(owner.pid) || owner.pid <= 0) return false;
	try {
		kill(owner.pid, 0);
	} catch (e) {
		if (e?.code !== "EPERM") return false;
	}
	const now = await identifyFn(owner.pid);
	if (owner.boot && now.boot && owner.boot !== now.boot) return false;
	if (owner.start && now.start && owner.start !== now.start) return false;
	return true;
}

/** The lock's raw text and its parsed owner (null when unparseable), or null when the file is gone. */
async function readOwner(file) {
	let raw;
	try {
		raw = await fs.readFile(file, "utf8");
	} catch {
		return null;
	}
	try {
		return { raw, owner: JSON.parse(raw) };
	} catch {
		return { raw, owner: null };
	}
}

let seq = 0;
const unique = () => `${process.pid}-${Date.now()}-${++seq}`;

/** Create `name` holding `record` with link(2): true when made, false when the name already exists. */
async function linkNew(name, record, link) {
	const tmp = `${name}.${unique()}.tmp`;
	await fs.writeFile(tmp, record, { mode: 0o600 });
	try {
		await link(tmp, name);
		return true;
	} catch (e) {
		if (e?.code !== "EEXIST") throw e;
		return false;
	} finally {
		await fs.unlink(tmp).catch(() => {});
	}
}

/**
 * Take the lock at `file`. Waits up to `waitMs` (polling every `pollMs`) and returns a release function, or null when
 * the lock stayed with a live owner. `self` is this process's identity (injected in tests).
 */
export async function acquireLock(file, { waitMs = 5000, pollMs = 25, self, identifyFn = identify, kill, sleep = delay, now = Date.now, ops = fs } = {}) {
	const me = self ?? (await identifyFn(process.pid));
	const record = JSON.stringify({ pid: me.pid, start: me.start, boot: me.boot, at: now() });
	await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
	const giveUpAt = now() + waitMs;
	for (;;) {
		if (await linkNew(file, record, ops.link)) return () => releaseLock(file, record);
		const seen = await readOwner(file);
		// Gone between the link and the read: the holder released it; try again at once.
		if (seen === null) continue;
		if (seen.owner === null || !(await ownerAlive(seen.owner, { identifyFn, kill }))) {
			if (await takeOver(file, seen.raw, ops, { me, identifyFn, kill })) continue;
		}
		if (now() >= giveUpAt) return null;
		await sleep(pollMs);
	}
}

/**
 * Drop a dead owner's lock. Takers go through a second name (`<file>.take`, made with link(2) like the lock), and the
 * record is read again under it, so the lock name is only ever freed while it still holds the dead record: a live
 * record that replaced it is never moved aside. False when the name is not free (a changed record, or another taker).
 */
async function takeOver(file, deadRaw, ops, { me, identifyFn, kill }) {
	const guard = `${file}.take`;
	const mine = JSON.stringify({ pid: me.pid, start: me.start, boot: me.boot });
	if (!(await linkNew(guard, mine, fs.link))) {
		// A taker that died holding the guard must not block the lock for good.
		const g = await readOwner(guard);
		if (g && (g.owner === null || !(await ownerAlive(g.owner, { identifyFn, kill })))) {
			if ((await readOwner(guard))?.raw === g.raw) await fs.unlink(guard).catch(() => {});
		}
		return false;
	}
	try {
		const again = await readOwner(file);
		if (again === null) return true;
		if (again.raw !== deadRaw) return false;
		const aside = `${file}.${unique()}.dead`;
		try {
			await ops.rename(file, aside);
		} catch {
			return true;
		}
		await fs.unlink(aside).catch(() => {});
		return true;
	} finally {
		await releaseLock(guard, mine);
	}
}

/**
 * Release a lock file whose owner is gone, after checking that the process is gone: "released", "alive" (a live owner holds
 * it) or "gone" (no file). A `.take` guard file is a taker's record and goes the same way. Never throws.
 */
export async function releaseIfDead(file, { identifyFn = identify, kill } = {}) {
	const seen = await readOwner(file);
	if (seen === null) return "gone";
	if (seen.owner !== null && (await ownerAlive(seen.owner, { identifyFn, kill }))) return "alive";
	if (file.endsWith(".take")) {
		if ((await readOwner(file))?.raw === seen.raw) await fs.unlink(file).catch(() => {});
		return "released";
	}
	const me = await identifyFn(process.pid);
	await takeOver(file, seen.raw, fs, { me, identifyFn, kill });
	return (await readOwner(file)) === null ? "released" : "alive";
}

/** Remove the lock only while it still holds this holder's record. */
export async function releaseLock(file, record) {
	try {
		if ((await fs.readFile(file, "utf8")) === record) await fs.unlink(file);
	} catch {}
}

/** Run fn while holding the lock; throws LockBusy when it stays with a live owner past waitMs. */
export async function withLock(file, fn, opts) {
	const release = await acquireLock(file, opts);
	if (!release) {
		const err = new Error(`lock ${path.basename(file)} is held by a live process`);
		err.name = "LockBusy";
		throw err;
	}
	try {
		return await fn();
	} finally {
		await release();
	}
}
