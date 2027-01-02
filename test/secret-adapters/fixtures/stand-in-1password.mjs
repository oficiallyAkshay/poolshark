// A stand-in 1Password for tests and the acceptance run: a Connect server on a local port and an `op` program in a folder.
// Both hold made-up vaults: { "<vault>": { "<item>": { "<field>": "<value>" } } }. Neither talks to 1Password.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

/** A Connect server with the three routes the adapter asks. Resolves { url, requests, close }. */
export function startConnect({ token, vaults, realIds = false }) {
	// With realIds the ids have the shape of 1Password's own (26 lowercase letters and digits): v0 becomes v0aaaa...
	const idOf = (prefix, i) => (realIds ? `${prefix}${i}`.padEnd(26, "a") : `${prefix}${i}`);
	const indexOf = (id) => Number(id.slice(1).replace(/a+$/, ""));
	const requests = [];
	const vaultIds = Object.keys(vaults);
	const eq = (url, key) => new RegExp(`^${key} eq "(.*)"$`).exec(url.searchParams.get("filter") ?? "")?.[1];
	const server = http.createServer((req, res) => {
		const url = new URL(req.url, "http://stand-in");
		requests.push({ path: url.pathname, authorization: req.headers.authorization });
		const send = (status, body) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
		if (req.headers.authorization !== `Bearer ${token}`) return send(401, { status: 401, message: "Invalid bearer token" });
		const parts = url.pathname.split("/").filter(Boolean); // v1, vaults, <v>, items, <i>
		if (parts[0] !== "v1" || parts[1] !== "vaults") return send(404, { status: 404, message: "no such route" });
		if (parts.length === 2) return send(200, vaultIds.map((name, i) => ({ id: idOf("v", i), name })).filter((v) => v.name === eq(url, "name")));
		const vault = vaults[vaultIds[indexOf(parts[2])]];
		if (parts.length === 3) return vault ? send(200, { id: parts[2], name: vaultIds[indexOf(parts[2])] }) : send(404, { status: 404, message: "vault not found" });
		if (!vault || parts[3] !== "items") return send(404, { status: 404, message: "vault not found" });
		const titles = Object.keys(vault);
		if (parts.length === 4) return send(200, titles.map((title, i) => ({ id: idOf("i", i), title })).filter((it) => it.title === eq(url, "title")));
		const title = titles[indexOf(parts[4])];
		if (!title) return send(404, { status: 404, message: "item not found" });
		return send(200, { id: parts[4], title, fields: Object.entries(vault[title]).map(([label, value], i) => ({ id: `f${i}`, label, value })) });
	});
	return new Promise((resolve) => {
		server.listen(0, "127.0.0.1", () => resolve({ url: `http://127.0.0.1:${server.address().port}`, requests, close: () => new Promise((done) => server.close(done)) }));
	});
}

/** An `op` program in `dir` that answers `op read --no-newline op://<vault>/<item>/<field>` the way op 2 does. Returns its path. */
export function writeOp(dir, { token, vaults, offline = false }) {
	const file = path.join(dir, "op");
	fs.writeFileSync(path.join(dir, "op-data.json"), JSON.stringify({ token, vaults, offline }));
	fs.writeFileSync(
		file,
		`#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const data = JSON.parse(fs.readFileSync(path.join(__dirname, "op-data.json"), "utf8"));
const args = process.argv.slice(2);
fs.appendFileSync(path.join(__dirname, "op-calls.jsonl"), JSON.stringify({ args, envNames: Object.keys(process.env).sort() }) + "\\n");
const fail = (text) => (process.stderr.write("[ERROR] 2030/01/10 00:00:00 " + text + "\\n"), process.exit(1));
const ref = args.at(-1);
if (args[0] !== "read" || !ref.startsWith("op://")) fail("unknown command");
if (data.offline) fail("could not read secret '" + ref + "': dial tcp: lookup stand-in.invalid: no such host");
if (process.env.OP_SERVICE_ACCOUNT_TOKEN !== data.token) fail("could not read secret '" + ref + "': error initializing client: Validation: (failed to session.DecodeSACredentials)");
const [vault, item, field] = ref.slice("op://".length).split("/");
if (!data.vaults[vault]) fail('could not read secret \\'' + ref + '\\': "' + vault + "\\" isn't a vault in this account");
if (!data.vaults[vault][item]) fail('could not read secret \\'' + ref + '\\': "' + item + "\\" isn't an item in the \\"" + vault + '" vault');
if (!(field in data.vaults[vault][item])) fail("could not read secret '" + ref + "': item '" + vault + "/" + item + "' does not have a field '" + field + "'");
process.stdout.write(data.vaults[vault][item][field]);
`,
		{ mode: 0o755 },
	);
	return file;
}

/** The calls the stand-in `op` got: [{ args, envNames }]. */
export function opCalls(dir) {
	try {
		return fs.readFileSync(path.join(dir, "op-calls.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
	} catch {
		return [];
	}
}
