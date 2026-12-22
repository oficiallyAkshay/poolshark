// Loaded with `node --import` before the command: a stand-in for the model API, so a job runs with no real key and no network.
// It answers only a request whose key has the digest in STAND_IN_KEY_SHA256, so a job that ends ok proves which key value was sent.
import crypto from "node:crypto";

const real = globalThis.fetch;
const sse = (events) => events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
globalThis.fetch = async (url, init = {}) => {
	if (!String(url).startsWith("https://api.anthropic.com/")) return real(url, init);
	const key = String(init.headers?.["x-api-key"] ?? "");
	if (crypto.createHash("sha256").update(key).digest("hex") !== process.env.STAND_IN_KEY_SHA256) {
		return new Response(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }), { status: 401 });
	}
	return new Response(
		sse([
			{ type: "message_start", message: { usage: { input_tokens: 3 } } },
			{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "stand-in answer" } },
			{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
		]),
		{ status: 200 },
	);
};
