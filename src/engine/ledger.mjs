/**
 * src/engine/ledger.mjs: the daily agent cap per Mac, one ledger file per UTC day under an exclusive lock.
 *
 * A job reserves its kind's per-job cap before it starts; the reservation records the process ID, start time and boot
 * time. A job that ends with a reported cost is charged that cost, which frees the unspent rest. A job that ends with
 * no reported cost (a timeout, an abort, a kill) is charged its full reservation, and a dead process's reservation
 * stays spent. No estimate is ever made: only reported costs and full reservations count.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { withLock } from "./lock.mjs";

const day = (nowMs) => new Date(nowMs).toISOString().slice(0, 10);
export const ledgerFile = (config, nowMs) => path.join(config.stateDir, `agent-ledger-${day(nowMs)}.json`);

async function read(file) {
	try {
		const parsed = JSON.parse(await fs.readFile(file, "utf8"));
		return Array.isArray(parsed?.entries) ? parsed : { entries: [] };
	} catch {
		return { entries: [] };
	}
}

async function write(file, ledger) {
	const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
	await fs.writeFile(tmp, JSON.stringify(ledger), { mode: 0o600 });
	await fs.rename(tmp, file);
}

/** The total charged or held in a ledger. */
export const spentToday = (ledger) => ledger.entries.reduce((sum, e) => sum + (typeof e.charged === "number" ? e.charged : e.reserved), 0);

/**
 * Reserve `usd` against today's cap. Returns `{ id, file }`, or `{ refused: reason }` when it would pass the cap.
 * `owner` is { pid, start, boot }.
 */
export async function reserve(config, { usd, owner, now = Date.now, lockOpts }) {
	if (!config.dailyAgentUsd) return { refused: "no daily agent cap is set in config" };
	await fs.mkdir(config.stateDir, { recursive: true, mode: 0o700 });
	const file = ledgerFile(config, now());
	return withLock(
		`${file}.lock`,
		async () => {
			const ledger = await read(file);
			const total = spentToday(ledger);
			if (total + usd > config.dailyAgentUsd + 1e-9) return { refused: `the daily agent cap of $${config.dailyAgentUsd} is reached ($${total.toFixed(2)} held or spent)` };
			const id = `${owner.pid}-${now()}-${ledger.entries.length}`;
			ledger.entries.push({ id, reserved: usd, charged: null, owner, at: now() });
			await write(file, ledger);
			return { id, file };
		},
		{ waitMs: 30_000, ...lockOpts },
	);
}

/** Charge a reservation: the reported cost (at most the reservation), or the full reservation when none was reported. */
export async function settle({ id, file, reportedUsd, lockOpts }) {
	return withLock(
		`${file}.lock`,
		async () => {
			const ledger = await read(file);
			const e = ledger.entries.find((x) => x.id === id);
			if (!e) return null;
			e.charged = typeof reportedUsd === "number" && reportedUsd >= 0 ? Math.min(reportedUsd, e.reserved) : e.reserved;
			await write(file, ledger);
			return e.charged;
		},
		{ waitMs: 30_000, ...lockOpts },
	);
}

/** Read today's ledger (for status). */
export const readLedger = (config, nowMs) => read(ledgerFile(config, nowMs));
