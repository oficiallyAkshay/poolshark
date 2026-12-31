/**
 * src/engine/job-rules.mjs - the rules a job meets before any lane: it names a model when the settings ask for one, and its text
 * matches none of the patterns in the private words file. The file is the user's own, outside the package; a refusal names a line
 * number and never the pattern or the text.
 */
import fs from "node:fs";
import { jobProvider } from "./planner.mjs";
import { jobModel } from "./router.mjs";

/** The patterns of a private words file: one regular expression a line, case-insensitive; blank lines and lines that start with # are skipped. */
export function readPatterns(text) {
	const out = [];
	for (const [i, raw] of String(text).split(/\r?\n/).entries()) {
		const line = raw.trim();
		if (!line || line.startsWith("#")) continue;
		try {
			out.push({ line: i + 1, re: new RegExp(line, "i") });
		} catch {
			return { error: `line ${i + 1} of the private words file is not a pattern` };
		}
	}
	return { patterns: out };
}

/** The first line number of `patterns` that matches `text`, or null. */
export const matchedLine = (patterns, text) => patterns.find((p) => p.re.test(text))?.line ?? null;

/** Why a job is refused before any lane, or null. */
export async function jobRefusal(job, config, readFile = (p) => fs.readFileSync(p, "utf8")) {
	if (config.requireModel && jobProvider(config, job) === "claude" && !jobModel(job, config)) return "the job names no model and the settings give none (requireModel is on)";
	if (!config.privateWordsFile) return null;
	let text;
	try {
		text = readFile(config.privateWordsFile);
	} catch {
		return "the private words file cannot be read, so no job text can be checked";
	}
	const read = readPatterns(text);
	if (read.error) return read.error;
	const line = matchedLine(read.patterns, `${job.system ?? ""}\n${job.prompt ?? ""}`);
	return line === null ? null : `the job text matches line ${line} of the private words file`;
}
