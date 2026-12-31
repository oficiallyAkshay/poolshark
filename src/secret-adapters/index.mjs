export { createEnvSecrets } from "./env.mjs";
export { createKeychainSecrets } from "./keychain.mjs";
export { createOnePasswordSecrets } from "./onepassword.mjs";

/**
 * The first adapter that holds the name wins; an adapter that throws is skipped, and its fault goes to `onFault(name, error)`.
 * `names()` lists the names the adapters can list by themselves; `sourceOf(name)` is the adapter that last gave the name.
 */
export function chainSecrets(adapters, { onFault } = {}) {
	const gave = new Map();
	return {
		name: adapters.map((a) => a.name).join("+"),
		names: () => [...new Set(adapters.flatMap((a) => a.names?.() ?? []))],
		sourceOf: (name) => gave.get(name) ?? null,
		forget: (name) => adapters.forEach((a) => a.forget?.(name)),
		async get(name) {
			for (const a of adapters) {
				try {
					const v = await a.get(name);
					if (v) return gave.set(name, a.name), v;
				} catch (e) {
					onFault?.(name, e); // then try the next adapter
				}
			}
			return null;
		},
	};
}
