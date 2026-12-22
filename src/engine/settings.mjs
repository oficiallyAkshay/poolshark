/**
 * src/engine/settings.mjs: the one config object every part of the module reads, checked once.
 *
 * The command name, its help text and every private value (key names, folders, paths, repository lists, caps) come
 * from the config object the private layer passes in. This file holds no private value; it only checks the shape and
 * fills neutral defaults. A missing or malformed field throws a ConfigError naming the field.
 */
import path from "node:path";

export const EXIT = Object.freeze({
	OK: 0,
	FAILED: 1,
	USAGE: 2,
	NO_LANE: 3,
	PENDING: 4,
	SETTLED: 5,
	REFUSED: 10,
});

/**
 * Why no lane took a job: a code from this fixed list and its plain sentence, printed as `lane=none reason=<code> <sentence>`.
 * `doctor` names the same codes for the check that fails.
 */
export const NO_LANE_REASONS = Object.freeze({
	unreachable: "the job service cannot be reached",
	"no-token": "the job service token is missing or refused",
	"repo-not-listed": "the job service does not hold this repository",
	"accounts-full": "no account, login or key here can take this job",
	draining: "the job service is restarting and takes no new job",
});

// The one origin the module ever sends a key to. Only the self-test passes another, in-process, never through argv or the environment.
export const API_ORIGIN = "https://api.anthropic.com";
export const API_VERSION = "2023-06-01";
export const API_PATHS = Object.freeze(["/v1/messages", "/v1/messages/count_tokens"]);

// The `api` envelope: the current version and the one before it, accepted for one release.
export const ENVELOPE_VERSION = 1;
export const ENVELOPE_VERSIONS = Object.freeze([1]);

export const KEY_NAMES_TTL_MS = 10 * 60 * 1000;
export const KEY_NAMES_FAILED_TTL_MS = 60 * 1000;
export const VAULT_TIMEOUT_MS = 3000;
export const DEFAULT_MAX_TOKENS = 8192;
export const MAX_RUN_MINUTES = 720;
export const REVIEW_TOOLS = Object.freeze(["Read", "Grep", "Glob"]);
// Tools the agent lane never runs, whatever a kind lists: a shell can read the key in its own environment.
export const SHELL_TOOLS = Object.freeze(["Bash", "BashOutput", "KillShell", "KillBash", "WebFetch", "WebSearch"]);

// A column is an ordered list of tiers, each `{ kind, source? }`: credit keys, the subscription pool, a free reset claimed when
// the pool has no room, or a lend-a-key group. The default column puts credit first, then the pool, then a reset. A config may
// add columns or replace a default one whole (docs/contract.md, C-CFG-1).
export const TIERS = Object.freeze(["credit-keys", "pool", "reset", "lend"]);
export const SOURCE_TYPES = Object.freeze(["claude-accounts", "console-credit", "app-group", "codex-logins", "openai-keys"]);
// A job's provider. A job is a Claude job unless it asks for another one (`--provider codex` or `--provider openai`, or
// `--column` with a column of that provider); a column holds one provider, so no job crosses from one to another
// (docs/contract.md, C-PRV-1 and C-OAI-1).
export const PROVIDERS = Object.freeze(["claude", "codex", "openai"]);
export const CODEX_COLUMN = "codex";
export const OPENAI_COLUMN = "openai";
// The one origin an OpenAI key is ever sent to, unless the source names a stand-in on this machine (`api`, for a test).
export const OPENAI_ORIGIN = "https://api.openai.com";
const OPENAI_API_RE = /^(?:https:\/\/api\.openai\.com|http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?)$/;
export const DEFAULT_COLUMN = "claude-text";
const claudeTiers = () => Object.freeze([Object.freeze({ kind: "credit-keys" }), Object.freeze({ kind: "pool", source: "claude-accounts" }), Object.freeze({ kind: "reset", source: "claude-accounts" })]);
const lendTiers = (source) => Object.freeze([Object.freeze({ kind: "lend", source })]);
export const DEFAULT_COLUMNS = Object.freeze({
	[DEFAULT_COLUMN]: claudeTiers(),
	"claude-agent": claudeTiers(),
	"linear-pages": lendTiers("linear-pages"),
	"linear-workers": lendTiers("linear-workers"),
});

// Tools a headless pool job never uses, blocked by name for every pool job unless the config lists its own: the Claude desktop
// app's session manager and pull-request server.
export const DEFAULT_DISALLOWED_TOOLS = Object.freeze(["mcp__ccd_session_mgmt", "mcp__ccd_pr"]);

export class ConfigError extends Error {
	constructor(field, why) {
		super(`config ${field}: ${why}`);
		this.name = "ConfigError";
		this.field = field;
	}
}

const NAME_RE = /^[a-z][a-z0-9-]{0,31}$/;
const MAC_ID_RE = /^[A-Za-z0-9_-]{1,23}$/;
const ENV_NAME_RE = /^[A-Z][A-Z0-9_]*$/;
const MODEL_RE = /^[A-Za-z0-9._-]+$/;
const VERSION_RE = /^\d+\.\d+\.\d+$/;
const CALLER_NAME_RE = /^[A-Za-z0-9._/-]{1,80}$/;
const SERVICE_REPO_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

export const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

function need(raw, field, check, why) {
	if (!check(raw[field])) throw new ConfigError(field, why);
	return raw[field];
}

function optional(raw, field, check, why, fallback) {
	if (raw[field] === undefined) return fallback;
	return need(raw, field, check, why);
}

const absolute = (v) => typeof v === "string" && path.isAbsolute(v);
const envName = (v) => typeof v === "string" && ENV_NAME_RE.test(v);
const envNames = (v) => Array.isArray(v) && v.every(envName);
const positive = (v) => typeof v === "number" && Number.isFinite(v) && v > 0;
const wholePositive = (v) => Number.isInteger(v) && v > 0;
const model = (v) => typeof v === "string" && MODEL_RE.test(v);
const list = (v) => Array.isArray(v) && v.every((x) => typeof x === "string" && x.length > 0);

function checkKinds(raw) {
	const kinds = optional(raw, "kinds", isObject, "must be an object of job kinds", {});
	const out = {};
	for (const [kind, spec] of Object.entries(kinds)) {
		if (!NAME_RE.test(kind)) throw new ConfigError(`kinds.${kind}`, "a kind name is lower-case letters, digits and dashes");
		if (!isObject(spec)) throw new ConfigError(`kinds.${kind}`, "must be an object");
		const tools = spec.tools ?? [];
		if (!list(tools)) throw new ConfigError(`kinds.${kind}.tools`, "must be a list of tool names");
		const shell = tools.find((t) => SHELL_TOOLS.includes(t));
		if (shell) throw new ConfigError(`kinds.${kind}.tools`, `${shell} is never allowed on the agent lane`);
		if (!wholePositive(spec.maxTurns)) throw new ConfigError(`kinds.${kind}.maxTurns`, "must be a whole number above 0");
		if (!positive(spec.maxUsd)) throw new ConfigError(`kinds.${kind}.maxUsd`, "must be a number above 0");
		out[kind] = Object.freeze({ tools: Object.freeze([...tools]), maxTurns: spec.maxTurns, maxUsd: spec.maxUsd, ...(spec.maxTokens !== undefined ? { maxTokens: spec.maxTokens } : {}) });
	}
	// The review kind's tool set is fixed: Read, Grep and Glob, whatever the config says.
	if (out.review) out.review = Object.freeze({ ...out.review, tools: REVIEW_TOOLS });
	return Object.freeze(out);
}

// Two worker and page groups may share an app: the group file drops a worker app from the page group (C-LND-5).
const SHARING_GROUPS = new Set(["linear-pages", "linear-workers"]);

/** The `sources` block: each source has a type with an adapter and its own fields checked. Reads no secret value (C-CFG-5). */
function checkSources(raw) {
	const sources = optional(raw, "sources", isObject, "must be an object of sources", {});
	const groupOf = new Map(); // app name -> the app-group source that holds it
	let codex = null;
	let openai = null;
	for (const [name, s] of Object.entries(sources)) {
		const field = `sources.${name}`;
		if (!isObject(s)) throw new ConfigError(field, "must be an object");
		if (!SOURCE_TYPES.includes(s.type)) throw new ConfigError(`${field}.type`, `no adapter for ${JSON.stringify(s.type)}; the types are ${SOURCE_TYPES.join(", ")}`);
		if (s.accountsCommand !== undefined && !absolute(s.accountsCommand)) throw new ConfigError(`${field}.accountsCommand`, "must be an absolute path");
		if (s.type === "app-group") {
			if (s.file !== undefined && !absolute(s.file)) throw new ConfigError(`${field}.file`, "must be an absolute path");
			const apps = s.apps ?? [];
			if (!Array.isArray(apps) || !apps.every((a) => isObject(a) && typeof a.name === "string" && a.name.length > 0 && envName(a.secret))) throw new ConfigError(`${field}.apps`, "must be a list of { name, secret } with the secret an environment name");
			for (const a of apps) {
				const other = groupOf.get(a.name);
				if (other && !(SHARING_GROUPS.has(other) && SHARING_GROUPS.has(name))) throw new ConfigError(`${field}.apps`, `app ${a.name} is also in ${other}`);
				groupOf.set(a.name, name);
			}
		}
		if (s.type === "codex-logins") {
			if (codex) throw new ConfigError(field, `the Codex logins are already in sources.${codex.source}; one source holds them all`);
			const logins = s.logins ?? [];
			if (!Array.isArray(logins) || !logins.every((l) => isObject(l) && typeof l.name === "string" && NAME_RE.test(l.name) && absolute(l.home))) throw new ConfigError(`${field}.logins`, "must be a list of { name, home } with a lower-case name and the absolute path of the login's Codex home folder");
			const twice = logins.find((l, i) => logins.findIndex((o) => o.name === l.name) !== i);
			if (twice) throw new ConfigError(`${field}.logins`, `the login name ${twice.name} is used twice`);
			codex = Object.freeze({ source: name, logins: Object.freeze(logins.map((l) => Object.freeze({ name: l.name, home: l.home }))) });
		}
		if (s.type === "openai-keys") {
			if (openai) throw new ConfigError(field, `the OpenAI keys are already in sources.${openai.source}; one source holds them all`);
			if (!envNames(s.keys) || s.keys.length === 0 || new Set(s.keys).size !== s.keys.length) throw new ConfigError(`${field}.keys`, "must be a list of at least one key name, each once (the names the secret adapters hold, never a key value)");
			if (s.model !== undefined && !model(s.model)) throw new ConfigError(`${field}.model`, "must be a model id");
			if (s.codexJobs !== undefined && typeof s.codexJobs !== "boolean") throw new ConfigError(`${field}.codexJobs`, "must be true or false");
			if (s.api !== undefined && !(typeof s.api === "string" && OPENAI_API_RE.test(s.api))) throw new ConfigError(`${field}.api`, `must be ${OPENAI_ORIGIN}, or http on 127.0.0.1 or localhost`);
			const price = s.price;
			if (price !== undefined && !(isObject(price) && positive(price.input) && positive(price.output) && (price.cachedInput === undefined || positive(price.cachedInput)))) throw new ConfigError(`${field}.price`, "needs input and output USD per million tokens (cachedInput is optional)");
			openai = Object.freeze({ source: name, keys: Object.freeze([...s.keys]), model: s.model ?? null, codexJobs: s.codexJobs === true, origin: s.api ?? OPENAI_ORIGIN, price: price ? Object.freeze({ ...price }) : null });
		}
		if (s.type === "console-credit") {
			if (!Array.isArray(s.orgs)) throw new ConfigError(`${field}.orgs`, "must be a list of orgs");
			const seen = new Set();
			s.orgs.forEach((o, i) => {
				const of = `${field}.orgs[${i}]`;
				if (!isObject(o) || typeof o.name !== "string" || o.name.length === 0) throw new ConfigError(of, "needs a name");
				if (seen.has(o.name)) throw new ConfigError(of, `the org name ${o.name} is used twice`);
				seen.add(o.name);
				if (!envName(o.adminKey)) throw new ConfigError(`${of}.adminKey`, "must be a key name");
				if (o.keys !== undefined && !envNames(o.keys)) throw new ConfigError(`${of}.keys`, "must be a list of key names");
				if (!(positive(o.planUsd) || o.planUsd === 0)) throw new ConfigError(`${of}.planUsd`, "must be a number of 0 or more");
				if (!Number.isInteger(o.grantDay) || o.grantDay < 1 || o.grantDay > 31) throw new ConfigError(`${of}.grantDay`, "must be a whole number from 1 to 31");
			});
		}
	}
	return { sources, codex, openai };
}

/** The provider a column runs on: Codex when a tier names the Codex logins source, OpenAI when one names the OpenAI keys source, else Claude. */
export function columnProvider(config, column) {
	const tiers = config.columns[column] ?? [];
	const names = (source) => source !== undefined && tiers.some((t) => t.source === source);
	return names(config.codex?.source) ? "codex" : names(config.openai?.source) ? "openai" : "claude";
}

function checkColumns(raw, sources, codex, openai) {
	const columns = optional(raw, "columns", isObject, "must be an object of columns", {});
	const out = { ...DEFAULT_COLUMNS };
	for (const [name, col] of Object.entries(columns)) {
		const field = `columns.${name}`;
		if (!NAME_RE.test(name)) throw new ConfigError(field, "a column name is lower-case letters, digits and dashes");
		const tiers = isObject(col) ? col.tiers : undefined;
		if (!Array.isArray(tiers) || tiers.length === 0) throw new ConfigError(`${field}.tiers`, "must be a list of at least one tier");
		const kinds = tiers.map((t) => (isObject(t) ? t.kind : undefined));
		const bad = tiers.findIndex((t, i) => !isObject(t) || !TIERS.includes(kinds[i]));
		if (bad >= 0) throw new ConfigError(field, `unknown tier ${JSON.stringify(kinds[bad] ?? tiers[bad])}; the tiers are ${TIERS.join(", ")}`);
		for (const t of tiers) if (t.source !== undefined && !(typeof t.source === "string" && Object.hasOwn(sources, t.source))) throw new ConfigError(`${field}.tiers`, `source ${JSON.stringify(t.source)} is not in sources`);
		if (new Set(kinds).size !== kinds.length) throw new ConfigError(field, "a tier appears once");
		if (kinds.includes("lend") && kinds.some((k) => k !== "lend")) throw new ConfigError(field, "a lend tier stands alone in its column");
		const pool = kinds.indexOf("pool");
		if (kinds.includes("reset") && !(pool >= 0 && pool < kinds.indexOf("reset"))) throw new ConfigError(field, "a reset tier comes after the pool tier");
		// A Codex column is one pool tier on the Codex logins: no credit key, reset or other source can sit beside it.
		if (codex && tiers.some((t) => t.source === codex.source) && !(tiers.length === 1 && kinds[0] === "pool")) throw new ConfigError(field, "a Codex column holds one pool tier and nothing else: a column never mixes providers");
		// An OpenAI column is one credit-keys tier on the OpenAI keys: no Claude key, account or login can sit beside it.
		if (openai && tiers.some((t) => t.source === openai.source) && !(tiers.length === 1 && kinds[0] === "credit-keys")) throw new ConfigError(field, "an OpenAI column holds one credit-keys tier and nothing else: a column never mixes providers");
		out[name] = Object.freeze(tiers.map((t) => Object.freeze({ kind: t.kind, ...(t.source !== undefined ? { source: t.source } : {}) })));
	}
	// The Codex logins get their own column unless the config names one `codex` itself.
	if (codex && !Object.hasOwn(columns, CODEX_COLUMN)) out[CODEX_COLUMN] = Object.freeze([Object.freeze({ kind: "pool", source: codex.source })]);
	if (openai && !Object.hasOwn(columns, OPENAI_COLUMN)) out[OPENAI_COLUMN] = Object.freeze([Object.freeze({ kind: "credit-keys", source: openai.source })]);
	return Object.freeze(out);
}

/** `kindColumns`: a job kind to the column it runs in. Every column must exist, and none is a Codex column: only the job itself asks for Codex. */
function checkKindColumns(raw, columns, codex, openai) {
	const map = optional(raw, "kindColumns", isObject, "must be an object of kind to column", {});
	for (const [kind, column] of Object.entries(map)) {
		if (!NAME_RE.test(kind)) throw new ConfigError(`kindColumns.${kind}`, "a kind name is lower-case letters, digits and dashes");
		if (typeof column !== "string" || !Object.hasOwn(columns, column)) throw new ConfigError(`kindColumns.${kind}`, `column ${JSON.stringify(column)} does not exist`);
		const provider = columnProvider({ codex, openai, columns }, column);
		if (provider === "codex") throw new ConfigError(`kindColumns.${kind}`, `column ${column} is a Codex column: a job goes to Codex only when the job asks (--provider codex or --column)`);
		if (provider === "openai") throw new ConfigError(`kindColumns.${kind}`, `column ${column} is an OpenAI column: a job goes to a paid OpenAI key only when the job asks (--provider openai or --column)`);
	}
	return Object.freeze({ ...map });
}

/**
 * The job service this machine serves (`serve`), or null: `{ port, host, tokenField, maxConcurrent, maxLoad, minFreeMemMb, repos }`.
 * `repos` maps a repository name to the absolute path of a clone on this machine; a repository job names one of them.
 * `maxLoad` (the 1-minute load average for each processor) and `minFreeMemMb` (free memory) are the machine's limits: a new
 * job is refused while the machine is over one of them. Null means no limit.
 */
function checkService(raw) {
	const svc = optional(raw, "service", (v) => v === null || isObject(v), "must be an object", null);
	if (!svc) return null;
	if (!(Number.isInteger(svc.port) && svc.port >= 0 && svc.port < 65536)) throw new ConfigError("service.port", "must be a port number");
	if (!envName(svc.tokenField)) throw new ConfigError("service.tokenField", "must be a key name");
	if (svc.host !== undefined && !(typeof svc.host === "string" && svc.host.length > 0)) throw new ConfigError("service.host", "must be a host name or address");
	if (svc.maxConcurrent !== undefined && !wholePositive(svc.maxConcurrent)) throw new ConfigError("service.maxConcurrent", "must be a whole number above 0");
	for (const limit of ["maxLoad", "minFreeMemMb"]) if (svc[limit] !== undefined && !(Number.isFinite(svc[limit]) && svc[limit] > 0)) throw new ConfigError(`service.${limit}`, "must be a number above 0");
	const repos = svc.repos ?? {};
	if (!isObject(repos)) throw new ConfigError("service.repos", "must map repository names to clone paths");
	for (const [name, dir] of Object.entries(repos)) {
		if (!SERVICE_REPO_RE.test(name)) throw new ConfigError(`service.repos.${name}`, "is not a repository name");
		if (!absolute(dir)) throw new ConfigError(`service.repos.${name}`, "must be an absolute path");
	}
	return Object.freeze({ port: svc.port, host: svc.host ?? "127.0.0.1", tokenField: svc.tokenField, maxConcurrent: svc.maxConcurrent ?? 2, maxLoad: svc.maxLoad ?? null, minFreeMemMb: svc.minFreeMemMb ?? null, repos: Object.freeze({ ...repos }) });
}

const serviceUrl = (v) => typeof v === "string" && /^https?:\/\//.test(v);

/**
 * The job services this machine sends jobs to, or null: `{ url, urls, tokenField }`. The config names one (`url`) or several
 * (`urls`, tried in order: the first with room takes the job); `url` is the first of them. One token serves them all.
 */
function checkRemote(raw) {
	const remote = optional(raw, "remote", (v) => v === null || (isObject(v) && envName(v.tokenField)), "needs url and tokenField", null);
	if (!remote) return null;
	if (remote.urls !== undefined && !(Array.isArray(remote.urls) && remote.urls.length > 0 && remote.urls.every(serviceUrl))) throw new ConfigError("remote.urls", "must be a list of http or https addresses");
	if (remote.urls === undefined && !serviceUrl(remote.url)) throw new ConfigError("remote", "needs url and tokenField");
	if (remote.urls !== undefined && remote.url !== undefined) throw new ConfigError("remote", "takes url or urls, not both");
	const urls = [...new Set((remote.urls ?? [remote.url]).map((u) => u.replace(/\/+$/, "")))];
	return Object.freeze({ url: urls[0], urls: Object.freeze(urls), tokenField: remote.tokenField });
}

/** True when this caller never sends a job to the job service: its name, or its name before a `:`, is on `localOnlyCallers`. */
export function localOnly(config, caller) {
	if (!caller) return false;
	return config.localOnlyCallers.some((c) => caller === c || caller.startsWith(`${c}:`));
}

function checkReviewLoop(raw) {
	const loop = optional(raw, "reviewLoop", isObject, "must be an object", null);
	if (!loop) return Object.freeze({ enabled: false });
	if (typeof loop.enabled !== "boolean") throw new ConfigError("reviewLoop.enabled", "must be true or false");
	if (!loop.enabled) return Object.freeze({ enabled: false });
	if (!model(loop.model)) throw new ConfigError("reviewLoop.model", "must be a model id");
	if (!isObject(loop.price) || !positive(loop.price.input) || !positive(loop.price.output)) throw new ConfigError("reviewLoop.price", "needs input and output USD per million tokens");
	if (!wholePositive(loop.tokenCap)) throw new ConfigError("reviewLoop.tokenCap", "must be a whole number above 0");
	return Object.freeze({ enabled: true, model: loop.model, price: Object.freeze({ input: loop.price.input, output: loop.price.output }), tokenCap: loop.tokenCap });
}

/**
 * Check a raw config object and return a frozen copy with defaults filled. Throws ConfigError on the first bad field.
 * Every path is absolute; every key name is an environment name; the module never guesses a private value.
 */
export function loadConfig(raw) {
	if (!isObject(raw)) throw new ConfigError("(root)", "must be an object");
	const name = need(raw, "name", (v) => typeof v === "string" && NAME_RE.test(v), "must be a lower-case command name");
	let keyPattern;
	try {
		keyPattern = new RegExp(need(raw, "keyPattern", (v) => typeof v === "string" && v.startsWith("^") && v.endsWith("$"), "must be an anchored regular expression source"));
	} catch (e) {
		if (e instanceof ConfigError) throw e;
		throw new ConfigError("keyPattern", "is not a valid regular expression");
	}
	const kinds = checkKinds(raw);
	const { sources, codex, openai } = checkSources(raw);
	const columns = checkColumns(raw, sources, codex, openai);
	const agentReady = optional(raw, "agentReadyKinds", list, "must be a list of kinds", []);
	for (const k of agentReady) if (!kinds[k]) throw new ConfigError("agentReadyKinds", `${k} has no entry in kinds`);
	const laneKeys = optional(raw, "laneKeys", isObject, "must be an object", {});
	for (const lane of Object.keys(laneKeys)) {
		if (!["agent", "batch"].includes(lane)) throw new ConfigError(`laneKeys.${lane}`, "only agent and batch take a key list");
		if (!envNames(laneKeys[lane])) throw new ConfigError(`laneKeys.${lane}`, "must be a list of key names");
	}
	const role = optional(raw, "role", (v) => v === "production" || v === "dev", "must be production or dev", "production");
	const remote = checkRemote(raw);
	return Object.freeze({
		name,
		help: optional(raw, "help", (v) => typeof v === "string" && v.length > 0, "must be text", null),
		stateDir: need(raw, "stateDir", absolute, "must be an absolute path"),
		eventsDir: need(raw, "eventsDir", absolute, "must be an absolute path"),
		macId: need(raw, "macId", (v) => typeof v === "string" && MAC_ID_RE.test(v), "must be 1 to 23 of [A-Za-z0-9_-]"),
		keyPattern,
		browserKey: optional(raw, "browserKey", (v) => v === null || envName(v), "must be a key name", null),
		disableEnv: optional(raw, "disableEnv", envName, "must be an environment name", null),
		laneKeys: Object.freeze({ agent: Object.freeze([...(laneKeys.agent ?? [])]), batch: Object.freeze([...(laneKeys.batch ?? [])]) }),
		// Key name to the epoch time its credit expires; it only orders the keys (keys.mjs spreadKeys).
		keyExpiry: Object.freeze({ ...optional(raw, "keyExpiry", (v) => isObject(v) && Object.values(v).every(Number.isFinite), "must map key names to epoch milliseconds", {}) }),
		handedKeyNames: optional(raw, "handedKeyNames", envNames, "must be a list of key names", []),
		envAllow: Object.freeze([...optional(raw, "envAllow", envNames, "must be a list of environment names", [])]),
		role,
		remote: role === "dev" ? remote : null,
		claudePath: optional(raw, "claudePath", absolute, "must be an absolute path", null),
		cswapPath: optional(raw, "cswapPath", absolute, "must be an absolute path", null),
		// The `codex` program, and the Codex logins of the `codex-logins` source (null when the config has none).
		codexPath: optional(raw, "codexPath", absolute, "must be an absolute path", null),
		codex,
		// The OpenAI keys of the `openai-keys` source (null when the config has none): key names only, never a value.
		openai,
		// The pool is this machine's own Claude login (a machine with one login and no account-switch tool, such as a container).
		ownLogin: optional(raw, "ownLogin", (v) => typeof v === "boolean", "must be true or false", false),
		claudeVersionFloor: optional(raw, "claudeVersionFloor", (v) => typeof v === "string" && VERSION_RE.test(v), "must look like 2.1.0", null),
		sdkPath: optional(raw, "sdkPath", absolute, "must be an absolute path", null),
		defaultModel: need(raw, "defaultModel", model, "must be a model id"),
		probeModel: optional(raw, "probeModel", model, "must be a model id", null),
		// The environment name that carries the job service's settings file (message hook, push guard) to a pool child.
		settingsChannelEnv: optional(raw, "settingsChannelEnv", envName, "must be an environment name", null),
		// Callers that never send a job to the job service: a name matches itself and every `<name>:<anything>`.
		localOnlyCallers: Object.freeze([...optional(raw, "localOnlyCallers", (v) => Array.isArray(v) && v.every((c) => typeof c === "string" && CALLER_NAME_RE.test(c)), "must be a list of caller names", [])]),
		service: checkService(raw),
		// Tool names every pool job is denied (`--disallowedTools`), and plugin names (any marketplace) turned off for a pool job only.
		disallowedTools: Object.freeze([...optional(raw, "disallowedTools", list, "must be a list of tool names", DEFAULT_DISALLOWED_TOOLS)]),
		pluginsOff: Object.freeze([...optional(raw, "pluginsOff", list, "must be a list of plugin names", [])]),
		columns,
		kindColumns: checkKindColumns(raw, columns, codex, openai),
		kinds,
		agentReadyKinds: Object.freeze([...agentReady]),
		batchableKinds: Object.freeze([...optional(raw, "batchableKinds", list, "must be a list of kinds", [])]),
		dailyAgentUsd: optional(raw, "dailyAgentUsd", positive, "must be a number above 0", null),
		reviewLoop: checkReviewLoop(raw),
		// The old copy's state file and the custom_id it gave every request: read only, to collect its open batches.
		oldStateFile: optional(raw, "oldStateFile", absolute, "must be an absolute path", null),
		oldBatchCustomId: optional(raw, "oldBatchCustomId", (v) => typeof v === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(v), "must be a custom_id", null),
		creditIdleMs: optional(raw, "creditIdleMs", positive, "must be milliseconds above 0", 120_000),
		creditBaseMs: optional(raw, "creditBaseMs", positive, "must be milliseconds above 0", 10 * 60 * 1000),
		creditMsPerToken: optional(raw, "creditMsPerToken", positive, "must be milliseconds above 0", 20),
	});
}

/** The help text: the config's own, else a neutral one built from the command name. */
export function helpText(config) {
	if (config.help) return config.help;
	const n = config.name;
	return [
		`usage: ${n} run --kind <kind> [--model <id>] [--text-only] [--batchable] [--credit-only] [--max-tokens <n>] [--column <name>] [--provider claude|codex|openai] [--caller <name>] [--dry-run] [--json] -- "<prompt>"`,
		`       ${n} api            (one versioned envelope on stdin)`,
		`       ${n} keys --json`,
		`       ${n} help`,
		"exit codes: 0 done, 1 failed, 2 usage, 3 no lane, 4 batch pending, 5 settled (may be billed; do not re-run), 10 refused (not billed)",
	].join("\n");
}
