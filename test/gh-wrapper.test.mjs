// `poolshark gh install | remove` and the wrapper they write: which calls go to the lent token, which go to the login,
// the fallback on a refused read, GH_POOL=off, and the report of a rate-limit answer. The real gh and poolshark are two
// small shell scripts that write down how they were called.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { run } from "../src/cli.mjs";
import { doctorLines } from "../src/engine/doctor.mjs";
import { findGh, install, isWrapper, remove, repair, wrapperRow, wrapperScript, wrapperSettings, wrapperState } from "../src/gh-wrapper.mjs";

const FAKE_GH = `#!/bin/sh
# stands in for the real gh
printf '%s|%s\\n' "\${GH_TOKEN:-login}" "$*" >> "$CALLS"
if [ "$*" = "api rate_limit --jq .resources.core|\\"\\\\(.remaining) \\\\(.reset)\\"" ]; then echo "4999 1900000000"; exit 0; fi
if [ -n "\${GH_TOKEN:-}" ] && [ -n "\${REFUSE:-}" ]; then echo "half an answer"; echo "$REFUSE" >&2; exit 1; fi
echo "answer for \${GH_TOKEN:-login}"
`;
const FAKE_POOL = `#!/bin/sh
printf '%s\\n' "$*" >> "$POOL_CALLS"
case " $* " in *" lend "*)
  [ -n "\${NO_LEND:-}" ] && exit 3
  echo '{"app":"engine","secret":"tok-lent","lease":"lease-1","lease_ends_at":"2030-01-10T01:00:00.000Z"}' ;;
esac
exit 0
`;

/** A folder with a made-up real gh at bin/gh and a made-up poolshark; nothing installed yet. */
function box() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "poolshark-gh-"));
	fs.mkdirSync(path.join(dir, "bin"));
	fs.mkdirSync(path.join(dir, "tmp"));
	const bin = path.join(dir, "bin", "gh");
	const pool = path.join(dir, "poolshark");
	fs.writeFileSync(bin, FAKE_GH, { mode: 0o755 });
	fs.writeFileSync(pool, FAKE_POOL, { mode: 0o755 });
	const b = { dir, bin, real: path.join(dir, "bin", "gh-real"), pool, cache: path.join(dir, "token"), calls: path.join(dir, "calls"), poolCalls: path.join(dir, "pool-calls") };
	b.opts = { bin, poolshark: [pool, "--config", path.join(dir, "my config.json")], cache: b.cache, group: "github-reads" };
	b.lines = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n") : []);
	// The token's own budget read runs in the background: it is not a call the caller made.
	b.gh = () => b.lines(b.calls).filter((l) => !l.includes("api rate_limit --jq"));
	b.call = (args, env = {}) => {
		fs.rmSync(b.calls, { force: true });
		const r = spawnSync(bin, args, { encoding: "utf8", env: { PATH: "/usr/bin:/bin", TMPDIR: path.join(dir, "tmp"), CALLS: b.calls, POOL_CALLS: b.poolCalls, ...env } });
		return { code: r.status, out: r.stdout, err: r.stderr, gh: b.gh() };
	};
	return b;
}

const tree = (dir) => fs.readdirSync(dir).sort().map((f) => [f, fs.readFileSync(path.join(dir, f), "utf8"), fs.statSync(path.join(dir, f)).mode & 0o777]);

/** Waits for a line the wrapper writes in the background. The test's own time limit ends a wait that never comes true. */
async function seen(b, file, re) {
	while (!b.lines(file).some((l) => re.test(l))) await new Promise((r) => setTimeout(r, 20));
}

test("gh install keeps the real gh as gh-real and writes the wrapper; a second install changes nothing", () => {
	const b = box();
	assert.equal(wrapperState(b.bin), "not installed");
	const first = install(b.opts);
	assert.equal(first.changed, true);
	assert.equal(fs.readFileSync(b.real, "utf8"), FAKE_GH, "the real gh is beside the wrapper as gh-real");
	assert.ok(isWrapper(b.bin));
	assert.equal(fs.statSync(b.bin).mode & 0o777, 0o755);
	assert.equal(wrapperState(b.bin), "in place");
	const before = tree(path.dirname(b.bin));
	const second = install(b.opts);
	assert.equal(second.changed, false);
	assert.match(second.text, /already in place/);
	assert.deepEqual(tree(path.dirname(b.bin)), before, "a second install changes no file");
	assert.deepEqual(before.map((f) => f[0]), ["gh", "gh-real"], "no other file is left behind");
});

test("gh remove puts the real gh back and deletes the kept token; a second remove changes nothing", () => {
	const b = box();
	install(b.opts);
	b.call(["api", "repos/o/r"]);
	assert.ok(fs.existsSync(b.cache), "a routed read keeps the lent token");
	const first = remove(b.opts);
	assert.equal(first.changed, true);
	assert.deepEqual(tree(path.dirname(b.bin)), [["gh", FAKE_GH, 0o755]], "only the real gh is left, as gh");
	assert.equal(fs.existsSync(b.cache), false);
	const second = remove(b.opts);
	assert.equal(second.changed, false);
	assert.match(second.text, /not installed/);
	assert.deepEqual(tree(path.dirname(b.bin)), [["gh", FAKE_GH, 0o755]]);
});

/** A Homebrew layout: Cellar/gh/<version>/bin/gh, opt/gh -> ../Cellar/gh/<version>, and bin/gh -> ../Cellar/gh/<version>/bin/gh. */
function brewBox(version = "1.0") {
	const b = box();
	fs.rmSync(b.bin);
	b.brew = (v) => {
		fs.mkdirSync(path.join(b.dir, "Cellar", "gh", v, "bin"), { recursive: true });
		fs.writeFileSync(path.join(b.dir, "Cellar", "gh", v, "bin", "gh"), `${FAKE_GH}# ${v}\n`, { mode: 0o755 });
		fs.mkdirSync(path.join(b.dir, "opt"), { recursive: true });
		fs.rmSync(path.join(b.dir, "opt", "gh"), { force: true });
		fs.symlinkSync(`../Cellar/gh/${v}`, path.join(b.dir, "opt", "gh"));
	};
	// `brew upgrade gh`: the new version is installed and opt/gh moves to it; bin/gh is a real file (the wrapper), so the
	// link step reports a conflict and leaves it; cleanup then deletes the old version.
	b.upgrade = (from, to) => {
		b.brew(to);
		fs.rmSync(path.join(b.dir, "Cellar", "gh", from), { recursive: true });
	};
	b.brew(version);
	fs.symlinkSync(`../Cellar/gh/${version}/bin/gh`, b.bin);
	b.opt = path.join(b.dir, "opt", "gh", "bin", "gh");
	return b;
}

test("Homebrew: gh-real points at the opt link Homebrew keeps current, so gh still runs after brew upgrade and cleanup", () => {
	const b = brewBox("1.0");
	assert.equal(install(b.opts).changed, true);
	assert.equal(fs.readlinkSync(b.real), b.opt, "gh-real follows opt/gh, not one version");
	assert.ok(isWrapper(b.bin));
	b.upgrade("1.0", "2.0");
	assert.ok(isWrapper(b.bin), "the upgrade leaves the wrapper in place");
	assert.equal(wrapperState(b.bin), "in place");
	const r = b.call(["--version"]);
	assert.deepEqual([r.code, r.gh], [0, ["login|--version"]]);
	assert.equal(fs.readFileSync(b.real, "utf8"), `${FAKE_GH}# 2.0\n`, "gh-real is the new version");
	assert.match(install(b.opts).text, /already in place/);
});

test("Homebrew: a gh-real left on a deleted version is a doctor warning, and install points it at the opt link", () => {
	const b = brewBox("1.0");
	install(b.opts);
	// An install made before gh-real followed opt/gh kept the relative link to one version.
	fs.rmSync(b.real);
	fs.symlinkSync("../Cellar/gh/1.0/bin/gh", b.real);
	b.upgrade("1.0", "2.0");
	assert.equal(wrapperState(b.bin), "broken: gh-real does not run");
	const row = wrapperRow(b.bin);
	assert.equal(row.warn, true);
	assert.match(doctorLines({ checks: [row] }), /^warn gh: the gh wrapper at .* cannot run: .*gh-real does not run.*run `poolshark gh install`/);
	const fixed = install(b.opts);
	assert.equal(fixed.changed, true);
	assert.equal(fs.readlinkSync(b.real), b.opt);
	assert.equal(wrapperState(b.bin), "in place");
	assert.equal(b.call(["--version"]).code, 0);
	assert.equal(install(b.opts).changed, false);
});

test("Homebrew: a gh-real pinned to one gh version that still runs is a doctor warning, and repair runs install with the wrapper's own settings", () => {
	const b = brewBox("1.0");
	install(b.opts);
	const text = fs.readFileSync(b.bin, "utf8");
	// An install made before gh-real followed opt/gh: the link works today, and the next upgrade and cleanup break it.
	fs.rmSync(b.real);
	fs.symlinkSync("../Cellar/gh/1.0/bin/gh", b.real);
	assert.equal(wrapperState(b.bin), "pinned to one gh version");
	const row = wrapperRow(b.bin);
	assert.equal(row.warn, true);
	assert.match(doctorLines({ checks: [row] }), /^warn gh: the gh wrapper at .* works, but .*gh-real is pinned to one gh version \(.*Cellar\/gh\/1\.0\/bin\/gh\), which the next gh upgrade deletes; run `poolshark gh install`/);
	assert.deepEqual(wrapperSettings(text), { poolshark: b.opts.poolshark, cache: b.opts.cache, group: b.opts.group });
	const fixed = repair(b.bin);
	assert.equal(fixed.changed, true);
	assert.equal(fs.readlinkSync(b.real), b.opt);
	assert.equal(fs.readFileSync(b.bin, "utf8"), text, "repair keeps the wrapper's poolshark, cache and group");
	assert.equal(wrapperState(b.bin), "in place");
	assert.equal(repair(b.bin).changed, false);
	b.upgrade("1.0", "2.0");
	assert.equal(b.call(["--version"]).code, 0, "a repaired gh still runs after the upgrade and cleanup");
	assert.equal(repair(null), null);
	fs.writeFileSync(b.bin, "#!/bin/sh\n# poolshark: keeps gh-real\nexec gh-real \"$@\"\n", { mode: 0o755 });
	assert.equal(repair(b.bin), null, "a hand-placed wrapper has no settings to install with");
	assert.equal(wrapperSettings("#!/bin/sh\n"), null);
});

test("wrapperSettings reads a poolshark path, cache and group that hold spaces and quotes", () => {
	const opts = { real: "/x/gh-real", poolshark: ["/a b/it's poolshark", "--config", "/c d/my 'conf'.json"], cache: "/e f/to'ken", group: "github-reads" };
	const { real, ...rest } = opts;
	assert.deepEqual(wrapperSettings(wrapperScript(opts)), rest);
});

test("a gh that is a link outside Homebrew becomes a gh-real link to the absolute path it resolves to; a broken one is refused", () => {
	const b = box();
	const lib = path.join(b.dir, "lib");
	fs.mkdirSync(lib);
	fs.renameSync(b.bin, path.join(lib, "gh"));
	fs.symlinkSync("../lib/gh", b.bin);
	assert.equal(install(b.opts).changed, true);
	assert.equal(fs.readlinkSync(b.real), path.join(lib, "gh"));
	assert.equal(b.call(["--version"]).code, 0);
	fs.rmSync(path.join(lib, "gh"));
	assert.equal(wrapperState(b.bin), "broken: gh-real does not run");
	assert.throws(() => install(b.opts), /gh-real does not run; put the real gh there first/);
	assert.ok(isWrapper(b.bin), "a refused install leaves the wrapper");
});

test("the doctor row tells every state, and install and remove refuse what they cannot do safely", () => {
	const b = box();
	assert.match(wrapperRow(b.bin).detail, /is not installed at/);
	assert.equal(wrapperRow(b.bin).warn, undefined);
	assert.match(wrapperRow(null).detail, /no gh found on PATH/);
	assert.match(wrapperRow(path.join(b.dir, "none", "gh")).detail, /no gh found on PATH/);
	assert.throws(() => install({ ...b.opts, bin: null }), /no gh found on PATH; name it with --bin/);
	assert.throws(() => install({ ...b.opts, bin: path.join(b.dir, "bin", "other") }), /does not exist/);
	assert.equal(remove({ bin: null }).changed, false);
	assert.equal(remove({ bin: path.join(b.dir, "bin", "other") }).changed, false);
	install(b.opts);
	fs.writeFileSync(b.bin, FAKE_GH, { mode: 0o755 });
	assert.equal(wrapperState(b.bin), "removed by a gh upgrade", "a package manager that writes gh again");
	assert.match(wrapperRow(b.bin).detail, /a gh upgrade removed the gh wrapper .*run `poolshark gh install`/);
	assert.equal(wrapperRow(b.bin).warn, true);
	install(b.opts);
	fs.rmSync(b.real);
	assert.equal(wrapperState(b.bin), "broken: gh-real is missing");
	assert.equal(wrapperRow(b.bin).warn, true);
	assert.match(wrapperRow(b.bin).detail, /cannot run: .*gh-real is missing/);
	assert.throws(() => install(b.opts), /is a wrapper but .*gh-real is missing/);
	assert.throws(() => remove(b.opts), /gh-real is missing, so the real gh cannot be put back/);
	assert.ok(isWrapper(b.bin), "a refused remove leaves the wrapper");
});

test("a hand-placed wrapper in another shell is replaced by install, and its gh-real is kept", () => {
	const b = box();
	fs.renameSync(b.bin, b.real);
	fs.writeFileSync(b.bin, '#!/usr/bin/env bash\n# reads go to a poolshark token\nexec "$(dirname "$0")/gh-real" "$@"\n', { mode: 0o755 });
	assert.equal(wrapperState(b.bin), "in place");
	assert.equal(install(b.opts).changed, true);
	assert.equal(fs.readFileSync(b.real, "utf8"), FAKE_GH, "the real gh is not overwritten by the old wrapper");
	assert.equal(install(b.opts).changed, false);
	assert.equal(b.call(["api", "repos/o/r"]).out, "answer for tok-lent\n");
});

test("findGh gives the first program named gh on PATH, never a folder", () => {
	const b = box();
	const empty = path.join(b.dir, "empty");
	fs.mkdirSync(path.join(empty, "gh"), { recursive: true });
	assert.equal(findGh([empty, path.dirname(b.bin)].join(path.delimiter)), b.bin);
	assert.equal(findGh(empty), null);
	assert.equal(findGh(""), null);
});

test("wrapper: a REST read of a repository, run view and run list go to the lent token, lent once and kept", async () => {
	const b = box();
	install(b.opts);
	const reads = [["api", "repos/o/r"], ["api", "/repos/o/r/pulls", "--paginate"], ["api", "-H", "Accept: application/vnd.github+json", "repos/o/r", "--jq", ".name"], ["api", "--jq=.name", "-i", "repos/o/r/commits/main"], ["run", "view", "5", "--json", "status"], ["run", "list", "--limit", "3"]];
	for (const args of reads) {
		const r = b.call(args);
		assert.deepEqual(r.gh, [`tok-lent|${args.join(" ")}`], args.join(" "));
		assert.deepEqual([r.code, r.out, r.err], [0, "answer for tok-lent\n", ""], args.join(" "));
	}
	// The budget of the lent token is told to the pool, in the background, once.
	await seen(b, b.poolCalls, /^--config .* report /);
	assert.deepEqual(b.lines(b.poolCalls), [`--config ${path.join(b.dir, "my config.json")} lend github-reads`, `--config ${path.join(b.dir, "my config.json")} report lease-1 --remaining 4999 --reset-at 1900000000`]);
	assert.equal(fs.statSync(b.cache).mode & 0o777, 0o600, "the kept token is readable by its owner only");
	assert.deepEqual(fs.readdirSync(path.join(b.dir, "tmp")), [], "no temporary file is left");
});

test("wrapper: a call with a token or host set, a write flag, graphql, rate_limit, pr, auth or any other command goes to the real gh with the login, unchanged", () => {
	const b = box();
	install(b.opts);
	const byArgs = [
		["api", "-X", "POST", "repos/o/r/issues"],
		["api", "-XDELETE", "repos/o/r/issues/1"],
		["api", "--method", "PATCH", "repos/o/r"],
		["api", "--method=PUT", "repos/o/r/topics"],
		["api", "repos/o/r/issues", "-f", "title=a b"],
		["api", "repos/o/r/issues", "-F", "n=1"],
		["api", "repos/o/r/issues", "--field", "n=1"],
		["api", "repos/o/r/issues", "--raw-field", "t=x"],
		["api", "repos/o/r/issues", "--input", "body.json"],
		["api", "--hostname", "git.example.invalid", "repos/o/r"],
		["api", "graphql", "-f", "query={viewer{login}}"],
		["api", "graphql"],
		["api", "rate_limit"],
		["api", "user"],
		["api", "-H", "repos/o/r", "user"],
		["pr", "list"],
		["pr", "view", "7", "--json", "title"],
		["auth", "status"],
		["run", "watch", "5"],
		["run", "rerun", "5"],
		["issue", "list"],
		["--version"],
		[],
	];
	for (const args of byArgs) {
		const r = b.call(args);
		assert.deepEqual(r.gh, [`login|${args.join(" ")}`], args.join(" "));
		assert.deepEqual([r.code, r.out], [0, "answer for login\n"], args.join(" "));
	}
	const read = ["api", "repos/o/r"];
	assert.deepEqual(b.call(read, { GH_TOKEN: "mine" }).gh, ["mine|api repos/o/r"], "GH_TOKEN is passed on as it is");
	for (const env of [{ GITHUB_TOKEN: "mine" }, { GH_ENTERPRISE_TOKEN: "mine" }, { GH_HOST: "git.example.invalid" }]) assert.deepEqual(b.call(read, env).gh, ["login|api repos/o/r"], Object.keys(env)[0]);
	assert.deepEqual(b.lines(b.poolCalls), [], "no token was lent for any of them");
	assert.equal(fs.existsSync(b.cache), false);
});

test("wrapper: arguments with spaces and quotes reach gh as they were given", () => {
	const b = box();
	install(b.opts);
	fs.writeFileSync(b.real, '#!/bin/sh\nfor a in "$@"; do printf \'<%s>\' "$a"; done\n', { mode: 0o755 });
	const args = ["api", "repos/o/r", "--jq", '.[] | "a b" + .name', "-H", "X: it's"];
	assert.equal(b.call(args).out, args.map((a) => `<${a}>`).join(""));
	assert.equal(b.call(["pr", "view", "a b"]).out, "<pr><view><a b>");
});

test("wrapper: GH_POOL=off sends a read to the real gh with the login and lends nothing", () => {
	const b = box();
	install(b.opts);
	const r = b.call(["api", "repos/o/r"], { GH_POOL: "off" });
	assert.deepEqual(r.gh, ["login|api repos/o/r"]);
	assert.equal(r.out, "answer for login\n");
	assert.deepEqual(b.lines(b.poolCalls), []);
});

test("wrapper: a read the lent token is refused runs again with the login, and only the login's answer is printed", () => {
	const b = box();
	install(b.opts);
	const r = b.call(["api", "repos/o/private"], { REFUSE: "gh: Not Found (HTTP 404)" });
	assert.deepEqual(r.gh, ["tok-lent|api repos/o/private", "login|api repos/o/private"]);
	assert.deepEqual([r.code, r.out, r.err], [0, "answer for login\n", ""]);
	assert.ok(fs.existsSync(b.cache), "a refused read keeps the token for the next read");
	assert.ok(!b.lines(b.poolCalls).some((l) => /--remaining 0/.test(l)), "a refusal that is no rate limit is not told as one");
	assert.deepEqual(fs.readdirSync(path.join(b.dir, "tmp")), []);
});

test("wrapper: a rate-limit answer is told to the pool with report, the token is dropped and the read runs with the login", () => {
	const b = box();
	install(b.opts);
	const r = b.call(["run", "list"], { REFUSE: "gh: API rate limit exceeded for installation (HTTP 403)" });
	assert.deepEqual(r.gh, ["tok-lent|run list", "login|run list"]);
	assert.equal(r.out, "answer for login\n");
	const zero = b.lines(b.poolCalls).filter((l) => /--remaining 0/.test(l));
	assert.equal(zero.length, 1);
	assert.match(zero[0], /^--config .* report lease-1 --remaining 0 --reset-at \d{10}$/);
	assert.equal(fs.existsSync(b.cache), false, "the next read asks the pool for another App");
});

test("wrapper: when the pool lends nothing the read runs with the login, and the pool is not asked again for a minute", () => {
	const b = box();
	install(b.opts);
	for (let i = 0; i < 2; i++) {
		const r = b.call(["api", "repos/o/r"], { NO_LEND: "1" });
		assert.deepEqual(r.gh, ["login|api repos/o/r"]);
		assert.equal(r.out, "answer for login\n");
	}
	assert.equal(b.lines(b.poolCalls).filter((l) => / lend /.test(l)).length, 1);
});

test("wrapper: with a terminal on standard output a read goes to the real gh with the login", (t) => {
	const b = box();
	install(b.opts);
	const env = { PATH: "/usr/bin:/bin", TMPDIR: path.join(b.dir, "tmp"), CALLS: b.calls, POOL_CALLS: b.poolCalls };
	// `script` gives the wrapper a terminal; its arguments differ between the BSD and the util-linux program.
	const args = process.platform === "linux" ? ["-qec", `'${b.bin}' api repos/o/r`, "/dev/null"] : ["-q", "/dev/null", b.bin, "api", "repos/o/r"];
	const r = spawnSync("script", args, { encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"] });
	if (r.error?.code === "ENOENT") return t.skip("no `script` program on this machine to give a terminal");
	assert.deepEqual(b.gh(), ["login|api repos/o/r"], r.stderr);
	assert.deepEqual(b.lines(b.poolCalls), []);
});

function fakeProc(argv, env) {
	const p = { argv: ["node", "poolshark", ...argv], env, out: "", err: "", exitCode: undefined };
	p.stdout = { write: (t, cb) => ((p.out += t), cb?.()) };
	p.stderr = { write: (t) => (p.err += t) };
	p.stdin = { isTTY: true };
	p.once = () => {};
	p.removeListener = () => {};
	return p;
}

test("poolshark gh install and gh remove: the command finds gh on PATH, the wrapper calls this poolshark with its --config, and each is safe to run twice", async () => {
	const b = box();
	const state = path.join(b.dir, "state");
	fs.mkdirSync(state);
	const config = path.join(b.dir, "config.json");
	fs.writeFileSync(config, "{}");
	fs.writeFileSync(path.join(state, "linear-pools.json"), JSON.stringify({ groups: { "github-reads": ["READS_APP"], "github-other": ["OTHER_APP"] } }));
	const env = { POOLSHARK_STATE_DIR: state, PATH: path.dirname(b.bin) };
	const cli = async (...argv) => {
		const proc = fakeProc(argv, env);
		const code = await run(proc, { env });
		return { code, out: proc.out, err: proc.err };
	};
	const first = await cli("--config", config, "gh", "install");
	assert.deepEqual([first.code, first.err], [0, ""]);
	assert.match(first.out, /^the gh wrapper is in place at .*bin\/gh; the real gh is .*gh-real\n$/);
	const text = fs.readFileSync(b.bin, "utf8");
	assert.ok(text.includes(`pool() { '${path.resolve("poolshark")}' '--config' '${config}' "$@"; }`), "the wrapper calls the poolshark that installed it, with its config file");
	assert.ok(text.includes(`CACHE='${path.join(state, "gh-wrapper-token")}'`));
	assert.ok(text.includes("pool lend 'github-reads'"));
	const second = await cli("--config", config, "gh", "install");
	assert.deepEqual([second.code, second.out], [0, `the gh wrapper is already in place at ${b.bin}\n`]);
	assert.equal(fs.readFileSync(b.bin, "utf8"), text);
	const doctor = await cli("doctor", "--json");
	assert.deepEqual(JSON.parse(doctor.out).checks.filter((c) => c.name === "gh").map((c) => [c.ok, c.detail]), [[true, `the gh wrapper is in place at ${b.bin}`]]);
	const gone = await cli("gh", "remove");
	assert.deepEqual([gone.code, gone.out], [0, `the real gh is back at ${b.bin}\n`]);
	assert.equal(fs.readFileSync(b.bin, "utf8"), FAKE_GH);
	const again = await cli("gh", "remove");
	assert.deepEqual([again.code, again.out], [0, `the gh wrapper is not installed at ${b.bin}\n`]);
	assert.match((await cli("doctor")).out, /^ok {3}gh: the gh wrapper is not installed at /m);
	const named = await cli("gh", "install", "--bin", b.bin, "--group", "github-other");
	assert.equal(named.code, 0, named.err);
	assert.ok(fs.readFileSync(b.bin, "utf8").includes("pool lend 'github-other'"));
});

test("poolshark update and tick run gh install again for a wrapper in place, so a gh-real pinned to one gh version is repaired", async () => {
	const b = brewBox("1.0");
	const state = path.join(b.dir, "state");
	fs.mkdirSync(state);
	fs.writeFileSync(path.join(state, "linear-pools.json"), JSON.stringify({ groups: { "github-reads": ["READS_APP"] } }));
	const env = { POOLSHARK_STATE_DIR: state, PATH: path.dirname(b.bin) };
	const cli = async (...argv) => {
		const proc = fakeProc(argv, env);
		const code = await run(proc, { env, updateExec: async () => ({ code: 0, stdout: "[]", stderr: "" }) });
		return { code, out: proc.out, err: proc.err };
	};
	assert.equal((await cli("gh", "install")).code, 0);
	const pin = () => {
		fs.rmSync(b.real);
		fs.symlinkSync("../Cellar/gh/1.0/bin/gh", b.real);
		assert.equal(wrapperState(b.bin), "pinned to one gh version");
	};
	pin();
	const up = await cli("update", "--json");
	assert.equal(up.code, 0, up.err);
	assert.match(JSON.parse(up.out).gh, /^the gh wrapper is in place at /);
	assert.equal(fs.readlinkSync(b.real), b.opt);
	assert.equal(JSON.parse((await cli("update", "--json")).out).gh, undefined, "a second update changes nothing");
	assert.equal(JSON.parse((await cli("update", "--check", "--json")).out).gh, undefined);
	pin();
	assert.equal(JSON.parse((await cli("tick", "--dry-run", "--json")).out).gh, undefined, "a dry run changes nothing");
	assert.equal(wrapperState(b.bin), "pinned to one gh version");
	const tick = JSON.parse((await cli("tick", "--json")).out);
	assert.match(tick.gh, /^the gh wrapper is in place at /);
	assert.equal(wrapperState(b.bin), "in place");
	pin();
	assert.match((await cli("update")).out, /\ngh: the gh wrapper is in place at .*\n$/, "plain update names the repair on its own line");
	fs.rmSync(path.join(b.dir, "opt", "gh"));
	fs.rmSync(b.real);
	fs.symlinkSync("../Cellar/gh/0.9/bin/gh", b.real);
	const broken = JSON.parse((await cli("tick", "--json")).out);
	const fault = broken.warnings.filter((w) => w.kind === "gh-wrapper-not-repaired");
	assert.equal(fault.length, 1, "a repair that cannot run is a tick warning, never a failed tick");
	assert.match(fault[0].detail, /^gh wrapper not repaired: .*bin\/gh is a wrapper but .*gh-real/);
});

test("poolshark gh: a missing or unknown word, an unknown flag, a group name that is not a GitHub group and a group with no app in the group file exit 2 with the usage line and change nothing", async () => {
	const b = box();
	const env = { POOLSHARK_STATE_DIR: path.join(b.dir, "state"), PATH: path.dirname(b.bin) };
	for (const [argv, why] of [[["gh"], /gh needs install or remove/], [["gh", "upgrade"], /unknown argument upgrade/], [["gh", "install", "--nope"], /unknown argument --nope/], [["gh", "remove", "--group", "github-reads"], /unknown argument --group/], [["gh", "install", "--group", "pages"], /--group must be a GitHub App group/]]) {
		const proc = fakeProc(argv, env);
		assert.equal(await run(proc, { env }), 2, argv.join(" "));
		assert.match(proc.err, why, argv.join(" "));
		assert.match(proc.err, /^usage: poolshark gh install /m, argv.join(" "));
		assert.equal(proc.out, "");
		assert.deepEqual(tree(path.dirname(b.bin)), [["gh", FAKE_GH, 0o755]], argv.join(" "));
	}
	const empty = fakeProc(["gh", "install"], env);
	assert.equal(await run(empty, { env }), 2, "no group file: a clean machine's gh is left as it is");
	assert.match(empty.err, /^\[poolshark\] gh install: the group github-reads holds no GitHub App, so the gh wrapper is not installed; name its apps in .*linear-pools\.json first \(docs\/github-reads\.md\)\n/);
	assert.deepEqual(tree(path.dirname(b.bin)), [["gh", FAKE_GH, 0o755]]);
	fs.mkdirSync(env.POOLSHARK_STATE_DIR, { recursive: true });
	fs.writeFileSync(path.join(env.POOLSHARK_STATE_DIR, "linear-pools.json"), JSON.stringify({ groups: { "github-reads": ["READS_APP"] } }));
	const none = fakeProc(["gh", "install"], { ...env, PATH: "" });
	assert.equal(await run(none, { env: none.env }), 1);
	assert.match(none.err, /gh failed: no gh found on PATH; name it with --bin/);
});
