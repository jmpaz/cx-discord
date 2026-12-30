import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { createManifestOwnerGrant, type OwnerFullGrant } from "../query.ts";
import { parseSnowflake, type Snowflake } from "../snowflake.ts";

export const MANIFEST_SCHEMA = "discord-bot/v1" as const;

export type GuildPolicyMode = "shared" | "personal" | "open" | "opt-out";
export type MemberAccessMode = "opt-in" | "opt-out" | "all";
export type DeletePolicy = "hide" | "mark" | "erase";

export interface GuildPolicy {
	mode: GuildPolicyMode;
	memberMode: MemberAccessMode;
	deletePolicy: DeletePolicy;
	requireManagerConfirmation: boolean;
	requireMemberOptIn: boolean;
	autoConfirmChannels: boolean;
	includeBotMessages: boolean;
	allowAdminOptOut: boolean;
	liveReadThrough: boolean;
	ownerGrant?: OwnerFullGrant;
}

export interface GuildPolicyOverrides {
	memberMode?: MemberAccessMode;
	deletePolicy?: DeletePolicy;
	requireManagerConfirmation?: boolean;
	autoConfirmChannels?: boolean;
	includeBotMessages?: boolean;
	allowAdminOptOut?: boolean;
	liveReadThrough?: boolean;
}

export interface GuildManifest {
	id: Snowflake;
	name?: string;
	policy: GuildPolicy;
	channels: "all" | Snowflake[];
	categories: Snowflake[];
}

export interface ObservationPushConfig {
	enabled: boolean;
	endpoint: string;
	token: string | null;
	batchSize: number;
	pollIntervalMs: number;
}

export type DefaultGuildPolicyMode = "shared" | "open" | "opt-out";

export interface Manifest {
	schema: typeof MANIFEST_SCHEMA;
	bot: {
		applicationId: Snowflake;
		botToken: string;
		publicKey: string;
		clientSecret: string | null;
		contact: string | null;
		sourceUrl: string | null;
		privacyUrl: string;
		trialDays: number;
		defaultGuildPolicy: DefaultGuildPolicyMode | null;
		defaultDeletePolicy: DeletePolicy | null;
		discordApiBase: string;
		discordAuthorizeUrl: string;
		discordGatewayUrl: string | null;
	};
	storage: {
		path: string;
		retentionDays: number;
	};
	server: {
		listen: string;
		publicUrl: string;
	};
	gateway: {
		enabled: boolean;
		reconcileOnConnect: boolean;
		reconcileHistoryLimit: number;
		hourlyMaintenance: boolean;
	};
	observationPush?: ObservationPushConfig;
	guilds: GuildManifest[];
}

export class ManifestError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ManifestError";
	}
}

export function policyForMode(
	mode: GuildPolicyMode,
	includeBotOrOverrides?: boolean | GuildPolicyOverrides,
	manifestSource?: string,
): GuildPolicy {
	const ov: GuildPolicyOverrides =
		typeof includeBotOrOverrides === "boolean"
			? { includeBotMessages: includeBotOrOverrides }
			: (includeBotOrOverrides ?? {});
	let base: GuildPolicy;
	if (mode === "personal") {
		base = {
			mode: "personal",
			memberMode: "all",
			deletePolicy: "hide",
			requireManagerConfirmation: false,
			requireMemberOptIn: false,
			autoConfirmChannels: true,
			includeBotMessages: true,
			allowAdminOptOut: false,
			liveReadThrough: true,
			...(manifestSource ? { ownerGrant: createManifestOwnerGrant(manifestSource) } : {}),
		};
	} else if (mode === "open") {
		base = {
			mode: "open",
			memberMode: "all",
			deletePolicy: "hide",
			requireManagerConfirmation: false,
			requireMemberOptIn: false,
			autoConfirmChannels: true,
			includeBotMessages: true,
			allowAdminOptOut: false,
			liveReadThrough: true,
		};
	} else if (mode === "opt-out") {
		base = {
			mode: "opt-out",
			memberMode: "opt-out",
			deletePolicy: "hide",
			requireManagerConfirmation: false,
			requireMemberOptIn: false,
			autoConfirmChannels: true,
			includeBotMessages: true,
			allowAdminOptOut: true,
			liveReadThrough: false,
		};
	} else {
		base = {
			mode: "shared",
			memberMode: "opt-in",
			deletePolicy: "erase",
			requireManagerConfirmation: true,
			requireMemberOptIn: true,
			autoConfirmChannels: false,
			includeBotMessages: false,
			allowAdminOptOut: false,
			liveReadThrough: false,
		};
	}
	const memberMode = ov.memberMode ?? base.memberMode;
	return {
		...base,
		memberMode,
		deletePolicy: ov.deletePolicy ?? base.deletePolicy,
		requireManagerConfirmation: ov.requireManagerConfirmation ?? base.requireManagerConfirmation,
		requireMemberOptIn: memberMode === "opt-in",
		autoConfirmChannels: ov.autoConfirmChannels ?? base.autoConfirmChannels,
		includeBotMessages: ov.includeBotMessages ?? base.includeBotMessages,
		allowAdminOptOut: ov.allowAdminOptOut ?? base.allowAdminOptOut,
		liveReadThrough: ov.liveReadThrough ?? base.liveReadThrough,
	};
}

export function expandPath(raw: string): string {
	if (raw === "~") return homedir();
	if (raw.startsWith("~/")) return `${homedir()}/${raw.slice(2)}`;
	return raw;
}

function isSnowflakeString(value: unknown): value is Snowflake {
	if (typeof value !== "string") return false;
	try {
		parseSnowflake(value);
		return true;
	} catch {
		return false;
	}
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new ManifestError(`${label} must be a table/object`);
	}
	return value as Record<string, unknown>;
}

function optString(table: Record<string, unknown>, key: string): string | null {
	const value = table[key];
	if (value === undefined || value === null) return null;
	if (typeof value !== "string") throw new ManifestError(`${key} must be a string`);
	const trimmed = value.trim();
	return trimmed ? trimmed : null;
}

function reqString(table: Record<string, unknown>, key: string, section: string): string {
	const value = optString(table, key);
	if (!value) throw new ManifestError(`${section}.${key} is required`);
	return value;
}

function optBool(table: Record<string, unknown>, key: string, fallback: boolean): boolean {
	const value = table[key];
	if (value === undefined || value === null) return fallback;
	if (typeof value !== "boolean") throw new ManifestError(`${key} must be a boolean`);
	return value;
}

function optNumber(table: Record<string, unknown>, key: string, fallback: number, min = 0): number {
	const value = table[key];
	if (value === undefined || value === null) return fallback;
	if (typeof value !== "number" || !Number.isFinite(value) || value < min) {
		throw new ManifestError(`${key} must be a number >= ${min}`);
	}
	return value;
}

function snowflakeList(table: Record<string, unknown>, key: string, section: string): Snowflake[] {
	const value = table[key];
	if (value === undefined || value === null) return [];
	if (!Array.isArray(value)) throw new ManifestError(`${section}.${key} must be an array of snowflake strings`);
	const out: Snowflake[] = [];
	const seen = new Set<string>();
	for (const entry of value) {
		const id = typeof entry === "number" ? String(entry) : entry;
		if (!isSnowflakeString(id)) throw new ManifestError(`Invalid snowflake in ${section}.${key}: ${String(entry)}`);
		if (!seen.has(id)) {
			seen.add(id);
			out.push(id);
		}
	}
	return out;
}

function resolveSecret(
	table: Record<string, unknown>,
	base: string,
	section: string,
	env: Record<string, string | undefined>,
	required: boolean,
): string | null {
	if (table[base] !== undefined) {
		throw new ManifestError(
			`${section}.${base} must not be embedded inline; use ${section}.${base}_env or ${section}.${base}_file`,
		);
	}
	const filePath = optString(table, `${base}_file`);
	if (filePath) {
		const resolved = expandPath(filePath);
		if (!existsSync(resolved)) {
			if (required) throw new ManifestError(`${section}.${base}_file not found: ${resolved}`);
			return null;
		}
		const content = readFileSync(resolved, "utf8").trim();
		if (!content && required) throw new ManifestError(`${section}.${base}_file is empty: ${resolved}`);
		return content || null;
	}
	const envName = optString(table, `${base}_env`);
	if (envName) {
		const val = (env[envName] ?? "").trim();
		if (val) return val;
		if (required) throw new ManifestError(`Environment variable ${envName} (for ${section}.${base}_env) is not set`);
		return null;
	}
	if (required) throw new ManifestError(`Provide ${section}.${base}_env or ${section}.${base}_file`);
	return null;
}

function rejectRemovedWorkflows(raw: unknown, section: string, tomlHeader: string): void {
	if (raw === undefined || raw === null) return;
	const keys =
		typeof raw === "object" && !Array.isArray(raw)
			? Object.keys(raw as Record<string, unknown>).filter((k) => k.trim().length > 0)
			: [];
	const detail = keys.length ? ` (${keys.join(", ")})` : "";
	throw new ManifestError(
		`${section}${detail}: reaction workflows (transcribe, contextualize, arena_capture) have been removed. Remove [${tomlHeader}.*] from your config and use the HTTP API or /mcp instead.`,
	);
}

export function parseManifestToml(
	tomlText: string,
	options: { env?: Record<string, string | undefined>; requireSecrets?: boolean; sourceLabel?: string } = {},
): Manifest {
	const env = options.env ?? (process.env as Record<string, string | undefined>);
	const requireSecrets = options.requireSecrets ?? true;

	let parsed: unknown;
	try {
		parsed = Bun.TOML.parse(tomlText);
	} catch (error) {
		throw new ManifestError(`Invalid TOML manifest: ${error instanceof Error ? error.message : String(error)}`);
	}
	const root = asRecord(parsed, "manifest");
	if (root.schema !== MANIFEST_SCHEMA) {
		throw new ManifestError(`manifest.schema must be "${MANIFEST_SCHEMA}"`);
	}
	rejectRemovedWorkflows(root.workflows, "workflows", "workflows");

	const bot = asRecord(root.bot, "bot");
	const applicationId = reqString(bot, "application_id", "bot");
	if (!isSnowflakeString(applicationId)) throw new ManifestError("bot.application_id must be a snowflake");
	const botToken = resolveSecret(bot, "bot_token", "bot", env, requireSecrets) ?? "";
	const publicKey = resolveSecret(bot, "public_key", "bot", env, requireSecrets) ?? "";
	if (publicKey && !/^[0-9a-f]{64}$/i.test(publicKey)) {
		throw new ManifestError("bot.public_key must be a 64-hex-character Ed25519 key");
	}
	const clientSecret = resolveSecret(bot, "client_secret", "bot", env, false);

	const storage = root.storage ? asRecord(root.storage, "storage") : {};
	const storagePath = expandPath(optString(storage, "path") ?? "~/.local/share/discord-bot/discord.db");
	const retentionDays = Math.trunc(optNumber(storage, "retention_days", 60, 1));

	const server = root.server ? asRecord(root.server, "server") : {};
	const listen = optString(server, "listen") ?? "127.0.0.1:8787";
	const publicUrl = (optString(server, "public_url") ?? `http://${listen}`).replace(/\/+$/, "");

	const gateway = root.gateway ? asRecord(root.gateway, "gateway") : {};

	const guildsRaw = root.guilds ?? [];
	if (!Array.isArray(guildsRaw)) throw new ManifestError("guilds must be an array of tables ([[guilds]])");
	const seenGuilds = new Set<Snowflake>();
	const guilds: GuildManifest[] = guildsRaw.map((entry, index) => {
		const g = asRecord(entry, `guilds[${index}]`);
		const id = reqString(g, "id", `guilds[${index}]`);
		if (!isSnowflakeString(id)) throw new ManifestError(`guilds[${index}].id must be a snowflake`);
		if (seenGuilds.has(id)) throw new ManifestError(`Duplicate guild id in manifest: ${id}`);
		seenGuilds.add(id);

		const mode = (optString(g, "policy") ?? "shared") as GuildPolicyMode;
		if (mode !== "shared" && mode !== "personal" && mode !== "open" && mode !== "opt-out") {
			throw new ManifestError(`guilds[${index}].policy must be "shared", "personal", "open", or "opt-out"`);
		}

		let channels: "all" | Snowflake[] = "all";
		if (g.channels !== undefined && g.channels !== "all") {
			channels = snowflakeList(g, "channels", `guilds[${index}]`);
		}
		const categories = snowflakeList(g, "categories", `guilds[${index}]`);
		const memberModeRaw = optString(g, "member_mode");
		if (memberModeRaw && memberModeRaw !== "opt-in" && memberModeRaw !== "opt-out" && memberModeRaw !== "all") {
			throw new ManifestError(`guilds[${index}].member_mode must be "opt-in", "opt-out", or "all"`);
		}
		const deletePolicyRaw = optString(g, "delete_policy");
		if (deletePolicyRaw && deletePolicyRaw !== "hide" && deletePolicyRaw !== "mark" && deletePolicyRaw !== "erase") {
			throw new ManifestError(`guilds[${index}].delete_policy must be "hide", "mark", or "erase"`);
		}
		const overrides: GuildPolicyOverrides = {
			...(memberModeRaw ? { memberMode: memberModeRaw as MemberAccessMode } : {}),
			...(deletePolicyRaw ? { deletePolicy: deletePolicyRaw as DeletePolicy } : {}),
			...(g.require_manager_confirmation !== undefined ? { requireManagerConfirmation: optBool(g, "require_manager_confirmation", mode === "shared") } : {}),
			...(g.auto_confirm_channels !== undefined ? { autoConfirmChannels: optBool(g, "auto_confirm_channels", mode !== "shared") } : {}),
			...(g.include_bot_messages !== undefined ? { includeBotMessages: optBool(g, "include_bot_messages", mode !== "shared") } : {}),
			...(g.allow_admin_opt_out !== undefined ? { allowAdminOptOut: optBool(g, "allow_admin_opt_out", mode === "opt-out") } : {}),
			...(g.live_read_through !== undefined ? { liveReadThrough: optBool(g, "live_read_through", mode === "open" || mode === "personal") } : {}),
		};
		const policy = policyForMode(mode, overrides, mode === "personal" ? (options.sourceLabel ?? "manifest:discord-bot/v1") : undefined);
		rejectRemovedWorkflows(g.workflows, `guilds[${index}].workflows`, "guilds.workflows");

		return {
			id,
			name: optString(g, "name") ?? undefined,
			policy,
			channels,
			categories,
		};
	});

	let observationPush: ObservationPushConfig | undefined;
	if (root.observation_push !== undefined && root.observation_push !== null) {
		const op = asRecord(root.observation_push, "observation_push");
		const enabled = optBool(op, "enabled", true);
		if (enabled) {
			const endpoint = reqString(op, "endpoint", "observation_push");
			const token = resolveSecret(op, "token", "observation_push", env, false);
			observationPush = {
				enabled: true,
				endpoint,
				token,
				batchSize: Math.min(Math.trunc(optNumber(op, "batch_size", 50, 1)), 100),
				pollIntervalMs: Math.trunc(optNumber(op, "poll_interval_ms", 2000, 100)),
			};
		}
	}

	const rawDefaultPolicy = optString(bot, "default_guild_policy");
	let defaultGuildPolicy: DefaultGuildPolicyMode | null = null;
	if (rawDefaultPolicy !== null) {
		if (rawDefaultPolicy !== "shared" && rawDefaultPolicy !== "open" && rawDefaultPolicy !== "opt-out") {
			throw new ManifestError(`bot.default_guild_policy must be "shared", "open", or "opt-out" (got "${rawDefaultPolicy}")`);
		}
		defaultGuildPolicy = rawDefaultPolicy;
	}
	const rawDefaultDelete = optString(bot, "default_delete_policy");
	let defaultDeletePolicy: DeletePolicy | null = null;
	if (rawDefaultDelete !== null) {
		if (rawDefaultDelete !== "hide" && rawDefaultDelete !== "mark" && rawDefaultDelete !== "erase") {
			throw new ManifestError(`bot.default_delete_policy must be "hide", "mark", or "erase" (got "${rawDefaultDelete}")`);
		}
		defaultDeletePolicy = rawDefaultDelete;
	}

	return {
		schema: MANIFEST_SCHEMA,
		bot: {
			applicationId,
			botToken,
			publicKey,
			clientSecret,
			contact: optString(bot, "contact"),
			sourceUrl: optString(bot, "source_url"),
			privacyUrl: optString(bot, "privacy_url") ?? `${publicUrl}/privacy`,
			trialDays: Math.trunc(optNumber(bot, "trial_days", 0, 0)),
			defaultGuildPolicy,
			defaultDeletePolicy,
			discordApiBase: (optString(bot, "discord_api_base") ?? "https://discord.com/api/v10").replace(/\/+$/, ""),
			discordAuthorizeUrl: optString(bot, "discord_authorize_url") ?? "https://discord.com/oauth2/authorize",
			discordGatewayUrl: optString(bot, "discord_gateway_url"),
		},
		storage: {
			path: storagePath,
			retentionDays,
		},
		server: {
			listen,
			publicUrl,
		},
		gateway: {
			enabled: optBool(gateway, "enabled", true),
			reconcileOnConnect: optBool(gateway, "reconcile_on_connect", true),
			reconcileHistoryLimit: Math.trunc(optNumber(gateway, "reconcile_history_limit", 200, 1)),
			hourlyMaintenance: optBool(gateway, "hourly_maintenance", true),
		},
		...(observationPush ? { observationPush } : {}),
		guilds,
	};
}

export function loadManifestFile(
	path: string,
	options: { env?: Record<string, string | undefined>; requireSecrets?: boolean } = {},
): Manifest {
	const resolved = expandPath(path);
	if (!existsSync(resolved)) throw new ManifestError(`Manifest file not found: ${resolved}`);
	return parseManifestToml(readFileSync(resolved, "utf8"), { ...options, sourceLabel: resolved });
}

export function guildAllowsChannel(
	guild: GuildManifest,
	channelId: Snowflake,
	parentId: Snowflake | null = null,
	categoryId: Snowflake | null = null,
): boolean {
	if (guild.channels === "all" && guild.categories.length === 0) return true;
	const channelSet = guild.channels === "all" ? null : new Set(guild.channels);
	const categorySet = new Set(guild.categories);
	if (channelSet?.has(channelId)) return true;
	if (parentId && channelSet?.has(parentId)) return true;
	if (categorySet.has(channelId)) return true;
	if (categoryId && categorySet.has(categoryId)) return true;
	return false;
}

export interface SetupManifestInput {
	applicationId: Snowflake;
	listen?: string;
	publicUrl?: string;
	storagePath?: string;
	contact?: string;
	sourceUrl?: string;
	botTokenEnv?: string;
	publicKeyEnv?: string;
	clientSecretEnv?: string;
	guilds: Array<{
		id: Snowflake;
		name?: string;
		policy: GuildPolicyMode;
		deletePolicy?: DeletePolicy;
		channels?: "all" | Snowflake[];
		categories?: Snowflake[];
	}>;
}

function tomlStr(value: string): string {
	return JSON.stringify(value);
}

export function renderManifestToml(input: SetupManifestInput): string {
	const listen = input.listen ?? "127.0.0.1:8787";
	const publicUrl = input.publicUrl ?? `http://${listen}`;
	const storagePath = input.storagePath ?? "./data/discord.db";
	const lines: string[] = [
		`schema = ${tomlStr(MANIFEST_SCHEMA)}`,
		"",
		"[bot]",
		`application_id = ${tomlStr(input.applicationId)}`,
		`bot_token_env = ${tomlStr(input.botTokenEnv ?? "DISCORD_BOT_TOKEN")}`,
		`public_key_env = ${tomlStr(input.publicKeyEnv ?? "DISCORD_PUBLIC_KEY")}`,
		`client_secret_env = ${tomlStr(input.clientSecretEnv ?? "DISCORD_CLIENT_SECRET")}`,
	];
	if (input.contact) lines.push(`contact = ${tomlStr(input.contact)}`);
	if (input.sourceUrl) lines.push(`source_url = ${tomlStr(input.sourceUrl)}`);
	lines.push(
		"",
		"[storage]",
		`path = ${tomlStr(storagePath)}`,
		"# Old withdrawal logs and former reader links expire. Message history and active opt-outs have no age limit here.",
		"retention_days = 60",
		"",
		"[server]",
		`listen = ${tomlStr(listen)}`,
		`public_url = ${tomlStr(publicUrl)}`,
		"",
		"[gateway]",
		"enabled = true",
		"reconcile_on_connect = true",
		"reconcile_history_limit = 200",
		"hourly_maintenance = true",
	);
	for (const g of input.guilds) {
		lines.push("", "[[guilds]]", `id = ${tomlStr(g.id)}`);
		if (g.name) lines.push(`name = ${tomlStr(g.name)}`);
		lines.push(`policy = ${tomlStr(g.policy)}`);
		if (g.deletePolicy) lines.push(`delete_policy = ${tomlStr(g.deletePolicy)}`);
		if (g.channels && g.channels !== "all") {
			lines.push(`channels = [${g.channels.map(tomlStr).join(", ")}]`);
		} else {
			lines.push(`channels = "all"`);
		}
		if (g.categories?.length) {
			lines.push(`categories = [${g.categories.map(tomlStr).join(", ")}]`);
		}
	}
	return `${lines.join("\n")}\n`;
}
