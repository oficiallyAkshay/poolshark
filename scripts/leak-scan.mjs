#!/usr/bin/env node
/**
 * scripts/leak-scan.mjs: refuse private text. CI runs it on every pull request, on the files and on the packed file.
 *
 *   node scripts/leak-scan.mjs                 every file git tracks in this repository
 *   node scripts/leak-scan.mjs --package       the files inside the package `npm pack` makes
 *   node scripts/leak-scan.mjs <path>...       the named files and folders (`--package <folder>`: that folder's package)
 *
 * It screens for home paths, private host names, private network and mail addresses, and keys. A maintainer adds their
 * own words with POOLSHARK_PRIVATE_WORDS (a comma list, matched without case); that list never enters this repository.
 * A hit prints `<file>:<line>: <screen>` and never the text itself, since a CI log is public. Exit 0 clean, 1 on a hit.
 *
 * Known misses: a host name with no private suffix, an IPv6 address, a path written with URL escapes, and a key with no
 * known prefix. The maintainer's word list covers the names that matter to them.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const self = fileURLToPath(import.meta.url);
const root = path.join(path.dirname(self), "..");

// Placeholder names a guide may use in a home path, and the hosted CI runner's own.
const PLACEHOLDER_USERS = ["you", "me", "user", "username", "name", "someone", "nobody", "example", "runner"];
// Addresses that are private by range: 10/8, 172.16/12, 192.168/16, the shared range 100.64/10 and link-local 169.254/16.
const privateAddress = (a, b) => a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254);

/** Each screen: its name and `find(text)`, which answers the index of the first hit or -1. */
const byRegex = (re) => (text) => text.search(re);
export const SCREENS = Object.freeze([
	{ name: "a user's home folder", find: byRegex(new RegExp(`[\\\\/](?:Users|home)[\\\\/](?!(?:${PLACEHOLDER_USERS.join("|")})[\\\\/])[a-z][a-z0-9._-]*[\\\\/]`, "i")) },
	{ name: "a hidden state folder in a home path", find: byRegex(/(?:~|\$HOME|\/Users\/[^/\s]+|\/home\/[^/\s]+)\/\.(?!claude\b|config\b|local\b|cache\b|poolshark\b|npmrc\b|ssh\b)[a-z][\w-]*\//i) },
	{ name: "a private host name", find: byRegex(/(?<![\w./-])[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)*\.(?:local|internal|lan|corp|intranet|home\.arpa)\b(?!\.[a-z_$]|[\w(=-])/i) },
	{
		name: "a private network address",
		find: (text) => {
			for (const m of text.matchAll(/(?<![\d.])(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}(?![\d.])/g)) if (privateAddress(Number(m[1]), Number(m[2]))) return m.index;
			return -1;
		},
	},
	{ name: "a mail address", find: byRegex(/\b(?!git@|token@|noreply@)[\w.+-]+@(?!(?:[\w-]+\.)*example\.(?:com|org|net)\b|github\.com\b|users\.noreply\.github\.com\b|[\w.-]+\.invalid\b)[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}\b/i) },
	{ name: "a key", find: byRegex(/\b(?:sk-ant-[A-Za-z0-9_-]{20,}|sk-[A-Za-z0-9]{32,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|xox[abprs]-[A-Za-z0-9-]{10,}|lin_(?:api|oauth)_[A-Za-z0-9]{20,}|npm_[A-Za-z0-9]{30,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,})|-----BEGIN [A-Z ]*PRIVATE KEY-----/) },
]);

/** The maintainer's own words as screens, from the comma list. */
export function wordScreens(list) {
	const words = String(list ?? "").split(",").map((w) => w.trim()).filter(Boolean);
	return words.map((w, i) => ({ name: `private word ${i + 1}`, find: byRegex(new RegExp(w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i")) }));
}

/** The hits in one text: `[{ line, screen }]`, one per line and screen. */
export function scanText(text, screens = SCREENS) {
	const hits = [];
	text.split("\n").forEach((line, i) => {
		for (const s of screens) if (s.find(line) >= 0) hits.push({ line: i + 1, screen: s.name });
	});
	return hits;
}

function walk(p) {
	const st = fs.lstatSync(p);
	if (st.isSymbolicLink()) return [];
	if (!st.isDirectory()) return [p];
	return fs.readdirSync(p).filter((n) => n !== ".git" && n !== "node_modules").flatMap((n) => walk(path.join(p, n)));
}

/** The hits in the files under `base` (a folder, or one file), each `{ file, line, screen }` with `file` relative to it. A file's own name is screened too. */
export function scanFiles(files, base, screens = SCREENS) {
	const hits = [];
	for (const f of files) {
		const file = path.relative(base, f) || path.basename(f);
		for (const h of scanText(file, screens)) hits.push({ file, line: 0, screen: `${h.screen} (in the file name)` });
		// Every file is read as bytes, so a picture's metadata is screened as well.
		for (const h of scanText(fs.readFileSync(f, "latin1"), screens)) hits.push({ file, ...h });
	}
	return hits;
}

/** Pack the package in `dir` into a throwaway folder and return `{ files, base }` of what the packed file holds. */
export function packedFiles(dir) {
	const out = fs.mkdtempSync(path.join(os.tmpdir(), "leak-scan-"));
	const [{ filename }] = JSON.parse(execFileSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", out], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }));
	execFileSync("tar", ["-xzf", path.join(out, path.basename(filename)), "-C", out]);
	return { files: walk(path.join(out, "package")), base: path.join(out, "package"), cleanup: () => fs.rmSync(out, { recursive: true, force: true }) };
}

export function main(argv, { env = process.env, log = console.log } = {}) {
	const pack = argv.includes("--package");
	const paths = argv.filter((a) => a !== "--package");
	const bad = paths.find((a) => a.startsWith("-"));
	if (bad) {
		log(`leak scan: unknown argument ${bad}`);
		return 2;
	}
	const screens = [...SCREENS, ...wordScreens(env.POOLSHARK_PRIVATE_WORDS)];
	let set;
	if (pack) set = packedFiles(path.resolve(paths[0] ?? root));
	else if (paths.length > 0) set = { files: paths.flatMap((p) => walk(path.resolve(p))), base: paths.length === 1 ? path.resolve(paths[0]) : process.cwd() };
	else set = { files: execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean).map((f) => path.join(root, f)).filter((f) => fs.existsSync(f)), base: root };
	try {
		const hits = scanFiles(set.files, set.base, screens);
		for (const h of hits) log(`${h.file}:${h.line}: ${h.screen}`);
		log(`leak scan: ${set.files.length} files${pack ? " in the package" : ""}, ${hits.length} hit${hits.length === 1 ? "" : "s"}`);
		return hits.length > 0 ? 1 : 0;
	} finally {
		set.cleanup?.();
	}
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(self)) process.exitCode = main(process.argv.slice(2));
