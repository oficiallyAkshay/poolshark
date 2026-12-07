/**
 * src/engine/exec.mjs: start a lane's child in its own process group under a small shim.
 *
 * The shim leads the group and starts the real command in it. A pipe from this process (fd 3) is the shim's lifeline:
 * when it closes, because this process exited or was killed, even by SIGKILL, the shim kills the whole group, so no
 * child or grandchild outlives the command. A timeout or an abort sends SIGTERM to the group, then SIGKILL after a
 * grace; the group is killed again once the child closes, so a grandchild that outlived its parent does not survive. The command's own
 * exit stops the group the same way at once, so a grandchild that holds the output open does not keep the run going until the timeout.
 */
import { spawn } from "node:child_process";

export const KILL_GRACE_MS = 5000;
/** After the command exits, its group gets this long between SIGTERM and SIGKILL (at most the stop grace). */
export const END_GRACE_MS = 1000;

// The shim, run as `node -e SHIM <cmd> <args...>`. Plain CommonJS: it must load with no files.
export const SHIM = [
	"const { spawn } = require('child_process');",
	"const net = require('net');",
	"const [cmd, ...args] = process.argv.slice(1);",
	"const group = () => { try { process.kill(-process.pid, 'SIGKILL'); } catch {} };",
	"const life = new net.Socket({ fd: 3, readable: true, writable: false });",
	"life.on('data', () => {}); life.on('end', group); life.on('error', group);",
	"const child = spawn(cmd, args, { stdio: 'inherit' });",
	"child.on('error', (e) => { process.stderr.write(String(e.message) + '\\n'); process.exit(127); });",
	"for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => { try { child.kill(s); } catch {} });",
	"child.on('exit', (code, sig) => { process.exitCode = code === null ? 128 + (require('os').constants.signals[sig] || 9) : code; life.removeAllListeners(); life.destroy(); });",
].join("\n");

/**
 * Run a command to completion under the shim. Never throws.
 * @returns {Promise<{ code: number|null, stdout: string, stderr: string, timedOut: boolean, aborted: boolean, pid: number|null }>}
 */
export function exec(cmd, args, { env = process.env, cwd, input = "", timeoutMs, signal, killGraceMs = KILL_GRACE_MS, onStdout, node = process.execPath } = {}) {
	return new Promise((resolve) => {
		let stdout = "";
		let stderr = "";
		let timedOut = false;
		let aborted = false;
		let done = false;
		let killTimer = null;
		let child;
		const killGroup = (sig) => {
			try {
				process.kill(-child.pid, sig);
			} catch {}
		};
		const stop = () => {
			if (killTimer) return;
			killGroup("SIGTERM");
			killTimer = setTimeout(() => killGroup("SIGKILL"), killGraceMs);
		};
		const onAbort = () => {
			aborted = true;
			stop();
		};
		const finish = (code) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			clearTimeout(killTimer);
			signal?.removeEventListener("abort", onAbort);
			killGroup("SIGKILL");
			resolve({ code, stdout, stderr, timedOut, aborted, pid: child?.pid ?? null });
		};
		try {
			child = spawn(node, ["-e", SHIM, cmd, ...args], { env, cwd, stdio: ["pipe", "pipe", "pipe", "pipe"], detached: true });
		} catch (e) {
			resolve({ code: null, stdout, stderr: String(e?.message ?? e), timedOut, aborted, pid: null });
			return;
		}
		const timer = timeoutMs
			? setTimeout(() => {
					timedOut = true;
					stop();
				}, timeoutMs)
			: null;
		if (signal?.aborted) onAbort();
		else signal?.addEventListener("abort", onAbort, { once: true });
		child.stdout.on("data", (d) => {
			stdout += d;
			onStdout?.(d);
		});
		child.stderr.on("data", (d) => {
			stderr += d;
		});
		child.on("error", (e) => {
			stderr += String(e?.message ?? e);
			finish(null);
		});
		// The shim exits once the command has: what the command left in the group (a tool server that holds the output open, or ignores
		// SIGTERM) is ended now, SIGTERM then SIGKILL after the grace, not at the timeout. "close" comes once the pipes drain.
		child.on("exit", () => {
			if (done || killTimer) return;
			killGroup("SIGTERM");
			killTimer = setTimeout(() => killGroup("SIGKILL"), Math.min(killGraceMs, END_GRACE_MS));
		});
		child.on("close", (code) => finish(code));
		child.stdio[3].on("error", () => {});
		child.stdin.on("error", () => {});
		child.stdin.end(input);
	});
}
