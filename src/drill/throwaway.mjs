/**
 * src/drill/throwaway.mjs: a throwaway version, for drills (test only). `put` installs a stand-in version in the local
 * version folder and puts it in service; `take` removes it and puts the earlier state back. Nothing here reaches npm or another
 * machine, and a real release is refused by itself: a throwaway version number is always 9999.<n>.<n>, a number no public
 * release has, and a folder that is not marked as a throwaway is never touched.
 */
import fs from "node:fs";
import path from "node:path";
import { writeState } from "../engine/state-file.mjs";
import { cliOf, readState } from "../update/index.mjs";

const THROWAWAY = /^9999\.\d{1,6}\.\d{1,6}$/;
const MARK = ".throwaway";
const STATE = (home) => path.join(home, "versions", "current.json");
const folder = (home, v) => path.join(home, "versions", v);

/** The fault in a throwaway version number, in words, or null. */
const throwawayFault = (v) => (THROWAWAY.test(String(v ?? "")) ? null : `${JSON.stringify(v ?? null)} is not a throwaway version: it must look like 9999.0.1, so a public release is never touched`);

/** Copies a folder of files through the state-file helper. */
function copyTree(from, to) {
	for (const e of fs.readdirSync(from, { withFileTypes: true })) {
		if (e.isDirectory()) copyTree(path.join(from, e.name), path.join(to, e.name));
		else if (e.isFile()) writeState(path.join(to, e.name), fs.readFileSync(path.join(from, e.name)));
	}
}

const save = (home, s) => writeState(STATE(home), `${JSON.stringify(s)}\n`);

/**
 * Puts version `v` in service. `broken` makes one that does not start. `root` is the running copy's folder (its source is
 * copied for a good one). Returns { ok, reason }.
 */
export function putThrowaway({ home, root, version, broken = false }) {
	const fault = throwawayFault(version);
	if (fault) return { ok: false, reason: fault };
	const dir = folder(home, version);
	if (fs.existsSync(dir) && !fs.existsSync(path.join(dir, MARK))) return { ok: false, reason: `${version} is a folder of a real install, not a throwaway: it is left alone` };
	fs.rmSync(dir, { recursive: true, force: true });
	const pkgDir = path.join(dir, "node_modules", "poolshark");
	writeState(path.join(dir, MARK), "throwaway\n");
	const own = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
	writeState(path.join(pkgDir, "package.json"), `${JSON.stringify({ ...own, version })}\n`);
	if (broken) writeState(path.join(pkgDir, "src", "cli.mjs"), "process.stderr.write('[poolshark] throwaway broken version\\n');\nprocess.exit(1);\n");
	else copyTree(path.join(root, "src"), path.join(pkgDir, "src"));
	const state = readState(home);
	const inService = state.current && state.current !== version ? state.current : state.previous;
	save(home, { ...state, current: version, previous: inService ?? null });
	return { ok: true, reason: `${version} (${broken ? "broken" : "good"}) is in service on this machine only; take it away with: poolshark throwaway take ${version}` };
}

/** Takes the throwaway `version` away; when it was in service, the version before it comes back. Returns { ok, reason }. */
export function takeThrowaway({ home, version }) {
	const fault = throwawayFault(version);
	if (fault) return { ok: false, reason: fault };
	const dir = folder(home, version);
	if (!fs.existsSync(path.join(dir, MARK))) return { ok: false, reason: fs.existsSync(dir) ? `${version} is a folder of a real install, not a throwaway: it is left alone` : `${version} is not put in place` };
	const state = readState(home);
	let next = state;
	if (state.current === version) {
		const back = state.previous && fs.existsSync(cliOf(home, state.previous)) ? state.previous : null;
		next = { ...state, current: back, previous: null };
	} else if (state.previous === version) next = { ...state, previous: null };
	next = { ...next, failed: next.failed.filter((f) => f !== version) };
	save(home, next);
	fs.rmSync(dir, { recursive: true, force: true });
	return { ok: true, reason: `${version} is taken away${state.current === version ? `; ${next.current ?? "the installed command"} is in service` : ""}` };
}
