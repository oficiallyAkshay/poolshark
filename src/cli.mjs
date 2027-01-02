#!/usr/bin/env node
/**
 * src/cli.mjs: the `poolshark` command. It joins the parts: the engine (run, api, keys, status, collect, ...), the secret
 * adapters (env, the macOS keychain, 1Password), the credit reader, the reset rules and the lend-a-key source.
 *
 * The settings come from one JSON file: `--config <file>` (before any command), else $POOLSHARK_CONFIG, else
 * <state dir>/config.json (the state dir is $POOLSHARK_STATE_DIR, else ~/.poolshark). A missing default file means all
 * defaults. Besides the engine's own settings the file may hold (docs/contract.md, section 3):
 *   secrets: { adapter: "env+keychain" }                         adapter names joined by +, tried in order: env, keychain, 1password
 *            onePassword: { mode, tokenEnv, connectUrl, opPath, cacheSeconds, refs: { "<NAME>": { vault, item, field } } }
 *            needed when the list names 1password; it holds references, never a value (docs/1password.md)
 *   updates: "auto" | "off" | "<version>"                        default auto: fixes and features install by themselves; off takes
 *               nothing; a version is a pin that is never moved; a major version only waits (src/update/index.mjs)
 *   claims:  { mode: "auto" | "ask" | "off" }                    default auto; ask makes a request for each reset a rule wants and
 *               claims it only after `resets approve`; off turns the rules off. The older { enabled: true | false } is auto | off.
 *   sources: {
 *     "<name>": { type: "claude-accounts", beta, claudeVersion, accountsCommand, api? }
 *               accountsCommand: absolute path of a program that prints a JSON array of
 *               { number, email, organizationUuid, accessToken, expiresAt }; the logins' tokens stay the source's business
 *     "<name>": { type: "console-credit", orgs: [{ name, adminKey, planUsd, grantDay, keys, spendLimitUsd? }], settings? }
 *     "<name>": { type: "openai-keys", keys: [<key name>], model?, codexJobs? }   key names the secret adapters hold; a job reaches them only by asking
 *     "<name>": { type: "app-group", file }                      file: the key-group file (default <state dir>/linear-pools.json)
 *   }
 *
 * A private setup lives in its own folder: `--setup <dir>` (before any command), else $POOLSHARK_SETUP. Its `config.json`
 * is the settings file, and that file's `plugins` block names the modules that fill the plug-in points (secrets, accounts,
 * callerGuard, hooks; src/setup/index.mjs, docs/contract.md section 3.5).
 *
 * Commands here: tick, credit, resets, lend, report, gh, update. Every other command is the engine's.
 * Importing this file runs nothing (the engine self-test imports every source file); only running it as the command does.
 */
import fs from "node:fs";
import { createInterface } from "node:readline";
import os from "node:os";
import path from "node:path";
import { execFile, spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { entry, usageLine, wantsHelp } from "./engine/cli.mjs";
import { EXIT, loadConfig } from "./engine/settings.mjs";
import { readFlags } from "./engine/flags.mjs";
import { findClaude } from "./engine/find-claude.mjs";
import { tick as creditTick } from "./credit/index.mjs";
import { readRefusals } from "./engine/marks.mjs";
import { pruneIntents } from "./runners/batch.mjs";
import { appendEvent } from "./engine/events.mjs";
import { writeState } from "./engine/state-file.mjs";
import { claimColumnDry, claimReset, listText, makeContext, readRows, requestsText, resetsRows, tick as resetsTick } from "./resets/index.mjs";
import { answerRequest, listRequests } from "./resets/requests.mjs";
import { chainSecrets, createOnePasswordSecrets } from "./secret-adapters/index.mjs";
import { ONE_PASSWORD, onePasswordFault } from "./secret-adapters/onepassword.mjs";
import { LendError, appendLendRecord, mintLinearToken, runLend, runReport } from "./sources/lend.mjs";
import { appRows, mintGithubAppToken, takesToken } from "./sources/github-apps.mjs";
import { createLinearGroups } from "./sources/linear-groups.mjs";
import { parseDuration } from "./engine/args.mjs";
import { writeProofTokens } from "./proof-tokens.mjs";
import { writeProofBulk } from "./proof-bulk.mjs";
import { writeProofKeys } from "./proof-keys.mjs";
import { checkLentRead, readCalls as readGhCalls, summarize as summarizeGhCalls, summaryText as ghCallsText } from "./gh-calls.mjs";
import { findGh, firstOnPath, install as installGhWrapper, isWrapper, loginProfile, remove as removeGhWrapper, repair as repairGhWrapper, shellFirstGh, wrapperChecks, wrapperRow } from "./gh-wrapper.mjs";
import { SETTINGS_FILE, hookRunner, loadPlugin, pluginFiles, setupDir } from "./setup/index.mjs";
import { askOnce, dailyProps, faultClass, isOn, savedPools, savePools, sendDaily, sendFault, setTelemetry } from "./telemetry.mjs";
import { forwardTarget, noticeText, runUpdate, updatesFault, versionsHome } from "./update/index.mjs";
import { readPoolList } from "./engine/cli.mjs";
import { exec as runChild } from "./engine/exec.mjs";
import { repairRows, runRepairs } from "./repair/index.mjs";
import { DEFAULT_FOR_MS, MAX_FOR_MS, accountNames, claimStandIn, dropMark, markFull } from "./engine/stand-in.mjs";
import { DRILL_NAME, commandSteps, drillFault, runDrill } from "./drill/index.mjs";
import { putThrowaway, takeThrowaway } from "./drill/throwaway.mjs";

export const HELP = [
	"usage: poolshark [--config <file>] run --kind <kind> [--model <id>]",
	"           [--text-only] [--batchable] [--credit-only] [--max-tokens <n>]",
	"           [--column <name>] [--provider claude|codex|openai]",
	"           [--caller <name>] [--job-id <12 hex>] [--detach] [--dry-run] [--json]",
	"           [--cwd <dir>] [--add-dir <dir>] [--permission-mode <mode>]",
	"           [--resume <session-id>]",
	"           [--allowed-tools <list>] [--disallowed-tools <list>]",
	"           [--deny-settings <file>] [--env-allow <names>]",
	"           [--repo <name> --branch <name>] [--system <file>]",
	"           [--timeout <minutes>] [--batch-timeout <30m>]",
	"           (a brief that needs live reads or writes names its tools on the",
	'           first send: --allowed-tools "Bash,Read,Grep"; a helper runs one',
	"           probe command first and, when refused, stops and names the tool)",
	"           [--batch-jobs <n> with --dry-run]",
	'           -- "<prompt>"',
	"       poolshark status [--json] [--pool-only]",
	"       poolshark keys [--json]",
	"       poolshark api            (one versioned envelope on stdin)",
	"       poolshark collect <job-id> | wait <job-id> | cancel <job-id>",
	"       poolshark self-test [--json]",
	"       poolshark doctor [--json] [--repo <name>] [--fix]",
	"           (why a run would find no lane: the job service, its token,",
	"           its repositories and free accounts; then each fault a machine",
	"           repairs by itself, with its state. Changes nothing; --fix",
	"           repairs the faults it lists now)",
	"       poolshark tick [--json] [--dry-run]",
	"           (reads credit, warns before it expires, claims a free reset",
	"           before it ends; run it every 15 minutes)",
	"       poolshark drill other-mac-cut [--json]",
	"           (cuts the route to the other Mac, runs one job here and checks",
	"           that it ran here alone; appends one line to the drills file;",
	"           the route is always put back; docs/drills.md)",
	"       poolshark standin full <account> [--for <30s, 15m or 1h>]",
	"           | standin clear <account> | standin names",
	"           (test only, for drills: marks one account full by a stand-in",
	"           limit, so a run picks another; the account and its credit are",
	"           never changed; the mark clears by itself after --for, default",
	"           15m, at most 1h; names prints the account names as JSON)",
	"       poolshark standin claim <account>",
	"           (test only: a stand-in reset claim, for an account that holds a",
	"           stand-in limit; it clears the limit, never calls the reset service,",
	"           and refuses a real account)",
	"       poolshark throwaway put <9999.x.y> [--broken] | throwaway take <9999.x.y>",
	"           (test only, for drills: puts a throwaway version, good or broken, in",
	"           service on this machine alone, or takes it away; reaches no other",
	"           machine and npm, and refuses any number that is not 9999.x.y, so a",
	"           public release is never touched; a broken one is rolled back by",
	"           POOLSHARK_NO_FORWARD=1 poolshark doctor --fix)",
	"       poolshark credit [--json]",
	"           (credit left per organization, as the last tick read it)",
	"       poolshark telemetry [on | off]",
	"           (anonymous usage numbers, off until you say yes; docs/telemetry.md)",
	"       poolshark resets list [--json] | resets claim <account> [--grant <id>]",
	"           [--json]",
	"       poolshark resets requests [--json] | resets approve <id> [--json]",
	"           | resets reject <id> [--json]",
	"           (claims.mode ask: a reset is claimed only after a yes;",
	"           no answer is a no)",
	"       poolshark lend <group> [--repo <owner/name,...>]",
	"           [--permissions <name=read|write,...>]",
	"           [--caller <name>] [--keep <name>]",
	"           (a group marked write is lent only by name, for named repositories)",
	"       poolshark report <lease> --remaining <n> --reset-at <time>",
	"       poolshark gh install [--bin <path of gh>] [--group <name>]",
	"           [--merge-caller <name> [--merge-group <name>]]",
	"           | gh remove [--bin <path of gh>]",
	"           | gh calls --since <window, such as 24h> [--json]",
	"           | gh check <owner/name> <pull request number> [--json]",
	"           (the gh wrapper: a repository's REST reads use a token lent",
	"           from a GitHub App group, default github-reads; with",
	"           --merge-caller, gh pr merge by that caller uses a token",
	"           lent from a write group, default github-merges)",
	"       poolshark update [--check] [--back] [--json]",
	"           (installs the newest allowed version; --check only says what",
	"           it would do; --back goes back to the version before)",
	"       poolshark --setup <dir> <command>",
	"           (a private setup: the folder's config.json and the plug-ins",
	"           it names; else $POOLSHARK_SETUP)",
	"       poolshark help | --version",
	"exit codes: 0 done, 1 failed, 2 usage, 3 no lane, 4 batch pending,",
	"           5 settled (may be billed; do not re-run), 10 refused (not billed)",
].join("\n");

const OWN = new Set(["lend", "report", "credit", "tick", "resets", "gh", "update", "telemetry", "drill", "standin", "throwaway"]);
const TWO_WORD = { standin: "full, clear, claim or names", throwaway: "put or take", resets: "list, claim, requests, approve or reject", gh: "install, remove, calls or check" };
const TWO_WORD_SUBS = { standin: ["full", "clear", "claim", "names"], throwaway: ["put", "take"], resets: ["list", "claim", "requests", "approve", "reject"] };
const SETTING_ONLY = ["sources", "secrets", "claims", "updates", "drill"];
export const CLAIM_MODES = ["auto", "ask", "off"];
// The address of the usage read and the claim: https, or plain http on this machine only (a stand-in for a test).
const API_RE = /^(?:https:\/\/[^\s/]+|http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?)$/;
const ADAPTERS = [ONE_PASSWORD];
/** The adapter names of a `secrets.adapter` value, in order, or null when it names an unknown adapter or one twice. */
const adapterNames = (adapter) => {
	const names = typeof adapter === "string" ? adapter.split("+") : [];
	return names.length > 0 && names.every((n) => ADAPTERS.includes(n)) && new Set(names).size === names.length ? names : null;
};
// What a plug-in fault stops: the secrets plug-in every command that reads a secret, the caller guard every command that runs a job.
const NO_SECRETS = new Set(["credit", "resets", "gh", "telemetry"]);
const GUARDED = new Set(["run"]);
const HOOKED = new Set(["run", "tick"]);

const runProgram = (file) =>
	new Promise((resolve, reject) => {
		execFile(file, [], { timeout: 30_000, encoding: "utf8", maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
	});

const userShell = () => {
	try {
		return os.userInfo().shell ?? "";
	} catch {
		return "";
	}
};

/** `--config <file>` or `--config=<file>` before the command: returns { file, argv } with the flag removed. Throws on a missing value. `flag` names another flag of the same shape (`--setup`). */
export function takeConfigFlag(argv, flag = "--config") {
	const i = argv.findIndex((a) => a === flag || a.startsWith(`${flag}=`));
	if (i < 0 || (argv.indexOf("--") >= 0 && i > argv.indexOf("--"))) return { file: null, argv };
	if (argv[i] === flag) {
		if (argv[i + 1] === undefined) throw new Error(`${flag} needs a ${flag === "--config" ? "file" : "folder"}`);
		return { file: argv[i + 1], argv: [...argv.slice(0, i), ...argv.slice(i + 2)] };
	}
	return { file: argv[i].slice(flag.length + 1), argv: [...argv.slice(0, i), ...argv.slice(i + 1)] };
}

/** The raw engine config and the extra settings, from the environment and the settings file. Throws an Error with a plain message. */
export function loadSetup(env, opts = {}) {
	try {
		return loadSetupFrom(env, opts);
	} catch (e) {
		// A broken settings file (not a missing one): the last good settings, saved by a tick, stay in use, with the fault named.
		const good = /does not exist$/.test(String(e?.message)) ? null : readLastGood(env, opts.home);
		if (!good) throw e;
		try {
			return { ...loadSetupFrom(env, opts, good), settingsFault: e.message };
		} catch {
			throw e;
		}
	}
}

const lastGoodFile = (env, home = os.homedir()) => path.join(env.POOLSHARK_STATE_DIR || path.join(home, ".poolshark"), "config.last-good.json");

function readLastGood(env, home) {
	try {
		const good = JSON.parse(fs.readFileSync(lastGoodFile(env, home), "utf8"));
		return good && typeof good === "object" && !Array.isArray(good) ? good : null;
	} catch {
		return null;
	}
}

/** Keep the settings that just loaded cleanly as the last good ones (only when they changed). A fault never fails the caller. */
function saveLastGood(env, home, user) {
	try {
		const text = `${JSON.stringify(user)}\n`;
		const file = lastGoodFile(env, home);
		if (fs.existsSync(file) && fs.readFileSync(file, "utf8") === text) return;
		writeState(file, text);
	} catch {}
}

function loadSetupFrom(env, { home = os.homedir(), configFile = null, setup = null } = {}, userOverride = null) {
	const stateDir = env.POOLSHARK_STATE_DIR || path.join(home, ".poolshark");
	// A named settings file wins; else the setup folder's own; else the state folder's.
	const named = configFile || env.POOLSHARK_CONFIG || (setup ? path.join(setup, SETTINGS_FILE) : null);
	const file = named || path.join(stateDir, "config.json");
	let user = {};
	if (userOverride) user = userOverride;
	else
		try {
			user = JSON.parse(fs.readFileSync(file, "utf8"));
		} catch (e) {
			if (e?.code === "ENOENT" && named) throw new Error(`config file ${file} does not exist`);
			if (e?.code !== "ENOENT") throw new Error(`config file ${file} is not readable JSON`);
		}
	if (user === null || typeof user !== "object" || Array.isArray(user)) throw new Error("config (root): must be an object");
	const dir = user.stateDir ?? stateDir;
	const raw = {
		name: "poolshark",
		help: HELP,
		stateDir: dir,
		eventsDir: path.join(dir, "events"),
		macId: os.hostname().replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 23) || "mac",
		keyPattern: "^ANTHROPIC_API_KEY_[A-Z0-9_]+$",
		defaultModel: "claude-sonnet-5-5",
		decisionModel: "claude-sonnet-5-5",
		...user,
	};
	// A config that names no claude program or SDK takes the installed ones, found as the shell finds them.
	const found = findClaude(env);
	for (const k of ["claudePath", "sdkPath"]) if (raw[k] === undefined && found[k]) raw[k] = found[k];
	const extra = Object.fromEntries(SETTING_ONLY.filter((k) => raw[k] !== undefined).map((k) => [k, raw[k]]));
	const plugins = pluginFiles(user);
	if (Object.keys(plugins).length > 0 && !setup) throw new Error("config plugins: plug-ins load only from a setup folder (--setup <dir> or POOLSHARK_SETUP)");
	// The load check (C-CFG-4) runs here, so every command that reads the config stops on the first fault. It reads no secret value.
	loadConfig(raw);
	const adapter = extra.secrets?.adapter ?? ONE_PASSWORD;
	if (!adapterNames(adapter)) throw new Error(`config secrets.adapter: ${JSON.stringify(adapter)} is not a list of ${ADAPTERS.join(", ")} joined by +`);
	// With no Connect block no key can be read: a job then ends with that cause and runs on no stored copy.
	const onePassword = extra.secrets?.onePassword ?? null;
	if (onePassword !== null) {
		const fault = onePasswordFault(onePassword);
		if (fault) throw new Error(`config ${fault[0]}: ${fault[1]}`);
	}
	const claims = extra.claims;
	if (claims !== undefined) {
		if (claims?.mode !== undefined && !CLAIM_MODES.includes(claims.mode)) throw new Error(`config claims.mode: ${JSON.stringify(claims.mode)} is not one of ${CLAIM_MODES.join(", ")}`);
		if (claims?.mode === undefined && typeof claims?.enabled !== "boolean") throw new Error("config claims.enabled: must be true or false");
		if (claims.enabled !== undefined && typeof claims.enabled !== "boolean") throw new Error("config claims.enabled: must be true or false");
	}
	if (updatesFault(extra.updates)) throw new Error(`config updates: ${updatesFault(extra.updates)}`);
	if (drillFault(extra.drill)) throw new Error(`config drill: ${drillFault(extra.drill)}`);
	// `mode` wins when both are set; the older `enabled` reads as auto or off.
	const claimsMode = claims?.mode ?? (claims?.enabled === false ? "off" : "auto");
	const sources = extra.sources ?? {};
	const ofType = (type) => Object.values(sources).find((s) => s?.type === type) ?? null;
	const api = ofType("claude-accounts")?.api;
	if (api !== undefined && !(typeof api === "string" && API_RE.test(api))) throw new Error("config sources claude-accounts api: must be an https address with no path, or http on 127.0.0.1 or localhost");
	return { raw, stateDir: raw.stateDir, updates: extra.updates ?? "auto", plugins, adapter, onePassword, claimsMode, claimsEnabled: claimsMode !== "off", accountsSource: ofType("claude-accounts"), creditSource: ofType("console-credit"), groupsSource: ofType("app-group"), user };
}

/** The stand-in when the settings hold no Connect block: it reads nothing and says why. */
function noConnect() {
	return {
		name: ONE_PASSWORD,
		async get(name) {
			const e = new Error(`1password: ${name} not read: the settings hold no Connect block (secrets.onePassword)`);
			e.name = "SecretReadError";
			e.source = true;
			throw e;
		},
	};
}

/**
 * The secret adapters the setting names, chained: the first that holds a name wins. A setup's own adapter (`first`) is read
 * before them. `onePassword` is the checked settings block; `onFault(name, error)` hears each failed read (the chain then tries the next adapter).
 */
export function makeSecrets(adapter, env, { onePassword = null, fetch, now, onFault, first = null, connect: given = null } = {}) {
	const connect = given ?? (onePassword
		? createOnePasswordSecrets({ settings: onePassword, env, ...(fetch ? { fetch } : {}), ...(now ? { now } : {}) })
		: noConnect());
	const own = first ? [{ name: "setup", get: (n) => first.get(n) }] : [];
	return chainSecrets([...own, connect], { onFault });
}

/**
 * The key vault the engine walks: names are the environment names that match the key pattern, plus the names an adapter lists by
 * itself (the 1Password references) and the names a setup's own adapter lists (`listed`); values come from the secret adapters.
 * `source(name)` is the adapter that gave the value.
 */
export function makeVault(secrets, keyPattern, env, listed = null, id = null) {
	const re = new RegExp(keyPattern);
	return {
		id,
		list: async () => [...new Set([...(secrets.names?.() ?? []), ...(listed ? await listed() : [])])].filter((n) => typeof n === "string" && re.test(n)).sort(),
		read: (name) => secrets.get(name),
		forget: (name) => secrets.forget?.(name),
		source: (name) => secrets.sourceOf?.(name) ?? null,
		/** Why the last read of a name failed, in the adapter's fixed words; null when it did not. */
		problem: (name) => secrets.problem?.(name) ?? null,
		/** The names an adapter lists by itself (the 1Password references) that the key pattern leaves out. */
		skipped: () => (secrets.names?.() ?? []).filter((n) => typeof n === "string" && !re.test(n)).sort(),
	};
}

/** The vault's setup as one string (its adapters, a setup's own secrets, the 1Password reference names), so a names file kept under another setup is listed again. */
export const vaultId = (setup, own) => [setup.adapter, own ? "own" : "", ...Object.keys(setup.onePassword?.refs ?? {}).sort()].join(":");

/** The logins for the reset rules: a setup's `accounts` plug-in (`own`), else the output of the configured accounts program. Throws when they cannot be read. */
export async function loadAccounts(source, exec = runProgram, own = null) {
	if (own) {
		const list = await own();
		if (!Array.isArray(list)) throw new Error("the accounts plug-in did not return a list");
		return list;
	}
	if (!source?.accountsCommand) throw new Error("the claude-accounts source has no accountsCommand");
	const list = JSON.parse(await exec(source.accountsCommand));
	if (!Array.isArray(list)) throw new Error("the accounts program did not print a JSON array");
	return list;
}

/** The reset lane the router calls when a column is dry (rule 1). */
export function resetLane(ctx, accountsOf) {
	return async () => {
		let accounts;
		try {
			accounts = await accountsOf();
		} catch (e) {
			return { outcome: "refused", detail: `logins not read: ${e.message}` };
		}
		const r = await claimColumnDry(ctx, accounts);
		if (r.claimed) return { outcome: "claimed", account: r.account };
		// Ask mode: the request is stored and nothing was sent.
		if (r.request && !r.result) return { outcome: "refused", detail: r.reason };
		if (r.result?.outcome === "unknown") return { outcome: "unknown", settled: true, detail: r.result.reason ?? "the claim reply was lost" };
		return { outcome: "refused", detail: r.reason ?? r.result?.reason ?? r.result?.outcome ?? "no reset claimed" };
	};
}

/** What each of this file's own commands takes: flags alone, flags with a value, and how many plain words (a subcommand counts). */
const OWN_ARGS = {
	tick: { bools: ["json", "dry-run"] },
	credit: { bools: ["json"] },
	"resets list": { bools: ["json"], plain: 1 },
	"resets claim": { bools: ["json"], values: ["grant"], plain: 2 },
	"resets requests": { bools: ["json"], plain: 1 },
	"resets approve": { bools: ["json"], plain: 2 },
	"resets reject": { bools: ["json"], plain: 2 },
	lend: { values: ["repo", "permissions", "caller", "keep"], plain: 1 },
	report: { values: ["remaining", "reset-at"], plain: 1 },
	"gh install": { values: ["bin", "group", "merge-caller", "merge-group"], plain: 1 },
	"gh remove": { values: ["bin"], plain: 1 },
	"gh calls": { values: ["since"], bools: ["json"], plain: 1 },
	"gh check": { bools: ["json"], plain: 3 },
	update: { bools: ["json", "check", "back"] },
	telemetry: { plain: 1 },
	drill: { bools: ["json"], plain: 1 },
	"standin full": { values: ["for"], plain: 2 },
	"standin clear": { plain: 2 },
	"standin claim": { plain: 2 },
	"standin names": { plain: 1 },
	"throwaway put": { bools: ["broken"], plain: 2 },
	"throwaway take": { plain: 2 },
};

/** An own command's arguments, read: `{ flags, positionals }`, or `{ error }` in words. A fault stops the command before it runs anything (C-CMD-3). */
export function ownArgs(command, rest) {
	const spec = OWN_ARGS[TWO_WORD[command] ? `${command} ${rest[0]}` : command];
	if (!spec) return { error: rest[0] === undefined ? `${command} needs ${TWO_WORD[command]}` : `unknown argument ${rest[0]}` };
	return readFlags(rest, spec);
}

const hasResets = (s, own = false) => Boolean(s?.beta && s?.claudeVersion && (s?.accountsCommand || own));

/** A doctor row for the 1Password references that cannot be read, each with its cause in the adapter's fixed words. No row when all read. */
async function keyRows(secrets) {
	const bad = [];
	for (const n of secrets.names?.() ?? []) {
		try {
			await secrets.get(n);
		} catch {}
		const why = secrets.problem?.(n);
		if (why) bad.push(why);
	}
	return bad.length ? [{ name: "keys", ok: true, code: null, warn: true, detail: bad.join("; ") }] : [];
}

function creditText(file) {
	const j = JSON.parse(file);
	const lines = [j.at ? `credit left (read ${j.at})` : "credit left (never read)"];
	for (const o of j.orgs ?? []) lines.push(`${o.org}: ${o.left_usd == null ? "not read" : `$${o.left_usd}`} left, state ${o.state}${o.detail ? ` (${o.detail})` : ""}${o.next_grant_at ? `, next grant ${o.next_grant_at}` : ""}${o.warning ? `, ${o.warning}` : ""}`);
	if (j.note) lines.push(j.note);
	return lines.join("\n");
}

/**
 * The process entry. `proc` defaults to the real process. deps (tests): env, home, fetch, now, exec (accounts program).
 * `engine` is the plug-in point (contract C-FLG-2): extra engine providers, such as `callerGuard`, merged over the wired ones.
 */
export async function run(proc = process, deps = {}) {
	const env = deps.env ?? proc.env;
	const out = (text) => new Promise((resolve, reject) => proc.stdout.write(text, (e) => (e ? reject(e) : resolve())));
	const fail = (text, code) => {
		proc.stderr.write(`[poolshark] ${text}\n`);
		proc.exitCode = code;
		return code;
	};
	// A newer version installed by `update` runs in place of this copy (the same arguments, its exit code).
	const target = env.POOLSHARK_NO_FORWARD || proc.argv[2] === "throwaway" ? null : forwardTarget(versionsHome(env, deps.home), ROOT, OWN_VERSION);
	if (target) return (proc.exitCode = await forward(target, proc.argv.slice(2), env, proc));
	// The version needs no config: a broken config file must not hide it.
	const first = proc.argv[2];
	if (first === "--version" || first === "-v") {
		await out(`${OWN_VERSION}\n`);
		return (proc.exitCode = EXIT.OK);
	}
	let argv;
	let setup;
	let configFile = null;
	let dir = null;
	try {
		const folder = takeConfigFlag(proc.argv.slice(2), "--setup");
		const taken = takeConfigFlag(folder.argv);
		argv = taken.argv;
		configFile = taken.file ? path.resolve(taken.file) : null;
		dir = setupDir(env, folder.file);
		setup = loadSetup(env, { ...deps, configFile: taken.file, setup: dir });
	} catch (e) {
		return fail(e.message, EXIT.USAGE);
	}
	const { raw, stateDir, plugins, claimsEnabled, claimsMode, accountsSource, creditSource, groupsSource } = setup;
	// The gh wrapper comes first on PATH for every job, tick and shell this process starts, whatever PATH it was started with
	// (a launchd job, a service). The shell's own PATH is kept for doctor and `gh install`, which tell the user's own shell.
	const ghDir = path.join(stateDir, "bin");
	const shellPATH = env.PATH;
	// A launchd job has no SHELL: the login shell then comes from the user database.
	const profile = loginProfile({ ...env, SHELL: env.SHELL || (env.HOME ? userShell() : "") });
	if (isWrapper(path.join(ghDir, "gh"))) env.PATH = firstOnPath(ghDir, env.PATH);
	// The plug-ins of the private setup, each loaded only when this command uses its point. A fault names the plug-in and
	// stops only what needs it: secrets every command that reads one, the guard every command that runs a job, the
	// logins only the reset rules; a hooks fault is a warning line.
	const helpOnly = argv[0] === undefined || argv[0] === "help" || wantsHelp(argv);
	const plugin = (point, wanted) => (plugins[point] && wanted && !helpOnly ? loadPlugin(dir, point, plugins[point]) : null);
	let ownSecrets;
	let ownGuard;
	try {
		ownSecrets = await plugin("secrets", !NO_SECRETS.has(argv[0]));
		ownGuard = await plugin("callerGuard", GUARDED.has(argv[0]));
	} catch (e) {
		return fail(e.message, EXIT.USAGE);
	}
	const hook = hookRunner(await Promise.resolve(plugin("hooks", HOOKED.has(argv[0]))).catch((e) => e), plugins.hooks, (text) => proc.stderr.write(`[poolshark] ${text}\n`));
	const now = deps.now ?? Date.now;
	const fetchFn = deps.fetch ?? globalThis.fetch;
	// A failed secret read is one line on stderr and one warning event, once for each cause in this process. The line holds no value.
	const told = new Set();
	const onFault = (name, e) => {
		const detail = e?.name === "SecretReadError" ? e.message : `${name} not read by a secret adapter`;
		if (told.has(detail)) return;
		told.add(detail);
		proc.stderr.write(`[poolshark] ${detail}\n`);
		appendEvent(raw.eventsDir, { type: "warning", kind: "secret-not-read", detail }, now());
	};
	const secrets = makeSecrets(setup.adapter, env, { connect: deps.secrets, onePassword: setup.onePassword, fetch: fetchFn, now, onFault, first: ownSecrets });
	// Every read of the logins keeps their count, for the report a command sends without reading them.
	const accountsOf = async () => {
		const list = await loadAccounts(accountsSource, deps.exec, await plugin("accounts", true));
		savePools(stateDir, list.length);
		return list;
	};
	// What the repairs read and change (src/repair/index.mjs): the same edges the commands use, so a test can stand in for each.
	const repairDeps = () => {
		const config = loadConfig(raw);
		const run = deps.repairRun ?? ((file, args, o = {}) => runChild(file, args, { env: o.env ?? env, timeoutMs: o.timeoutMs ?? 20_000 }));
		return {
			stateDir,
			eventsDir: raw.eventsDir,
			now,
			config,
			env,
			fetch: fetchFn,
			run,
			readPoolList: deps.readPoolList ?? (() => readPoolList({ config, exec: run, env })),
			readLogins: accountsSource?.accountsCommand || plugins.accounts ? accountsOf : null,
			settingsFault: setup.settingsFault,
			versionsHome: versionsHome(env, deps.home),
			disk: deps.disk ?? ((dir) => {
				const f = fs.statfsSync(dir);
				return { freeBytes: f.bavail * f.bsize, totalBytes: f.blocks * f.bsize };
			}),
		};
	};
	const ctx = hasResets(accountsSource, Boolean(plugins.accounts)) ? makeContext({ beta: accountsSource.beta, claudeVersion: accountsSource.claudeVersion, stateDir, eventsDir: raw.eventsDir, fetch: fetchFn, now, mode: claimsMode, ...(accountsSource.api ? { api: accountsSource.api } : {}) }) : null;

	// The anonymous numbers go out from any command an install runs, not only `tick`, so an install in use reports whether or
	// not a tick job is set up. A tick sends its own, with fresher figures. Only when the person said yes.
	if (!helpOnly && argv[0] !== "tick" && argv[0] !== "telemetry") {
		let orgs;
		try {
			orgs = JSON.parse(fs.readFileSync(path.join(stateDir, "credit-left.json"), "utf8")).orgs;
		} catch {}
		await sendDaily({ dir: stateDir, env, fetch: fetchFn, now, props: dailyProps({ orgs, pools: savedPools(stateDir), version: OWN_VERSION, os: process.platform }) }).catch(() => {});
	}

	// Help works on every command (contract section 2): it is checked before this file's own commands run anything.
	if (!OWN.has(argv[0]) || wantsHelp(argv)) {
		const readResets = ctx ? async () => resetsRows(await readRows(ctx, await accountsOf())) : undefined;
		const updateNotice = () => noticeText(versionsHome(env, deps.home));
		const providers = { updateNotice, vault: makeVault(secrets, raw.keyPattern, env, ownSecrets?.list ? () => ownSecrets.list() : null, vaultId(setup, ownSecrets)), secrets, env, now, readResets, repairRows: async (fix) => repairRows(await runRepairs(repairDeps(), { fix })), doctorRows: async () => [...(await keyRows(secrets)), wrapperRow({ PATH: shellPATH, dir: ghDir }), ...wrapperChecks({ dir: ghDir, calls: readGhCalls(path.join(stateDir, "gh-calls")), shellGh: () => shellFirstGh(env.SHELL, env) }), ...(await appRows({ groups: createLinearGroups({ file: groupsSource?.file ?? path.join(stateDir, "linear-pools.json") }), secrets, fetch: fetchFn, now }))], hook, ...(ownGuard ? { callerGuard: ownGuard } : {}), ...(ctx && claimsEnabled ? { lanes: { reset: resetLane(ctx, accountsOf) } } : {}), ...(deps.engine ?? {}) };
		proc.argv = [...proc.argv.slice(0, 2), ...argv];
		return entry(raw, providers, proc);
	}

	const [command, ...rest] = argv;
	const read = ownArgs(command, rest);
	if (read.error) return fail(`${read.error}\n${usageLine(raw, TWO_WORD[command] && TWO_WORD_SUBS[command]?.includes(rest[0]) ? `${command} ${rest[0]}` : command)}`, EXIT.USAGE);
	const { flags, positionals } = read;
	const json = flags.json === true;
	// The wrapper calls the command a person runs, never the version folder an update forwards to (it deletes old ones).
	const ghSelf = path.resolve(env.POOLSHARK_GLOBAL_CLI || proc.argv[1]);
	// The update path runs `gh install` again for a wrapper in place (C-LND-9), so a wrapper of the earlier layout moves out of
	// the path Homebrew owns, and one pinned to one gh version is repaired, with no step by hand. A tick runs it too.
	const ghRepair = () => {
		try {
			const r = repairGhWrapper({ PATH: shellPATH, dir: ghDir, profile, poolshark: [ghSelf] });
			return r?.changed ? { gh: r.text } : {};
		} catch (e) {
			return { ghFault: `gh wrapper not repaired: ${String(e?.message ?? e)}`.slice(0, 200) };
		}
	};
	try {
		if (command === "update") {
			const mode = flags.back ? "back" : flags.check ? "check" : "install";
			const r = await runUpdate({ home: versionsHome(env, deps.home), root: deps.root ?? ROOT, own: OWN_VERSION, setting: setup.updates, mode, env, ...(deps.updateExec ? { exec: deps.updateExec } : {}) });
			if (mode === "install") Object.assign(r, ghRepair());
			await out(json ? `${JSON.stringify(r)}\n` : `${[`${r.action}: ${r.reason}`, ...(r.gh ? [`gh: ${r.gh}`] : []), ...(r.ghFault ? [`warning: ${r.ghFault}`] : [])].join("\n")}\n`);
			return (proc.exitCode = r.ok ? EXIT.OK : EXIT.FAILED);
		}
		if (command === "drill") {
			if (positionals[0] !== DRILL_NAME) return fail(`drill: the only drill is ${DRILL_NAME}\n${usageLine(raw, command)}`, EXIT.USAGE);
			const block = setup.user.drill;
			if (!block) return fail(`drill: name the steps in the settings file, under "drill" (docs/drills.md)`, EXIT.USAGE);
			const steps = deps.drillSteps ?? commandSteps(block, { env });
			const line = await runDrill({ steps, file: block.file ?? path.join(stateDir, "drills.jsonl"), now });
			await out(json ? `${JSON.stringify(line)}\n` : `${DRILL_NAME}: ${line.ok ? "ok" : `not ok: ${line.reason ?? "unknown"}`} (job ${line.job})\n`);
			return (proc.exitCode = line.ok ? EXIT.OK : EXIT.FAILED);
		}
		if (command === "throwaway") {
			const v = positionals[1];
			if (!v) return fail(`throwaway ${rest[0]}: name the version\n${usageLine(raw, `throwaway ${rest[0]}`)}`, EXIT.USAGE);
			const home = versionsHome(env, deps.home);
			const r = rest[0] === "put" ? putThrowaway({ home, root: deps.root ?? ROOT, version: v, broken: flags.broken === true }) : takeThrowaway({ home, version: v });
			if (!r.ok) return fail(`throwaway ${rest[0]}: ${r.reason}`, EXIT.USAGE);
			await out(`${r.reason}\n`);
			return (proc.exitCode = EXIT.OK);
		}
		if (command === "standin") {
			const config = loadConfig(raw);
			if (rest[0] === "names") {
				const list = await (deps.readPoolList ?? (() => readPoolList({ config, exec: runChild, env })))();
				await out(`${JSON.stringify(accountNames(list))}\n`);
				return (proc.exitCode = EXIT.OK);
			}
			const name = positionals[1];
			if (rest[0] === "claim" && name) {
				const c = claimStandIn(stateDir, name, now());
				if (!c.ok) return fail(`standin claim: ${c.reason}`, EXIT.USAGE);
				await out(`${c.reason}\n`);
				return (proc.exitCode = EXIT.OK);
			}
			if (!name) return fail(`standin ${rest[0]}: name the account\n${usageLine(raw, `standin ${rest[0]}`)}`, EXIT.USAGE);
			if (rest[0] === "clear") {
				const had = dropMark(stateDir, name, now());
				await out(`${name}: ${had ? "stand-in limit cleared" : "no stand-in limit was set"}\n`);
				return (proc.exitCode = EXIT.OK);
			}
			const forMs = flags.for === undefined ? DEFAULT_FOR_MS : parseDuration(flags.for);
			if (!forMs || forMs > MAX_FOR_MS) return fail(`standin full: --for is a time such as 30s, 15m or 1h, at most 1h, not ${JSON.stringify(flags.for)}\n${usageLine(raw, "standin full")}`, EXIT.USAGE);
			const until = markFull(stateDir, name, forMs, now());
			await out(`${name}: marked full by a stand-in limit until ${new Date(until).toISOString()}\n`);
			return (proc.exitCode = EXIT.OK);
		}
		if (command === "gh") {
			// The wrapper has a folder of its own, put ahead of the real gh's on PATH, so it takes no path a package manager owns.
			const bin = flags.bin ? path.resolve(flags.bin) : findGh(shellPATH, ghDir);
			const cache = path.join(stateDir, "gh-wrapper-token");
			if (rest[0] === "calls") {
				const windowText = flags.since ?? "24h";
				const windowMs = parseDuration(windowText);
				if (!windowMs) return fail(`gh calls: --since is a number with s, m or h, such as 24h, not ${JSON.stringify(windowText)}\n${usageLine(raw, command)}`, EXIT.USAGE);
				const s = summarizeGhCalls(readGhCalls(path.join(stateDir, "gh-calls")), { windowMs, now: now() });
				await out(json ? `${JSON.stringify(s)}\n` : `${ghCallsText(s, windowText)}\n`);
				return (proc.exitCode = EXIT.OK);
			}
			if (rest[0] === "check") {
				const [, repoName, prNumber] = positionals;
				if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repoName ?? "") || !/^\d{1,9}$/.test(prNumber ?? "")) return fail(`gh check: give a repository as owner/name and a pull request number\n${usageLine(raw, command)}`, EXIT.USAGE);
				const r = checkLentRead({ wrapper: path.join(ghDir, "gh"), repo: repoName, pr: prNumber, logDir: path.join(stateDir, "gh-calls"), env, now, run: deps.ghRun ?? spawnSync });
				await out(json ? `${JSON.stringify(r)}\n` : `${r.text}\n`);
				return (proc.exitCode = r.ok ? EXIT.OK : EXIT.FAILED);
			}
			let r;
			if (rest[0] === "install") {
				const group = flags.group ?? "github-reads";
				// `lend` gives a GitHub App token only for a group whose name starts with "github".
				if (!/^github[A-Za-z0-9_-]*$/i.test(group)) return fail(`--group must be a GitHub App group (a name that starts with github), not ${JSON.stringify(group)}\n${usageLine(raw, command)}`, EXIT.USAGE);
				// A wrapper for a group with no app would only add a hop, so a clean machine's gh is left as it is.
				const groupFile = groupsSource?.file ?? path.join(stateDir, "linear-pools.json");
				if (!createLinearGroups({ file: groupFile }).apps(group)?.length) return fail(`gh install: the group ${group} holds no GitHub App, so the gh wrapper is not installed; name its apps in ${groupFile} first (docs/github-reads.md)`, EXIT.USAGE);
				// The merge step is off unless a caller is named; its group must be a write group that holds an app.
				let merge;
				if (flags["merge-caller"] !== undefined || flags["merge-group"] !== undefined) {
					const mg = flags["merge-group"] ?? "github-merges";
					const mc = flags["merge-caller"];
					const gs = createLinearGroups({ file: groupFile });
					if (!mc || !/^[A-Za-z0-9_.:@-]{1,80}$/.test(mc)) return fail(`gh install: --merge-group needs --merge-caller <name>, a short name\n${usageLine(raw, command)}`, EXIT.USAGE);
					if (!/^github[A-Za-z0-9_-]*$/i.test(mg) || !gs.isWrite(mg) || !gs.apps(mg)?.length) return fail(`gh install: the merge group ${mg} must be a GitHub App group marked write in ${groupFile} that holds an app`, EXIT.USAGE);
					merge = { caller: mc, group: mg };
				}
				// The wrapper calls this installed command by the path it was run as, so a later upgrade of the package is used at once.
				r = installGhWrapper({ bin, dir: ghDir, PATH: shellPATH, profile, poolshark: [ghSelf, ...(dir ? ["--setup", dir] : []), ...(configFile ? ["--config", configFile] : [])], cache, group, ...(merge ? { merge } : {}) });
			} else r = removeGhWrapper({ bin, dir: ghDir, cache, profile });
			await out(`${r.text}\n`);
			return (proc.exitCode = EXIT.OK);
		}
		if (command === "lend" || command === "report") {
			const groups = createLinearGroups({ file: groupsSource?.file ?? path.join(stateDir, "linear-pools.json") });
			// A group whose name starts with "github" holds GitHub Apps (sources/github-apps.mjs); any other group holds Linear apps.
			const githubGroup = /^github/i.test(positionals[0] ?? groups.defaultGroup() ?? "");
			const lendDeps = { groups, secrets, works: (token) => takesToken(token, { fetch: fetchFn }), stateFile: path.join(stateDir, "lend-state.json"), now, record: (r) => appendLendRecord(path.join(stateDir, "lend-log.jsonl"), r), mint: (app, _s, scope = {}) => (githubGroup ? mintGithubAppToken(app, { secrets, fetch: fetchFn, now, ...scope }) : mintLinearToken(app, { secrets, fetch: fetchFn })) };
			if (command === "lend") await out(`${await runLend(rest, lendDeps)}\n`);
			else await runReport(rest, lendDeps);
			return (proc.exitCode = EXIT.OK);
		}
		// A person at a terminal is asked once, in plain words; the default is no. No terminal, no question.
		const askTelemetry = () => askOnce({ dir: stateDir, tty: Boolean(proc.stdin?.isTTY && proc.stdout?.isTTY), ask: (q) => new Promise((resolve) => { const rl = createInterface({ input: proc.stdin, output: proc.stdout }); rl.question(q, (a) => (rl.close(), resolve(a))); }) });
		if (command === "telemetry") {
			const word = positionals[0];
			if (word !== undefined && word !== "on" && word !== "off") return fail(`telemetry takes on or off, not ${JSON.stringify(word)}\n${usageLine(raw, command)}`, EXIT.USAGE);
			if (word) setTelemetry(stateDir, word === "on");
			else await askTelemetry();
			await out(`anonymous numbers are ${isOn(stateDir) ? "on" : "off"}${env.DO_NOT_TRACK || env.CI ? " (DO_NOT_TRACK or CI is set, so nothing is sent)" : ""}\n`);
			return (proc.exitCode = EXIT.OK);
		}
		if (command === "credit") {
			await askTelemetry();
			let text;
			try {
				text = fs.readFileSync(path.join(stateDir, "credit-left.json"), "utf8");
				JSON.parse(text);
			} catch {
				text = JSON.stringify({ at: null, orgs: [], note: "no credit reading yet" });
			}
			await out(json ? (text.endsWith("\n") ? text : `${text}\n`) : `${creditText(text)}\n`);
			return (proc.exitCode = EXIT.OK);
		}
		if (command === "tick") {
			const result = { at: new Date(now()).toISOString(), claimed: [], warnings: [], readings: [] };
			if (creditSource?.orgs?.length) {
				const values = new Map();
				for (const o of creditSource.orgs) for (const n of [o.adminKey, o.keys?.[0]]) if (n) values.set(n, await secrets.get(n).catch(() => null));
				const c = await creditTick({ stateDir, now, settings: creditSource.settings, orgs: creditSource.orgs, readSecret: (n) => values.get(n), why: (n) => secrets.problem?.(n) ?? null, fetch: fetchFn, refusals: readRefusals(stateDir) });
				result.readings = c.readings;
				result.warnings.push(...c.warnings);
			}
			const dryRun = flags["dry-run"] === true;
			// The number of asks served from a pool, for the check on the engine Mac. A fault never fails a tick.
			if (!dryRun) {
				try {
					writeProofTokens({ home: deps.home ?? os.homedir(), stateDir, extra: Array.isArray(setup.user?.proofPlaces) ? setup.user.proofPlaces : [], now: now() });
				} catch {}
				try {
					writeProofBulk({ home: deps.home ?? os.homedir(), stateDir, extra: Array.isArray(setup.user?.proofPlaces) ? setup.user.proofPlaces : [], now: now() });
				} catch {}
				try {
					await writeProofKeys({ home: deps.home ?? os.homedir(), secrets, now: now() });
				} catch {}
			}
			let pools;
			// A dry run plans whether claims are on or off, so the plan can be checked before claims are switched on.
			if (ctx && (claimsEnabled || dryRun)) {
				let accounts = null;
				try {
					accounts = await accountsOf();
				} catch (e) {
					result.warnings.push({ kind: "logins-not-read", detail: `logins not read: ${String(e?.message ?? e).slice(0, 200)}` });
				}
				if (accounts) {
					pools = accounts.length;
					const r = await resetsTick(ctx, accounts, { dryRun });
					result.claimed = r.claimed;
					if (r.requested) result.requested = r.requested;
					if (dryRun) result.planned = r.planned;
					result.warnings.push(...r.warnings);
				}
			}
			// The anonymous numbers: only when the person said yes (src/telemetry.mjs). A fault never fails a tick.
			if (!dryRun) await sendDaily({ dir: stateDir, env, fetch: fetchFn, now, props: dailyProps({ orgs: result.readings, pools: pools ?? savedPools(stateDir), version: OWN_VERSION, os: process.platform }) }).catch(() => {});
			// The same check as `update`; a dry run only says what it would do. A fault is a warning, never a failed tick.
			const u = await runUpdate({ home: versionsHome(env, deps.home), root: deps.root ?? ROOT, own: OWN_VERSION, setting: setup.updates, mode: dryRun ? "check" : "install", env, ...(deps.updateExec ? { exec: deps.updateExec } : {}) }).catch((e) => ({ ok: false, action: "none", reason: String(e?.message ?? e) }));
			if (u.action !== "none" || !u.ok) result.update = { action: u.action, ...(u.version ? { version: u.version } : {}), reason: u.reason };
			if (!u.ok) result.warnings.push({ kind: "update-failed", detail: u.reason.slice(0, 200) });
			if (!dryRun) {
				const g = ghRepair();
				if (g.gh) result.gh = g.gh;
				if (g.ghFault) result.warnings.push({ kind: "gh-wrapper-not-repaired", detail: g.ghFault });
			}
			// The faults a machine repairs by itself (src/repair/index.mjs); a dry run only lists them. The settings that load cleanly
			// are kept as the last good ones. A repair is its own event; an alarm also goes to the hook.
			if (!dryRun && !setup.settingsFault) saveLastGood(env, deps.home, setup.user);
			const repairs = (await runRepairs(repairDeps(), { fix: !dryRun }).catch(() => [])).filter((r) => r.state !== "ok");
			if (repairs.length > 0) result.repairs = repairs.map(({ fault, state, detail, action }) => ({ fault, state, detail, ...(action ? { action } : {}) }));
			if (!dryRun) for (const r of repairs) if (r.alarm) await hook("warning", { at: result.at, kind: "repair-stopped", detail: `${r.fault}: ${r.alarm}`.slice(0, 200) });
			// A dry run deletes nothing: old batch intents go on the next real tick.
			if (!dryRun) await pruneIntents(raw, now());
			// A fault goes out as a class and a place only (src/telemetry.mjs); a send fault never fails a tick.
			if (!dryRun) for (const w of result.warnings) await sendFault({ dir: stateDir, env, fetch: fetchFn, now, cls: faultClass(String(w.kind)), place: `tick:${w.kind}` }).catch(() => {});
			// A warning is also an event line (C-EVT-4); a dry run writes no event.
			if (!dryRun) for (const w of result.warnings) appendEvent(raw.eventsDir, { type: "warning", kind: w.kind, detail: w.detail }, Date.parse(result.at));
		if (!dryRun) for (const w of result.warnings) await hook("warning", { at: result.at, kind: w.kind, detail: w.detail });
			writeState(path.join(stateDir, "last-tick.json"), `${JSON.stringify({ at: result.at })}\n`);
			await out(json ? `${JSON.stringify(result)}\n` : `${[`tick at ${result.at}: ${result.claimed.length} reset claimed, ${result.readings.length} org readings`, ...result.warnings.map((w) => `warning: ${w.detail}`), ...(result.repairs ?? []).map((r) => `repair ${r.fault}: ${r.state}, ${r.detail}`)].join("\n")}\n`);
			return (proc.exitCode = EXIT.OK);
		}
		// resets: the requests and their answers are files of this machine, so they need no login.
		if (rest[0] === "requests") {
			const requests = listRequests(stateDir, now());
			await out(json ? `${JSON.stringify({ mode: claimsMode, requests })}\n` : `${requestsText(requests)}\n`);
			return (proc.exitCode = EXIT.OK);
		}
		if (rest[0] === "approve" || rest[0] === "reject") {
			if (!positionals[1]) return fail(`resets ${rest[0]} needs a request id. Run \`poolshark resets requests\` to find it.\n${usageLine(raw, `resets ${rest[0]}`)}`, EXIT.USAGE);
			const yes = rest[0] === "approve";
			const a = answerRequest(stateDir, positionals[1], yes, now());
			if (!a.ok) return fail(a.message, EXIT.FAILED);
			const next = !yes || a.request.state !== "approved" ? "" : a.request.rule === 1 ? ": it is claimed the next time a job finds every credit key and account out of room, if the rule still holds" : ": tick claims it in the reset's last 30 minutes, if the rule still holds";
			await out(json ? `${JSON.stringify(a.request)}\n` : `${a.message}${next}\n`);
			return (proc.exitCode = EXIT.OK);
		}
		if (rest[0] === "claim" && !positionals[1]) return fail(`resets claim needs an account number. Run \`poolshark resets list\` to see the numbers.\n${usageLine(raw, "resets claim")}`, EXIT.USAGE);
		if (!ctx) return fail("resets cannot read your logins: add a claude-accounts source with beta, claudeVersion and accountsCommand to the config file, then run the command again", EXIT.USAGE);
		const accounts = await accountsOf();
		if (rest[0] === "list") {
			const rows = await readRows(ctx, accounts);
			await out(json ? `${JSON.stringify({ resets: resetsRows(rows) })}\n` : `${listText(rows)}\n`);
			return (proc.exitCode = EXIT.OK);
		}
		if (rest[0] === "claim" && positionals[1]) {
			const a = accounts.find((x) => String(x.number) === positionals[1]);
			if (!a) return fail(`no login is numbered ${positionals[1]}. Run \`poolshark resets list\` to see the numbers.`, EXIT.USAGE);
			const res = await claimReset(ctx, a, { grant: flags.grant ?? null });
			await out(json ? `${JSON.stringify(res)}\n` : `${res.outcome}${res.grant ? ` (grant ${res.grant})` : ""}${res.reason ? `: ${res.reason}` : ""}\n`);
			return (proc.exitCode = res.outcome === "reset" ? EXIT.OK : EXIT.FAILED);
		}
		return fail(`${usageLine(raw, rest[0] === "claim" ? "resets claim" : "resets") ?? "usage: poolshark resets list"}`, EXIT.USAGE);
	} catch (e) {
		if (e instanceof LendError) return fail(e.message, e.exitCode);
		return fail(`${command} failed: ${String(e?.message ?? e).slice(0, 300)}`, EXIT.FAILED);
	}
}

const self = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(self), "..");
const OWN_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version;

/** Run the version in service with these arguments; a stop signal goes on to it. Resolves with its exit code. */
function forward(cli, args, env, proc) {
	return new Promise((resolve) => {
		const child = spawn(process.execPath, [cli, ...args], { stdio: "inherit", env: { ...env, POOLSHARK_NO_FORWARD: "1", POOLSHARK_GLOBAL_CLI: env.POOLSHARK_GLOBAL_CLI || proc.argv[1] } });
		const pass = (sig) => child.kill(sig);
		proc.on?.("SIGTERM", pass);
		proc.on?.("SIGINT", pass);
		child.on("exit", (code, sig) => {
			proc.off?.("SIGTERM", pass);
			proc.off?.("SIGINT", pass);
			resolve(code ?? (sig ? 1 : 0));
		});
	});
}
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(self)) await run();
