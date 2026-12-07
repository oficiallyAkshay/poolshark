// Shared test helpers: a test config in a throwaway folder, a fake vault, a fake Messages API and a capture of the output.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../../../src/engine/settings.mjs";

export const KEY_A = "TEST_CREDIT_KEY_A";
export const KEY_B = "TEST_CREDIT_KEY_B";
export const BROWSER = "TEST_BROWSER_KEY";

// Every temp folder of this test process, and of its children, goes in one folder, removed when the process ends, pass or fail.
const root =fs.mkdtempSync(path.join(os.tmpdir(), "lanes-test-"));
process.env.TMPDIR = root;
process.on("exit", () => {
	try {
		fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	} catch {
		// a file still held: the folder stays
	}
});

export function tmpDir(tag = "lanes") {
	return fs.mkdtempSync(path.join(os.tmpdir(), `${tag}-`));
}

export function rawConfig(dir, overrides = {}) {
	return {
		name: "lanes",
		stateDir: path.join(dir, "state"),
		eventsDir: path.join(dir, "events"),
		macId: "testmac",
		keyPattern: "^TEST_CREDIT_KEY_[A-Z0-9_]+$",
		browserKey: BROWSER,
		decisionKey: "TEST_DECIDE_KEY",
		disableEnv: "TEST_CREDIT_DISABLE",
		probeModel: "model-small",
		defaultModel: "model-main",
		decisionModel: "model-decide",
		kinds: { review: { tools: [], maxTurns: 10, maxUsd: 1 } },
		agentReadyKinds: ["review"],
		laneKeys: { agent: [KEY_A], batch: [KEY_A] },
		batchableKinds: ["mechanical"],
		...overrides,
	};
}

export function testConfig(overrides = {}, dir = tmpDir()) {
	return loadConfig(rawConfig(dir, overrides));
}

/** A vault with `names` listed and `values` readable; counts every call. `fail` makes list() throw; `hang` never answers. */
export function fakeVault({ names = [], values = {}, fail = false, hang = false } = {}) {
	const calls = { list: 0, read: [] };
	return {
		calls,
		names,
		values,
		async list() {
			calls.list++;
			if (hang) return new Promise(() => {});
			if (fail) throw new Error("vault server unreachable");
			return [...this.names];
		},
		async read(name) {
			calls.read.push(name);
			if (fail) throw new Error("vault server unreachable");
			return this.values[name] ?? null;
		},
	};
}

/** The lock options tests use: this process is the owner, with a fixed identity, and a dead pid is dead. */
export const lockOpts = {
	self: { pid: process.pid, start: "s1", boot: "b1" },
	identifyFn: async (pid) => ({ pid, start: "s1", boot: "b1" }),
	sleep: () => new Promise((r) => setTimeout(r, 2)),
};

export const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
export const apiError = (status, type, message) => json(status, { type: "error", error: { type, message } });
export const message = (text, usage = { input_tokens: 3, output_tokens: 2 }) => ({ id: "msg_1", type: "message", role: "assistant", model: "model-main", content: [{ type: "text", text }], stop_reason: "end_turn", usage });
export const preSocket = (code = "ECONNREFUSED") => Object.assign(new TypeError("fetch failed"), { cause: { code } });

/** A fetch that answers with handler(url, init, callIndex) and records each call's url, key and body. */
export function fakeFetch(handler) {
	const calls = [];
	const fn = async (url, init = {}) => {
		const headers = init.headers ?? {};
		calls.push({ url: String(url), key: headers["x-api-key"], body: init.body ? JSON.parse(init.body) : null, headers });
		return handler(String(url), init, calls.length - 1);
	};
	fn.calls = calls;
	return fn;
}

/** An SSE body from a list of events; `hangAfter` stops sending after that many events without closing. */
export function sseBody(events, { hangAfter = Number.POSITIVE_INFINITY } = {}) {
	const enc = new TextEncoder();
	let i = 0;
	return new ReadableStream({
		pull(controller) {
			if (i >= hangAfter) return new Promise(() => {});
			if (i >= events.length) {
				controller.close();
				return;
			}
			const e = events[i++];
			controller.enqueue(enc.encode(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`));
		},
	});
}

/** Output captured as text, plus the order of marker and stdout writes. */
export function capture() {
	const out = { stdout: "", stderr: "", markers: [], order: [] };
	out.io = {
		stdout: async (chunk) => {
			out.stdout += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
			out.order.push("stdout");
		},
		stderr: (text) => {
			out.stderr += text;
		},
		marker: (text) => {
			out.markers.push(text);
			out.order.push(`marker:${text.trim()}`);
		},
		stdin: async () => out.stdinText ?? "",
	};
	return out;
}

export function readEventsSync(config) {
	try {
		return fs
			.readdirSync(config.eventsDir)
			.flatMap((f) => fs.readFileSync(path.join(config.eventsDir, f), "utf8").split("\n").filter(Boolean))
			.map((l) => JSON.parse(l))
			// The file holds the alarm's word in `outcome` and this module's word in `result`; tests read the module's word.
			.map((e) => ({ ...e, outcome: e.result, alarm: e.outcome }));
	} catch {
		return [];
	}
}
