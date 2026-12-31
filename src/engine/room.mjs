/**
 * src/engine/room.mjs: the room rule for the login pool, pure. Input is the account list the
 * account-switch tool prints as JSON (`list --json`).
 *
 * An account has room when it is not disabled, its login has not expired, it has a usage reading (a stale one older than 15
 * minutes is unread, never room), and 100 - max(5-hour, 7-day) is above POOL_MIN_HEADROOM_PCT. A null 5-hour window means no use in
 * five hours (0% used), not an unread account.
 */
const POOL_MIN_HEADROOM_PCT = 5;
const USAGE_MAX_AGE_MS = 15 * 60 * 1000;

const isOld = (a) => a.usageAgeSeconds * 1000 > USAGE_MAX_AGE_MS;
// The account-switch tool's own word "ok" counts. Its word "stale" counts only while the reading is under 15 minutes old: an
// older stale reading is "unread", never "has room".
const isFresh = (a) => a.usageStatus === "ok" || (a.usageStatus === "stale" && !isOld(a));

/** Room on one account, ignoring whether it is the active login: `{ eligible, reason }`. */
export function roomOf(a) {
	const seven = a?.usage?.sevenDay?.pct;
	const five = a?.usage?.fiveHour?.pct ?? (typeof seven === "number" ? 0 : undefined);
	if (a?.disabled) return { eligible: false, reason: "disabled" };
	if (a?.expired === true) return { eligible: false, reason: "login expired" };
	if (!isFresh(a ?? {})) return { eligible: false, reason: a?.usageStatus === "stale" ? "usage stale, read over 15 minutes ago" : `usage ${a?.usageStatus ?? "unknown"}` };
	if (typeof five !== "number" || typeof seven !== "number") return { eligible: false, reason: "no usage reading" };
	if (!(100 - Math.max(five, seven) > POOL_MIN_HEADROOM_PCT)) return { eligible: false, reason: "no headroom" };
	return { eligible: true, reason: null };
}

const accounts = (list) => (Array.isArray(list?.accounts) ? list.accounts : []);

/** The active login's account, or null. */
export function activeAccount(list) {
	return accounts(list).find((a) => a?.number === list?.activeAccountNumber || (list?.activeAccountNumber === undefined && a?.active === true)) ?? null;
}

/**
 * Where a pool job runs: the active login when it has room; otherwise, in the account-switch tool's consume-first order,
 * the account with room whose weekly window refills soonest (an unread reset time last, then the most headroom, then the
 * lower number); null when none has room. `{ account, switch }`, switch true when it is not the active login.
 */
export function pickPoolAccount(list) {
	const active = activeAccount(list);
	if (active && roomOf(active).eligible) return { account: active.number, switch: false };
	const headroom = (a) => 100 - Math.max(a.usage?.fiveHour?.pct ?? 0, a.usage?.sevenDay?.pct ?? 100);
	const refill = (a) => {
		const t = Date.parse(a.usage?.sevenDay?.resetsAt);
		return Number.isFinite(t) ? t : Infinity;
	};
	const other = accounts(list)
		.filter((a) => a !== active && roomOf(a).eligible)
		.sort((a, b) => (refill(a) === refill(b) ? 0 : refill(a) < refill(b) ? -1 : 1) || headroom(b) - headroom(a) || a.number - b.number)[0];
	return other ? { account: other.number, switch: true } : null;
}

/** One account's row for `status`: room, headroom and the reset of its fuller window. The email is masked. */
export function accountRoom(a) {
	const seven = a?.usage?.sevenDay;
	const five = a?.usage?.fiveHour ?? (typeof seven?.pct === "number" ? { pct: 0, resetsAt: null } : null);
	const read = typeof five?.pct === "number" && typeof seven?.pct === "number";
	const fuller = read && five.pct > seven.pct ? five : seven;
	return {
		number: a.number,
		email: maskEmail(a.email),
		...(a.active === true ? { active: true } : {}),
		room: roomOf(a).eligible,
		headroom: read ? 100 - Math.max(five.pct, seven.pct) : null,
		resets_at: fuller?.resetsAt ?? null,
		usage_status: a.usageStatus ?? null,
	};
}

/** The headroom of every account with room, added up, in percent of one account. */
function poolHeadroom(list) {
	return accounts(list)
		.filter((a) => roomOf(a).eligible)
		.reduce((sum, a) => sum + accountRoom(a).headroom, 0);
}

/**
 * Whether a batch of `jobs` fits the pool: `{ batch, line, over }`. `list` is null where this machine reads no pool, and
 * `perJobPct` is null while no pool job was measured; both report and never refuse. `over` is true only for a plan whose
 * every step is the pool, since another lane can take what the pool cannot.
 */
export function batchRoom({ jobs, list, perJobPct, steps }) {
	const headroomPct = list ? Math.round(poolHeadroom(list)) : null;
	const estimate = perJobPct === null ? null : jobs * perJobPct;
	const batch = { jobs, perJobPct, estimatedPct: estimate === null ? null : Math.round(estimate), headroomPct };
	if (headroomPct === null) return { batch, over: false, line: `batch of ${jobs}: the pool's room is not read from this machine` };
	if (estimate === null) return { batch, over: false, line: `batch of ${jobs}: the pool has ${headroomPct}% headroom; no measure of a job's use yet` };
	const over = estimate > poolHeadroom(list) && steps.length > 0 && steps.every((s) => s.lane === "pool");
	if (over) return { batch, over, line: `a batch of ${jobs} jobs needs an estimated ${batch.estimatedPct}% of an account, and the pool has ${headroomPct}% headroom` };
	return { batch, over, line: `batch of ${jobs}: an estimated ${batch.estimatedPct}%, the pool has ${headroomPct}% headroom` };
}

/** An address shown as its first letter and its domain's last part: "a…@….com". Null stays null. */
export function maskEmail(email) {
	if (typeof email !== "string" || !email.includes("@")) return email ? "…" : null;
	const [user, domain] = email.split("@");
	const tld = domain.includes(".") ? domain.slice(domain.lastIndexOf(".")) : "";
	return `${user.slice(0, 1)}…@…${tld}`;
}
