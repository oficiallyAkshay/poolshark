/**
 * src/telemetry.mjs: opt-in anonymous numbers, off until a person says yes.
 *
 * Two events. `daily_report`: once the last one is 20 hours old, sent by any command an install runs (so a running install reports every day, with no tick job needed). `fault`: a cause class and a code place,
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

/** Save the choice. Off also deletes the install id and the day marker. */
export function setTelemetry(dir, on) {
	writeState(choicePath(dir), `${JSON.stringify({ metrics: on === true })}\n`);
	if (!on) for (const f of [idPath(dir), dailyPath(dir), ...CLASSES.map((c) => faultPath(dir, c))]) fs.rmSync(f, { force: true });
}

const set = (v) => typeof v === "string" && v !== "" && !/^(0|false)$/i.test(v);
/** True when the environment says never send: DO_NOT_TRACK, or CI. */
const blocked = (env) => set(env.DO_NOT_TRACK) || set(env.CI);

const QUESTION = "Share anonymous usage numbers with the maintainer (a daily count of credit used, pools and keys; never a job, account or key name; see docs/telemetry.md)? [y/N] ";

/** Ask once, in a terminal: the default is no. Returns the answer, or null when nothing was asked. */
export async function askOnce({ dir, tty, ask }) {
	if (!tty || readChoice(dir) !== null) return null;
	const on = /^y(es)?$/i.test(String(await ask(QUESTION)).trim());
	setTelemetry(dir, on);
	return on;
}

/** The daily figures, from the last credit reading (`credit-left.json` orgs) and the pool count when it is known. */
export function dailyProps({ orgs = [], pools, version, os }) {
	const list = Array.isArray(orgs) ? orgs : [];
	const used = list.reduce((t, o) => t + (typeof o?.spend_usd === "number" ? o.spend_usd : 0), 0);
	const keys = list.reduce((t, o) => t + (Array.isArray(o?.keys) ? o.keys.length : 0), 0);
	return { version, os, credit_used_usd: Math.round(used * 100) / 100, ...(isCount(pools) ? { pools } : {}), keys };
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

/** Send the daily event, only when on, not blocked and the last one is 20 hours old or more. Never throws; a failed send is dropped. */
export async function sendDaily({ dir, env = process.env, fetch: doFetch = globalThis.fetch, now = Date.now, props }) {
	if (!isOn(dir) || blocked(env)) return { sent: false };
	try {
		const last = Number(fs.readFileSync(dailyPath(dir), "utf8").trim());
		if (Number.isFinite(last) && now() - last < DAILY_GAP_MS && now() >= last) return { sent: false };
	} catch {}
	const properties = clean("daily_report", props);
	try {
		const body = { api_key: KEY, batch: [{ event: "daily_report", distinct_id: installId(dir), timestamp: new Date(now()).toISOString(), properties: { ...properties, ...COMMON } }] };
		const r = await doFetch(ENDPOINT, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS) });
		if (!r.ok) return { sent: false };
		writeState(dailyPath(dir), `${now()}\n`);
		return { sent: true };
	} catch {
		return { sent: false };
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
