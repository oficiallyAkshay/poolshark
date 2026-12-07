/**
 * src/engine/redact.mjs - the one home of secret shapes. Every redactor and every secret check in the package (the key walk, the
 * remote client, the decision path) reads its shapes here. A shape added here holds everywhere.
 * Pure: no file, no setting. The bias is to over-redact a look-alike: a leaked secret costs more than a hidden word.
 */

export const REDACTED = "[redacted]";

/**
 * Values that name themselves as secrets, whatever stands around them: provider-prefixed tokens (Anthropic, OpenAI, GitHub, Linear, Slack,
 * 1Password, GitLab, npm), AWS access key ids, Google API keys, JWTs, Slack webhook URLs, private key blocks.
 */
export const TOKEN_SHAPES = Object.freeze([
	/\bsk-ant-[A-Za-z0-9_-]{8,}/g,
	/(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{10,}/g,
	/\b(?:lin_api_|lin_oauth_|gh[opusr]_|github_pat_)[A-Za-z0-9_]{10,}/g,
	/\bxox[abposr]-[A-Za-z0-9-]{8,}/g,
	/\b(?:ops_|glpat-|npm_)[A-Za-z0-9_-]{20,}/g,
	/\b(?:AKIA|ASIA)[0-9A-Z]{12,}\b/g,
	/\bAIza[0-9A-Za-z_-]{30,}/g,
	/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
	/https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]+/g,
	/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
]);

/** Secrets told by the words before them: the lead (group 1) stays, the value goes. A credential in a URL keeps only its `@`. */
export const CONTEXT_SHAPES = Object.freeze([
	/(\bauthorization\s*[:=]\s*)(?:bearer\s+|basic\s+)?\S+/gi,
	/(\bbearer\s+)[A-Za-z0-9._~+/-]{4,}=*/gi,
	/(\bx-api-key["']?\s*[:=]\s*["']?)[^\s"',}]+/gi,
	/(\b[A-Za-z0-9_-]*(?:key|token|secret|password|passwd)["']?\s*[:=]\s*["']?)[^\s&"',}]+/gi,
]);
const URL_CREDENTIAL = /\b[a-z][a-z0-9+.-]*:\/\/[^\s/@]+@/gi;
/** A run long enough to be a key or a hash (the worker's log and status lines also remove these). */
const LONG_RUN = /[A-Za-z0-9+/_=-]{32,}/g;

const fresh = (re) => new RegExp(re.source, re.flags);

/**
 * The text with every secret replaced by `mark`: known `values` first (8 characters or more), then URL credentials, the context shapes, the token
 * shapes, a caller's own `patterns` and, with `longRuns`, every long run. A non-string input comes back as a string ("" for null and undefined).
 */
export function redactSecrets(text, { values = [], patterns = [], longRuns = false, mark = REDACTED } = {}) {
	let s = String(text ?? "");
	for (const v of values) if (typeof v === "string" && v.length >= 8) s = s.split(v).join(mark);
	s = s.replace(fresh(URL_CREDENTIAL), `${mark}@`);
	// A value that is itself a variable name (`key=LANE_KEY_A`) names a key and is no secret: it stays.
	for (const re of CONTEXT_SHAPES) s = s.replace(fresh(re), (m, lead) => (/^[A-Z][A-Z0-9_]*$/.test(m.slice(lead.length)) ? m : `${lead}${mark}`));
	for (const re of [...TOKEN_SHAPES, ...patterns]) s = s.replace(re.global ? fresh(re) : new RegExp(re.source, `${re.flags}g`), mark);
	if (longRuns) s = s.replace(fresh(LONG_RUN), mark);
	return s;
}

/** True when the text holds a token shape; with `context`, also a value told by its lead words (a header, a bearer, a key assignment). */
export function holdsSecret(text, { context = false } = {}) {
	const s = String(text ?? "");
	return TOKEN_SHAPES.some((re) => fresh(re).test(s)) || (context && CONTEXT_SHAPES.some((re) => fresh(re).test(s)));
}
