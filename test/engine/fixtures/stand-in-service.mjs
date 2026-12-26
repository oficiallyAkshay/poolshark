// A stand-in for the job service: the read routes its client asks (/health, /repos, /room), holding the repository `app`.
import http from "node:http";
import { roomOf } from "../../../src/engine/room.mjs";

export async function standInService(t, { token, poolList = null }) {
	let draining = false;
	const server = http.createServer((req, res) => {
		const send = (status, json) => {
			res.writeHead(status, { "content-type": "application/json" });
			res.end(JSON.stringify(json));
		};
		if (req.url === "/health") return send(200, { ok: true, draining });
		if (req.headers.authorization !== `Bearer ${token}`) return send(401, { error: "the token is wrong" });
		if (req.url === "/repos") return send(200, { repos: ["app"] });
		if (req.url === "/room") return send(200, { accounts: poolList?.accounts.length ?? null, free: poolList ? poolList.accounts.filter((a) => roomOf(a).eligible).length : null });
		if (req.url === "/run") return send(422, { code: "repo-not-listed", error: "repo must be one of app" });
		return send(404, { error: "no such route" });
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise((resolve) => server.close(resolve)));
	return {
		url: `http://127.0.0.1:${server.address().port}`,
		drain: () => {
			draining = true;
		},
	};
}
