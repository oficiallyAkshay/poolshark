// Helpers of the repo-checks workflow (.github/workflows/repo-checks.yml). No packages, no network.
//   node scripts/repo-checks.mjs osv-diff <base.json> <head.json>   fail when the head holds a hole the base lacks
//   node scripts/repo-checks.mjs jscpd <report.json> <changed-files-file>   list copies into the run summary, new first
import fs from "node:fs";

// "name@version:ID" for each hole in an osv-scanner JSON report.
export function holes(report) {
	const out = new Set();
	for (const r of report?.results ?? []) {
		for (const p of r.packages ?? []) {
			for (const v of p.vulnerabilities ?? []) out.add(`${p.package?.name}@${p.package?.version}:${v.id}`);
		}
	}
	return out;
}

export function newHoles(base, head) {
	const old = holes(base);
	return [...holes(head)].filter((h) => !old.has(h)).sort();
}

// Copies that touch a changed file come first.
export function summarizeCopies(report, changed) {
	const touched = new Set(changed);
	const rows = (report?.duplicates ?? []).map((d) => {
		const a = `${d.firstFile.name}:${d.firstFile.startLoc.line}`;
		const b = `${d.secondFile.name}:${d.secondFile.startLoc.line}`;
		return { text: `${a} and ${b} (${d.lines} lines)`, isNew: touched.has(d.firstFile.name) || touched.has(d.secondFile.name) };
	});
	rows.sort((x, y) => Number(y.isNew) - Number(x.isNew));
	const lines = ["### jscpd: copies (warning only)", ""];
	if (!rows.length) lines.push("No copies found.");
	for (const r of rows) lines.push(`- ${r.isNew ? "**new**" : "old"}: ${r.text}`);
	return lines.join("\n") + "\n";
}

function readJson(file) {
	return JSON.parse(fs.readFileSync(file, "utf8"));
}

export function main(argv) {
	const [cmd, a, b] = argv;
	if (cmd === "osv-diff") {
		// A report that is missing or unreadable is a crash of the scan: it never reads as a pass.
		const added = newHoles(readJson(a), readJson(b));
		if (added.length) {
			console.error(`This pull request adds ${added.length} known security hole(s):\n${added.join("\n")}`);
			return 1;
		}
		console.log("No new known security holes.");
		return 0;
	}
	if (cmd === "jscpd") {
		const changed = fs.readFileSync(b, "utf8").split("\n").filter(Boolean);
		process.stdout.write(summarizeCopies(readJson(a), changed));
		return 0;
	}
	console.error("usage: repo-checks.mjs osv-diff <base.json> <head.json> | jscpd <report.json> <changed-files>");
	return 2;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exitCode = main(process.argv.slice(2));
