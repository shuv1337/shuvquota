import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { isManageable } from "./accounts.js";
import { validateResetId } from "./codex-resets.js";
import { CLAUDE_RESET_TYPES, validateClaudeGrantId, validateClaudeRequestId } from "./claude-resets.js";
import { sanitize } from "./tui/width.js";

const PROVIDER_IDS = ["codex", "claude", "grok", "antigravity", "cursor", "opencode-go", "colab", "google-ai-plan"];
const REMOVED_COMMANDS = new Set([
	"factory", "synthetic", "proxx", "switch", "sync", "set-plan",
]);
const REMOVED_FLAGS = new Set([
	"--local", "--native", "--no-factory", "--billing-day", "--oauth", "--manual",
	"--no-browser", "--base-url", "--token",
]);
const BOOLEAN_FLAGS = new Map([
	["--json", "json"], ["--compact", "compact"], ["-c", "compact"],
	["--once", "once"], ["--show-email", "showEmail"], ["--no-color", "noColor"],
	["--version", "version"], ["-v", "version"], ["--help", "help"], ["-h", "help"],
	["-w", "watch"], ["--dry-run", "dryRun"], ["--retry", "retry"],
]);
const VALUE_FLAGS = new Set(["--credit-id", "--request-id", "--grant-id", "--type"]);

function cliError(message, exitCode = 1) {
	return Object.assign(new Error(message), { exitCode });
}

function removedError(value) {
	return cliError(`'${value}' was removed in v2. Use npx shuvquota@1 … instead.`, 2);
}

/** Parse the v2 command surface without reading credentials or touching a terminal. */
export function parseArgs(args) {
	const options = { interval: 180 };
	const positional = [];
	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		const flag = arg.split("=", 1)[0];
		if (REMOVED_FLAGS.has(flag)) throw removedError(flag);
		if (VALUE_FLAGS.has(flag)) {
			const value = arg === flag ? args[++index] : arg.slice(flag.length + 1);
			// A missing value must never swallow the next flag (e.g. --request-id --dry-run).
			if (!value || value.startsWith("-")) throw cliError(`${flag} needs a value.`, 2);
			if (flag === "--credit-id") options.creditId = validateResetId(value);
			else if (flag === "--request-id") options.requestId = validateResetId(value);
			else if (flag === "--grant-id") options.grantId = validateClaudeGrantId(value);
			else if (!CLAUDE_RESET_TYPES.includes(value)) throw cliError(`--type must be one of ${CLAUDE_RESET_TYPES.join(", ")}.`, 2);
			else options.type = value;
		} else if (arg === "--interval" || arg.startsWith("--interval=")) {
			const value = arg === "--interval" ? args[++index] : arg.slice(11);
			const interval = Number(value);
			if (!value || !Number.isFinite(interval) || interval < 15) {
				throw cliError("--interval must be a number of seconds, at least 15.");
			}
			options.interval = interval;
		} else if (BOOLEAN_FLAGS.has(arg)) {
			options[BOOLEAN_FLAGS.get(arg)] = true;
		} else if (arg.startsWith("-")) {
			throw cliError(`Unknown option: ${arg}`);
		} else {
			positional.push(arg);
		}
	}
	const provider = PROVIDER_IDS.includes(positional[0]) ? positional.shift() : null;
	let command = positional.shift() ?? (provider ? "quota" : "watch");
	if (command === "reset" && options.watch) throw cliError("reset cannot be combined with --watch/-w.");
	if (options.watch) {
		if (!["quota", "tui", "watch"].includes(command)) positional.unshift(command);
		command = "watch";
	} else if (command === "tui") command = "watch";
	if (REMOVED_COMMANDS.has(command)) throw removedError(command);
	if (!provider && !["quota", "watch", "accounts", "sources"].includes(command)) {
		throw cliError(`Unknown command: ${command}`);
	}
	if (provider && ![
		"quota", "watch", "accounts", "sources", "add", "reauth", "rename", "remove", "reset",
	].includes(command)) {
		positional.unshift(command);
		command = "quota";
	}
	if (options.dryRun && command !== "reset") throw removedError("--dry-run");
	if (command === "reset" && !["codex", "claude"].includes(provider)) {
		throw cliError("Reset redemption is supported only for Codex and Claude.");
	}
	if (command !== "reset" && (options.creditId !== undefined || options.requestId !== undefined)) {
		throw cliError("--credit-id and --request-id require cq codex|claude reset <label>.");
	}
	if (options.creditId !== undefined && provider !== "codex") throw cliError("--credit-id requires cq codex reset <label>.");
	if ((options.type !== undefined || options.grantId !== undefined || options.dryRun || options.retry)
		&& !(command === "reset" && provider === "claude")) {
		throw cliError("--type, --grant-id, --dry-run and --retry require cq claude reset <label>.");
	}
	if (provider === "claude" && options.requestId !== undefined) validateClaudeRequestId(options.requestId);
	if (options.retry && (options.grantId === undefined || options.requestId === undefined)) {
		throw cliError("--retry requires both --grant-id and --request-id from the earlier attempt.", 2);
	}
	if (options.retry && (options.dryRun || options.type !== undefined)) {
		throw cliError("--retry cannot be combined with --dry-run or --type.", 2);
	}
	const count = positional.length;
	if (!options.help && !options.version) {
		const maximum = command === "rename" ? 2 : ["accounts", "sources"].includes(command) ? 0 : 1;
		const minimum = command === "rename" ? 2 : ["reauth", "remove", "reset"].includes(command) ? 1 : 0;
		if (count < minimum || count > maximum) {
			throw cliError(`Invalid arguments for ${provider ? `${provider} ` : ""}${command}. See --help.`);
		}
	}
	return { provider, command, args: positional, options };
}

const READ_ONLY_HELP_NOTES = Object.freeze({
	colab: "Note: Colab is read-only (no add/reauth/rename/remove). Configure a mode 0600 JSON token file at ~/.config/shuvquota/colab-access-token.json or COLAB_ACCESS_TOKEN_FILE.",
	"google-ai-plan": "Note: Google AI Plan is read-only (no add/reauth/rename/remove). Sign in via Shuvcode; credentials are discovered read-only from Shuvcode/OpenCode stores.",
	cursor: "Note: Cursor is read-only (no add/reauth/rename/remove). Manage credentials in T3 Code (SHUVQUOTA_T3_STATE_DIR).",
	"opencode-go": "Note: OpenCode Go is read-only (no add/reauth/rename/remove). Configure keys in Shuvcode, OpenCode, or OPENCODE_GO_API_KEY.",
});

/** Compact, shared command help for all providers. */
export function helpText(provider = null) {
	if (provider && !isManageable(provider)) {
		return [
			"shuvquota — multi-account quota monitor",
			"",
			`cq ${provider} [quota] [label]    Show ${provider} quota once`,
			`cq ${provider} watch [label]      Live quota view filtered to ${provider}`,
			`cq ${provider} sources            List physical read-only credential sources`,
			"",
			READ_ONLY_HELP_NOTES[provider] ?? `Note: ${provider} accounts are read-only.`,
			"",
			"Providers: codex, claude, grok, antigravity, cursor, opencode-go, colab, google-ai-plan",
			"Options: --json --compact --once --show-email --no-color",
			"         --interval <seconds> (default 180, minimum 15) --version --help",
		].join("\n");
	}
	const prefix = provider ? `cq ${provider}` : "cq <provider>";
	return [
		"shuvquota — multi-account quota monitor",
		"",
		"cq                         Live quota view (default)",
		"cq watch                   Live quota view (aliases: tui, -w)",
		"cq quota [label]           Show quota once, optionally filtered by label",
		"cq accounts                List managed accounts",
		"cq sources                 List physical credential sources",
		`${prefix} [quota] [label]`,
		`${prefix} add [label]`,
		`${prefix} reauth <label>`,
		`${prefix} rename <old> <new>`,
		`${prefix} remove <label>`,
		"cq codex reset <label>     Spend one banked reset (managed accounts only)",
		"         [--credit-id <id>] [--request-id <id>]",
		"cq claude reset <label>    Claim one held limit reset (managed accounts only)",
		"         [--type weekly|fable|session|full] [--grant-id <id>] [--dry-run]",
		"         --retry --grant-id <id> --request-id <id>  (settle an uncertain claim)",
		"         Exit: 0 applied/already used, 1 nothing redeemed, 2 usage, 3 uncertain",
		"",
		"Providers: codex, claude, grok, antigravity, cursor, opencode-go, colab, google-ai-plan",
		"Options: --json --compact --once --show-email --no-color",
		"         --interval <seconds> (default 180, minimum 15) --version --help",
	].join("\n");
}

/** Read package metadata relative to the installed module. */
export function packageVersion() {
	return JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
}

/**
 * Execute the parsed command; dependencies may be injected for offline tests.
 * @returns {Promise<number | undefined>} a non-zero exit code for a reported, unsuccessful outcome
 */
export async function runCli(argv = process.argv.slice(2), deps = {}) {
	const parsed = parseArgs(argv);
	const { provider, command, args, options } = parsed;
	const output = deps.output ?? process.stdout;
	const errorOutput = deps.errorOutput ?? process.stderr;
	const write = value => output.write(`${value}\n`);
	if (options.version) { write(packageVersion()); return; }
	if (options.help) { write(helpText(provider)); return; }
	const registryModule = deps.providers ? null : await import("./providers/index.js");
	const registry = deps.providers ?? (provider ? registryModule.allProviders : registryModule.providers);
	const selected = provider ? registry.filter(item => item.id === provider) : registry;
	if (provider && selected.length === 0) throw cliError(`Unknown provider: ${provider}`);
	const snapshots = deps.snapshots ?? await import("./snapshot.js");
	if (command === "reset" && provider === "claude") {
		const reset = deps.claudeResets ?? await import("./claude-resets.js");
		const { DEFAULT_TIME_ZONE } = await import("./tui/render.js");
		const outcome = await reset.claimClaudeReset(args[0], {
			type: options.type, grantId: options.grantId, requestId: options.requestId,
			retry: Boolean(options.retry), dryRun: Boolean(options.dryRun),
			...(deps.store ? { store: deps.store } : {}),
			onBeforeSend: ({ requestId, grantId, retry, listed }) => {
				errorOutput.write(`Reset request ID: ${requestId}\nGrant ID: ${grantId}\n`);
				if (retry && !listed) {
					errorOutput.write("Claude no longer lists this grant; resending the same request so Claude can settle it.\n");
				}
			},
		});
		const view = reset.presentClaudeReset(outcome, { timeZone: DEFAULT_TIME_ZONE });
		write(options.json ? JSON.stringify(view.json) : view.lines.join("\n"));
		if (options.json && view.notice) errorOutput.write(`${view.notice}\n`);
		return view.exitCode || undefined;
	}
	if (command === "reset") {
		const requestId = options.requestId ?? randomUUID();
		const useReset = deps.useCodexReset ?? (await import("./codex-resets.js")).useCodexReset;
		errorOutput.write(`Reset request ID: ${requestId}\n`);
		const result = await useReset(args[0], {
			requestId, creditId: options.creditId, ...(deps.store ? { store: deps.store } : {}),
		});
		const messages = {
			reset: `Reset applied (${result.windowsReset} quota windows).`,
			nothing_to_reset: "Nothing to reset.",
			no_credit: "No reset credit available.",
			already_redeemed: "Request already redeemed; no new reset applied.",
		};
		write(options.json ? JSON.stringify({ provider: "codex", ...result }) : messages[result.code]);
		return;
	}
	if (command === "sources") {
		const sources = (await Promise.all(selected.map(item => item.discoverSources()))).flat();
		const cleanSourceText = value => {
			const text = sanitize(typeof value === "string" ? value : "");
			return options.showEmail ? text : text.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
				email => snapshots.maskEmail(email) ?? "[redacted]");
		};
		const records = sources.map(source => {
			let location = source.location;
			if (source.kind === "remote") {
				try {
					const url = new URL(location);
					url.username = ""; url.password = ""; url.search = ""; url.hash = "";
					location = url.toString();
				} catch { location = "remote"; }
			}
			return { provider: cleanSourceText(source.provider), label: cleanSourceText(source.label),
				kind: ["managed", "env", "harness", "remote"].includes(source.kind) ? source.kind : "harness",
				location: cleanSourceText(location),
				identityKey: source.identityKey == null ? null : cleanSourceText(source.identityKey),
				writable: Boolean(source.writable) };
		});
		if (options.json) write(JSON.stringify(records, null, 2));
		else for (const source of records) write(`${source.provider}\t${source.label}\t${source.kind}\t${source.writable ? "writable" : "read-only"}\t${source.location}`);
		return;
	}
	if (["accounts", "add", "reauth", "rename", "remove"].includes(command)) {
		const store = deps.store ?? await import("./credential-store.js");
		const accounts = await import("./accounts.js");
		if (command === "accounts") {
			const seen = new Set();
			const records = selected.filter(item => accounts.isManageable(item.id))
				.flatMap(item => store.listManagedAccounts(item.id).flatMap(row => {
					const identity = `${item.id}:${row.raw.accountId ?? row.raw.email ?? row.label}`;
					if (seen.has(identity)) return [];
					seen.add(identity);
					return [{ provider: item.id, label: snapshots.redactIdentityText(row.label),
						email: options.showEmail && snapshots.maskEmail(row.raw.email)
							? snapshots.sanitizeText(row.raw.email, 254) : snapshots.maskEmail(row.raw.email) }];
				}));
			if (options.json) write(JSON.stringify(records, null, 2));
			else if (!records.length) write("No managed accounts. Use cq <provider> add.");
			else for (const account of records) write([account.provider, account.label, account.email].filter(Boolean).join("\t"));
			return;
		}
		let label = args[0];
		if (command === "add" && !label && accounts.isManageable(provider)) {
			if (!process.stdin.isTTY && !deps.promptInput) throw cliError("Provide an account label: cq <provider> add <label>.");
			const prompt = deps.promptInput ?? (await import("./prompts.js")).promptInput;
			label = await prompt("Account label: ");
		}
		const target = selected[0];
		try {
			if (command === "add") await accounts.addAccount(target, label, { store });
			else if (command === "reauth") await accounts.reauthAccount(target, label, { store });
			else if (command === "rename") accounts.renameAccount(target, label, args[1], { store });
			else accounts.removeAccount(target, label, { store });
		} catch (error) {
			if (error instanceof accounts.AccountError) throw cliError(error.message);
			throw error;
		}
		const result = { provider, command, label: command === "rename" ? args[1] : label };
		write(options.json ? JSON.stringify(result) : `${provider}: ${command} ${result.label}`);
		return;
	}
	const load = deps.loadSnapshot ?? (await import("./quota.js")).loadSnapshot;
	const color = !options.noColor && process.env.NO_COLOR === undefined && Boolean(output.isTTY);
	if (command === "watch" && !options.once && !options.json && !options.compact) {
		const watch = deps.runWatch ?? (await import("./tui/app.js")).runWatch;
		if (await watch({ providers: selected, loadSnapshot: load, labelFilter: args[0],
			interval: options.interval, showEmail: options.showEmail, color })) return;
		errorOutput.write("Watch needs an interactive terminal; showing quota once.\n");
	}
	const snapshot = await load({ providers: selected, labelFilter: args[0] });
	const display = snapshots.toDisplaySnapshot(snapshot, { showEmail: options.showEmail });
	if (options.json) { write(JSON.stringify(display, null, 2)); return; }
	const render = deps.render ?? await import("./tui/render.js");
	const lines = options.compact ? render.renderCompact(display, { showEmail: options.showEmail })
		: render.renderStatic(display, { cols: output.columns ?? 80, color, showEmail: options.showEmail });
	write(lines.join("\n"));
}
