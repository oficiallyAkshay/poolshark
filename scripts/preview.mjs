#!/usr/bin/env node
// Serves the static site folder for a look at it: node scripts/preview.mjs [port]
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "site");
const types = { ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript", ".svg": "image/svg+xml", ".png": "image/png", ".json": "application/json" };
const port = Number(process.argv[2] || process.env.PORT || 4173);

http.createServer((req, res) => {
	let p = path.normalize(decodeURIComponent(new URL(req.url, "http://x").pathname)).replace(/^(\.\.[/\\])+/, "");
	let file = path.join(root, p);
	if (!file.startsWith(root)) { res.writeHead(403).end(); return; }
	if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, "index.html");
	if (!fs.existsSync(file)) { res.writeHead(404).end("not found"); return; }
	res.writeHead(200, { "content-type": types[path.extname(file)] || "application/octet-stream" });
	fs.createReadStream(file).pipe(res);
}).listen(port, () => console.log(`site at http://localhost:${port}/`));
