export { createEnvSecrets } from "./env.mjs";
export { createKeychainSecrets } from "./keychain.mjs";

/** The first adapter that holds the name wins; an adapter that throws is skipped. */
export function chainSecrets(adapters) {
	return {
		name: adapters.map((a) => a.name).join("+"),
		async get(name) {
			for (const a of adapters) {
				try {
					const v = await a.get(name);
					if (v) return v;
				} catch {
					/* try the next adapter */
				}
			}
			return null;
		},
	};
}
