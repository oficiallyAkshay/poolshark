/**
 * src/gh-wrapper.mjs: `poolshark gh install | remove`. The wrapper is a small shell script at `<stateDir>/bin/gh`, a folder
 * the user puts ahead of the real gh's folder on PATH; the real gh stays where its package manager put it, and the wrapper
 * runs it by that path. The wrapper sends the REST reads of a repository (`gh api repos/...` with no write flag, `gh run
 * view`, `gh run list`), pull request reads (`gh pr view`, `list`, `checks`, `diff`) and GraphQL queries to a GitHub App token that `poolshark lend <group>` gives, so these reads do not spend the login's
 * hourly budget. Every other call, and a read the lent token is refused, goes to the real gh with the login, unchanged. A
 * rate-limit answer is told to the pool with `poolshark report`. `GH_POOL=off` turns it off. With `--merge-caller`, `gh pr merge` by
 * that caller (POOLSHARK_CALLER) uses a token lent from a write group for its one repository (`mergeStep`); otherwise that step is off.
 *
 * The wrapper takes no path a package manager owns. An earlier layout wrote it in the place of gh and kept the real gh
 * beside it as gh-real; with Homebrew that made `brew upgrade gh` and `brew reinstall gh` fail their link step (bin/gh was
 * a file, not Homebrew's link) and leave the new version unlinked, so its completions and man pages were gone.
 * `poolshark gh install` moves such a wrapper: it puts Homebrew's own relative link back at bin/gh and runs `brew link gh`
 * for the rest, and moves it only once the wrapper's own folder comes first on PATH. Install puts that folder first with one
 * marked line at the end of the login shell's profile (after the line that puts Homebrew's folder on PATH), and remove deletes
 * that line; the Pool Shark command puts it first for every job and tick it starts (cli.mjs). Install and remove are safe to
 * run twice.
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

export const REAL_NAME = "gh-real";
const MARK = "# poolshark gh wrapper";
const LINE_MARK = "# added by poolshark gh install; poolshark gh remove deletes it";

const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

/**
 * The merge step, only when `merge` ({ caller, group }) is set: `gh pr merge` runs with a token lent from the write `group` for the
 * one repository it names, but only when the environment says the caller is `caller` (POOLSHARK_CALLER). Any other caller, and a
 * lend that gives nothing, runs the real gh with the login. The repository is -R/--repo, else GH_REPO, else the folder's own.
 */
const mergeStep = (merge) =>
	merge
		? `MERGE_CALLER=${q(merge.caller)}
MERGE_GROUP=${q(merge.group)}
if [ "\${1:-}" = pr ] && [ "\${2:-}" = merge ] && [ "\${POOLSHARK_CALLER:-}" = "$MERGE_CALLER" ]; then
  [ -n "$repo" ] || repo=$("$REAL" repo view --json nameWithOwner --jq .nameWithOwner 2>/dev/null) || repo=""
  out=""
  [ -n "$repo" ] && out=$(pool lend "$MERGE_GROUP" --repo "$repo" --permissions contents=write,pull_requests=write --caller "$MERGE_CALLER" 2>/dev/null) || out=""
  mtok=$(printf '%s' "$out" | sed -n 's/.*"secret":"\\([^"]*\\)".*/\\1/p')
  if [ -n "$mtok" ]; then lg merge merge ""; GH_TOKEN="$mtok" exec "$REAL" "$@"; fi
  lg merge login nolend
  exec "$REAL" "$@"
fi
`
		: "";

/** The wrapper's text. `real`: the real gh; `poolshark`: the command words that run the installed poolshark; `cache`: the token cache file; `group`: the lend group; `merge`: the merge step's { caller, group }, or none. */
export function wrapperScript({ real, poolshark, cache, group, merge }) {
	const logdir = path.join(path.dirname(cache), "gh-calls");
	return `#!/bin/sh
${MARK}: written by \`poolshark gh install\`; \`poolshark gh remove\` puts the real gh back.
# The REST reads of a repository go to a GitHub App token that Pool Shark lends (group ${group}); every other call, and a
# read the lent token is refused, goes to the real gh with the login, unchanged. Turn off for one call: GH_POOL=off.
REAL=${q(real)}
CACHE=${q(cache)}
LOGDIR=${q(logdir)}
pool() { ${poolshark.map(q).join(" ")} "$@"; }
# One line for each call: the time, the kind, the token that answered and why the login was used after an app was tried. No
# token, argument, query text, repository or branch name goes in it; a log that cannot be written never fails or delays the call.
lg() {
  { d=$(date -u '+%s %Y%m%d'); f="$LOGDIR/\${d#* }"
    [ -e "$f" ] || { mkdir -p "$LOGDIR" && find "$LOGDIR" -type f -mtime +7 -exec rm -f {} + ; }
    printf '%s %s %s %s\\n' "\${d% *}" "$1" "$2" "\${3:--}" >> "$f"; } 2>/dev/null || :
}
# The words of the call: w1 w2 w3 are its first three words that are not flags, found after the global and group flags that take a
# value (-R/--repo, -c/--codespace, in both spellings). u1 and u2 say that a flag this skip does not know came before w2 or before w3 (-h and --help excepted).
# It also records the repository (-R/--repo, else GH_REPO) in repo, for the merge step and ub.
w1=""; w2=""; w3=""; u1=0; u2=0; skip=0; n=0; repo="\${GH_REPO:-}"; rflag=0
for a in "$@"; do
  if [ $skip = 1 ]; then [ $rflag = 1 ] && repo="$a"; rflag=0; skip=0; continue; fi
  case "$a" in
    -R|--repo) skip=1; rflag=1 ;;
    -c|--codespace) skip=1 ;;
    --repo=*) repo="\${a#--repo=}" ;;
    -R?*) repo="\${a#-R}" ;;
    --codespace=*|-c?*|-h|--help) ;;
    -*) [ $n -lt 1 ] && u1=1; [ $n -lt 2 ] && u2=1 ;;
    *) n=$((n+1)); case $n in 1) w1="$a" ;; 2) w2="$a" ;; 3) w3="$a" ;; esac ;;
  esac
done
# The kind of the call: rest, graphql, pr-read, update-branch, merge, write or other; route=1 sends it to the lent token.
kind=other; route=0; checks=0
case "$w1" in
  run)
    case "$w2" in
      view|list) kind=rest; route=1 ;;
      rerun|cancel|delete) kind=write ;;
    esac ;;
  pr)
    case "$w2" in
      view|list|checks|diff)
        kind=pr-read; route=1; [ "$w2" = checks ] && checks=1
        # A read that depends on who asks goes with the login.
        for a in "$@"; do case "$a" in *@me*|*[Vv]iewer*) route=0 ;; esac; done ;;
      update-branch) kind=update-branch ;;
      merge) kind=merge ;;
      create|edit|comment|close|reopen|ready|review|lock|unlock) kind=write ;;
    esac ;;
  issue|release|repo|gist|label|secret|variable|workflow|ruleset|project)
    case "$w2" in create|edit|comment|close|reopen|delete|lock|unlock|transfer|pin|unpin|upload|rename|archive|fork|sync|run|enable|disable|set|remove|add) kind=write ;; esac ;;
  api)
    # -X/--method takes a value and is recorded: a call writes when the method is not GET or HEAD, or, with no method, when -f/-F/--input is given.
    kind=rest; route=1; path=""; first=1; host=0; fld=0; inp=0; method=""; want=""; all=""
    for a in "$@"; do
      if [ $first = 1 ]; then first=0; continue; fi
      all="$all $a"
      case "$want" in
        method) method="$a"; want=""; continue ;;
        skip) want=""; continue ;;
      esac
      case "$a" in
        -X|--method) want=method ;;
        --method=*) method="\${a#--method=}" ;;
        --input) inp=1; want=skip ;;
        --input=*) inp=1 ;;
        --hostname) host=1; want=skip ;;
        --hostname=*) host=1 ;;
        -f|-F|--field|--raw-field) fld=1; want=skip ;;
        --field=*|--raw-field=*) fld=1 ;;
        -H|--header|-q|--jq|-t|--template|--cache|-p|--preview) want=skip ;;
        --*) ;;
        -?*)
          # A cluster of short flags, read as gh's flag parser reads it: a flag without a value (-i, -s) goes on to the next letter; a
          # flag with a value (-X -f -F -H -p -q -t) takes the rest of the word, or the next word when nothing is left.
          rest="\${a#-}"
          while [ -n "$rest" ]; do
            c="\${rest%"\${rest#?}"}"; rest="\${rest#?}"
            case "$c" in
              X|f|F|H|p|q|t)
                [ "$c" = f ] || [ "$c" = F ] && fld=1
                if [ -n "$rest" ]; then [ "$c" = X ] && method="$rest"
                else want=skip; [ "$c" = X ] && want=method; fi
                break ;;
            esac
          done ;;
        *) [ -z "$path" ] && path="$a" ;;
      esac
    done
    mu=$(printf '%s' "$method" | tr '[:lower:]' '[:upper:]')
    wr=0
    if [ $host = 1 ]; then wr=1
    elif [ -n "$mu" ]; then case "$mu" in GET|HEAD) ;; *) wr=1 ;; esac
    elif [ $fld = 1 ] || [ $inp = 1 ]; then wr=1; fi
    case "$path" in
      repos/*|/repos/*) if [ $wr = 1 ]; then route=0; kind=write; fi ;;
      graphql|/graphql)
        # A query goes to the lent token; a mutation, a viewer query, a query read from a file and any other call stay with the login.
        # A query read from a file or from --input counts as a write for the limiter: its text is not seen here.
        kind=graphql; route=0
        lc=$(printf '%s' "$all" | tr '[:upper:]' '[:lower:]')
        case "$lc" in *mutation*) kind=write ;; esac
        case "$all" in *query=@*) kind=write ;; esac
        [ $inp = 1 ] && kind=write
        if [ $host = 0 ] && [ -z "$method" ] && [ $inp = 0 ]; then
          case "$all" in
            *query=@*) ;;
            *query=*) case "$lc" in *mutation*|*viewer*|*@me*) ;; *) route=1 ;; esac ;;
          esac
        fi ;;
      *) kind=other; route=0; if [ $wr = 1 ]; then kind=write; fi ;;
    esac ;;
esac
# A write waits for its turn when POOLSHARK_WRITE_LIMITER names a program: the program runs with no argument and a write goes on
# only when it exits 0. A write that would go round it (a token or host of the caller's own, GH_POOL=off) and a program that
# cannot run or exits non-zero refuse the write with exit 3, and the real gh is not run.
# With a limiter set, an unknown verb under a write group counts as a write (gh pr revert, gh issue develop, gh cache delete)
# unless its name is a read by pattern (list, view, get, status, ..., or ending in -list, -view, -get); a nested group (deploy-key, autolink, and codespace ports) is judged by its third word.
if [ "$kind" = other ] && [ -n "\${POOLSHARK_WRITE_LIMITER:-}" ]; then
  case "$w1" in pr|issue|release|repo|gist|label|secret|variable|workflow|ruleset|project|cache|run|ssh-key|gpg-key|codespace)
    v="$w2"; u=$u1
    case "$v" in deploy-key|autolink|license|gitignore) v="$w3"; u=$u2 ;; esac
    [ "$w1" = codespace ] && [ "$v" = ports ] && v="$w3" && u=$u2
    # A flag the skip does not know before the verb: the verb is not found, so the call counts as a write.
    [ "$u" = 1 ] && v=unknown-flag
    case "$v" in ''|list|view|get|status|checks|check|diff|verify|verify-asset|watch|download|browse|clone|checkout|search|help|ls|ssh|code|forward|logs|*-list|*-view|*-get) ;; *) kind=write ;; esac
    # label clone creates labels in the current repository: a write, though clone reads under every other group.
    [ "$w1" = label ] && [ "$w2" = clone ] && kind=write ;;
  # No call: a read of the program itself or of local state. Any other first word (an extension, a user alias, a newer group) is a write.
  ''|api|auth|config|status|search|browse|help|version|completion) ;;
  alias) case "$w2" in ''|list) ;; *) kind=write ;; esac ;;
  *) kind=write ;;
  esac
fi
case "$kind" in write|merge|update-branch)
  if [ -n "\${POOLSHARK_WRITE_LIMITER:-}" ]; then
    if [ -n "\${GH_TOKEN:-}\${GITHUB_TOKEN:-}\${GH_ENTERPRISE_TOKEN:-}\${GH_HOST:-}" ] || [ "\${GH_POOL:-on}" = off ]; then echo "gh: write refused: it goes round the write limiter" >&2; exit 3; fi
    "$POOLSHARK_WRITE_LIMITER" < /dev/null || { echo "gh: write refused: the write limiter gave no turn" >&2; exit 3; }
  fi ;;
esac
[ -n "\${GH_TOKEN:-}\${GITHUB_TOKEN:-}\${GH_ENTERPRISE_TOKEN:-}" ] && { lg "$kind" own ""; exec "$REAL" "$@"; }
[ -n "\${GH_HOST:-}" ] && { lg "$kind" login ""; exec "$REAL" "$@"; }
[ "\${GH_POOL:-on}" = off ] && { lg "$kind" login ""; exec "$REAL" "$@"; }
[ -t 1 ] && { lg "$kind" login ""; exec "$REAL" "$@"; }
# gh pr update-branch with no --rebase: the REST call of the same action, with the login (the GraphQL write spends the
# login's GraphQL budget); anything it cannot read, or a refusal, goes to gh.
ub() {
  shift 2; num=""
  while [ $# -gt 0 ]; do
    case "$1" in
      -R|--repo) [ $# -ge 2 ] || return 1; shift ;;
      --repo=*|-R?*) ;;
      -*) return 1 ;;
      *) [ -z "$num" ] || return 1; num="$1" ;;
    esac
    shift
  done
  case "$num" in
    https://*/*/*/pull/*) u="\${num#https://}"; u="\${u#*/}"; r="\${u%%/pull/*}"; num="\${u##*/pull/}"; num="\${num%%[/?#]*}"; [ -n "$repo" ] || repo="$r" ;;
  esac
  case "$num" in ''|*[!0-9]*) return 1 ;; esac
  [ -n "$repo" ] || repo='{owner}/{repo}'
  case "$repo" in */*/*|*//*|/*|*/) return 1 ;; esac
  "$REAL" api -X PUT "repos/$repo/pulls/$num/update-branch" >/dev/null 2>&1
}
if [ "$kind" = update-branch ] && ub "$@"; then lg update-branch login ""; echo "✓ Pull request $num branch update scheduled" >&2; exit 0; fi
${mergeStep(merge)}[ $route = 1 ] || { lg "$kind" login ""; exec "$REAL" "$@"; }

now=$(date +%s); exp=0; lease=""; tok=""; app=unknown
# The cache holds the expiry, the lease and the token; "none" is the saved answer "nothing to lend" until the expiry. It keeps the lent
# app's pool name after the lease, for the call log.
rc_cache() {
  exp=0; lease=""; tok=""; app=unknown
  [ -r "$CACHE" ] && IFS=' ' read -r exp lease tok < "$CACHE"
  case "$lease" in *~*) app="\${lease#*~}"; lease="\${lease%%~*}" ;; esac
  case "$exp" in ''|*[!0-9]*) exp=0 ;; esac
}
rc_cache
if [ "$exp" -le "$now" ]; then
  # Reads at the same moment make one lend: one holds the lock and lends, the others wait for its answer in the cache. A lock older than a
  # minute is a dead one. A read that waited ten seconds and found no answer goes to the login.
  LOCK="$CACHE.lock"; got=0; n=0
  while :; do
    if mkdir "$LOCK" 2>/dev/null; then got=1; break; fi
    [ -n "$(find "$LOCK" -maxdepth 0 -mmin +1 2>/dev/null)" ] && rmdir "$LOCK" 2>/dev/null
    n=$((n + 1)); [ $n -gt 100 ] && break
    sleep 0.1
    rc_cache; [ "$exp" -gt "$(date +%s)" ] && break
  done
  if [ $got = 1 ]; then
    rc_cache
    if [ "$exp" -le "$(date +%s)" ]; then
      out=$(pool lend ${q(group)} 2>&1) || true
      tok=$(printf '%s' "$out" | sed -n 's/.*"secret":"\\([^"]*\\)".*/\\1/p')
      lease=$(printf '%s' "$out" | sed -n 's/.*"lease":"\\([^"]*\\)".*/\\1/p')
      app=$(printf '%s' "$out" | sed -n 's/.*"app":"\\([^"]*\\)".*/\\1/p' | tr -cd 'a-z0-9._-'); [ -n "$app" ] || app=unknown
      umask 077
      if [ -n "$tok" ] && [ -n "$lease" ]; then
        printf '%s %s~%s %s\\n' "$((now + 3000))" "$lease" "$app" "$tok" > "$CACHE.$$" && mv -f "$CACHE.$$" "$CACHE"
        # Tell the pool this App's budget, the REST one or the GraphQL one, whichever has less room, so the next lend takes the App with the most room.
        ( b=$(GH_TOKEN="$tok" "$REAL" api rate_limit --jq '.resources|"\\(.core.remaining) \\(.core.reset) \\(.graphql.remaining) \\(.graphql.reset)"' 2>/dev/null) && set -- $b && { [ "$3" -lt "$1" ] 2>/dev/null && set -- "$3" "$4"; pool report "$lease" --remaining "$1" --reset-at "$2"; } ) >/dev/null 2>&1 &
      else
        # Nothing to lend: every app of the group is spent, and lend names the time the first has room again (until_epoch=<seconds>).
        # Save "none" until then, else for one minute; reads in that time go to the login with no Pool Shark process.
        tok=""; until=$(printf '%s' "$out" | sed -n 's/.*until_epoch=\\([0-9]*\\).*/\\1/p' | head -n 1)
        case "$until" in ''|*[!0-9]*) until=$((now + 60)) ;; esac
        [ "$until" -gt "$((now + 3600))" ] && until=$((now + 3600))
        [ "$until" -le "$now" ] && until=$((now + 60))
        printf '%s none none\\n' "$until" > "$CACHE.$$" && mv -f "$CACHE.$$" "$CACHE"
      fi
    fi
    rmdir "$LOCK" 2>/dev/null
  fi
  rc_cache
  [ "$exp" -gt "$(date +%s)" ] || tok=""
fi
if [ -z "$tok" ] || [ "$tok" = none ]; then lg "$kind" login nolend; exec "$REAL" "$@"; fi

t=$(mktemp -d "\${TMPDIR:-/tmp}/gh-pool.XXXXXX") || exec "$REAL" "$@"
GH_TOKEN="$tok" "$REAL" "$@" > "$t/o" 2> "$t/e" < /dev/null; rc=$?
if [ $rc -eq 0 ]; then lg "$kind" "app:$app" ""; cat "$t/o"; cat "$t/e" >&2; rm -rf "$t"; exit 0; fi
# gh pr checks exits 1 when a check failed and 8 when one still runs: that is the answer, not a refusal.
if [ $checks = 1 ] && { [ $rc -eq 1 ] || [ $rc -eq 8 ]; } && ! grep -qiE 'rate limit|HTTP [0-9]{3}|Could not resolve|not accessible|Not Found|authentication|bad credentials' "$t/e" 2>/dev/null; then
  lg "$kind" "app:$app" ""; cat "$t/o"; cat "$t/e" >&2; rm -rf "$t"; exit $rc
fi
if grep -qi 'rate limit' "$t/e" 2>/dev/null; then
  lg "$kind" login ratelimit
  rm -f "$CACHE"
  # One refusal does not say the App is spent: GitHub also refuses calls that come too fast, and asks for a minute's pause. So ask for the
  # App's real budget (the question is free) and rest the App until its own reset only when the budget is used up, else for one minute.
  ( at=$((now + 60)); b=$(GH_TOKEN="$tok" "$REAL" api rate_limit --jq '.resources|"\\(.core.remaining) \\(.core.reset) \\(.graphql.remaining) \\(.graphql.reset)"' 2>/dev/null) && set -- $b && {
      [ "$1" -eq 0 ] 2>/dev/null && [ "$2" -gt "$at" ] 2>/dev/null && at=$2
      [ "$3" -eq 0 ] 2>/dev/null && [ "$4" -gt "$at" ] 2>/dev/null && at=$4; }
    pool report "$lease" --remaining 0 --reset-at "$at" ) >/dev/null 2>&1
else
  lg "$kind" login refused
fi
rm -rf "$t"
exec "$REAL" "$@"
`;
}

/** Is this file a Pool Shark gh wrapper (this one, an in-place one of the earlier layout, or a hand-placed one that keeps the real gh as gh-real)? */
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
	return head.startsWith("#!") && /pool ?shark/i.test(head) && (head.includes(REAL_NAME) || head.includes(MARK));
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

/** Make `file` a link to `target`, in one rename. */
function relink(file, target) {
	const tmp = `${file}.poolshark-${process.pid}`;
	fs.rmSync(tmp, { force: true });
	fs.symlinkSync(target, tmp);
	fs.renameSync(tmp, file);
}

const same = (a, b) => path.resolve(a) === path.resolve(b);

/** The first executable `gh` on PATH, or null; a folder that is `skip` (the wrapper's own folder) is passed over. */
export function findGh(PATH = "", skip = null) {
	for (const dir of PATH.split(path.delimiter).filter(Boolean)) {
		if (skip && same(dir, skip)) continue;
		const file = path.join(dir, "gh");
		try {
			fs.accessSync(file, fs.constants.X_OK);
			if (fs.statSync(file).isFile()) return file;
		} catch {}
	}
	return null;
}

/** The real gh a wrapper at `file` runs (its REAL line), or null. */
export function realOf(file) {
	try {
		const m = /^REAL='((?:[^']|'\\'')*)'$/m.exec(fs.readFileSync(file, "utf8"));
		return m ? m[1].replace(/'\\''/g, "'") : null;
	} catch {
		return null;
	}
}

/** The opt link Homebrew keeps current, for a real gh `real` pinned to one version (<prefix>/Cellar/gh/<version>/bin/gh) while that opt link runs; else null. */
const pinnedTo = (real) => {
	const brew = real && /^(.*)\/Cellar\/gh\/[^/]+\/bin\/gh$/.exec(real);
	const opt = brew && path.join(brew[1], "opt", "gh", "bin", "gh");
	return opt && runs(opt) ? opt : null;
};

/** Is `bin` a wrapper of the earlier layout: in the place of gh, with the real gh beside it as gh-real? */
const inPlace = (bin) => Boolean(bin) && isWrapper(bin) && exists(path.join(path.dirname(bin), REAL_NAME));

/** Is `dir` ahead of the folder of `bin` on PATH? */
const ahead = (PATH, dir, bin) => {
	const dirs = (PATH ?? "").split(path.delimiter).filter(Boolean);
	const at = dirs.findIndex((d) => same(d, dir));
	const own = dirs.findIndex((d) => same(d, path.dirname(bin)));
	return at !== -1 && (own === -1 || at < own);
};

/** `PATH` with `dir` first, and no other copy of it. */
export const firstOnPath = (dir, PATH = "") => [dir, ...PATH.split(path.delimiter).filter((d) => d && !same(d, dir))].join(path.delimiter);

/**
 * The profile file a login shell reads, by the user's shell: zsh `.zprofile` (in `ZDOTDIR` when set), bash the first of
 * `.bash_profile` and `.bash_login` that exists, else `.profile`, as bash reads them; sh, dash and ksh `.profile`. Null with
 * no home, or for a shell that reads none of these (fish).
 */
export function loginProfile({ HOME, SHELL = "", ZDOTDIR } = {}) {
	if (!HOME) return null;
	const shell = path.basename(SHELL);
	if (shell === "zsh") return path.join(ZDOTDIR || HOME, ".zprofile");
	if (shell === "bash") return [".bash_profile", ".bash_login"].map((f) => path.join(HOME, f)).find(exists) ?? path.join(HOME, ".profile");
	return ["", "sh", "dash", "ksh"].includes(shell) ? path.join(HOME, ".profile") : null;
}

const pathLine = (dir) => `export PATH=${q(dir)}:"$PATH" ${LINE_MARK}`;
const readText = (file) => {
	try {
		return fs.readFileSync(file, "utf8");
	} catch {
		return null;
	}
};

/** Make the line that puts `dir` first on PATH the one marked line of `profile`, at its end; an older marked line is taken out. Returns true when the file changed. */
function putLine(profile, dir) {
	const lines = (readText(profile) ?? "").split("\n");
	if (lines.includes(pathLine(dir))) return false;
	const kept = lines.filter((l) => !l.endsWith(LINE_MARK)).join("\n");
	// Written through any link, so a profile kept in a dotfiles folder stays there.
	fs.writeFileSync(profile, `${kept}${kept && !kept.endsWith("\n") ? "\n" : ""}${pathLine(dir)}\n`, { mode: 0o644 });
	return true;
}

/** Delete every marked line from `profile`. Returns true when the file changed. */
function dropLine(profile) {
	const lines = (readText(profile) ?? "").split("\n");
	const kept = lines.filter((l) => !l.endsWith(LINE_MARK));
	if (kept.length === lines.length) return false;
	fs.writeFileSync(profile, kept.join("\n"));
	return true;
}

/**
 * The wrapper's state, by PATH and its folder `dir`: "in place", "old layout" (a wrapper in the place of gh, with gh-real
 * beside it), "pinned to one gh version" (the wrapper runs <prefix>/Cellar/gh/<version>/bin/gh, which the next gh upgrade
 * and cleanup delete), "not first on PATH" (the wrapper is in `dir`, but another gh comes first), "broken: the real gh does not run",
 * "removed by a gh upgrade" (gh-real of the earlier layout is still beside a gh that a package manager wrote again), "not
 * installed", or "no gh".
 */
export function wrapperState({ PATH = "", dir }) {
	const first = findGh(PATH);
	if (inPlace(first)) return "old layout";
	const wrapper = path.join(dir, "gh");
	if (isWrapper(wrapper)) {
		if (!runs(realOf(wrapper) ?? "")) return "broken: the real gh does not run";
		if (pinnedTo(realOf(wrapper))) return "pinned to one gh version";
		return first && same(first, wrapper) ? "in place" : "not first on PATH";
	}
	if (!first) return "no gh";
	return exists(path.join(path.dirname(first), REAL_NAME)) ? "removed by a gh upgrade" : "not installed";
}

/** The `gh` line of `poolshark doctor`: the wrapper's state. It only tells (`ok` is always true); `warn` marks a state the user repairs. */
export function wrapperRow({ PATH = "", dir }) {
	const state = wrapperState({ PATH, dir });
	const row = (detail, warn) => ({ name: "gh", ok: true, code: null, detail, ...(warn ? { warn: true } : {}) });
	const wrapper = path.join(dir, "gh");
	const first = findGh(PATH);
	if (state === "in place") return row(`the gh wrapper is in place at ${wrapper}; the real gh is ${realOf(wrapper)}`);
	if (state === "old layout") return row(`the gh wrapper at ${first} is in the place of gh, so a gh upgrade cannot link gh; run \`poolshark gh install\` to move it to ${wrapper}`, true);
	if (state === "pinned to one gh version") return row(`the gh wrapper at ${wrapper} works, but it runs ${realOf(wrapper)}, pinned to one gh version, which the next gh upgrade deletes; run \`poolshark gh install\``, true);
	if (state === "not first on PATH") return row(`the gh wrapper is at ${wrapper}, but ${first ?? "no gh"} comes first on PATH; put ${dir} ahead of it on PATH: \`poolshark gh install\` adds that line to your login shell profile, then open a new shell`, true);
	if (state === "broken: the real gh does not run") return row(`the gh wrapper at ${wrapper} cannot run: the real gh ${realOf(wrapper) ?? "it names"} does not run; run \`poolshark gh install\` to repair it`, true);
	if (state === "removed by a gh upgrade") return row(`a gh upgrade removed the gh wrapper at ${first}; run \`poolshark gh install\` to put it in ${wrapper}`, true);
	if (state === "not installed") return row(`the gh wrapper is not installed; gh is ${first}`);
	return row("no gh found on PATH; the gh wrapper is not installed");
}

/**
 * More `poolshark doctor` rows for an installed wrapper, each a warning that names the repair: its Pool Shark path does not
 * run, the last `streak` calls that asked for a lend all went to the login for want of one, and a new interactive shell finds
 * another gh first. `calls` is the call log (gh-calls readCalls); `shellGh` is the gh path (or a function that gives it) a new interactive shell finds, or null.
 */
export function wrapperChecks({ dir, calls = [], shellGh = null, streak = 5 }) {
	const wrapper = path.join(dir, "gh");
	if (!isWrapper(wrapper)) return [];
	const row = (detail) => ({ name: "gh", ok: true, code: null, detail, warn: true });
	const rows = [];
	const settings = wrapperSettings(readText(wrapper) ?? "");
	const head = settings?.poolshark?.[0];
	if (head && !runs(head)) rows.push(row(`the gh wrapper at ${wrapper} calls Pool Shark at ${head}, which does not run, so every lend fails and each call uses the login; run \`poolshark gh install\` to repair it`));
	const asked = calls.filter((c) => ["rest", "graphql", "pr-read"].includes(c.kind)).slice(-streak);
	if (asked.length === streak && asked.every((c) => c.why === "nolend" || c.why === "refused")) rows.push(row(`the last ${streak} gh calls that asked for a lent token got none or were refused and used the login; run \`poolshark gh install\` to repair the wrapper, then \`poolshark lend github-reads\` to see why`));
	const found = typeof shellGh === "function" ? shellGh() : shellGh;
	if (found && !same(found, wrapper)) rows.push(row(`a new interactive shell finds ${found} before the gh wrapper at ${wrapper}, so its gh calls skip the pool; put ${dir} first on PATH in your shell's startup file (a .zshrc that sets PATH after .zprofile wins), then open a new shell`));
	return rows;
}

/** The gh a new interactive shell of `shell` finds first, or null. */
export function shellFirstGh(shell, env = process.env) {
	if (!shell) return null;
	const r = spawnSync(shell, ["-i", "-c", "command -v gh"], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"], env });
	const out = String(r.stdout ?? "").trim().split("\n").pop();
	return r.status === 0 && out.startsWith("/") ? out : null;
}

/**
 * Put the real gh back at `bin` from the gh-real beside it, and delete gh-real. A gh-real that points into a Homebrew
 * prefix gives bin/gh Homebrew's own relative link to the version opt/gh names, and `brew link gh` then links the rest of
 * that version (completions, man pages) that a failed link step left out. Returns a note on brew, or "".
 */
function putBack(bin, run) {
	const real = path.join(path.dirname(bin), REAL_NAME);
	if (!exists(real)) throw new Error(`${real} is missing, so the real gh cannot be put back at ${bin}`);
	const to = linkTarget(real);
	const brew = to && /^(.*)\/(?:opt\/gh|Cellar\/gh\/[^/]+)\/bin\/gh$/.exec(to);
	const opt = brew && path.join(brew[1], "opt", "gh", "bin", "gh");
	if (opt && runs(opt)) {
		relink(bin, path.relative(fs.realpathSync(path.dirname(bin)), fs.realpathSync(opt)));
		fs.rmSync(real);
		const brewBin = path.join(brew[1], "bin", "brew");
		if (!runs(brewBin)) return "";
		const r = run(brewBin, ["link", "gh"]);
		return r.status === 0 ? "; Homebrew's links for gh are back" : `; \`brew link gh\` failed, so run it yourself: ${String(r.stderr ?? "").trim().split("\n")[0]}`;
	}
	if (!runs(real)) throw new Error(`${real} does not run, so the real gh cannot be put back at ${bin}`);
	fs.renameSync(real, bin);
	return "";
}

const runBrew = (file, args) => spawnSync(file, args, { encoding: "utf8", env: { ...process.env, HOMEBREW_NO_AUTO_UPDATE: "1" } });

/**
 * Put the wrapper at `<dir>/gh`, running the real gh `bin`. `profile` (the login shell's, `loginProfile`) gets the marked line
 * that puts `dir` first on PATH, once. A wrapper of the earlier layout at `bin` is moved: the real gh is put back at `bin` first
 * (`putBack`); with no profile and `dir` not ahead on `PATH` it is kept, so gh does not lose its wrapper. A gh-real of the
 * earlier layout left beside a gh that a package manager wrote again is deleted. A wrapper already in `dir` is rewritten only
 * when its text differs. `PATH` adds a hint when `dir` is not ahead of the real gh's folder and no profile puts it there.
 * Returns { changed, text }. Throws an Error with a plain message.
 */
export function install({ bin, dir, PATH, profile = null, poolshark, cache, group, merge, run = runBrew }) {
	if (!bin) throw new Error("no gh found on PATH; name it with --bin <path of gh>");
	const wrapper = path.join(dir, "gh");
	const first = PATH === undefined || ahead(PATH, dir, bin);
	if (inPlace(bin) && !profile && !first) throw new Error(`the gh wrapper at ${bin} is kept in the place of gh until ${dir} comes first on PATH; add export PATH="${dir}:$PATH" to your shell profile and run \`poolshark gh install\` again`);
	// The line is written before an earlier-layout wrapper moves, and after the checks that refuse a gh that does not run.
	const line = () => (profile && putLine(profile, dir) ? `; ${profile} puts ${dir} first on PATH for each new login shell` : "");
	let changed = false;
	let note = "";
	if (inPlace(bin)) {
		note = line();
		note += putBack(bin, run);
		changed = true;
	} else if (isWrapper(bin)) throw new Error(`${bin} is a gh wrapper, not the real gh; name the real gh with --bin <path of gh>`);
	else if (exists(path.join(path.dirname(bin), REAL_NAME)) && runs(bin)) fs.rmSync(path.join(path.dirname(bin), REAL_NAME));
	if (!exists(bin)) throw new Error(`${bin} does not exist`);
	if (!runs(bin)) throw new Error(`${bin} does not run; name the real gh with --bin <path of gh>`);
	if (!changed) note = line();
	if (note) changed = true;
	const text = wrapperScript({ real: bin, poolshark, cache, group, merge });
	let old = null;
	try {
		old = fs.readFileSync(wrapper, "utf8");
	} catch {}
	if (old !== text) {
		fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
		const tmp = `${wrapper}.poolshark-${process.pid}`;
		fs.writeFileSync(tmp, text, { mode: 0o755 });
		fs.chmodSync(tmp, 0o755);
		fs.renameSync(tmp, wrapper);
		changed = true;
	}
	const hint = first || profile ? "" : `; put ${dir} ahead of ${path.dirname(bin)} on PATH, for example with export PATH="${dir}:$PATH" in your shell profile`;
	if (!changed) return { changed, text: `the gh wrapper is already in place at ${wrapper}${hint}` };
	return { changed, text: `the gh wrapper is in place at ${wrapper}; the real gh is ${bin}${note}${hint}` };
}

/** Does `file` sit in a version folder of the updates (`<home>/versions/<version>/...`), which the next update deletes? */
export const isVersionPath = (file) => /[\\/]versions[\\/]\d[^\\/]*[\\/]/.test(String(file ?? ""));

/** The settings a wrapper this version wrote was made with: { poolshark, cache, group, merge? }, or null for any other text. */
export function wrapperSettings(text) {
	const words = (s) => [...s.matchAll(/'((?:[^']|'\\'')*)'/g)].map((m) => m[1].replace(/'\\''/g, "'"));
	const cache = /^CACHE=('.*')$/m.exec(text);
	const pool = /^pool\(\) \{ (.*) "\$@"; \}$/m.exec(text);
	const group = /pool lend ('(?:[^']|'\\'')*')/.exec(text);
	if (!text.includes(MARK) || !cache || !pool || !group) return null;
	const caller = /^MERGE_CALLER=('.*')$/m.exec(text);
	const mergeGroup = /^MERGE_GROUP=('.*')$/m.exec(text);
	return { poolshark: words(pool[1]), cache: words(cache[1])[0], group: words(group[1])[0], ...(caller && mergeGroup ? { merge: { caller: words(caller[1])[0], group: words(mergeGroup[1])[0] } } : {}) };
}

/**
 * On update and tick: run `install` again with the settings the wrapper was written with, so a wrapper of the earlier
 * layout moves to `<dir>/gh` (and Homebrew gets its links back), a wrapper pinned to one gh version runs the gh on PATH,
 * and the wrapper text is this version's. The real gh is the one the wrapper runs, when that runs and is not pinned; else
 * the first gh on PATH past `dir`. Returns the `install` result, or null when no wrapper this version can read is in place.
 * Throws as `install` does.
 */
export function repair({ PATH = "", dir, profile = null, poolshark = null, run = runBrew }) {
	const found = findGh(PATH, dir);
	const wrapper = path.join(dir, "gh");
	const source = inPlace(found) ? found : isWrapper(wrapper) ? wrapper : null;
	const settings = source && wrapperSettings(fs.readFileSync(source, "utf8"));
	if (!settings) return null;
	let bin = found;
	if (source === wrapper) {
		const real = realOf(wrapper);
		bin = real && runs(real) && !pinnedTo(real) ? real : (found ?? pinnedTo(real));
	}
	// A Pool Shark path inside a version folder, or one that is gone, is replaced by the path that stays through updates.
	const head = settings.poolshark[0];
	if (poolshark?.[0] && !isVersionPath(poolshark[0]) && (isVersionPath(head) || !runs(head))) settings.poolshark = [poolshark[0], ...settings.poolshark.slice(1)];
	return install({ bin, dir, PATH, profile, ...settings, run });
}

/** Delete the wrapper at `<dir>/gh`, the kept token and the marked PATH line of `profile`; a wrapper of the earlier layout at `bin` gives the real gh back to `bin`. Returns { changed, text }. Throws when that wrapper is there but gh-real is not. */
export function remove({ bin, dir, cache, profile = null, run = runBrew }) {
	const wrapper = path.join(dir, "gh");
	let changed = Boolean(profile) && dropLine(profile);
	let note = changed ? `; the PATH line in ${profile} is deleted` : "";
	if (bin && isWrapper(bin) && !same(bin, wrapper)) {
		note += putBack(bin, run);
		changed = true;
	}
	if (isWrapper(wrapper)) {
		fs.rmSync(wrapper);
		changed = true;
	}
	if (!changed) return { changed, text: "the gh wrapper is not installed" };
	if (cache) fs.rmSync(cache, { force: true });
	return { changed, text: `the gh wrapper is removed${bin ? `; gh is ${bin}` : ""}${note}` };
}
