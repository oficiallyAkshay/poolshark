// `poolshark gh install | remove` and the wrapper they write: which calls go to the lent token, which go to the login,
// the fallback on a refused read, GH_POOL=off, and the report of a rate-limit answer. The real gh and poolshark are two
// small shell scripts that write down how they were called.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { run } from "../src/cli.mjs";
import { readCalls } from "../src/gh-calls.mjs";
import { doctorLines } from "../src/engine/doctor.mjs";
import { findGh, install, isWrapper, loginProfile, realOf, remove, repair, wrapperChecks, wrapperRow, wrapperScript, wrapperSettings, wrapperState } from "../src/gh-wrapper.mjs";
import { tmpDir } from "./support/tmp.mjs";

const FAKE_GH = `#!/bin/sh
# stands in for the real gh
printf '%s|%s\\n' "\${GH_TOKEN:-login}" "$*" >> "$CALLS"
case "$*" in "api rate_limit --jq"*) echo "\${REST_LEFT:-4999} 1900000000 \${GQL_LEFT:-100} 1900000500"; exit 0 ;; esac
if [ -n "\${FAIL_PUT:-}" ] && [ -z "\${GH_TOKEN:-}" ]; then case "$*" in "api -X PUT"*) echo "gh: boom (HTTP 422)" >&2; exit 1 ;; esac; fi
if [ -n "\${GH_TOKEN:-}" ] && [ -n "\${EXIT_RC:-}" ]; then echo "checks table"; echo "\${EXIT_ERR:-}" >&2; exit "$EXIT_RC"; fi
if [ -n "\${GH_TOKEN:-}" ] && [ -n "\${REFUSE:-}" ]; then echo "\${REFUSE_OUT:-half an answer}"; echo "$REFUSE" >&2; exit 1; fi
echo "answer for \${GH_TOKEN:-login}"
`;
const FAKE_POOL = `#!/bin/sh
printf '%s\\n' "$*" >> "$POOL_CALLS"
case " $* " in *" lend "*)
  [ -n "\${SPENT_UNTIL:-}" ] && { echo "no app can lend in github-reads: every app is spent until later (until_epoch=$SPENT_UNTIL)" >&2; exit 3; }
  [ -n "\${NO_LEND:-}" ] && exit 3
  echo '{"app":"engine","secret":"tok-lent","lease":"lease-1","lease_ends_at":"2030-01-10T01:00:00.000Z"}' ;;
esac
exit 0
`;

/** A folder with a made-up real gh at bin/gh, the wrapper's own folder pool-bin and a made-up poolshark; nothing installed yet. */
function box() {
	const dir = tmpDir("poolshark-gh");
	fs.mkdirSync(path.join(dir, "bin"));
	fs.mkdirSync(path.join(dir, "tmp"));
	const bin = path.join(dir, "bin", "gh");
	const pool = path.join(dir, "poolshark");
	const wdir = path.join(dir, "pool-bin");
	fs.writeFileSync(bin, FAKE_GH, { mode: 0o755 });
	fs.writeFileSync(pool, FAKE_POOL, { mode: 0o755 });
	const b = { dir, bin, wdir, wrap: path.join(wdir, "gh"), real: path.join(dir, "bin", "gh-real"), pool, cache: path.join(dir, "token"), calls: path.join(dir, "calls"), poolCalls: path.join(dir, "pool-calls"), brewCalls: path.join(dir, "brew-calls") };
	b.PATH = [wdir, path.dirname(bin)].join(path.delimiter);
	b.at = { PATH: b.PATH, dir: wdir };
	b.opts = { bin, dir: wdir, poolshark: [pool, "--config", path.join(dir, "my config.json")], cache: b.cache, group: "github-reads", run: (file, args) => (fs.appendFileSync(b.brewCalls, `${file} ${args.join(" ")}\n`), { status: 0, stderr: "" }) };
	b.lines = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n") : []);
	// The token's own budget read runs in the background: it is not a call the caller made.
	b.gh = () => b.lines(b.calls).filter((l) => !l.includes("api rate_limit --jq"));
	b.call = (args, env = {}) => {
		fs.rmSync(b.calls, { force: true });
		const r = spawnSync(b.wrap, args, { encoding: "utf8", env: { PATH: "/usr/bin:/bin", TMPDIR: path.join(dir, "tmp"), CALLS: b.calls, POOL_CALLS: b.poolCalls, ...env } });
		return { code: r.status, out: r.stdout, err: r.stderr, gh: b.gh() };
	};
	// The earlier layout: the wrapper written in the place of gh, the real gh kept beside it as gh-real.
	b.oldLayout = (real = null) => {
		if (real) relinkTo(b.real, real);
		else fs.renameSync(b.bin, b.real);
		fs.rmSync(b.bin, { force: true });
		fs.writeFileSync(b.bin, wrapperScript({ real: b.real, poolshark: [pool], cache: b.cache, group: "github-reads" }), { mode: 0o755 });
	};
	return b;
}

function relinkTo(file, target) {
	fs.rmSync(file, { force: true });
	fs.symlinkSync(target, file);
}

const tree = (dir) => fs.readdirSync(dir).sort().map((f) => [f, fs.readFileSync(path.join(dir, f), "utf8"), fs.statSync(path.join(dir, f)).mode & 0o777]);

/** Waits for a line the wrapper writes in the background. The test's own time limit ends a wait that never comes true. */
async function seen(b, file, re) {
	while (!b.lines(file).some((l) => re.test(l))) await new Promise((r) => setTimeout(r, 20));
}

test("gh install writes the wrapper in its own folder and leaves the real gh where it is; a second install changes nothing", () => {
	const b = box();
	assert.equal(wrapperState(b.at), "not installed");
	const first = install(b.opts);
	assert.equal(first.changed, true);
	assert.deepEqual(tree(path.dirname(b.bin)), [["gh", FAKE_GH, 0o755]], "the real gh's folder is not touched");
	assert.ok(isWrapper(b.wrap));
	assert.equal(realOf(b.wrap), b.bin, "the wrapper runs the real gh by its own path");
	assert.equal(realOf(path.join(b.dir, "none")), null);
	assert.equal(fs.statSync(b.wrap).mode & 0o777, 0o755);
	assert.equal(wrapperState(b.at), "in place");
	const before = tree(b.wdir);
	const second = install(b.opts);
	assert.equal(second.changed, false);
	assert.match(second.text, /already in place/);
	assert.deepEqual(tree(b.wdir), before, "a second install changes no file");
	assert.deepEqual(before.map((f) => f[0]), ["gh"], "no other file is left behind");
});

test("gh remove deletes the wrapper and the kept token; a second remove changes nothing", () => {
	const b = box();
	install(b.opts);
	b.call(["api", "repos/o/r"]);
	assert.ok(fs.existsSync(b.cache), "a routed read keeps the lent token");
	const first = remove(b.opts);
	assert.equal(first.changed, true);
	assert.deepEqual(tree(b.wdir), []);
	assert.deepEqual(tree(path.dirname(b.bin)), [["gh", FAKE_GH, 0o755]]);
	assert.equal(fs.existsSync(b.cache), false);
	const second = remove(b.opts);
	assert.equal(second.changed, false);
	assert.match(second.text, /not installed/);
});

/** A Homebrew layout: Cellar/gh/<version>/bin/gh, opt/gh -> ../Cellar/gh/<version>, and bin/gh -> ../Cellar/gh/<version>/bin/gh. */
function brewBox(version = "1.0") {
	const b = box();
	fs.rmSync(b.bin);
	b.brew = (v) => {
		fs.mkdirSync(path.join(b.dir, "Cellar", "gh", v, "bin"), { recursive: true });
		fs.writeFileSync(path.join(b.dir, "Cellar", "gh", v, "bin", "gh"), `${FAKE_GH}# ${v}\n`, { mode: 0o755 });
		fs.mkdirSync(path.join(b.dir, "opt"), { recursive: true });
		relinkTo(path.join(b.dir, "opt", "gh"), `../Cellar/gh/${v}`);
	};
	// `brew upgrade gh` with the earlier layout: the new version is installed and opt/gh moves to it; bin/gh is a file (the
	// wrapper), so the link step fails and leaves it; cleanup then deletes the old version.
	b.failedUpgrade = (from, to) => {
		b.brew(to);
		fs.rmSync(path.join(b.dir, "Cellar", "gh", from), { recursive: true });
	};
	// `brew upgrade gh` when bin/gh is Homebrew's own link: the link step moves it to the new version.
	b.upgrade = (from, to) => {
		b.failedUpgrade(from, to);
		relinkTo(b.bin, `../Cellar/gh/${to}/bin/gh`);
	};
	b.brew(version);
	fs.symlinkSync(`../Cellar/gh/${version}/bin/gh`, b.bin);
	b.opt = path.join(b.dir, "opt", "gh", "bin", "gh");
	return b;
}

test("Homebrew: install leaves bin/gh as Homebrew's own link, so brew upgrade gh links the new version and the wrapper runs it", () => {
	const b = brewBox("1.0");
	assert.equal(install(b.opts).changed, true);
	assert.equal(fs.readlinkSync(b.bin), "../Cellar/gh/1.0/bin/gh", "the path Homebrew owns is untouched");
	assert.equal(fs.existsSync(b.real), false, "no gh-real beside it");
	b.upgrade("1.0", "2.0");
	assert.equal(wrapperState(b.at), "in place");
	const r = b.call(["--version"]);
	assert.deepEqual([r.code, r.gh], [0, ["login|--version"]]);
	assert.equal(fs.readFileSync(realOf(b.wrap), "utf8"), `${FAKE_GH}# 2.0\n`, "the wrapper runs the new version");
	assert.match(install(b.opts).text, /already in place/);
	assert.deepEqual(b.lines(b.brewCalls), [], "brew is not run when nothing of the earlier layout is there");
});

test("Homebrew: install moves a wrapper of the earlier layout, puts Homebrew's relative link back at bin/gh and runs brew link gh", () => {
	const b = brewBox("1.0");
	fs.writeFileSync(path.join(b.dir, "bin", "brew"), "#!/bin/sh\n", { mode: 0o755 });
	b.oldLayout(b.opt);
	b.failedUpgrade("1.0", "2.0");
	assert.equal(wrapperState(b.at), "old layout");
	const row = wrapperRow(b.at);
	assert.equal(row.warn, true);
	assert.match(doctorLines({ checks: [row] }), /^warn gh: the gh wrapper at .*bin\/gh is in the place of gh, so a gh upgrade cannot link gh; run `poolshark gh install` to move it to .*pool-bin\/gh/);
	const moved = install(b.opts);
	assert.equal(moved.changed, true);
	assert.match(moved.text, /Homebrew's links for gh are back/);
	assert.equal(fs.readlinkSync(b.bin), "../Cellar/gh/2.0/bin/gh", "bin/gh is Homebrew's own link to the version opt/gh names");
	assert.equal(fs.existsSync(b.real), false);
	assert.deepEqual(b.lines(b.brewCalls), [`${path.join(b.dir, "bin", "brew")} link gh`]);
	assert.equal(wrapperState(b.at), "in place");
	assert.equal(b.call(["--version"]).code, 0);
	assert.equal(install(b.opts).changed, false);
	assert.equal(b.lines(b.brewCalls).length, 1, "a second install runs brew no more");
});

test("Homebrew: a gh-real of the earlier layout left on a deleted version is moved to the version opt/gh names; a failed brew link is named", () => {
	const b = brewBox("1.0");
	fs.writeFileSync(path.join(b.dir, "bin", "brew"), "#!/bin/sh\n", { mode: 0o755 });
	b.oldLayout("../Cellar/gh/1.0/bin/gh");
	b.failedUpgrade("1.0", "2.0");
	const moved = install({ ...b.opts, run: () => ({ status: 1, stderr: "Error: made-up link fault\nmore" }) });
	assert.match(moved.text, /`brew link gh` failed, so run it yourself: Error: made-up link fault$/);
	assert.equal(fs.readlinkSync(b.bin), "../Cellar/gh/2.0/bin/gh");
	assert.equal(wrapperState(b.at), "in place");
});

test("repair runs install with the wrapper's own settings: an earlier-layout wrapper moves, one pinned to one gh version runs the gh on PATH", () => {
	const b = brewBox("1.0");
	fs.writeFileSync(path.join(b.dir, "bin", "brew"), "#!/bin/sh\n", { mode: 0o755 });
	assert.equal(repair(b.at), null, "no wrapper: nothing to repair");
	b.oldLayout(b.opt);
	const settings = wrapperSettings(fs.readFileSync(b.bin, "utf8"));
	assert.deepEqual(settings, { poolshark: [b.pool], cache: b.cache, group: "github-reads" });
	b.failedUpgrade("1.0", "2.0");
	const moved = repair({ ...b.at, run: b.opts.run });
	assert.equal(moved.changed, true);
	assert.equal(fs.readlinkSync(b.bin), "../Cellar/gh/2.0/bin/gh");
	assert.equal(wrapperState(b.at), "in place");
	assert.deepEqual(wrapperSettings(fs.readFileSync(b.wrap, "utf8")), settings, "repair keeps the wrapper's poolshark, cache and group");
	assert.equal(repair(b.at).changed, false);
	// A wrapper named to one version with --bin: it runs today, and the next upgrade and cleanup delete it.
	install({ ...b.opts, bin: path.join(b.dir, "Cellar", "gh", "2.0", "bin", "gh") });
	assert.equal(wrapperState(b.at), "pinned to one gh version");
	const row = wrapperRow(b.at);
	assert.equal(row.warn, true);
	assert.match(doctorLines({ checks: [row] }), /^warn gh: the gh wrapper at .*pool-bin\/gh works, but it runs .*Cellar\/gh\/2\.0\/bin\/gh, pinned to one gh version, which the next gh upgrade deletes; run `poolshark gh install`/);
	assert.equal(repair(b.at).changed, true);
	assert.equal(realOf(b.wrap), b.bin);
	assert.equal(wrapperState(b.at), "in place");
	b.upgrade("2.0", "3.0");
	assert.equal(b.call(["--version"]).code, 0, "a repaired wrapper still runs after the upgrade and cleanup");
	fs.writeFileSync(b.wrap, "#!/bin/sh\n# poolshark: keeps gh-real\nexec gh-real \"$@\"\n", { mode: 0o755 });
	assert.equal(repair(b.at), null, "a hand-placed wrapper has no settings to install with");
	assert.equal(wrapperSettings("#!/bin/sh\n"), null);
});

test("wrapperSettings reads a poolshark path, cache and group that hold spaces and quotes", () => {
	const opts = { real: "/x/gh", poolshark: ["/a b/it's poolshark", "--config", "/c d/my 'conf'.json"], cache: "/e f/to'ken", group: "github-reads" };
	const { real, ...rest } = opts;
	assert.deepEqual(wrapperSettings(wrapperScript(opts)), rest);
});

test("outside Homebrew: install moves a wrapper of the earlier layout and gives its gh-real back to gh, a link or a program", () => {
	const b = box();
	b.oldLayout();
	assert.equal(install(b.opts).changed, true);
	assert.deepEqual(tree(path.dirname(b.bin)), [["gh", FAKE_GH, 0o755]]);
	assert.equal(realOf(b.wrap), b.bin);
	const l = box();
	const lib = path.join(l.dir, "lib");
	fs.mkdirSync(lib);
	fs.renameSync(l.bin, path.join(lib, "gh"));
	l.oldLayout(path.join(lib, "gh"));
	install(l.opts);
	assert.equal(fs.readlinkSync(l.bin), path.join(lib, "gh"));
	assert.equal(l.call(["--version"]).code, 0);
	assert.deepEqual(l.lines(l.brewCalls), []);
});

test("remove works for both layouts: it gives an earlier-layout gh-real back to gh and deletes a wrapper in its own folder", () => {
	const b = brewBox("1.0");
	b.oldLayout(b.opt);
	const r = remove(b.opts);
	assert.equal(r.changed, true);
	assert.equal(fs.readlinkSync(b.bin), "../Cellar/gh/1.0/bin/gh");
	assert.equal(fs.existsSync(b.real), false);
	assert.equal(remove(b.opts).changed, false);
	const c = box();
	c.oldLayout();
	fs.rmSync(c.real);
	assert.throws(() => remove(c.opts), /gh-real is missing, so the real gh cannot be put back/);
	assert.ok(isWrapper(c.bin), "a refused remove leaves the wrapper");
});

test("the doctor row tells every state, and install refuses what it cannot do safely", () => {
	const b = box();
	assert.match(wrapperRow(b.at).detail, /is not installed; gh is /);
	assert.equal(wrapperRow(b.at).warn, undefined);
	assert.match(wrapperRow({ PATH: "", dir: b.wdir }).detail, /no gh found on PATH/);
	assert.throws(() => install({ ...b.opts, bin: null }), /no gh found on PATH; name it with --bin/);
	assert.throws(() => install({ ...b.opts, bin: path.join(b.dir, "bin", "other") }), /does not exist/);
	install(b.opts);
	assert.throws(() => install({ ...b.opts, bin: b.wrap }), /is a gh wrapper, not the real gh/);
	assert.equal(wrapperState({ PATH: path.dirname(b.bin), dir: b.wdir }), "not first on PATH");
	assert.match(wrapperRow({ PATH: path.dirname(b.bin), dir: b.wdir }).detail, /the gh wrapper is at .*pool-bin\/gh, but .*bin\/gh comes first on PATH; put .*pool-bin ahead of it on PATH/);
	assert.match(wrapperRow(b.at).detail, /^the gh wrapper is in place at .*pool-bin\/gh; the real gh is .*bin\/gh$/);
	fs.rmSync(b.bin);
	assert.equal(wrapperState(b.at), "broken: the real gh does not run");
	assert.equal(wrapperRow(b.at).warn, true);
	assert.match(wrapperRow(b.at).detail, /cannot run: the real gh .*bin\/gh does not run; run `poolshark gh install`/);
	const old = box();
	old.oldLayout();
	fs.rmSync(old.real);
	fs.writeFileSync(old.real, "", { mode: 0o644 });
	assert.throws(() => install(old.opts), /gh-real does not run, so the real gh cannot be put back/);
	fs.rmSync(old.real);
	assert.throws(() => install(old.opts), /is a gh wrapper, not the real gh/, "a wrapper with no gh-real beside it is never taken for the real gh");
});

test("a gh-real of the earlier layout beside a gh a package manager wrote again is a doctor warning, and install deletes it", () => {
	const b = box();
	fs.writeFileSync(b.real, FAKE_GH, { mode: 0o755 });
	assert.equal(wrapperState(b.at), "removed by a gh upgrade");
	assert.equal(wrapperRow(b.at).warn, true);
	assert.match(wrapperRow(b.at).detail, /a gh upgrade removed the gh wrapper .*run `poolshark gh install` to put it in .*pool-bin\/gh/);
	install(b.opts);
	assert.deepEqual(tree(path.dirname(b.bin)), [["gh", FAKE_GH, 0o755]]);
	assert.equal(wrapperState(b.at), "in place");
});

test("a hand-placed wrapper in another shell is moved by install, and its gh-real becomes gh again", () => {
	const b = box();
	fs.renameSync(b.bin, b.real);
	fs.writeFileSync(b.bin, '#!/usr/bin/env bash\n# reads go to a poolshark token\nexec "$(dirname "$0")/gh-real" "$@"\n', { mode: 0o755 });
	assert.equal(wrapperState(b.at), "old layout");
	assert.equal(install(b.opts).changed, true);
	assert.deepEqual(tree(path.dirname(b.bin)), [["gh", FAKE_GH, 0o755]], "the real gh is not overwritten by the old wrapper");
	assert.equal(install(b.opts).changed, false);
	assert.equal(b.call(["api", "repos/o/r"]).out, "answer for tok-lent\n");
});

test("install names the PATH line to add when the wrapper's folder is not ahead of the real gh's folder", () => {
	const b = box();
	const hint = install({ ...b.opts, PATH: path.dirname(b.bin) }).text;
	assert.match(hint, /; put .*pool-bin ahead of .*bin on PATH, for example with export PATH=".*pool-bin:\$PATH" in your shell profile$/);
	assert.doesNotMatch(install({ ...b.opts, PATH: b.PATH }).text, /ahead of/);
	assert.match(install({ ...b.opts, PATH: [path.dirname(b.bin), b.wdir].join(path.delimiter) }).text, /ahead of/);
});

test("findGh gives the first program named gh on PATH, never a folder, and passes over the wrapper's own folder", () => {
	const b = box();
	const empty = path.join(b.dir, "empty");
	fs.mkdirSync(path.join(empty, "gh"), { recursive: true });
	assert.equal(findGh([empty, path.dirname(b.bin)].join(path.delimiter)), b.bin);
	assert.equal(findGh(empty), null);
	assert.equal(findGh(""), null);
	install(b.opts);
	assert.equal(findGh(b.PATH), b.wrap);
	assert.equal(findGh(b.PATH, b.wdir), b.bin);
	assert.equal(findGh(`${b.wdir}/${path.delimiter}${path.dirname(b.bin)}`, b.wdir), b.bin, "the same folder spelled with a slash");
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
	assert.deepEqual(b.lines(b.poolCalls), [`--config ${path.join(b.dir, "my config.json")} lend github-reads`, `--config ${path.join(b.dir, "my config.json")} report lease-1 --remaining 100 --reset-at 1900000500`]);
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
		["pr", "list", "--author", "@me"],
		["pr", "view", "7", "--json", "viewerCanUpdate"],
		["pr", "status"],
		["pr", "merge", "7"],
		["pr", "create"],
		["api", "graphql", "-f", "query=mutation { addComment }"],
		["api", "graphql", "-f", "query=query { Viewer { login } }"],
		["api", "graphql", "-f", "query={ search(query: \"involves:@me\") { issueCount } }"],
		["api", "graphql", "-F", "query=@q.graphql"],
		["api", "graphql", "--input", "q.json"],
		["api", "graphql", "-X", "POST", "-f", "query={ repository { id } }"],
		["api", "graphql", "-f", "owner=o"],
		["pr", "update-branch", "7", "--rebase"],
		["pr", "update-branch", "feature-branch"],
		["pr", "update-branch"],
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

test("wrapper: pr view, list, checks and diff and a GraphQL query go to the lent token", () => {
	const b = box();
	install(b.opts);
	const routed = [
		["pr", "view", "7", "--json", "state"],
		["pr", "list", "--state", "open"],
		["pr", "checks", "7"],
		["pr", "diff", "7"],
		["api", "graphql", "-f", "query={ repository(owner: \"o\", name: \"r\") { id } }"],
		["api", "graphql", "-f", "query=query($n: Int!) { repository { pullRequest(number: $n) { state } } }", "-F", "n=7", "--jq", ".data"],
	];
	for (const args of routed) {
		const r = b.call(args);
		assert.deepEqual(r.gh, [`tok-lent|${args.join(" ")}`], args.join(" "));
		assert.deepEqual([r.code, r.out], [0, "answer for tok-lent\n"], args.join(" "));
	}
	assert.equal(b.lines(b.poolCalls).filter((l) => / lend /.test(l)).length, 1, "lent once");
});

test("wrapper: with the login's GraphQL budget spent, a pull request's state and checks are still read", () => {
	const b = box();
	install(b.opts);
	// A stand-in login: any call with the login that reaches GraphQL answers with the budget error.
	fs.writeFileSync(b.bin, FAKE_GH.replace('echo "answer for', 'if [ -z "${GH_TOKEN:-}" ]; then echo "gh: API rate limit already exceeded for user ID 1. (HTTP 403)" >&2; echo "GraphQL budget spent" >&2; exit 1; fi\necho "answer for'), { mode: 0o755 });
	for (const args of [["pr", "view", "7", "--json", "state"], ["pr", "checks", "7", "--json", "state"]]) {
		const r = b.call(args);
		assert.deepEqual([r.code, r.out], [0, "answer for tok-lent\n"], args.join(" "));
		assert.deepEqual(r.gh, [`tok-lent|${args.join(" ")}`]);
	}
});

test("wrapper: pr checks that exits 1 or 8 is an answer and is not asked again with the login; a refusal is", () => {
	const b = box();
	install(b.opts);
	for (const rc of ["1", "8"]) {
		const r = b.call(["pr", "checks", "7"], { EXIT_RC: rc });
		assert.deepEqual(r.gh, ["tok-lent|pr checks 7"], `exit ${rc}`);
		assert.deepEqual([r.code, r.out], [Number(rc), "checks table\n"]);
	}
	const refused = b.call(["pr", "checks", "7"], { EXIT_RC: "1", EXIT_ERR: "GraphQL: Could not resolve to a Repository with the name 'o/p'. (HTTP 404)" });
	assert.deepEqual(refused.gh, ["tok-lent|pr checks 7", "login|pr checks 7"], "a repository the app cannot see is asked again with the login");
	const limited = b.call(["pr", "checks", "7"], { EXIT_RC: "1", EXIT_ERR: "API rate limit exceeded (HTTP 403)" });
	assert.deepEqual(limited.gh, ["tok-lent|pr checks 7", "login|pr checks 7"]);
	// Another pr read that fails is asked again with the login.
	assert.deepEqual(b.call(["pr", "view", "7"], { EXIT_RC: "1", EXIT_ERR: "boom" }).gh, ["tok-lent|pr view 7", "login|pr view 7"]);
});

test("wrapper: pr update-branch with no --rebase goes over REST with the login and falls back to gh when REST refuses", () => {
	const b = box();
	install(b.opts);
	const cases = [
		[["pr", "update-branch", "7"], "api -X PUT repos/{owner}/{repo}/pulls/7/update-branch"],
		[["pr", "update-branch", "7", "-R", "o/r"], "api -X PUT repos/o/r/pulls/7/update-branch"],
		[["pr", "update-branch", "7", "--repo=o/r"], "api -X PUT repos/o/r/pulls/7/update-branch"],
		[["pr", "update-branch", "https://github.com/o/r/pull/7"], "api -X PUT repos/o/r/pulls/7/update-branch"],
	];
	for (const [args, call] of cases) {
		const r = b.call(args);
		assert.deepEqual(r.gh, [`login|${call}`], args.join(" "));
		assert.equal(r.code, 0);
		assert.match(r.err, /branch update scheduled/);
	}
	const failed = b.call(["pr", "update-branch", "7"], { FAIL_PUT: "1" });
	assert.deepEqual(failed.gh, ["login|api -X PUT repos/{owner}/{repo}/pulls/7/update-branch", "login|pr update-branch 7"]);
	assert.deepEqual(b.lines(b.poolCalls), [], "no token was lent");
});

test("wrapper: arguments with spaces and quotes reach gh as they were given", () => {
	const b = box();
	install(b.opts);
	fs.writeFileSync(b.bin, '#!/bin/sh\nfor a in "$@"; do printf \'<%s>\' "$a"; done\n', { mode: 0o755 });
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

test("wrapper: a rate-limit refusal rests the App until its reset only when its budget is used up, else for one minute", () => {
	const until = (env) => {
		const b = box();
		install(b.opts);
		b.call(["run", "list"], { REFUSE: "gh: You have exceeded a secondary rate limit (HTTP 403)", ...env });
		return Number(/--remaining 0 --reset-at (\d+)$/.exec(b.lines(b.poolCalls).find((l) => /--remaining 0/.test(l)))[1]);
	};
	const start = Math.floor(Date.now() / 1000), left = until({}) - start;
	assert.ok(left >= 59 && left <= 90, `an App with calls left rests about a minute, not ${left} s`);
	assert.equal(until({ REST_LEFT: "0" }), 1900000000);
	assert.equal(until({ GQL_LEFT: "0" }), 1900000500);
});

test("wrapper: an answer that only holds the words is no rate limit", () => {
	const b = box();
	install(b.opts);
	b.call(["api", "repos/o/r"], { REFUSE: "gh: Not Found (HTTP 404)", REFUSE_OUT: "a page about a rate limit" });
	assert.ok(!b.lines(b.poolCalls).some((l) => /--remaining 0/.test(l)));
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

test("poolshark gh install and gh remove: the command finds the real gh on PATH past the wrapper's folder, the wrapper calls this poolshark with its --config, and each is safe to run twice", async () => {
	const b = box();
	const state = path.join(b.dir, "state");
	fs.mkdirSync(state);
	const config = path.join(b.dir, "config.json");
	fs.writeFileSync(config, "{}");
	fs.writeFileSync(path.join(state, "linear-pools.json"), JSON.stringify({ groups: { "github-reads": ["READS_APP"], "github-other": ["OTHER_APP"] } }));
	const wrap = path.join(state, "bin", "gh");
	const env = { POOLSHARK_STATE_DIR: state, PATH: [path.join(state, "bin"), path.dirname(b.bin)].join(path.delimiter) };
	const cli = async (...argv) => {
		const proc = fakeProc(argv, env);
		const code = await run(proc, { env, home: b.dir });
		return { code, out: proc.out, err: proc.err };
	};
	const first = await cli("--config", config, "gh", "install");
	assert.deepEqual([first.code, first.err], [0, ""]);
	assert.equal(first.out, `the gh wrapper is in place at ${wrap}; the real gh is ${b.bin}\n`);
	const text = fs.readFileSync(wrap, "utf8");
	assert.ok(text.includes(`pool() { '${path.resolve("poolshark")}' '--config' '${config}' "$@"; }`), "the wrapper calls the poolshark that installed it, with its config file");
	assert.ok(text.includes(`CACHE='${path.join(state, "gh-wrapper-token")}'`));
	assert.ok(text.includes(`REAL='${b.bin}'`));
	assert.ok(text.includes("pool lend 'github-reads'"));
	assert.equal(fs.readFileSync(b.bin, "utf8"), FAKE_GH, "the real gh is not touched");
	const second = await cli("--config", config, "gh", "install");
	assert.deepEqual([second.code, second.out], [0, `the gh wrapper is already in place at ${wrap}\n`]);
	assert.equal(fs.readFileSync(wrap, "utf8"), text);
	const doctor = await cli("doctor", "--json");
	assert.deepEqual(JSON.parse(doctor.out).checks.filter((c) => c.name === "gh").slice(0, 1).map((c) => [c.ok, c.detail]), [[true, `the gh wrapper is in place at ${wrap}; the real gh is ${b.bin}`]]);
	const gone = await cli("gh", "remove");
	assert.deepEqual([gone.code, gone.out], [0, `the gh wrapper is removed; gh is ${b.bin}\n`]);
	assert.equal(fs.existsSync(wrap), false);
	assert.equal(fs.readFileSync(b.bin, "utf8"), FAKE_GH);
	const again = await cli("gh", "remove");
	assert.deepEqual([again.code, again.out], [0, "the gh wrapper is not installed\n"]);
	assert.match((await cli("doctor")).out, /^ok {3}gh: the gh wrapper is not installed; gh is /m);
	const named = await cli("gh", "install", "--bin", b.bin, "--group", "github-other");
	assert.equal(named.code, 0, named.err);
	assert.ok(fs.readFileSync(wrap, "utf8").includes("pool lend 'github-other'"));
});

test("poolshark update and tick run gh install again for a wrapper in place, so a wrapper of the earlier layout moves out of Homebrew's path", async () => {
	const b = brewBox("1.0");
	const state = path.join(b.dir, "state");
	fs.mkdirSync(state);
	fs.writeFileSync(path.join(state, "linear-pools.json"), JSON.stringify({ groups: { "github-reads": ["READS_APP"] } }));
	const wrap = path.join(state, "bin", "gh");
	const env = { POOLSHARK_STATE_DIR: state, PATH: [path.join(state, "bin"), path.dirname(b.bin)].join(path.delimiter) };
	const cli = async (...argv) => {
		const proc = fakeProc(argv, env);
		const code = await run(proc, { env, home: b.dir, updateExec: async () => ({ code: 0, stdout: "[]", stderr: "" }) });
		return { code, out: proc.out, err: proc.err };
	};
	const old = () => {
		fs.rmSync(wrap, { force: true });
		b.oldLayout(b.opt);
		assert.equal(wrapperState({ PATH: env.PATH, dir: path.dirname(wrap) }), "old layout");
	};
	old();
	const up = await cli("update", "--json");
	assert.equal(up.code, 0, up.err);
	assert.match(JSON.parse(up.out).gh, /^the gh wrapper is in place at /);
	assert.equal(fs.readlinkSync(b.bin), "../Cellar/gh/1.0/bin/gh");
	assert.ok(isWrapper(wrap));
	assert.equal(JSON.parse((await cli("update", "--json")).out).gh, undefined, "a second update changes nothing");
	assert.equal(JSON.parse((await cli("update", "--check", "--json")).out).gh, undefined);
	old();
	assert.equal(JSON.parse((await cli("tick", "--dry-run", "--json")).out).gh, undefined, "a dry run changes nothing");
	assert.ok(isWrapper(b.bin));
	assert.match(JSON.parse((await cli("tick", "--json")).out).gh, /^the gh wrapper is in place at /);
	assert.equal(wrapperState({ PATH: env.PATH, dir: path.dirname(wrap) }), "in place");
	old();
	assert.match((await cli("update")).out, /\ngh: the gh wrapper is in place at .*\n$/, "plain update names the repair on its own line");
	old();
	fs.rmSync(path.join(b.dir, "opt", "gh"));
	fs.rmSync(path.join(b.dir, "Cellar"), { recursive: true });
	const broken = JSON.parse((await cli("tick", "--json")).out);
	const fault = broken.warnings.filter((w) => w.kind === "gh-wrapper-not-repaired");
	assert.equal(fault.length, 1, "a repair that cannot run is a tick warning, never a failed tick");
	assert.match(fault[0].detail, /^gh wrapper not repaired: .*gh-real does not run, so the real gh cannot be put back/);
});

test("poolshark gh: a missing or unknown word, an unknown flag, a group name that is not a GitHub group and a group with no app in the group file exit 2 with the usage line and change nothing", async () => {
	const b = box();
	const env = { POOLSHARK_STATE_DIR: path.join(b.dir, "state"), PATH: path.dirname(b.bin) };
	for (const [argv, why] of [[["gh"], /gh needs install, remove, calls or check/], [["gh", "upgrade"], /unknown argument upgrade/], [["gh", "install", "--nope"], /unknown argument --nope/], [["gh", "remove", "--group", "github-reads"], /unknown argument --group/], [["gh", "install", "--group", "pages"], /--group must be a GitHub App group/]]) {
		const proc = fakeProc(argv, env);
		assert.equal(await run(proc, { env, home: b.dir }), 2, argv.join(" "));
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

/** The PATH a login shell has once it read `profile`, started with `PATH`. */
const loginPATH = (profile, PATH) => spawnSync("/bin/sh", ["-c", '. "$1"; printf %s "$PATH"', "sh", profile], { encoding: "utf8", env: { PATH } }).stdout;

test("loginProfile names the file each login shell reads: zsh .zprofile (in ZDOTDIR when set), bash the profile it reads first, sh .profile; none for fish or no home", () => {
	const home = tmpDir("poolshark-home");
	assert.equal(loginProfile({ HOME: home, SHELL: "/bin/zsh" }), path.join(home, ".zprofile"));
	assert.equal(loginProfile({ HOME: home, SHELL: "/bin/zsh", ZDOTDIR: path.join(home, "z") }), path.join(home, "z", ".zprofile"));
	assert.equal(loginProfile({ HOME: home, SHELL: "/bin/bash" }), path.join(home, ".profile"));
	fs.writeFileSync(path.join(home, ".bash_login"), "");
	assert.equal(loginProfile({ HOME: home, SHELL: "/usr/local/bin/bash" }), path.join(home, ".bash_login"));
	fs.writeFileSync(path.join(home, ".bash_profile"), "");
	assert.equal(loginProfile({ HOME: home, SHELL: "/bin/bash" }), path.join(home, ".bash_profile"));
	assert.equal(loginProfile({ HOME: home, SHELL: "/bin/sh" }), path.join(home, ".profile"));
	assert.equal(loginProfile({ HOME: home }), path.join(home, ".profile"));
	assert.equal(loginProfile({ HOME: home, SHELL: "/opt/homebrew/bin/fish" }), null);
	assert.equal(loginProfile({ SHELL: "/bin/zsh" }), null);
});

test("install puts the wrapper's folder first on PATH with one marked line at the end of the login profile, after Homebrew's line; remove deletes only that line", () => {
	const b = box();
	const profile = path.join(b.dir, "home", ".zprofile");
	fs.mkdirSync(path.dirname(profile));
	const before = `# my profile\nexport PATH="${path.dirname(b.bin)}:$PATH"`;
	fs.writeFileSync(profile, before);
	const shell = path.join("/usr/bin");
	const first = install({ ...b.opts, PATH: shell, profile });
	assert.equal(first.changed, true);
	assert.match(first.text, /; .*\.zprofile puts .*pool-bin first on PATH for each new login shell$/);
	assert.doesNotMatch(first.text, /ahead of/, "no hand step is named");
	const lines = fs.readFileSync(profile, "utf8").split("\n");
	assert.deepEqual(lines.slice(0, 2), before.split("\n"), "the profile's own lines stay as they were");
	assert.equal(lines[2], `export PATH='${b.wdir}':"$PATH" # added by poolshark gh install; poolshark gh remove deletes it`);
	assert.equal(lines.length, 4, "one line, and the file ends with a new line");
	assert.equal(loginPATH(profile, shell).split(path.delimiter)[0], b.wdir, "a login shell finds the wrapper's folder first, ahead of the real gh's");
	assert.equal(wrapperState({ PATH: loginPATH(profile, shell), dir: b.wdir }), "in place");
	const text = fs.readFileSync(profile, "utf8");
	assert.deepEqual([install({ ...b.opts, PATH: shell, profile }).changed, fs.readFileSync(profile, "utf8")], [false, text], "a second install changes nothing");
	const gone = remove({ bin: b.bin, dir: b.wdir, cache: b.cache, profile });
	assert.match(gone.text, /; the PATH line in .*\.zprofile is deleted$/);
	assert.equal(fs.readFileSync(profile, "utf8"), `${before}\n`, "remove leaves the profile as it was before install, with its last line ended");
	assert.equal(remove({ bin: b.bin, dir: b.wdir, cache: b.cache, profile }).changed, false, "a second remove changes nothing");
	// A profile that does not exist yet is made with the one line.
	const fresh = path.join(b.dir, "home", ".profile");
	install({ ...b.opts, PATH: shell, profile: fresh });
	assert.equal(fs.readFileSync(fresh, "utf8"), `export PATH='${b.wdir}':"$PATH" # added by poolshark gh install; poolshark gh remove deletes it\n`);
});

test("repair moves a wrapper of the earlier layout only when the new one comes first on PATH: with no profile it keeps the old layout, with one it writes the line and moves", () => {
	const b = box();
	b.oldLayout();
	const shell = path.dirname(b.bin);
	assert.throws(() => repair({ PATH: shell, dir: b.wdir }), /the gh wrapper at .*bin\/gh is kept in the place of gh until .*pool-bin comes first on PATH/);
	assert.ok(isWrapper(b.bin), "gh still goes through the wrapper of the earlier layout");
	assert.equal(fs.existsSync(b.wrap), false);
	const profile = path.join(b.dir, ".zprofile");
	const moved = repair({ PATH: shell, dir: b.wdir, profile });
	assert.equal(moved.changed, true);
	assert.equal(isWrapper(b.bin), false, "the real gh is back at bin/gh");
	assert.equal(wrapperState({ PATH: loginPATH(profile, shell), dir: b.wdir }), "in place", "a new login shell runs the wrapper in its own folder");
});

test("poolshark gh install writes the login profile line, every command puts the wrapper first on PATH for what it starts, doctor tells the shell's own PATH, and gh remove deletes the line", async () => {
	const b = box();
	const state = path.join(b.dir, "state");
	const home = path.join(b.dir, "home");
	fs.mkdirSync(state);
	fs.mkdirSync(home);
	fs.writeFileSync(path.join(state, "linear-pools.json"), JSON.stringify({ groups: { "github-reads": ["READS_APP"] } }));
	const wrapDir = path.join(state, "bin");
	const shell = { POOLSHARK_STATE_DIR: state, HOME: home, SHELL: "/bin/zsh", PATH: path.dirname(b.bin) };
	const cli = async (...argv) => {
		const env = { ...shell };
		const proc = fakeProc(argv, env);
		const code = await run(proc, { env, home });
		return { code, out: proc.out, err: proc.err, PATH: env.PATH };
	};
	const before = await cli("doctor", "--json");
	assert.equal(before.PATH, shell.PATH, "with no wrapper, PATH is left as it was");
	const first = await cli("gh", "install");
	assert.deepEqual([first.code, first.err], [0, ""]);
	assert.equal(first.out, `the gh wrapper is in place at ${path.join(wrapDir, "gh")}; the real gh is ${b.bin}; ${path.join(home, ".zprofile")} puts ${wrapDir} first on PATH for each new login shell\n`);
	assert.equal(wrapperState({ PATH: loginPATH(path.join(home, ".zprofile"), shell.PATH), dir: wrapDir }), "in place");
	const doctor = await cli("doctor", "--json");
	assert.equal(doctor.PATH, [wrapDir, shell.PATH].join(path.delimiter), "the jobs and ticks this command starts find the wrapper first");
	assert.match(JSON.parse(doctor.out).checks.find((c) => c.name === "gh").detail, /comes first on PATH; put .* ahead of it on PATH: `poolshark gh install` adds that line to your login shell profile, then open a new shell$/, "doctor tells the PATH of the shell that ran it");
	assert.equal((await cli("gh", "install")).out, `the gh wrapper is already in place at ${path.join(wrapDir, "gh")}\n`);
	const gone = await cli("gh", "remove");
	assert.equal(gone.out, `the gh wrapper is removed; gh is ${b.bin}; the PATH line in ${path.join(home, ".zprofile")} is deleted\n`);
	assert.equal(fs.readFileSync(path.join(home, ".zprofile"), "utf8"), "");
	assert.equal((await cli("doctor", "--json")).PATH, shell.PATH);
});

test("the merge step is off unless install names a caller: gh pr merge runs with the login and no lend", () => {
	const b = box();
	install(b.opts);
	assert.ok(!fs.readFileSync(b.wrap, "utf8").includes("MERGE_CALLER"));
	const r = b.call(["pr", "merge", "5", "-R", "o/r", "--squash"], { POOLSHARK_CALLER: "engine" });
	assert.deepEqual(r.gh, ["login|pr merge 5 -R o/r --squash"]);
	assert.deepEqual(b.lines(b.poolCalls), []);
});

test("with a merge caller named, gh pr merge by that caller runs with a token lent from the write group for that repository only", () => {
	const b = box();
	install({ ...b.opts, merge: { caller: "engine", group: "github-merges" } });
	assert.deepEqual(wrapperSettings(fs.readFileSync(b.wrap, "utf8")).merge, { caller: "engine", group: "github-merges" });
	for (const [args, env, repo] of [
		[["pr", "merge", "5", "-R", "o/r", "--squash"], {}, "o/r"],
		[["pr", "merge", "5", "--repo", "o/r2"], {}, "o/r2"],
		[["pr", "merge", "5", "--repo=o/r3"], {}, "o/r3"],
		[["pr", "merge", "5", "-Ro/r4"], {}, "o/r4"],
		[["pr", "merge", "5"], { GH_REPO: "o/r5" }, "o/r5"],
	]) {
		fs.rmSync(b.poolCalls, { force: true });
		const r = b.call(args, { POOLSHARK_CALLER: "engine", ...env });
		assert.equal(r.code, 0);
		assert.deepEqual(r.gh, [`tok-lent|${args.join(" ")}`], "the merge runs with the lent token");
		assert.deepEqual(b.lines(b.poolCalls), [`--config ${path.join(b.dir, "my config.json")} lend github-merges --repo ${repo} --permissions contents=write,pull_requests=write --caller engine`]);
	}
});

test("another caller, no caller, and a lend that gives nothing run gh pr merge with the login", () => {
	const b = box();
	install({ ...b.opts, merge: { caller: "engine", group: "github-merges" } });
	for (const env of [{ POOLSHARK_CALLER: "someone" }, {}]) {
		fs.rmSync(b.poolCalls, { force: true });
		assert.deepEqual(b.call(["pr", "merge", "5", "-R", "o/r"], env).gh, ["login|pr merge 5 -R o/r"]);
		assert.deepEqual(b.lines(b.poolCalls), []);
	}
	assert.deepEqual(b.call(["pr", "merge", "5", "-R", "o/r"], { POOLSHARK_CALLER: "engine", NO_LEND: "1" }).gh, ["login|pr merge 5 -R o/r"]);
	assert.deepEqual(b.call(["pr", "view", "5", "-R", "o/r"], { POOLSHARK_CALLER: "engine" }).gh, ["tok-lent|pr view 5 -R o/r"], "a read goes to the read group, only the merge goes to the write group");
	assert.deepEqual(b.call(["pr", "merge", "5", "-R", "o/r"], { POOLSHARK_CALLER: "engine", GH_TOKEN: "mine" }).gh, ["mine|pr merge 5 -R o/r"], "a token the caller set is kept");
});

test("repair keeps the merge step the wrapper was written with", () => {
	const b = box();
	install({ ...b.opts, merge: { caller: "engine", group: "github-merges" } });
	const r = repair({ ...b.at, run: b.opts.run });
	assert.equal(r.changed, false);
	assert.match(fs.readFileSync(b.wrap, "utf8"), /MERGE_CALLER='engine'/);
});

// The call log: one line for each call, with its kind, the token that answered and why the login was used.
const callLog = (b) => readCalls(path.join(b.dir, "gh-calls")).map((c) => `${c.kind} ${c.token}${c.why ? ` ${c.why}` : ""}`);

test("the call log gets one line for a read by an app, a read that fell back to the login, a merge, an update of a branch and a call with its own token", () => {
	const b = box();
	install({ ...b.opts, merge: { caller: "engine", group: "github-merges" } });
	const seen = [];
	const one = (args, env, want) => {
		b.call(args, env);
		seen.push(want);
		assert.deepEqual(callLog(b), seen, args.join(" "));
	};
	one(["api", "repos/o/r/pulls"], {}, "rest app:engine");
	one(["api", "repos/o/r/pulls"], { REFUSE: "HTTP 404: Not Found" }, "rest login refused");
	one(["pr", "view", "5", "-R", "o/r"], { REFUSE: "API rate limit exceeded" }, "pr-read login ratelimit");
	one(["api", "graphql", "-f", "query=query { repository { id } }"], {}, "graphql app:engine");
	one(["pr", "merge", "5", "-R", "o/r"], { POOLSHARK_CALLER: "engine" }, "merge merge");
	one(["pr", "merge", "5", "-R", "o/r"], { POOLSHARK_CALLER: "engine", NO_LEND: "1" }, "merge login nolend");
	one(["pr", "update-branch", "5", "-R", "o/r"], {}, "update-branch login");
	one(["api", "-X", "POST", "repos/o/r/issues"], {}, "write login");
	one(["api", "rate_limit"], {}, "other login");
	one(["pr", "view", "5"], { GH_TOKEN: "mine" }, "pr-read own");
});

test("a lend that gives nothing is counted as the login with no token lent", () => {
	const b = box();
	install(b.opts);
	b.call(["api", "repos/o/r"], { NO_LEND: "1" });
	assert.deepEqual(callLog(b), ["rest login nolend"]);
});

test("no token, argument, query text, repository or branch name is in the call log", () => {
	const b = box();
	install({ ...b.opts, merge: { caller: "engine", group: "github-merges" } });
	b.call(["api", "repos/secret-org/secret-repo/pulls"]);
	b.call(["api", "graphql", "-f", "query=query { repository(name: \"secret-repo\") { id } }"]);
	b.call(["pr", "view", "feature/secret-branch", "-R", "secret-org/secret-repo"], { REFUSE: "HTTP 404" });
	b.call(["pr", "merge", "7", "-R", "secret-org/secret-repo"], { POOLSHARK_CALLER: "engine" });
	b.call(["pr", "update-branch", "7", "-R", "secret-org/secret-repo"]);
	b.call(["api", "repos/secret-org/secret-repo"], { GH_TOKEN: "tok-mine" });
	const dir = path.join(b.dir, "gh-calls");
	const text = fs.readdirSync(dir).map((f) => fs.readFileSync(path.join(dir, f), "utf8")).join("");
	assert.equal(text.trim().split("\n").length, 6);
	for (const word of ["secret", "tok-lent", "tok-mine", "query", "feature", "pulls"]) assert.ok(!text.includes(word), `the log holds ${word}`);
	for (const line of text.trim().split("\n")) assert.match(line, /^\d{10} [a-z-]+ (login|own|merge|app:[a-z0-9._-]+)( [a-z-]+)$/);
});

test("with a call log that cannot be written the call gives the same output and exit code", () => {
	const good = box();
	const bad = box();
	install(good.opts);
	install(bad.opts);
	// A file where the log folder belongs: the folder cannot be made and nothing can be written.
	fs.writeFileSync(path.join(bad.dir, "gh-calls"), "in the way");
	for (const [args, env] of [
		[["api", "repos/o/r"], {}],
		[["pr", "view", "5"], { REFUSE: "HTTP 404" }],
		[["api", "repos/o/r"], { GH_TOKEN: "mine" }],
		[["pr", "merge", "5"], {}],
	]) {
		const a = good.call(args, env);
		const c = bad.call(args, env);
		assert.deepEqual([c.code, c.out, c.err, c.gh], [a.code, a.out, a.err, a.gh], args.join(" "));
	}
	assert.equal(fs.readFileSync(path.join(bad.dir, "gh-calls"), "utf8"), "in the way");
	assert.equal(callLog(good).length, 4);
});

test("the call log keeps 7 days: a day file older than that is dropped when a new day file starts", () => {
	const b = box();
	install(b.opts);
	const dir = path.join(b.dir, "gh-calls");
	fs.mkdirSync(dir);
	const old = path.join(dir, "20200101");
	const recent = path.join(dir, "20200102");
	fs.writeFileSync(old, "1577836800 rest login -\n");
	fs.writeFileSync(recent, "1577923200 rest login -\n");
	const eightDays = new Date(Date.now() - 8 * 86_400_000);
	fs.utimesSync(old, eightDays, eightDays);
	const sixDays = new Date(Date.now() - 6 * 86_400_000);
	fs.utimesSync(recent, sixDays, sixDays);
	b.call(["api", "rate_limit"]);
	assert.equal(fs.existsSync(old), false);
	assert.equal(fs.existsSync(recent), true);
	assert.equal(fs.readdirSync(dir).length, 2);
});

test("repair rewrites a wrapper of this version's layout with the call log in the folder beside the cache", () => {
	const b = box();
	install(b.opts);
	assert.match(fs.readFileSync(b.wrap, "utf8"), new RegExp(`^LOGDIR='${path.join(b.dir, "gh-calls")}'$`, "m"));
});

test("wrapper: with a write limiter set, a write takes a turn first and a write round the limiter or a refused turn never reaches gh", () => {
	const b = box();
	install(b.opts);
	const turns = path.join(b.dir, "turns");
	const limiter = path.join(b.dir, "limiter");
	fs.writeFileSync(limiter, `#!/bin/sh\necho turn >> "${turns}"\n[ -z "\${NO_TURN:-}" ]\n`, { mode: 0o755 });
	const env = { POOLSHARK_WRITE_LIMITER: limiter };
	const writes = [["pr", "comment", "7", "--body", "x"], ["api", "-X", "POST", "repos/o/r/issues"], ["pr", "merge", "7"], ["pr", "update-branch", "7"]];
	for (const args of writes) {
		fs.rmSync(turns, { force: true });
		const r = b.call(args, env);
		assert.equal(b.lines(turns).length, 1, `${args.join(" ")} takes one turn`);
		assert.equal(r.code, 0, `${args.join(" ")} runs after its turn`);
	}
	fs.rmSync(turns, { force: true });
	assert.equal(b.call(["pr", "view", "7"], env).code, 0);
	assert.equal(b.lines(turns).length, 0, "a read takes no turn");

	for (const [what, extra] of [["a token of its own", { GH_TOKEN: "own-tok" }], ["a host of its own", { GH_HOST: "git.example.invalid" }], ["GH_POOL=off", { GH_POOL: "off" }]]) {
		fs.rmSync(turns, { force: true });
		const r = b.call(["pr", "comment", "7"], { ...env, ...extra });
		assert.equal(r.code, 3, `a write with ${what} is refused`);
		assert.match(r.err, /round the write limiter/);
		assert.deepEqual(r.gh, [], `${what}: the real gh never runs`);
		assert.equal(b.lines(turns).length, 0, `${what}: no turn is taken`);
	}

	const none = b.call(["pr", "comment", "7"], { ...env, NO_TURN: "1" });
	assert.equal(none.code, 3, "no turn, no write");
	assert.deepEqual(none.gh, []);
	const gone = b.call(["pr", "comment", "7"], { POOLSHARK_WRITE_LIMITER: path.join(b.dir, "missing") });
	assert.equal(gone.code, 3, "a limiter that cannot run gives no turn");
	assert.deepEqual(gone.gh, []);

	assert.equal(b.call(["pr", "comment", "7"]).code, 0, "with no limiter set a write goes as before");
});

test("wrapper: a verb the write list lacks still takes a turn when a limiter is set", () => {
	const b = box();
	install(b.opts);
	const limiter = path.join(b.dir, "limiter");
	fs.writeFileSync(limiter, `#!/bin/sh\n[ -z "\${NO_TURN:-}" ]\n`, { mode: 0o755 });
	for (const args of [["pr", "revert", "7"], ["issue", "develop", "7"], ["cache", "delete", "--all"]]) {
		const r = b.call(args, { POOLSHARK_WRITE_LIMITER: limiter, NO_TURN: "1" });
		assert.equal(r.code, 3, `${args.join(" ")} is refused with no turn`);
		assert.deepEqual(r.gh, []);
		assert.equal(b.call(args, { POOLSHARK_WRITE_LIMITER: limiter }).code, 0, `${args.join(" ")} runs after its turn`);
	}
	assert.equal(b.call(["pr", "status"], { POOLSHARK_WRITE_LIMITER: limiter, NO_TURN: "1" }).code, 0, "a read takes no turn");
	for (const args of [["repo", "deploy-key", "add", "k.pub"], ["repo", "autolink", "create", "X-", "u"]]) {
		assert.equal(b.call(args, { POOLSHARK_WRITE_LIMITER: limiter, NO_TURN: "1" }).code, 3, `${args.join(" ")} is a write`);
	}
});

test("wrapper: label clone, ssh-key, gpg-key and codespace writes take a turn", () => {
	const b = box();
	install(b.opts);
	const limiter = path.join(b.dir, "limiter");
	fs.writeFileSync(limiter, `#!/bin/sh\nexit 1\n`, { mode: 0o755 });
	for (const args of [["label", "clone", "src/x"], ["ssh-key", "add", "k.pub"], ["ssh-key", "delete", "1"], ["gpg-key", "add", "k"], ["codespace", "create"], ["codespace", "ports", "visibility", "80:public"]]) {
		const r = b.call(args, { POOLSHARK_WRITE_LIMITER: limiter });
		assert.equal(r.code, 3, `${args.join(" ")} is refused with no turn`);
		assert.deepEqual(r.gh, []);
	}
	for (const args of [["ssh-key", "list"], ["gpg-key", "list"], ["codespace", "list"], ["codespace", "ssh"], ["codespace", "logs"], ["codespace", "ports"], ["codespace", "ports", "forward", "80:80"], ["codespace", "code"], ["repo", "clone", "a/b"]]) {
		assert.equal(b.call(args, { POOLSHARK_WRITE_LIMITER: limiter }).code, 0, `${args.join(" ")} is a read`);
	}
});

test("wrapper: read verbs outside the short list take no turn when a limiter is set", () => {
	const b = box();
	install(b.opts);
	const limiter = path.join(b.dir, "limiter");
	fs.writeFileSync(limiter, `#!/bin/sh\nexit 1\n`, { mode: 0o755 });
	for (const args of [["variable", "get", "X"], ["project", "item-list", "1"], ["project", "field-list", "1"], ["ruleset", "check", "main"], ["release", "verify", "v1"], ["repo", "deploy-key", "list"], ["repo", "autolink", "list"]]) {
		assert.equal(b.call(args, { POOLSHARK_WRITE_LIMITER: limiter }).code, 0, `${args.join(" ")} is a read`);
	}
});

test("gh install through a forwarded command names the global command, and two updates keep a wrapper that lends", async () => {
	const b = box();
	const state = path.join(b.dir, "state");
	fs.mkdirSync(state);
	fs.writeFileSync(path.join(state, "linear-pools.json"), JSON.stringify({ groups: { "github-reads": ["READS_APP"] } }));
	const wrap = path.join(state, "bin", "gh");
	const env = { POOLSHARK_STATE_DIR: state, PATH: [path.join(state, "bin"), path.dirname(b.bin)].join(path.delimiter), POOLSHARK_GLOBAL_CLI: b.pool };
	const forwarded = async (version, ...argv) => {
		const proc = fakeProc(argv, env);
		proc.argv[1] = path.join(state, "versions", version, "node_modules", "poolshark", "src", "cli.mjs");
		const code = await run(proc, { env, home: b.dir, updateExec: async () => ({ code: 0, stdout: "[]", stderr: "" }) });
		return { code, out: proc.out, err: proc.err };
	};
	assert.equal((await forwarded("0.8.0", "gh", "install")).code, 0);
	assert.ok(fs.readFileSync(wrap, "utf8").includes(`pool() { '${b.pool}' "$@"; }`), "the wrapper calls the global command");
	for (const v of ["0.9.0", "0.9.1"]) {
		assert.equal((await forwarded(v, "update")).code, 0);
		assert.deepEqual(wrapperSettings(fs.readFileSync(wrap, "utf8")).poolshark, [b.pool]);
	}
	const r = spawnSync(wrap, ["api", "repos/o/r"], { encoding: "utf8", env: { PATH: "/usr/bin:/bin", TMPDIR: path.join(b.dir, "tmp"), CALLS: b.calls, POOL_CALLS: b.poolCalls } });
	assert.equal(r.status, 0, r.stderr);
	assert.ok(b.lines(b.calls).some((l) => l.startsWith("tok-lent|")), "the call used a lent token");
});

test("repair turns a wrapper that names a deleted version into one that lends", () => {
	const b = box();
	const dead = path.join(b.dir, "versions", "0.8.0", "node_modules", "poolshark", "src", "cli.mjs");
	install({ ...b.opts, poolshark: [dead, "--config", "c.json"] });
	assert.equal(b.call(["api", "repos/o/r"]).gh[0], "login|api repos/o/r", "a dead path lends nothing");
	const r = repair({ ...b.at, poolshark: [b.pool], run: b.opts.run });
	assert.equal(r.changed, true);
	assert.deepEqual(wrapperSettings(fs.readFileSync(b.wrap, "utf8")).poolshark, [b.pool, "--config", "c.json"]);
	fs.rmSync(b.cache, { force: true });
	assert.equal(b.call(["api", "repos/o/r"]).gh[0], "tok-lent|api repos/o/r", "a repaired wrapper lends");
	// A path that runs and holds no version folder is kept.
	assert.equal(repair({ ...b.at, poolshark: ["/elsewhere/poolshark"], run: b.opts.run }).changed, false);
});

test("doctor warns for a Pool Shark path that does not run, for repeated failed lends and for a shell that finds another gh first", () => {
	const b = box();
	install(b.opts);
	assert.deepEqual(wrapperChecks({ dir: b.wdir }), [], "a healthy wrapper adds no row");
	const dead = path.join(b.dir, "versions", "0.8.0", "cli.mjs");
	install({ ...b.opts, poolshark: [dead] });
	const [gone] = wrapperChecks({ dir: b.wdir });
	assert.match(gone.detail, /calls Pool Shark at .*0\.8\.0.*does not run.*poolshark gh install/);
	assert.equal(gone.warn, true);
	install(b.opts);
	const at = (n, why) => Array.from({ length: n }, (_, i) => ({ at: i, kind: "rest", token: "login", why }));
	assert.equal(wrapperChecks({ dir: b.wdir, calls: at(4, "nolend") }).length, 0, "four failures are not a streak");
	assert.match(wrapperChecks({ dir: b.wdir, calls: at(5, "nolend") })[0].detail, /last 5 gh calls.*got none.*poolshark gh install/);
	const mixed = [...at(3, "nolend"), ...at(2, "refused")];
	assert.match(wrapperChecks({ dir: b.wdir, calls: mixed })[0].detail, /last 5 gh calls.*used the login.*poolshark gh install/, "a refused lend counts as a fall back too");
	assert.equal(wrapperChecks({ dir: b.wdir, calls: at(5, "ratelimit") }).length, 0, "a rate limit is not a broken wrapper");
	assert.equal(wrapperChecks({ dir: b.wdir, calls: [...at(5, "nolend"), { at: 9, kind: "rest", token: "app:x", why: "" }] }).length, 0, "a lend that worked ends the streak");
	const [other] = wrapperChecks({ dir: b.wdir, shellGh: () => "/opt/other/gh" });
	assert.match(other.detail, /new interactive shell finds \/opt\/other\/gh before the gh wrapper.*first on PATH/);
	assert.deepEqual(wrapperChecks({ dir: b.wdir, shellGh: b.wrap }), []);
	assert.deepEqual(wrapperChecks({ dir: path.join(b.dir, "none") }), []);
});

test("status warns, as doctor does, when the wrapper's Pool Shark path does not run", async () => {
	const b = box();
	const state = path.join(b.dir, "state");
	fs.mkdirSync(state);
	fs.writeFileSync(path.join(state, "linear-pools.json"), JSON.stringify({ groups: { "github-reads": ["READS_APP"] } }));
	const env = { POOLSHARK_GLOBAL_CLI: b.pool, POOLSHARK_STATE_DIR: state, PATH: [path.join(state, "bin"), path.dirname(b.bin)].join(path.delimiter) };
	const cli = async (...argv) => {
		const proc = fakeProc(argv, env);
		const code = await run(proc, { env, home: b.dir });
		return { code, out: proc.out, err: proc.err };
	};
	assert.equal((await cli("gh", "install")).code, 0);
	const healthy = await cli("status", "--json");
	assert.equal(JSON.parse(healthy.out).ghWarnings, undefined, "a wrapper that runs adds no warning");
	const wrap = path.join(state, "bin", "gh");
	const dead = path.join(b.dir, "versions", "0.8.0", "cli.mjs");
	fs.writeFileSync(wrap, wrapperScript({ ...wrapperSettings(fs.readFileSync(wrap, "utf8")), real: b.bin, poolshark: [dead] }));
	const r = await cli("status", "--json");
	assert.match(JSON.parse(r.out).ghWarnings[0], /does not run.*poolshark gh install/);
	assert.match((await cli("status")).out, /warning: .*does not run/);
});

test("with every app spent, 100 reads start one lend and no report, and the login answers all of them; after the reset time the next read lends again", async () => {
	const b = box();
	install(b.opts);
	const until = Math.floor(Date.now() / 1000) + 3000;
	const env = { PATH: "/usr/bin:/bin", TMPDIR: path.join(b.dir, "tmp"), CALLS: b.calls, POOL_CALLS: b.poolCalls, SPENT_UNTIL: String(until) };
	const one = () => new Promise((resolve) => {
		const c = spawn(b.wrap, ["api", "repos/o/r"], { env });
		let out = "";
		c.stdout.on("data", (d) => (out += d));
		c.on("close", (code) => resolve({ code, out }));
	});
	const first = await Promise.all(Array.from({ length: 100 }, one));
	for (const r of first) assert.deepEqual(r, { code: 0, out: "answer for login\n" });
	const more = await Promise.all(Array.from({ length: 20 }, one));
	assert.ok(more.every((r) => r.out === "answer for login\n"));
	const pool = b.lines(b.poolCalls);
	assert.equal(pool.filter((l) => / lend /.test(` ${l} `)).length, 1, "one lend for all the reads");
	assert.equal(pool.filter((l) => / report /.test(` ${l} `)).length, 0, "no report");
	assert.equal(fs.readFileSync(b.cache, "utf8").trim(), `${until} none none`, "nothing to lend is saved until the reset time");
	assert.ok(callLog(b).length >= 120 && callLog(b).every((l) => l === "rest login nolend"));
	// The reset time has passed: the saved answer is old, so the next read lends and an app answers.
	fs.writeFileSync(b.cache, `${Math.floor(Date.now() / 1000) - 5} none none\n`);
	const r = b.call(["api", "repos/o/r"]);
	assert.equal(r.out, "answer for tok-lent\n");
	assert.equal(b.lines(b.poolCalls).filter((l) => / lend /.test(` ${l} `)).length, 2);
});

/** A box with a wrapper and a limiter that writes one line to `turns` for each turn it gives. */
function limited() {
	const b = box();
	install(b.opts);
	const turns = path.join(b.dir, "turns");
	const limiter = path.join(b.dir, "limiter");
	fs.writeFileSync(limiter, `#!/bin/sh\necho turn >> "${turns}"\n`, { mode: 0o755 });
	const taken = (args, env = {}) => {
		fs.rmSync(turns, { force: true });
		const r = b.call(args, { POOLSHARK_WRITE_LIMITER: limiter, ...env });
		return { ...r, turns: b.lines(turns).length };
	};
	return { b, taken };
}

test("wrapper: flags before the verb do not hide a write from the limiter", () => {
	const { taken } = limited();
	for (const args of [["pr", "-R", "o/r", "merge", "7"], ["issue", "--repo", "o/r", "create", "-t", "x"], ["pr", "-R", "o/r", "update-branch", "7"], ["pr", "--repo=o/r", "merge", "7"], ["pr", "-Ro/r", "merge", "7"], ["codespace", "ports", "-c", "cs", "visibility", "80:public"], ["repo", "deploy-key", "-R", "o/r", "add", "k.pub"], ["pr", "--unknown", "merge", "7"]]) {
		const r = taken(args);
		assert.equal(r.turns, 1, `${args.join(" ")} takes one turn`);
		assert.equal(r.code, 0);
	}
	for (const args of [["pr", "-R", "o/r", "view", "7"], ["issue", "--repo", "o/r", "list"], ["codespace", "ports", "-c", "cs"], ["pr", "--help"], ["pr", "-R", "o/r", "checks", "7"]]) {
		assert.equal(taken(args).turns, 0, `${args.join(" ")} takes no turn`);
	}
});

test("wrapper: a graphql query read from a file or from --input takes a turn, an inline query does not", () => {
	const { taken } = limited();
	for (const args of [["api", "graphql", "-F", "query=@m.graphql"], ["api", "graphql", "--input", "m.json"], ["api", "graphql", "-f", "query=mutation { x }"]]) {
		assert.equal(taken(args).turns, 1, `${args.join(" ")} takes one turn`);
	}
	assert.equal(taken(["api", "graphql", "-f", "query={ repository { id } }"]).turns, 0);
});

test("wrapper: gh api reads the method, so an explicit GET takes no turn and is not refused with a token", () => {
	const { b, taken } = limited();
	for (const args of [["api", "-X", "GET", "repos/o/r/pulls"], ["api", "--method=GET", "repos/o/r/pulls"], ["api", "repos/o/r/issues", "-X", "GET", "-f", "state=open"], ["api", "--method", "get", "repos/o/r/pulls"]]) {
		assert.equal(taken(args).turns, 0, `${args.join(" ")} takes no turn`);
		const r = taken(args, { GH_TOKEN: "own-tok" });
		assert.equal(r.code, 0, `${args.join(" ")} is not refused with a token`);
		assert.deepEqual([r.turns, r.gh], [0, [`own-tok|${args.join(" ")}`]]);
	}
	// The value after a separate -X is not the path, and a lent token still serves the read.
	assert.equal(b.call(["api", "-X", "GET", "repos/o/r/pulls"]).gh[0], "tok-lent|api -X GET repos/o/r/pulls");
	for (const args of [["api", "-X", "POST", "repos/o/r/issues"], ["api", "repos/o/r/issues", "-f", "title=x"], ["api", "repos/o/r/issues", "--input", "b.json"], ["api", "-XDELETE", "repos/o/r/issues/1"]]) {
		assert.equal(taken(args).turns, 1, `${args.join(" ")} takes one turn`);
	}
});

// One table of calls: each row is the argv, whether it takes a turn with a limiter set, and the route it takes with no limiter (lent token or login).
const CASES = [
	[["api", "repos/o/r/issues", "-if", "title=x"], true],
	[["api", "repos/o/r/issues", "-ftitle=x"], true],
	[["api", "-iX", "DELETE", "repos/o/r/git/refs/heads/x"], true],
	[["api", "repos/o/r/pulls/5/merge", "-iX", "PUT"], true],
	[["api", "repos/o/r/pulls/5/merge", "-iXPUT"], true],
	[["api", "-X", "GET", "repos/o/r/pulls", "-f", "per_page=100"], false],
	[["api", "-iXGET", "repos/o/r/pulls", "-f", "per_page=100"], false],
	[["api", "-i", "repos/o/r/pulls"], false],
	[["api", "-qH", ".x", "repos/o/r/pulls"], false],
	[["pm", "5"], true],
	[["my-extension", "run"], true],
	[["extension", "install", "o/gh-x"], true],
	[["alias", "set", "x", "pr list"], true],
	[["repo", "license", "view", "mit"], false],
	[["repo", "gitignore", "list"], false],
	[["alias", "list"], false],
	[["auth", "status"], false],
	[["config", "get", "editor"], false],
	[["status"], false],
	[["search", "repos", "x"], false],
	[["browse"], false],
	[["help"], false],
	[["version"], false],
	[["completion", "-s", "zsh"], false],
	[["--version"], false],
	[["pr", "comment", "7"], true],
	[["pr", "view", "7"], false],
];

test("wrapper: every call in one table takes a turn or not, and a call that takes a turn is refused with a token", () => {
	const { taken } = limited();
	for (const [args, turn] of CASES) {
		const r = taken(args);
		assert.equal(r.turns, turn ? 1 : 0, `${args.join(" ")} ${turn ? "takes" : "takes no"} turn`);
		const t = taken(args, { GH_TOKEN: "own-tok" });
		assert.equal(t.turns, 0, `${args.join(" ")} takes no turn with a token`);
		if (turn) {
			assert.equal(t.code, 3, `${args.join(" ")} is refused with a token`);
			assert.deepEqual(t.gh, []);
		} else assert.equal(t.code, 0, `${args.join(" ")} is not refused with a token`);
	}
});
