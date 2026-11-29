/**
 * Dashboard palette: S2Code Dark tokens are the default, the classic palette
 * stays selectable, and no raw colours bypass the tokens.
 */

import { describe, test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const WEB = join(dirname(fileURLToPath(import.meta.url)), "..", "web");
const CSS = readFileSync(join(WEB, "styles.css"), "utf8");

/** @param {string} selector */
function block(selector) {
	const start = CSS.indexOf(`${selector} {`);
	expect(start).toBeGreaterThanOrEqual(0);
	return CSS.slice(start, CSS.indexOf("}", start));
}

/** @param {string} body @param {string} name */
function token(body, name) {
	return body.match(new RegExp(`--${name}:\\s*([^;]+);`))?.[1].trim();
}

describe("dashboard theme", () => {
	test(":root uses the S2Code Dark palette and status colours", () => {
		const root = block(":root");
		expect(token(root, "bg")).toBe("#0c1119");
		expect(token(root, "surface")).toBe("#161d28");
		expect(token(root, "text")).toBe("#e6ebf2");
		expect(token(root, "brand")).toBe("#60a5fa");
		expect([token(root, "safe"), token(root, "watch"), token(root, "tight")]).toEqual(["#34d399", "#f59e0b", "#ef4444"]);
	});

	test("classic palette defines every root colour token", () => {
		const root = block(":root");
		const classic = block(':root[data-theme="classic"]');
		const colorTokens = [...root.matchAll(/--([a-z-]+):\s*(#|rgb)/g)].map(match => match[1]);
		expect(colorTokens.length).toBeGreaterThan(15);
		for (const name of colorTokens) expect(token(classic, name)).toBeDefined();
		expect(token(classic, "brand")).toBe("#e42528");
	});

	test("rules outside the palettes use tokens, not raw colours", () => {
		const rest = CSS.slice(CSS.indexOf("}", CSS.indexOf(':root[data-theme="classic"] {')) + 1);
		const raw = rest.match(/#[0-9a-f]{3,8}\b|rgba?\(/gi) ?? [];
		expect(raw.filter(value => value.toLowerCase() !== "#fff")).toEqual([]);
	});

	test("the page, manifest and service worker agree on the S2 shell colour and assets", () => {
		const html = readFileSync(join(WEB, "index.html"), "utf8");
		const manifest = JSON.parse(readFileSync(join(WEB, "manifest.webmanifest"), "utf8"));
		const sw = readFileSync(join(WEB, "sw.js"), "utf8");
		expect(html).toContain('<meta name="theme-color" content="#0c1119">');
		expect(manifest.theme_color).toBe("#0c1119");
		for (const asset of html.match(/\/(?:styles\.css|app\.js)\?v=\d+/g)) expect(sw).toContain(asset);
	});
});
