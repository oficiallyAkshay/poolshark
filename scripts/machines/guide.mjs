/**
 * scripts/machines/guide.mjs: reads docs/several-machines.md for the acceptance run of several machines and for its test.
 * A fenced block whose first line holds `on=<client|server|mac>` and `step=<id>` is a step of the guide. CI runs the steps
 * of `client` (the first machine) and `server` (the second) in ORDER; a `mac` step is only checked for its form.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const GUIDE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../docs/several-machines.md");

/** The blocks of the guide: { lang, on, step, body, line }. A block with no `step=` is only read by a person. */
export function parseGuide(text = fs.readFileSync(GUIDE, "utf8")) {
	const blocks = [];
	const lines = text.split("\n");
	for (let i = 0; i < lines.length; i++) {
		const open = /^```(\S*)\s*(.*)$/.exec(lines[i]);
		if (!open) continue;
		const start = i + 1;
		let end = start;
		while (end < lines.length && !/^```\s*$/.test(lines[end])) end++;
		const attrs = Object.fromEntries([...open[2].matchAll(/(\w+)=(\S+)/g)].map((m) => [m[1], m[2]]));
		blocks.push({ lang: open[1], on: attrs.on ?? null, step: attrs.step ?? null, body: lines.slice(start, end).join("\n") + "\n", line: i + 1 });
		i = end;
	}
	return blocks;
}

/** The order CI follows. `after` names a check the run makes in between (see acceptance-machines.mjs). */
export const ORDER = [
	{ on: "client", step: "install" },
	{ on: "client", step: "version" },
	{ on: "client", step: "install-claude" },
	{ on: "client", step: "one-token" },
	{ on: "client", step: "one-config" },
	{ on: "client", step: "one-check" },
	{ on: "client", step: "update-check" },
	{ on: "client", step: "update" },
	{ on: "client", step: "update-back" },
	{ on: "server", step: "serve-user" },
	{ on: "server", step: "serve-install" },
	{ on: "server", step: "serve-install-claude" },
	{ on: "server", step: "serve-token" },
	{ on: "server", step: "serve-config" },
	{ on: "server", step: "serve-unit" },
	{ on: "server", step: "serve-start" },
	{ on: "server", step: "serve-check" },
	{ on: "server", step: "serve-update" },
	{ on: "server", step: "serve-back" },
	{ on: "client", step: "client-token" },
	{ on: "client", step: "client-config" },
	{ on: "client", step: "client-check" },
	{ on: "client", step: "client-tick" },
	{ on: "client", step: "client-collect" },
	{ on: "server", step: "serve-remove" },
	{ on: "client", step: "one-remove" },
];

/**
 * The few places where a clean CI machine cannot do what a reader does, each named so that a change of the guide's line
 * fails the run: the package comes from the packed checkout, the Claude program is the stand-in, and the update comes
 * from a stand-in npm. Every rule must match the guide at least once.
 */
export const SUBSTITUTIONS = [
	{ name: "package", from: /^((?:sudo -u poolshark )?npm install -g(?: --prefix \S+)?) poolshark$/gm, to: "$1 /work/poolshark.tgz" },
	{ name: "claude", from: /^sudo npm install -g @anthropic-ai\/claude-code$/gm, to: "sudo install -m 755 /work/claude /usr/local/bin/claude" },
	{ name: "update-user", from: /^(sudo -u poolshark POOLSHARK_STATE_DIR=\/var\/lib\/poolshark) /gm, to: "$1 POOLSHARK_NPM=/work/stub/npm.mjs STUB_REGISTRY=/work/registry " },
	{ name: "update", from: /^poolshark update/gm, to: "POOLSHARK_NPM=/work/stub/npm.mjs STUB_REGISTRY=/work/registry poolshark update" },
];

/** The body of a step as CI runs it, and the names of the rules it used. */
export function substitute(body) {
	const used = [];
	let out = body;
	for (const rule of SUBSTITUTIONS) {
		const next = out.replace(rule.from, rule.to);
		if (next !== out) used.push(rule.name);
		out = next;
	}
	return { body: out, used };
}

/** The unit file of the guide's `serve-unit` step, as { section: { key: [values] } }. */
export function parseUnit(text) {
	const unit = {};
	let section = null;
	for (const line of text.split("\n")) {
		const s = /^\[(\w+)\]$/.exec(line);
		if (s) section = unit[s[1]] = {};
		else if (section && /^\w+=/.test(line)) (section[line.slice(0, line.indexOf("="))] ??= []).push(line.slice(line.indexOf("=") + 1));
	}
	return unit;
}

/** The body of a here-document in a step: the text between `<<'EOF'` (or `<<EOF`) and the line EOF. */
export function heredoc(body) {
	const m = /<<'?EOF'?\n([\s\S]*?)\nEOF\n/.exec(body);
	return m ? m[1] : null;
}
