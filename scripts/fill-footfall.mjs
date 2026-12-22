#!/usr/bin/env node
/**
 * scripts/fill-footfall.mjs: writes the counts of footfall.numbers.json (the footfall branch) into the landing page.
 * Each <b data-ff="<metric>"> element gets that metric's display value, so the page shows real numbers without
 * JavaScript. The typed value stays when the file is missing or unreadable, or a metric is missing or stale.
 *
 *   node scripts/fill-footfall.mjs <numbers.json> <page.html> [--today YYYY-MM-DD]
 *
 * Each kept key is named on a GitHub Actions warning line, so a deploy that ships typed counts says so.
 *
 * Exit code: 0, also when nothing could be filled; 1 when the page has a data-ff marker the fill did not
 * read (its count differs from filled plus kept); 2 for a usage error.
 */
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const DAY = 86_400_000;

// A "< 50" bucket keeps the page's thin space after the sign.
const toHtml = (display) =>
	String(display).replace(/^< /, "< ").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c])
		.replace(/ /g, "&#8201;");

const fresh = (m, today) => Date.parse(today) - Date.parse(m.as_of) <= (m.stale_after_days ?? Infinity) * DAY;

export function fillFootfall(html, numbers, today) {
	const filled = [];
	const kept = [];
	const out = html.replace(/(<b data-ff="([^"]+)">)[^<]*(<\/b>)/g, (whole, open, key, close) => {
		const m = numbers?.metrics?.[key];
		if (m?.display == null || !fresh(m, today)) return (kept.push(key), whole);
		filled.push(key);
		return open + toHtml(m.display) + close;
	});
	const markers = (html.match(/data-ff=/g) || []).length;
	return { html: out, filled, kept, markers };
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
	const [numbersPath, pagePath, flag, day] = process.argv.slice(2);
	if (!numbersPath || !pagePath || (flag && flag !== "--today")) {
		console.error("usage: node scripts/fill-footfall.mjs <numbers.json> <page.html> [--today YYYY-MM-DD]");
		process.exit(2);
	}
	let numbers = null;
	try {
		numbers = JSON.parse(fs.readFileSync(numbersPath, "utf8"));
	} catch (err) {
		console.log(`No readable numbers file (${err.message.split("\n")[0]}); the page keeps its typed counts.`);
	}
	const r = fillFootfall(fs.readFileSync(pagePath, "utf8"), numbers, day ?? new Date().toISOString().slice(0, 10));
	fs.writeFileSync(pagePath, r.html);
	console.log(`Filled: ${r.filled.join(", ") || "none"}. Kept typed: ${r.kept.join(", ") || "none"}.`);
	if (r.kept.length) console.log(`::warning title=Typed hero counts::The page keeps its typed value for ${r.kept.join(", ")}.`);
	if (r.markers !== r.filled.length + r.kept.length) {
		console.error(`::error title=Unread hero count::The page has ${r.markers} data-ff markers, but the fill read ${r.filled.length + r.kept.length}.`);
		process.exit(1);
	}
}
