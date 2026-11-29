/**
 * Watch themes: S2Code Dark is the default, Night Owl stays selectable, and
 * colour-off output carries no escapes.
 */

import { describe, test, expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { DEFAULT_THEME, THEME, THEMES, renderShell, resolveTheme } from "../../lib/tui/shell.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const BASIC = JSON.parse(readFileSync(join(HERE, "fixtures", "snapshot-basic.json"), "utf8"));
const NOW = Date.parse("2026-09-17T19:00:00Z");
const SHELL = join(HERE, "..", "..", "lib", "tui", "shell.js");
const VIEW = {
	snapshot: BASIC, providerFilter: null, selected: null, showEmail: false, showHelp: false,
	loading: false, error: null, lastUpdatedAt: "2026-09-17T19:00:00Z", nextRefreshAt: NOW + 42_000, interval: 60,
};

/** @param {string} hex */
function hue(hex) {
	const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255);
	const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
	if (!d) return null;
	const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
	return (h * 60 + 360) % 360;
}

describe("watch themes", () => {
	test("S2Code Dark is the default and matches the shared tokens", () => {
		expect(DEFAULT_THEME).toBe("s2-dark");
		const s2 = THEMES["s2-dark"];
		expect(s2.name).toBe("S2Code Dark");
		expect([s2.bg, s2.panel, s2.chrome, s2.selection, s2.fg]).toEqual(["#0c1119", "#121923", "#161d28", "#1d2635", "#e6ebf2"]);
		expect([s2.good, s2.warn, s2.bad]).toEqual(["#34d399", "#f59e0b", "#ef4444"]);
	});

	test("S2Code Dark chrome is cool slate/steel blue, never purple or warm", () => {
		const s2 = THEMES["s2-dark"];
		for (const key of ["bg", "panel", "chrome", "selection", "border", "track", "fg", "muted", "faint", "info", "brand"]) {
			const h = hue(s2[key]);
			expect(h === null || (h >= 195 && h <= 225)).toBe(true);
		}
		for (const color of s2.wordmark) {
			expect(hue(color)).toBeGreaterThanOrEqual(195);
			expect(hue(color)).toBeLessThanOrEqual(225);
		}
	});

	test("resolveTheme keeps Night Owl selectable and falls back to the default", () => {
		expect(resolveTheme("nightowl")).toBe(THEMES.nightowl);
		expect(resolveTheme(" NightOwl ")).toBe(THEMES.nightowl);
		expect(resolveTheme("S2-DARK")).toBe(THEMES["s2-dark"]);
		expect(resolveTheme(undefined)).toBe(THEMES["s2-dark"]);
		for (const invalid of ["toString", "constructor", "__proto__"]) expect(resolveTheme(invalid)).toBe(THEMES["s2-dark"]);
		expect(THEMES.nightowl.bg).toBe("#011627");
	});

	test("SHUVQUOTA_THEME selects the active theme at load", () => {
		const run = theme => spawnSync(process.execPath, ["-e", `const m = await import(${JSON.stringify(SHELL)}); console.log(m.THEME.name);`], {
			env: { ...process.env, SHUVQUOTA_THEME: theme }, encoding: "utf8",
		}).stdout.trim();
		expect(run("nightowl")).toBe("Night Owl");
		expect(run("")).toBe("S2Code Dark");
	});

	test("colour frames paint the active canvas; colour-off frames have no escapes", () => {
		const [r, g, b] = [1, 3, 5].map(i => parseInt(THEME.bg.slice(i, i + 2), 16));
		const colored = renderShell(VIEW, { cols: 100, rows: 30 }, { now: NOW, color: true }).lines.join("\n");
		expect(colored).toContain(`48;2;${r};${g};${b}`);
		const plain = renderShell(VIEW, { cols: 100, rows: 30 }, { now: NOW, color: false }).lines.join("\n");
		expect(plain).not.toContain("\x1b");
	});
});
