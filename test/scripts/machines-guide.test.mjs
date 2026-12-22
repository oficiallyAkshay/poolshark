/**
 * test/scripts/machines-guide.test.mjs: the guide of several machines (docs/several-machines.md) and the code agree (C-MCH-1 to C-MCH-4).
 * The run on two clean machines is scripts/acceptance-machines.mjs (`acceptance-machines.yml`); this test needs no docker.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { GUIDE, ORDER, SUBSTITUTIONS, heredoc, parseGuide, parseUnit, substitute } from "../../scripts/machines/guide.mjs";
import { HELP } from "../../src/cli.mjs";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const blocks = parseGuide();
const steps = blocks.filter((b) => b.step);
const text = fs.readFileSync(GUIDE, "utf8");

test("C-MCH-1 every step of the guide is run by CI in its own machine, once, and CI runs no step the guide lacks", () => {
	const ids = steps.map((b) => b.step);
	assert.equal(new Set(ids).size, ids.length, "a step id is used twice");
	for (const b of steps) assert.ok(["client", "server", "mac"].includes(b.on), `step ${b.step} names no machine`);
	const run = steps.filter((b) => b.on !== "mac").map((b) => `${b.on}:${b.step}`).sort();
	assert.deepEqual(ORDER.map((e) => `${e.on}:${e.step}`).sort(), run);
});

test("C-MCH-2 each stand-in of the run matches a line of the guide, so a changed line fails the run and not CI quietly", () => {
	for (const rule of SUBSTITUTIONS) assert.ok(steps.some((b) => substitute(b.body).used.includes(rule.name)), `no line of the guide matches the stand-in ${rule.name}`);
	for (const b of steps.filter((s) => /^(install|serve-install|install-claude|serve-install-claude)$/.test(s.step))) assert.ok(substitute(b.body).body !== b.body, `${b.step} has no stand-in`);
});

test("C-MCH-3 each command the guide runs exists, and each setting it writes loads", () => {
	const commands = new Set(["--version", ...[...HELP.matchAll(/poolshark (?:\[--config <file>\] )?([a-z][\w-]*|--version)/g)].map((m) => m[1])]);
	const flags = HELP;
	for (const b of steps.filter((s) => s.on !== "mac")) {
		for (const m of b.body.matchAll(/(?:^|\s)(?:\/\S+\/)?(?<!-u )poolshark (?:--config \S+ )?(--version|[a-z][\w-]*)((?: --[\w-]+)*)/gm)) {
			if (m[1] === "install") continue;
			assert.ok(commands.has(m[1]), `step ${b.step}: poolshark ${m[1]} is not a command`);
			for (const f of m[2].split(" ").filter(Boolean)) assert.ok(flags.includes(f), `step ${b.step}: ${f} is in no usage line`);
		}
	}
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "machines-guide-"));
	for (const id of ["one-config", "serve-config", "client-config"]) {
		const json = JSON.parse(heredoc(steps.find((s) => s.step === id).body.replaceAll("$SERVE_ADDRESS", "127.0.0.1")));
		const file = path.join(dir, `${id}.json`);
		fs.writeFileSync(file, JSON.stringify(json));
		const r = spawnSync(process.execPath, [path.join(repo, "src", "cli.mjs"), "--config", file, "status", "--pool-only", "--json"], { env: { ...process.env, POOLSHARK_STATE_DIR: path.join(dir, id), POOLSHARK_NO_FORWARD: "1", POOLSHARK_SERVICE_TOKEN: "made-up" }, encoding: "utf8" });
		assert.equal(r.stderr, "", `${id}: the settings do not load: ${r.stderr}`);
	}
	fs.rmSync(dir, { recursive: true, force: true });
});

test("C-MCH-4 the guide starts the service at boot on Linux and on a Mac, and says to keep it private and what its token allows", () => {
	const unit = parseUnit(heredoc(steps.find((s) => s.step === "serve-unit").body));
	assert.equal(unit.Service.Restart[0], "always");
	assert.equal(unit.Install.WantedBy[0], "multi-user.target");
	assert.match(unit.Service.ExecStart[0], /poolshark serve$/);
	assert.ok(steps.find((s) => s.step === "serve-install").body.includes(unit.Service.ExecStart[0].replace(/ serve$/, "").replace("/bin/poolshark", "")), "the unit starts a program that the install step does not make");
	assert.match(steps.find((s) => s.step === "serve-start").body, /systemctl enable --now poolshark/);
	const plist = blocks.find((b) => b.step === "mac-plist").body;
	const tags = [];
	for (const m of plist.matchAll(/<(\/?)([\w!?][^\s>/]*)[^>]*?(\/?)>/g)) {
		if (m[1]) assert.equal(tags.pop(), m[2], "the plist tags do not nest");
		else if (!m[3] && !/^[!?]/.test(m[2])) tags.push(m[2]);
	}
	assert.deepEqual(tags, []);
	for (const key of ["Label", "ProgramArguments", "RunAtLoad", "KeepAlive"]) assert.ok(plist.includes(`<key>${key}</key>`), key);
	assert.match(plist, /<string>serve<\/string>/);
	assert.match(blocks.find((b) => b.step === "mac-start").body, /launchctl load/);
	assert.match(text, /Keep the service on a private network|keep the service on a private network/i);
	assert.match(text, /A holder of the service token can/);
	for (const word of ["install", "token", "start at boot", "update", "stop and remove"]) assert.ok(text.toLowerCase().includes(word), word);
});
