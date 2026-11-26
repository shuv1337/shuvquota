import { expect, test } from "bun:test";
import { createQuotaLoader } from "../lib/shuvquota-server.js";

function rawSnapshot() {
	return {
		complete: true,
		generatedAt: "2026-11-25T12:00:00.000Z",
		providers: [{
			id: "cursor",
			name: "Cursor",
			accounts: [{
				label: "Cursor-1",
				email: "seat.owner@example.com",
				status: "ok",
				apiKey: "fixture-secret-key",
				location: "/home/someone/.config/t3/settings.json",
				windows: [{ id: "api", label: "API", percentRemaining: 40, resetsAt: "2026-12-01T00:00:00.000Z" }],
				extras: [],
			}],
		}],
	};
}

test("the dashboard loader masks emails by default", async () => {
	const loader = createQuotaLoader({ execute: async () => rawSnapshot() });
	const snapshot = await loader.getSnapshot();
	expect(snapshot.providers[0].accounts[0].email).toBe("s***@example.com");
	expect(JSON.stringify(snapshot)).not.toContain("seat.owner");
});

test("the operator opt-in widens only the email field", async () => {
	const loader = createQuotaLoader({ execute: async () => rawSnapshot(), showEmail: true });
	const snapshot = await loader.getSnapshot();
	const json = JSON.stringify(snapshot);
	expect(snapshot.providers[0].accounts[0].email).toBe("seat.owner@example.com");
	expect(json).not.toContain("fixture-secret-key");
	expect(json).not.toContain("/home/someone");
	expect(Object.keys(snapshot.providers[0].accounts[0]).sort())
		.toEqual(["email", "error", "extras", "label", "plan", "status", "windows"]);
});
