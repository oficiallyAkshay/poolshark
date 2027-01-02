export { createEnvSecrets } from "./env.mjs";
export { createKeychainSecrets } from "./keychain.mjs";
export { createOnePasswordSecrets } from "./onepassword.mjs";

/**
 * The first adapter that holds the name wins; an adapter that throws is skipped, and its fault goes to `onFault(name, error)`.
 * `names()` lists the names the adapters can list by themselves; `sourceOf(name)` is the adapter that last gave the name.
 */
export function chainSecrets(adapters, { onFault } = {}) {
	const gave = new Map();
	const faults = new Map(); // name -> why the last read failed, in the adapter's own fixed words
	return {
		name: adapters.map((a) => a.name).join("+"),
		names: () => [...new Set(adapters.flatMap((a) => a.names?.() ?? []))],
		sourceOf: (name) => gave.get(name) ?? null,
		forget: (name) => adapters.forEach((a) => a.forget?.(name)),
		/** Why the last read of `name` failed (a SecretReadError's words), or null when it did not fail. */
		problem: (name) => faults.get(name) ?? null,
		async get(name) {
			faults.delete(name);
			for (const a of adapters) {
				try {
					const v = await a.get(name);
					if (v) return gave.set(name, a.name), faults.delete(name), v;
				} catch (e) {
					if (e?.name === "SecretReadError") faults.set(name, e.message);
					onFault?.(name, e); // then try the next adapter
				}
			}
			return null;
		},
	};
}
