import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { HELP, run } from "../../src/cli.mjs";
import { readMarks } from "../../src/engine/stand-in.mjs";
import { readState } from "../../src/update/index.mjs";
import { tmpDir } from "../support/tmp.mjs";

const NOW = Date.parse("2026-12-01T10:00:00Z");
const ROOT = path.resolve(import.meta.dirname, "..", "..");

function cli(argv, dir, deps = {}) {
	let out = "";
	let err = "";
	const proc = { argv: ["node", "poolshark", ...argv], env: { POOLSHARK_STATE_DIR: dir }, stdout: { write: (s, cb) => ((out += s), cb?.()) }, stderr: { write: (s) => (err += s) }, exitCode: undefined };
	return run(proc, { env: proc.env, now: () => NOW, ...deps }).then(() => ({ code: proc.exitCode, out, err }));
}
const setup = () => {
	const dir = tmpDir();
	fs.writeFileSync(path.join(dir, "config.json"), "{}\n");
	return dir;
};

test("help names the throwaway version commands and the stand-in claim", () => {
	for (const line of ["standin claim <account>", "throwaway put <9999.x.y> [--broken]", "throwaway take <9999.x.y>"]) assert.ok(HELP.includes(line), line);
});

test("a good throwaway version is put in service, then taken away", async () => {
	const dir = setup();
	const put = await cli(["throwaway", "put", "9999.0.1"], dir, { root: ROOT });
	assert.equal(put.code, 0, put.err);
	assert.equal(readState(dir).current, "9999.0.1");
	const pkg = JSON.parse(fs.readFileSync(path.join(dir, "versions", "9999.0.1", "node_modules", "poolshark", "package.json"), "utf8"));
	assert.equal(pkg.version, "9999.0.1");
	assert.ok(fs.existsSync(path.join(dir, "versions", "9999.0.1", "node_modules", "poolshark", "src", "cli.mjs")));
	const take = await cli(["throwaway", "take", "9999.0.1"], dir, { root: ROOT });
	assert.equal(take.code, 0, take.err);
	assert.equal(readState(dir).current, null);
	assert.equal(fs.existsSync(path.join(dir, "versions", "9999.0.1")), false);
});

test("a broken throwaway version does not start, and take puts the earlier state back", async () => {
	const dir = setup();
	await cli(["throwaway", "put", "9999.0.1"], dir, { root: ROOT });
	const put = await cli(["throwaway", "put", "9999.0.2", "--broken"], dir, { root: ROOT });
	assert.equal(put.code, 0, put.err);
	const cliFile = path.join(dir, "versions", "9999.0.2", "node_modules", "poolshark", "src", "cli.mjs");
	assert.equal(spawnSync(process.execPath, [cliFile], { encoding: "utf8" }).status, 1);
	// take runs although the broken version is in service: it is never forwarded.
	const take = await cli(["throwaway", "take", "9999.0.2"], dir, { root: ROOT });
	assert.equal(take.code, 0, take.err);
	assert.equal(readState(dir).current, "9999.0.1");
});

test("a throwaway command refuses a public release number and a real install folder", async () => {
	const dir = setup();
	for (const v of ["0.12.1", "1.0.0", "9999", "latest"]) {
		const r = await cli(["throwaway", "put", v], dir, { root: ROOT });
		assert.equal(r.code, 2, v);
		assert.equal(fs.existsSync(path.join(dir, "versions", v)), false);
	}
	assert.equal((await cli(["throwaway", "take", "0.12.0"], dir, { root: ROOT })).code, 2);
	fs.mkdirSync(path.join(dir, "versions", "9999.0.5"), { recursive: true });
	const real = await cli(["throwaway", "put", "9999.0.5"], dir, { root: ROOT });
	assert.equal(real.code, 2);
	assert.match(real.err, /real install/);
	assert.equal((await cli(["throwaway", "take", "9999.0.5"], dir, { root: ROOT })).code, 2);
	assert.ok(fs.existsSync(path.join(dir, "versions", "9999.0.5")));
});

test("a stand-in claim clears a stand-in limit and refuses a real account", async () => {
	const dir = setup();
	await cli(["standin", "full", "2", "--for", "5m"], dir);
	const refused = await cli(["standin", "claim", "3"], dir);
	assert.equal(refused.code, 2);
	assert.match(refused.err, /real account/);
	assert.deepEqual(readMarks(dir, NOW), { 2: NOW + 300_000 });
	const ok = await cli(["standin", "claim", "2"], dir);
	assert.equal(ok.code, 0, ok.err);
	assert.deepEqual(readMarks(dir, NOW), {});
	assert.equal((await cli(["standin", "claim"], dir)).code, 2);
});
