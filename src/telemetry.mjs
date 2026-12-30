/**
 * src/telemetry.mjs: opt-in anonymous numbers, off until a person says yes.
 *
 * Two events. `daily_report`: sent by any command an install runs (so no tick job is needed), tried at most once an hour, when a
 * value changed or the last one is 20 hours old. Its numbers are levels, not sums, so a repeat counts nothing twice. `fault`: a cause class and a code place,
 * at most once an hour for each class, sent when a tick meets a warning. Nothing is sent when the choice is
 * missing or off, when DO_NOT_TRACK is set, or in CI. EVENTS lists every field and the check its value must pass;
 * `clean` drops anything else, so no job text, account or key name can leave. docs/telemetry.md lists the same
 * fields and a test compares the two. Installs and unique users are counted by PostHog from the random install id.
 *
 * Network: one host, PostHog Cloud US. No SDK, no automatic capture.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { acquireLock } from "./engine/lock.mjs";
import { writeState } from "./engine/state-file.mjs";

const ENDPOINT = "https://us.i.posthog.com/i/v0/e/";
// PostHog's public, write-only project key, the one the other products use: anyone may read it, and it can only add events.
export const KEY = "phc_BGLN5bXDwYbwdzkzci7L2tNbyWXtUfwokDRhP6TG5w2Q";
const TIMEOUT_MS = 3000;
export const COMMON = Object.freeze({ product: "poolshark", schema_version: 1, $process_person_profile: false, $geoip_disable: true });

const SYSTEMS = ["darwin", "linux", "win32"];
const isCount = (v) => Number.isInteger(v) && v >= 0;
const CLASSES = ["logins", "update", "gh", "credit", "other"];
const isPlace = (v) => typeof v === "string" && /^[a-z][a-z0-9-]{0,23}:[a-z][a-z0-9-]{0,31}$/.test(v);
const isVersion = (v) => typeof v === "string" && /^\d{1,4}(\.\d{1,4}){0,2}(-[a-z]{1,10}\.\d{1,4})?$/.test(v);

/** Every event, each field, and the check its value must pass. */
export const EVENTS = {
	daily_report: {
		version: isVersion,
		os: (v) => SYSTEMS.includes(v),
		credit_used_usd: (v) => typeof v === "number" && Number.isFinite(v) && v >= 0,
		pools: isCount,
		keys: isCount,
		diag_schema: (v) => v === 1,
	},
	fault: {
		class: (v) => CLASSES.includes(v),
		place: isPlace,
	},
};

/** Only the listed fields with listed values; null for an unknown event. */
export function clean(name, props) {
	if (!Object.hasOwn(EVENTS, name)) return null;
	return Object.fromEntries(Object.entries(EVENTS[name]).flatMap(([field, ok]) => (ok(props?.[field]) ? [[field, props[field]]] : [])));
}

const choicePath = (dir) => path.join(dir, "telemetry.json");
const idPath = (dir) => path.join(dir, "telemetry-id");
const dailyPath = (dir) => path.join(dir, "telemetry-daily");
const sentPath = (dir) => path.join(dir, "telemetry-sent.json");
const triedPath = (dir) => path.join(dir, "telemetry-tried");
const lockPath = (dir) => path.join(dir, "telemetry.lock");
const poolsPath = (dir) => path.join(dir, "pool-count");
const faultPath = (dir, cls) => path.join(dir, `telemetry-fault-${cls}`);

const readChoice = (dir) => {
	try {
		const v = JSON.parse(fs.readFileSync(choicePath(dir), "utf8"))?.metrics;
		return typeof v === "boolean" ? v : null;
	} catch {
		return null;
	}
};

/** True only when the person said yes. A missing or unreadable file, or any other value, is off. */
export const isOn = (dir) => readChoice(dir) === true;

/** Save the choice. Off also deletes the install id, the send marker and the numbers last sent. */
export function setTelemetry(dir, on) {
	writeState(choicePath(dir), `${JSON.stringify({ metrics: on === true })}\n`);
	if (!on) for (const f of [idPath(dir), dailyPath(dir), sentPath(dir), triedPath(dir), ...CLASSES.map((c) => faultPath(dir, c))]) fs.rmSync(f, { force: true });
}

const set = (v) => typeof v === "string" && v !== "" && !/^(0|false)$/i.test(v);
/** True when the environment says never send: DO_NOT_TRACK, or CI. */
const blocked = (env) => set(env.DO_NOT_TRACK) || set(env.CI);

const QUESTION = "Share anonymous usage numbers with the maintainer (credit used, pools and keys, sent when they change, at most once an hour; never a job, account or key name; see docs/telemetry.md)? [y/N] ";

/** Ask once, in a terminal: the default is no. Returns the answer, or null when nothing was asked. */
export async function askOnce({ dir, tty, ask }) {
	if (!tty || readChoice(dir) !== null) return null;
	const on = /^y(es)?$/i.test(String(await ask(QUESTION)).trim());
	setTelemetry(dir, on);
	return on;
}

/** Keep how many logins the pool holds, each time they are read, for a command that does not read them. Never throws. */
export function savePools(dir, count) {
	if (!isCount(count)) return;
	try {
		writeState(poolsPath(dir), `${count}\n`);
	} catch {}
}

/** The login count last read on this machine, or undefined when none was. */
export function savedPools(dir) {
	try {
		const text = fs.readFileSync(poolsPath(dir), "utf8").trim();
		if (/^\d+$/.test(text)) return Number(text);
	} catch {}
	return undefined;
}

/**
 * The report's figures, from the last credit reading (`credit-left.json` orgs) and the pool count. A figure that is not
 * known is left out, never 0: no credit used unless every organization has a spend reading (a part is not the total), no
 * keys when there is no reading.
 */
export function dailyProps({ orgs, pools, version, os }) {
	const list = Array.isArray(orgs) && orgs.length ? orgs : null;
	const spent = (list ?? []).flatMap((o) => (typeof o?.spend_usd === "number" ? [o.spend_usd] : []));
	return {
		version,
		os,
		// This build can send a `fault` event.
		diag_schema: 1,
		...(list && spent.length === list.length ? { credit_used_usd: Math.round(spent.reduce((t, v) => t + v, 0) * 100) / 100 } : {}),
		...(isCount(pools) ? { pools } : {}),
		...(list ? { keys: list.reduce((t, o) => t + (Array.isArray(o?.keys) ? o.keys.length : 0), 0) } : {}),
	};
}

function installId(dir) {
	try {
		const id = fs.readFileSync(idPath(dir), "utf8").trim();
		if (/^[0-9a-f-]{36}$/.test(id)) return id;
	} catch {}
	const id = randomUUID();
	writeState(idPath(dir), `${id}\n`);
	return id;
}

const DAILY_GAP_MS = 20 * 3600_000;
const CHANGE_GAP_MS = 3600_000;

const readNumber = (file) => {
	try {
		return Number(fs.readFileSync(file, "utf8").trim());
	} catch {
		return NaN;
	}
};

const readSent = (dir) => {
	try {
		return JSON.parse(fs.readFileSync(sentPath(dir), "utf8")) ?? {};
	} catch {
		return {};
	}
};

/** True when no send was tried in the last hour, and a value differs from what was last sent or the last send is 20 hours old. */
function isDue(dir, properties, at) {
	const tried = at - readNumber(triedPath(dir));
	if (tried >= 0 && tried < CHANGE_GAP_MS) return false;
	const age = at - readNumber(dailyPath(dir));
	if (!(age >= 0 && age < DAILY_GAP_MS)) return true;
	const sent = readSent(dir);
	return age >= CHANGE_GAP_MS && Object.entries(properties).some(([field, v]) => sent[field] !== v);
}

/**
 * Send the report, only when on and not blocked: when the last one is 20 hours old, or an hour old and a value differs from
 * what was last sent (a value now left out is no difference). A lock and the time of the try, written before the send, hold
 * every process of this install to one try an hour, also when the send fails. Never throws; a failed send is dropped.
 */
export async function sendDaily({ dir, env = process.env, fetch: doFetch = globalThis.fetch, now = Date.now, props }) {
	if (!isOn(dir) || blocked(env)) return { sent: false };
	const properties = clean("daily_report", props);
	if (!isDue(dir, properties, now())) return { sent: false };
	let release = null;
	try {
		release = await acquireLock(lockPath(dir), { waitMs: 0 });
		// Another process holds it and is sending, or has sent since the check above.
		if (!release || !isDue(dir, properties, now())) return { sent: false };
		writeState(triedPath(dir), `${now()}\n`);
		const body = { api_key: KEY, batch: [{ event: "daily_report", distinct_id: installId(dir), timestamp: new Date(now()).toISOString(), properties: { ...properties, ...COMMON } }] };
		const r = await doFetch(ENDPOINT, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS) });
		if (!r.ok) return { sent: false };
		writeState(dailyPath(dir), `${now()}\n`);
		writeState(sentPath(dir), `${JSON.stringify({ ...readSent(dir), ...properties })}\n`);
		return { sent: true };
	} catch {
		return { sent: false };
	} finally {
		await release?.();
	}
}

/** The cause class of a tick warning, by its fixed kind. Anything not listed is `other`. */
export const faultClass = (kind) => (/^logins/.test(kind) ? "logins" : /^update/.test(kind) ? "update" : /^gh/.test(kind) ? "gh" : /^credit/.test(kind) ? "credit" : "other");

/** Send a fault: only a class and a code place (`<place>:<kind>`), when on and not blocked, at most once an hour for each class. Never throws. */
export async function sendFault({ dir, env = process.env, fetch: doFetch = globalThis.fetch, now = Date.now, cls, place }) {
	if (!isOn(dir) || blocked(env)) return { sent: false };
	const properties = clean("fault", { class: cls, place });
	if (Object.keys(properties).length !== 2) return { sent: false };
	try {
		const last = Number(fs.readFileSync(faultPath(dir, cls), "utf8").trim());
		if (Number.isFinite(last) && now() - last < 3600_000 && now() >= last) return { sent: false };
	} catch {}
	try {
		const body = { api_key: KEY, batch: [{ event: "fault", distinct_id: installId(dir), timestamp: new Date(now()).toISOString(), properties: { ...properties, ...COMMON } }] };
		const r = await doFetch(ENDPOINT, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS) });
		if (!r.ok) return { sent: false };
		writeState(faultPath(dir, cls), `${now()}\n`);
		return { sent: true };
	} catch {
		return { sent: false };
	}
}
