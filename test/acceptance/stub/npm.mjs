#!/usr/bin/env node
/**
 * test/acceptance/stub/npm.mjs: a stand-in for npm in the update acceptance run. Each folder in $STUB_REGISTRY is one
 * published version of the package. It answers `view`, `install --prefix` and `audit signatures` as npm does; every
 * version carries provenance and an integrity value made from its name. No network. With no command it does nothing and
 * exits 0, because a bare `node --test` (the engine's pin test build) runs every file under test/ as a test.
 */
import fs from "node:fs";
import path from "node:path";

const reg = process.env.STUB_REGISTRY;
const [cmd, ...args] = process.argv.slice(2);
if (cmd === undefined) process.exit(0);
const integrity = (v) => `sha512-stub-${v}`;
if (cmd === "view" && args[0] === "poolshark") process.stdout.write(JSON.stringify(fs.readdirSync(reg).sort()));
else if (cmd === "view") process.stdout.write(JSON.stringify({ integrity: integrity(args[0].split("@")[1]), attestations: { provenance: { predicateType: "https://slsa.dev/provenance/v1" } } }));
else if (cmd === "install") {
	const dir = args[args.indexOf("--prefix") + 1];
	const v = args.at(-1).split("@")[1];
	fs.cpSync(path.join(reg, v), path.join(dir, "node_modules", "poolshark"), { recursive: true });
	fs.writeFileSync(path.join(dir, "node_modules", ".package-lock.json"), JSON.stringify({ packages: { "node_modules/poolshark": { version: v, integrity: integrity(v) } } }));
} else if (cmd === "audit") process.stdout.write("audited 1 package\n");
else process.exit(1);
