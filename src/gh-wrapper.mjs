/**
 * src/gh-wrapper.mjs: `poolshark gh install | remove`. The wrapper is a small shell script put in the place of `gh`; the
 * real program is kept beside it as `gh-real`. The wrapper sends the REST reads of a repository (`gh api repos/...` with no
 * write flag, `gh run view`, `gh run list`) to a GitHub App token that `poolshark lend <group>` gives, so these reads do
 * not spend the login's hourly budget. Every other call, and a read the lent token is refused, goes to the real gh with
 * the login, unchanged. A rate-limit answer is told to the pool with `poolshark report`. `GH_POOL=off` turns it off.
 *
 * Homebrew keeps gh as a link, bin/gh -> ../Cellar/gh/<version>/bin/gh. `brew upgrade gh` does not write over the wrapper:
 * it reports a link conflict for bin/gh, leaves the wrapper in place, and its cleanup then deletes the old version. So
 * gh-real is a link to the opt link Homebrew keeps current (<prefix>/opt/gh/bin/gh), never to one version; any other link
 * becomes a link to the absolute path it resolves to. `wrapperRow` names a gh-real that does not run (a link to a deleted
 * version, made before this), a gh-real still pinned to one version that runs now, and a package manager that writes `gh`
 * again; `poolshark gh install` repairs each, and `repair` runs that same install on update with the wrapper's own settings.
 * Install and remove are safe to run twice.
 */
import fs from "node:fs";
import path from "node:path";

export const REAL_NAME = "gh-real";
const MARK = "# poolshark gh wrapper";

const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

/** The wrapper's text. `real`: the real gh; `poolshark`: the command words that run the installed poolshark; `cache`: the token cache file; `group`: the lend group. */
export function wrapperScript({ real, poolshark, cache, group }) {
	return `#!/bin/sh
${MARK}: written by \`poolshark gh install\`; \`poolshark gh remove\` puts the real gh back.
# The REST reads of a repository go to a GitHub App token that Pool Shark lends (group ${group}); every other call, and a
# read the lent token is refused, goes to the real gh with the login, unchanged. Turn off for one call: GH_POOL=off.
REAL=${q(real)}
CACHE=${q(cache)}
pool() { ${poolshark.map(q).join(" ")} "$@"; }
[ -n "\${GH_TOKEN:-}\${GITHUB_TOKEN:-}\${GH_ENTERPRISE_TOKEN:-}\${GH_HOST:-}" ] && exec "$REAL" "$@"
[ "\${GH_POOL:-on}" = off ] && exec "$REAL" "$@"
[ -t 1 ] && exec "$REAL" "$@"
route=0
case "\${1:-}" in
  run) case "\${2:-}" in view|list) route=1 ;; esac ;;
  api)
    route=1; path=""; value=0; first=1
    for a in "$@"; do
      if [ $first = 1 ]; then first=0; continue; fi
      if [ $value = 1 ]; then value=0; continue; fi
      case "$a" in
        -X*|--method*|-f*|-F*|--field*|--raw-field*|--input*|--hostname*) route=0 ;;
        -H|--header|-q|--jq|-t|--template|--cache|-p|--preview) value=1 ;;
        -*) ;;
        *) [ -z "$path" ] && path="$a" ;;
      esac
    done
    case "$path" in
      repos/*|/repos/*) ;;
      *) route=0 ;;
    esac ;;
esac
[ $route = 1 ] || exec "$REAL" "$@"

now=$(date +%s); exp=0; lease=""; tok=""
[ -r "$CACHE" ] && IFS=' ' read -r exp lease tok < "$CACHE"
case "$exp" in ''|*[!0-9]*) exp=0 ;; esac
if [ "$exp" -le "$now" ]; then
  out=$(pool lend ${q(group)} 2>/dev/null) || out=""
  tok=$(printf '%s' "$out" | sed -n 's/.*"secret":"\\([^"]*\\)".*/\\1/p')
  lease=$(printf '%s' "$out" | sed -n 's/.*"lease":"\\([^"]*\\)".*/\\1/p')
  umask 077
  if [ -n "$tok" ] && [ -n "$lease" ]; then
    printf '%s %s %s\\n' "$((now + 3000))" "$lease" "$tok" > "$CACHE.$$" && mv -f "$CACHE.$$" "$CACHE"
    # Tell the pool this App's budget, so the next lend takes the App with the most room.
    ( b=$(GH_TOKEN="$tok" "$REAL" api rate_limit --jq '.resources.core|"\\(.remaining) \\(.reset)"' 2>/dev/null) && set -- $b && pool report "$lease" --remaining "$1" --reset-at "$2" ) >/dev/null 2>&1 &
  else
    tok=""; printf '%s none none\\n' "$((now + 60))" > "$CACHE.$$" && mv -f "$CACHE.$$" "$CACHE"
  fi
fi
[ -z "$tok" ] || [ "$tok" = none ] && exec "$REAL" "$@"

t=$(mktemp -d "\${TMPDIR:-/tmp}/gh-pool.XXXXXX") || exec "$REAL" "$@"
GH_TOKEN="$tok" "$REAL" "$@" > "$t/o" 2> "$t/e" < /dev/null; rc=$?
if [ $rc -eq 0 ]; then cat "$t/o"; cat "$t/e" >&2; rm -rf "$t"; exit 0; fi
if grep -qi 'rate limit' "$t/e" "$t/o" 2>/dev/null; then
  rm -f "$CACHE"
  ( pool report "$lease" --remaining 0 --reset-at "$((now + 1800))" ) >/dev/null 2>&1
fi
rm -rf "$t"
exec "$REAL" "$@"
`;
}

/** Is this file a Pool Shark gh wrapper (this one, or an earlier hand-placed one that keeps the real gh as gh-real)? */
export function isWrapper(file) {
	let head;
	try {
		const fd = fs.openSync(file, "r");
		const buf = Buffer.alloc(4096);
		head = buf.subarray(0, fs.readSync(fd, buf, 0, 4096, 0)).toString("latin1");
		fs.closeSync(fd);
	} catch {
		return false;
	}
	// Any script (the real gh is a compiled program), so a hand-placed wrapper in another shell is never taken for the real gh.
	return head.startsWith("#!") && head.includes(REAL_NAME) && /pool ?shark/i.test(head);
}

const exists = (file) => {
	try {
		fs.lstatSync(file);
		return true;
	} catch {
		return false;
	}
};

/** Does `file` run: a program, after every link is followed? */
const runs = (file) => {
	try {
		fs.accessSync(file, fs.constants.X_OK);
		return fs.statSync(file).isFile();
	} catch {
		return false;
	}
};

const linkTarget = (link) => {
	try {
		return path.resolve(path.dirname(link), fs.readlinkSync(link));
	} catch {
		return null;
	}
};

/** What gh-real links to for the link `link`: Homebrew's opt link for a link into its Cellar (when it runs), else the absolute path `link` points at; null when `link` is no link. */
function realTarget(link) {
	const to = linkTarget(link);
	const brew = to && /^(.*)\/Cellar\/gh\/[^/]+\/bin\/gh$/.exec(to);
	const opt = brew && path.join(brew[1], "opt", "gh", "bin", "gh");
	return opt && runs(opt) ? opt : to;
}

/** Make `file` a link to `target`, in one rename. */
function relink(file, target) {
	const tmp = `${file}.poolshark-${process.pid}`;
	fs.rmSync(tmp, { force: true });
	fs.symlinkSync(target, tmp);
	fs.renameSync(tmp, file);
}

/** The first executable `gh` on PATH, or null. */
export function findGh(PATH = "") {
	for (const dir of PATH.split(path.delimiter).filter(Boolean)) {
		const file = path.join(dir, "gh");
		try {
			fs.accessSync(file, fs.constants.X_OK);
			if (fs.statSync(file).isFile()) return file;
		} catch {}
	}
	return null;
}

/** Is the gh-real link `file` pinned to one Homebrew version (<prefix>/Cellar/gh/<version>/bin/gh) while the opt link runs? */
const pinned = (file) => {
	const to = linkTarget(file);
	return to !== null && realTarget(file) !== to;
};

/** The wrapper's state at `bin`: "in place", "pinned to one gh version" (gh-real runs now, but a gh upgrade and cleanup delete it), "broken: gh-real does not run" (a link to a deleted gh), "broken: gh-real is missing", "removed by a gh upgrade" (gh is a real program again and gh-real is still beside it), "not installed", or "no gh". */
export function wrapperState(bin) {
	if (!bin || (!exists(bin) && !exists(path.join(path.dirname(bin), REAL_NAME)))) return "no gh";
	const file = path.join(path.dirname(bin), REAL_NAME);
	const real = exists(file);
	if (isWrapper(bin)) return !real ? "broken: gh-real is missing" : !runs(file) ? "broken: gh-real does not run" : pinned(file) ? "pinned to one gh version" : "in place";
	return real ? "removed by a gh upgrade" : "not installed";
}

/** The `gh` line of `poolshark doctor`: the wrapper's state. It only tells (`ok` is always true); `warn` marks a state that `poolshark gh install` repairs. */
export function wrapperRow(bin) {
	const state = wrapperState(bin);
	const row = (detail, warn) => ({ name: "gh", ok: true, code: null, detail, ...(warn ? { warn: true } : {}) });
	if (state === "in place") return row(`the gh wrapper is in place at ${bin}`);
	if (state === "removed by a gh upgrade") return row(`a gh upgrade removed the gh wrapper at ${bin}; run \`poolshark gh install\` to put it back`, true);
	if (state === "pinned to one gh version") return row(`the gh wrapper at ${bin} works, but ${path.join(path.dirname(bin), REAL_NAME)} is pinned to one gh version (${linkTarget(path.join(path.dirname(bin), REAL_NAME))}), which the next gh upgrade deletes; run \`poolshark gh install\``, true);
	if (state === "not installed") return row(`the gh wrapper is not installed at ${bin}`);
	if (state === "no gh") return row("no gh found on PATH; the gh wrapper is not installed");
	const real = path.join(path.dirname(bin), REAL_NAME);
	if (state === "broken: gh-real does not run") return row(`the gh wrapper at ${bin} cannot run: ${real} does not run (it points at ${linkTarget(real) ?? "no program"}); run \`poolshark gh install\` to repair it`, true);
	return row(`the gh wrapper at ${bin} cannot run: ${path.join(path.dirname(bin), REAL_NAME)} is missing`, true);
}

/**
 * Put the wrapper at `bin`. A real gh there becomes gh-real (an upgraded gh replaces the older gh-real); a gh that is a link
 * makes gh-real a link to `realTarget`. A wrapper already there is rewritten only when its text differs, and its gh-real
 * link is pointed at `realTarget` when it points elsewhere. Returns { changed, text }. Throws an Error with a plain message.
 */
export function install({ bin, poolshark, cache, group }) {
	if (!bin) throw new Error("no gh found on PATH; name it with --bin <path of gh>");
	const real = path.join(path.dirname(bin), REAL_NAME);
	const text = wrapperScript({ real, poolshark, cache, group });
	if (isWrapper(bin)) {
		if (!exists(real)) throw new Error(`${bin} is a wrapper but ${real} is missing; put the real gh there first`);
		const target = realTarget(real);
		const moved = target !== null && target !== linkTarget(real);
		if (moved) relink(real, target);
		if (!runs(real)) throw new Error(`${bin} is a wrapper but ${real} does not run; put the real gh there first`);
		if (!moved && fs.readFileSync(bin, "utf8") === text) return { changed: false, text: `the gh wrapper is already in place at ${bin}` };
	} else {
		if (!exists(bin)) throw new Error(`${bin} does not exist`);
		const target = realTarget(bin);
		if (target) relink(real, target);
		else fs.renameSync(bin, real);
	}
	const tmp = `${bin}.poolshark-${process.pid}`;
	fs.writeFileSync(tmp, text, { mode: 0o755 });
	fs.chmodSync(tmp, 0o755);
	fs.renameSync(tmp, bin);
	return { changed: true, text: `the gh wrapper is in place at ${bin}; the real gh is ${real}` };
}

/** The settings a wrapper this version wrote was made with: { poolshark, cache, group }, or null for any other text. */
export function wrapperSettings(text) {
	const words = (s) => [...s.matchAll(/'((?:[^']|'\\'')*)'/g)].map((m) => m[1].replace(/'\\''/g, "'"));
	const cache = /^CACHE=('.*')$/m.exec(text);
	const pool = /^pool\(\) \{ (.*) "\$@"; \}$/m.exec(text);
	const group = /pool lend ('(?:[^']|'\\'')*')/.exec(text);
	if (!text.includes(MARK) || !cache || !pool || !group) return null;
	return { poolshark: words(pool[1]), cache: words(cache[1])[0], group: words(group[1])[0] };
}

/**
 * On update: run `install` again, with the settings the wrapper at `bin` was written with, so a gh-real pinned to one gh
 * version follows the opt link and the wrapper text is this version's. Returns the `install` result, or null when no
 * wrapper of this kind is in place at `bin` (none, not installed, or gh-real missing). Throws as `install` does.
 */
export function repair(bin) {
	if (!bin || !isWrapper(bin) || !exists(path.join(path.dirname(bin), REAL_NAME))) return null;
	const settings = wrapperSettings(fs.readFileSync(bin, "utf8"));
	return settings ? install({ bin, ...settings }) : null;
}

/** Put the real gh back at `bin`. Returns { changed, text }. Throws when the wrapper is there but gh-real is not. */
export function remove({ bin, cache }) {
	if (!bin) return { changed: false, text: "no gh found on PATH; nothing to remove" };
	const real = path.join(path.dirname(bin), REAL_NAME);
	if (exists(bin) && !isWrapper(bin)) return { changed: false, text: `the gh wrapper is not installed at ${bin}` };
	if (!exists(real)) {
		if (!exists(bin)) return { changed: false, text: `no gh at ${bin}; nothing to remove` };
		throw new Error(`${real} is missing, so the real gh cannot be put back at ${bin}`);
	}
	fs.renameSync(real, bin);
	if (cache) fs.rmSync(cache, { force: true });
	return { changed: true, text: `the real gh is back at ${bin}` };
}
