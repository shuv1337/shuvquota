/**
 * Icon paths for providers that ship a logo. Providers without an entry fall
 * back to a monogram tile (see `providerMonogram`).
 */
export const PROVIDER_ICONS = Object.freeze({
	codex: "/icons/providers/openai.svg",
	claude: "/icons/providers/claude.svg",
	grok: "/icons/providers/xai.svg",
	antigravity: "/icons/providers/antigravity.svg",
	cursor: "/icons/providers/cursor.svg",
	"opencode-go": "/icons/providers/opencode.svg",
});

/**
 * @param {string} providerId
 * @returns {string|null}
 */
export function providerIcon(providerId) {
	return PROVIDER_ICONS[providerId] ?? null;
}

/**
 * The provider's initial, shown in a tile when it has no icon.
 * @param {string} name
 * @returns {string} One uppercase character, or "?" for an empty name.
 */
export function providerMonogram(name) {
	const first = [...String(name ?? "").trim()][0];
	return first ? first.toUpperCase() : "?";
}
