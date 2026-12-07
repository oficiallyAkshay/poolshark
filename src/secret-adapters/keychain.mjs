import { execFile } from "node:child_process";

const run = (file, args) =>
	new Promise((resolve, reject) => {
		execFile(file, args, { timeout: 10_000, encoding: "utf8" }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
	});

/**
 * Secret adapter: the macOS keychain, through `security find-generic-password -s <service> -a <name> -w`.
 * get(name) -> string, or null when the item is missing, the platform is not macOS or the call fails. Never throws.
 * `exec(file, args)` is injectable for tests.
 */
export function createKeychainSecrets({ service = "poolshark", exec = run, platform = process.platform } = {}) {
	return {
		name: "keychain",
		async get(name) {
			if (platform !== "darwin") return null;
			try {
				const out = await exec("security", ["find-generic-password", "-s", service, "-a", name, "-w"]);
				const v = String(out).replace(/\r?\n$/, "");
				return v === "" ? null : v;
			} catch {
				return null;
			}
		},
	};
}
