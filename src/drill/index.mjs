/**
 * src/drill/index.mjs: the drills that prove a promise by breaking something on purpose and putting it back.
 *
 * `other-mac-cut`: the route to the other Mac is cut, one job runs on this Mac, and the drill checks that the job ran here
 * alone: its id must not be found on the other Mac. One JSON line is appended to the drills file:
 *   { drill: "other-mac-cut", ok: true | false, job: "<12 hex>", made: "<ISO time>", reason? }
 * `ok` is false when the job failed, when the other Mac holds the same job id, or when that cannot be told. The route is
 * restored when the drill ends, whatever happened in between (a failed job, a thrown fault).
 *
 * The drill holds no host, path or program of its own: each step is a command from the settings (`drill` block, docs/drills.md).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { exec as runChild } from "../engine/exec.mjs";
import { JOB_ID_RE } from "../engine/remote.mjs";

export const DRILL_NAME = "other-mac-cut";
const STEP_TIMEOUT_MS = 10 * 60_000;
const COMMAND_STEPS = ["cutRoute", "restoreRoute", "runJob", "findJob"];

/** The settings fault of a `drill` block, in words, or null. Each step is a non-empty list of strings: a program and its arguments. */
export function drillFault(block) {
	if (block === undefined) return null;
	if (block === null || typeof block !== "object" || Array.isArray(block)) return "must be an object";
	for (const k of COMMAND_STEPS) {
		const c = block[k];
		if (!Array.isArray(c) || c.length === 0 || !c.every((w) => typeof w === "string" && w)) return `${k} must be a list of words: a program and its arguments`;
	}
	if (block.file !== undefined && !(typeof block.file === "string" && path.isAbsolute(block.file))) return "file must be an absolute path";
	return null;
}

/** The steps as functions, from the settings. `{job}` in a word is the job id. Exit 0 of findJob means the other Mac holds the job, 1 means it does not. */
export function commandSteps(block, { env = process.env, run = runChild } = {}) {
	const go = (words, job) => {
		const [file, ...args] = words.map((w) => w.replaceAll("{job}", job ?? ""));
		return run(file, args, { env, timeoutMs: STEP_TIMEOUT_MS });
	};
	return {
		cutRoute: async () => {
			const r = await go(block.cutRoute);
			if (r.code !== 0) throw new Error(`the route was not cut (exit ${r.code})`);
		},
		restoreRoute: async () => {
			const r = await go(block.restoreRoute);
			if (r.code !== 0) throw new Error(`the route was not restored (exit ${r.code})`);
		},
		runJob: async (job) => {
			const r = await go(block.runJob, job);
			return r.code === 0;
		},
		findJob: async (job) => {
			const r = await go(block.findJob, job);
			if (r.code === 0) return true;
			if (r.code === 1) return false;
			throw new Error(`the other Mac could not be asked (exit ${r.code})`);
		},
	};
}

/**
 * Run the drill and append its line. Returns the line. Never leaves the route cut: the restore runs in `finally`.
 * @param {{ cutRoute: () => Promise<void>, restoreRoute: () => Promise<void>, runJob: (job: string) => Promise<boolean>, findJob: (job: string) => Promise<boolean> }} steps
 */
export async function runDrill({ steps, file, now = Date.now, newJob = () => crypto.randomBytes(6).toString("hex") }) {
	const job = newJob();
	if (!JOB_ID_RE.test(job)) throw new Error("the drill job id must be 12 lower-case hex characters");
	let ranHere = false;
	let reason = null;
	try {
		await steps.cutRoute();
		ranHere = await steps.runJob(job);
		if (!ranHere) reason = "the job failed on this Mac";
	} catch (e) {
		reason = String(e?.message ?? e).slice(0, 200);
	} finally {
		try {
			await steps.restoreRoute();
		} catch (e) {
			reason ??= `${String(e?.message ?? e).slice(0, 200)}`;
			ranHere = false;
		}
	}
	// The other Mac is asked after the route is back: with the route cut it could not answer.
	let twice = false;
	if (ranHere) {
		try {
			twice = await steps.findJob(job);
			if (twice) reason = "the same job id is on the other Mac";
		} catch (e) {
			twice = true;
			reason = String(e?.message ?? e).slice(0, 200);
		}
	}
	const line = { drill: DRILL_NAME, ok: ranHere && !twice, job, made: new Date(now()).toISOString(), ...(reason ? { reason } : {}) };
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.appendFileSync(file, `${JSON.stringify(line)}\n`);
	return line;
}
