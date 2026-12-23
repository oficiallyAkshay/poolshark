import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { acquireLock, identify, ownerAlive, releaseLock, withLock } from "../../src/engine/lock.mjs";
import { lockOpts, tmpDir } from "./fixtures/helpers.mjs";

const lockFile = () => path.join(tmpDir("lock"), "sub", "x.lock");

test("a free lock is taken and released, and its record names the owner", async () => {
	const file = lockFile();
	const release = await acquireLock(file, lockOpts);
	const rec = JSON.parse(fs.readFileSync(file, "utf8"));
	assert.equal(rec.pid, process.pid);
	assert.equal(rec.start, "s1");
	assert.equal(rec.boot, "b1");
	await release();
	assert.equal(fs.existsSync(file), false);
});

test("a lock held by a live owner is not taken; the wait gives up", async () => {
	const file = lockFile();
	const release = await acquireLock(file, lockOpts);
	assert.equal(await acquireLock(file, { ...lockOpts, waitMs: 20 }), null);
	await assert.rejects(withLock(file, async () => 1, { ...lockOpts, waitMs: 10 }), { name: "LockBusy" });
	await release();
});

test("a SIGKILL while holding the lock does not block the next call", async () => {
	const file = lockFile();
	fs.mkdirSync(path.dirname(file), { recursive: true });
	// A record left by a process that no longer exists.
	fs.writeFileSync(file, JSON.stringify({ pid: 2 ** 22 + 7, start: "s0", boot: "b1", at: 0 }));
	const kill = () => {
		throw Object.assign(new Error("no such process"), { code: "ESRCH" });
	};
	assert.equal(await withLock(file, async () => "ran", { ...lockOpts, kill }), "ran");
	assert.equal(fs.existsSync(file), false);
});

test("a reused process ID with another start or boot time counts as dead", async () => {
	const alive = () => {};
	const identifyFn = async (pid) => ({ pid, start: "new", boot: "b1" });
	assert.equal(await ownerAlive({ pid: 5, start: "old", boot: "b1" }, { identifyFn, kill: alive }), false);
	assert.equal(await ownerAlive({ pid: 5, start: "new", boot: "b0" }, { identifyFn, kill: alive }), false);
	assert.equal(await ownerAlive({ pid: 5, start: "new", boot: "b1" }, { identifyFn, kill: alive }), true);
	const eperm = () => {
		throw Object.assign(new Error("not ours"), { code: "EPERM" });
	};
	assert.equal(await ownerAlive({ pid: 5, start: null, boot: null }, { identifyFn, kill: eperm }), true);
	assert.equal(await ownerAlive(null), false);
	assert.equal(await ownerAlive({ pid: -1 }), false);
});

test("an unreadable lock record is taken over", async () => {
	const file = lockFile();
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, "not json");
	assert.equal(await withLock(file, async () => 2, lockOpts), 2);
});

test("a live record that replaced the dead one during a takeover is put back", async () => {
	const file = lockFile();
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const dead = { pid: 2 ** 22 + 9, start: "s0", boot: "b1", at: 0 };
	const live = { pid: process.pid, start: "s1", boot: "b1", at: 1 };
	fs.writeFileSync(file, JSON.stringify(dead));
	let swapped = false;
	const kill = (pid) => {
		if (pid === dead.pid) {
			if (!swapped) {
				// Another process takes the dead lock over between our read and our rename.
				swapped = true;
				fs.writeFileSync(file, JSON.stringify(live));
			}
			throw Object.assign(new Error("gone"), { code: "ESRCH" });
		}
	};
	const got = await acquireLock(file, { ...lockOpts, kill, waitMs: 30 });
	assert.equal(got, null, "the live owner keeps the lock");
	assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), live);
});

test("release leaves a lock that another holder now owns", async () => {
	const file = lockFile();
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, "other");
	await releaseLock(file, "mine");
	assert.equal(fs.readFileSync(file, "utf8"), "other");
	await releaseLock(path.join(path.dirname(file), "absent"), "mine");
});

test("an error other than an existing lock is thrown", async () => {
	const dir = tmpDir("lock");
	const file = path.join(dir, "x.lock");
	fs.mkdirSync(file);
	fs.writeFileSync(path.join(file, "inner"), "");
	// link onto a directory name fails with EEXIST on some systems and EPERM on others; a file in the way of the folder fails.
	const blocked = path.join(dir, "file-not-dir");
	fs.writeFileSync(blocked, "");
	await assert.rejects(acquireLock(path.join(blocked, "x.lock"), lockOpts));
});

test("identify reads /proc on Linux and falls back to ps and sysctl elsewhere", async () => {
	const linux = await identify(process.pid, {
		readFile: async (p) => (p.endsWith("boot_id") ? "boot-1\n" : "1 (node) S 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 99 20"),
	});
	assert.deepEqual(linux, { pid: process.pid, start: "99", boot: "boot-1" });
	const mac = await identify(7, {
		readFile: async () => {
			throw new Error("no /proc");
		},
		run: async (cmd) => (cmd === "ps" ? "Mon Nov 16 10:00:00 2026" : ""),
	});
	assert.deepEqual(mac, { pid: 7, start: "Mon Nov 16 10:00:00 2026", boot: null });
	const real = await identify(process.pid);
	assert.equal(real.pid, process.pid);
	const none = await identify(2 ** 22 + 11, {
		readFile: async () => {
			throw new Error("no /proc");
		},
	});
	assert.equal(none.pid, 2 ** 22 + 11);
});

test("the default identity and sleep work against the real process", async () => {
	const file = lockFile();
	const release = await acquireLock(file);
	assert.equal(await acquireLock(file, { waitMs: 30, pollMs: 5 }), null);
	await release();
});

test("a link failure other than an existing name is thrown, and its temporary file removed", async () => {
	const file = lockFile();
	const ops = {
		link: async () => {
			throw Object.assign(new Error("disk"), { code: "EIO" });
		},
	};
	await assert.rejects(acquireLock(file, { ...lockOpts, ops }), { code: "EIO" });
	assert.deepEqual(fs.readdirSync(path.dirname(file)), []);
});

test("a dead lock that vanished before the takeover leaves the name free", async () => {
	const file = lockFile();
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, JSON.stringify({ pid: 2 ** 22 + 13, start: "s", boot: "b1", at: 0 }));
	const kill = () => {
		throw Object.assign(new Error("gone"), { code: "ESRCH" });
	};
	let renames = 0;
	const ops = {
		link: (a, b) => fs.promises.link(a, b),
		rename: async () => {
			renames++;
			fs.unlinkSync(file);
			throw Object.assign(new Error("gone"), { code: "ENOENT" });
		},
	};
	const release = await acquireLock(file, { ...lockOpts, kill, ops });
	assert.ok(release);
	assert.equal(renames, 1);
	await release();
});

test("a takeover raced by two more acquirers never leaves two holders", async () => {
	const file = lockFile();
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const dead = { pid: 2 ** 22 + 21, start: "s0", boot: "b1", at: 0 };
	fs.writeFileSync(file, JSON.stringify(dead));
	const kill = (pid) => {
		if (pid === dead.pid) throw Object.assign(new Error("gone"), { code: "ESRCH" });
	};
	let inner = false;
	let b = false;
	let c = false;
	const ops = {
		link: (x, y) => fs.promises.link(x, y),
		rename: async (from, to) => {
			if (!inner) {
				inner = true;
				b = Boolean(await acquireLock(file, { ...lockOpts, kill, waitMs: 20 }));
				c = Boolean(await acquireLock(file, { ...lockOpts, kill, waitMs: 20 }));
			}
			return fs.promises.rename(from, to);
		},
	};
	const a = await acquireLock(file, { ...lockOpts, kill, ops });
	assert.ok(a);
	console.log("B holds:", b, "C holds:", c);
	assert.equal(b, false);
	assert.equal(c, false, "C holds: false");
	await a();
	assert.equal(fs.existsSync(`${file}.take`), false);
});
