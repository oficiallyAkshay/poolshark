#!/usr/bin/env node
/**
 * scripts/consumer-run.mjs: the consumer test. It packs this package into a tarball, installs the tarball offline into a
 * copy of a consumer project, and runs the consumer's own test suites on it. The consumer's folder is never changed.
 *
 *   node scripts/consumer-run.mjs --consumer <folder> [--test "<command>"] [--keep]
 *
 * --consumer  the consumer project's folder (also $POOLSHARK_CONSUMER); required
 * --test      the consumer's suite command, run in the copy (default: node --test)
 * --keep      leave the work folder in place and print its path
 *
 * Exit code: the suite's own code; 2 for a usage error; 1 when packing or installing fails.
 * Importing this file runs nothing; only running it as the command does.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
export const PACKAGE_DIR = path.resolve(here, "..");

const stamp = (msg) => `[${new Date().toISOString()}] ${msg}\n`;

/** Parse the flags. Returns { consumer, testCommand, keep } or { error }. */
export function parseArgs(argv, env = process.env) {
	const out = { consumer: env.POOLSHARK_CONSUMER || null, testCommand: "node --test", keep: false };
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--keep") out.keep = true;
		else if (a === "--consumer" || a === "--test") {
			if (argv[i + 1] === undefined) return { error: `${a} needs a value` };
			out[a === "--consumer" ? "consumer" : "testCommand"] = argv[++i];
		} else return { error: `unknown argument ${a}` };
	}
	if (!out.consumer) return { error: "--consumer <folder> is required" };
	return out;
}

/** A child `node --test` must not report into a parent test run that started this script, so that variable is dropped. */
function defaultRun(cmd, args, opts) {
	const env = { ...process.env };
	delete env.NODE_TEST_CONTEXT;
	return spawnSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env, ...opts });
}

/**
 * Pack, copy, install, test. `run(cmd, args, {cwd})` is injectable and returns { status, stdout, stderr }.
 * Returns { code, work, tarball, log }.
 */
export function consumerRun({ consumer, testCommand = "node --test", keep = false, packageDir = PACKAGE_DIR, run = defaultRun, tmp = os.tmpdir(), log = () => {} }) {
	if (!fs.existsSync(path.join(consumer, "package.json"))) return { code: 2, log: [`the consumer folder ${consumer} has no package.json`] };
	const lines = [];
	const say = (m) => (lines.push(m), log(m));
	const work = fs.mkdtempSync(path.join(tmp, "poolshark-consumer-"));
	const done = (code, extra = {}) => {
		if (!keep) fs.rmSync(work, { recursive: true, force: true });
		return { code, work: keep ? work : null, log: lines, ...extra };
	};
	say(`pack ${packageDir}`);
	const packed = run("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", work], { cwd: packageDir });
	if (packed.status !== 0) {
		say(`npm pack failed: ${String(packed.stderr).trim().slice(0, 300)}`);
		return done(1);
	}
	let name;
	try {
		name = JSON.parse(packed.stdout)[0].filename;
	} catch {
		say("npm pack printed no filename");
		return done(1);
	}
	const tarball = path.join(work, name);
	const copy = path.join(work, "consumer");
	say(`copy ${consumer}`);
	fs.cpSync(consumer, copy, { recursive: true, filter: (src) => path.basename(src) !== ".git" });
	say(`install ${name} offline`);
	const installed = run("npm", ["install", "--offline", "--no-audit", "--no-fund", "--ignore-scripts", tarball], { cwd: copy });
	if (installed.status !== 0) {
		say(`npm install failed: ${String(installed.stderr).trim().slice(0, 300)}`);
		return done(1, { tarball });
	}
	say(`run: ${testCommand}`);
	const [cmd, ...args] = testCommand.split(/\s+/).filter(Boolean);
	const suite = run(cmd, args, { cwd: copy });
	say(String(suite.stdout ?? "").trim().split("\n").slice(-12).join("\n"));
	if (suite.status !== 0) say(String(suite.stderr ?? "").trim().split("\n").slice(-12).join("\n"));
	return done(suite.status ?? 1, { tarball });
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
	const args = parseArgs(process.argv.slice(2));
	if (args.error) {
		process.stderr.write(stamp(`consumer-run: ${args.error}`));
		process.exit(2);
	}
	const r = consumerRun({ ...args, log: (m) => process.stdout.write(stamp(m)) });
	if (r.work) process.stdout.write(stamp(`kept ${r.work}`));
	process.exit(r.code);
}
