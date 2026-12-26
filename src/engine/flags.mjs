/**
 * src/engine/flags.mjs: the one flag reader every command uses. Pure. node:util parseArgs splits the words (so
 * `--flag value` and `--flag=value` read the same), and its tokens are checked here: an unknown flag, a value flag with
 * no value, a value on a flag that takes none, a value flag given twice and a stray plain word are each refused in words.
 */
import { parseArgs } from "node:util";

/**
 * Read `words` against `values` (flags that take a value) and `bools` (flags alone), names without the dashes.
 * `plain` is how many plain words may come; `prompt` lets a `--` end the flags, and the words after it are the prompt.
 * Returns `{ flags, positionals, prompt }` (flags keyed by name) or `{ error }`; the first fault wins.
 */
export function readFlags(words, { values = [], bools = [], plain = 0, prompt = false } = {}) {
	const options = Object.fromEntries([...values.map((n) => [n, { type: "string" }]), ...bools.map((n) => [n, { type: "boolean" }])]);
	// Not strict, so a value that starts with a dash is still a value, as before; every strict check is made on the tokens below.
	const { tokens } = parseArgs({ args: words, options, strict: false, allowPositionals: true, tokens: true });
	const flags = {};
	const positionals = [];
	for (const t of tokens) {
		if (t.kind === "option-terminator") {
			if (!prompt) return { error: "unknown argument --" };
			return { flags, positionals, prompt: words.slice(t.index + 1).join(" ") };
		}
		if (t.kind === "positional") {
			if (positionals.length >= plain) return { error: `unknown argument ${t.value}` };
			positionals.push(t.value);
		} else if (values.includes(t.name)) {
			if (t.value === undefined) return { error: `${t.rawName} needs a value` };
			// parseArgs keeps the last of two values, so a second list would quietly replace the first.
			if (t.name in flags) return { error: `${t.rawName} is given twice; give it once` };
			flags[t.name] = t.value;
		} else if (bools.includes(t.name)) {
			if (t.inlineValue) return { error: `${t.rawName} takes no value` };
			flags[t.name] = true;
		} else return { error: `unknown argument ${words[t.index]}` };
	}
	return { flags, positionals, prompt: null };
}
