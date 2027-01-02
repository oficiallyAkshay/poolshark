import { run as realRun } from "../../src/cli.mjs";
import { tmpDir } from "./tmp.mjs";

/** A test-only stand-in for 1Password Connect that answers from a plain object. The product reads no key from the environment. */
export function standInSecrets(values) {
	return {
		name: "1password",
		names: () => Object.keys(values).filter((n) => typeof values[n] === "string" && values[n] !== ""),
		sourceOf: (n) => (values[n] ? "1password" : null),
		problem: () => null,
		sourceDown: () => false,
		forget() {},
		async get(name) {
			const v = values[name];
			return typeof v === "string" && v !== "" ? v : null;
		},
	};
}

/** `run` with a throwaway home folder unless the test names one, and with the keys of `deps.env` answered by the stand-in, for a test that hands its keys by environment name. */
export const runWithKeys = (proc, deps = {}) => realRun(proc, { secrets: standInSecrets(deps.env ?? proc.env ?? {}), home: tmpDir("poolshark-home"), ...deps });
