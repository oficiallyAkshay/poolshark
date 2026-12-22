// A made-up secrets plug-in: one credit key that no environment value holds.
import { calls } from "./record.mjs";

export const secrets = {
	list: async () => ["ANTHROPIC_API_KEY_MADEUP"],
	get: async (name) => (calls.push(["secrets", name]), name === "ANTHROPIC_API_KEY_MADEUP" ? "value-made-up" : null),
};
