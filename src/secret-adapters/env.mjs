/** Secret adapter: process environment. get(name) -> string, or null when unset or empty. Never throws. */
export function createEnvSecrets({ env = process.env } = {}) {
	return {
		name: "env",
		async get(name) {
			const v = env[name];
			return typeof v === "string" && v !== "" ? v : null;
		},
	};
}
