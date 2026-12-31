import { DiscordStore } from "./store.ts";
import { createManifestOwnerGrant } from "./query.ts";
import { canonicalUrl } from "./url.ts";
import { formatContainerRef, formatMessageRef, parseDiscordRef, parseSnowflake, type Snowflake } from "./snowflake.ts";
import type { HasMediaKind, SearchSortMode } from "./search-query.ts";
import { ControlStore } from "./bot/control-store.ts";
import { DiscordRestClient } from "./bot/discord-rest.ts";
import { McpHandler, MCP_TOOLS } from "./api/mcp.ts";
import type { ImageDescriber } from "./api/media.ts";
import { PrivacyReader, type CallerScope } from "./api/reading.ts";

export const DISCORD_PLUGIN_API_VERSION = 1 as const;

export const DISCORD_PLUGIN_MANIFEST = {
	id: "discord",
	scope: "mine",
	visibility: "subscribed",
	addresses: [
		{ type: "source", prefix: "source:discord", pattern: "^source:discord$", exact: true },
		{ type: "source", prefix: "source:discord:", pattern: "^source:discord:.+$" },
		{ type: "guild", prefix: "discord:guild:", pattern: "^discord:guild:\\d+$" },
		{ type: "category", prefix: "discord:category:", pattern: "^discord:category:\\d+$" },
		{ type: "channel", prefix: "discord:channel:", pattern: "^discord:channel:\\d+$" },
		{ type: "forum", prefix: "discord:forum:", pattern: "^discord:forum:\\d+$" },
		{ type: "thread", prefix: "discord:thread:", pattern: "^discord:thread:\\d+$" },
		{ type: "message", prefix: "discord:message:", pattern: "^discord:message:\\d+:\\d+$" },
		{ type: "forward-snapshot", prefix: "discord:forward-snapshot:", pattern: "^discord:forward-snapshot:\\d+:\\d+:\\d+$" },
		{ type: "attachment", prefix: "discord:attachment:", pattern: "^discord:attachment:\\d+:\\d+:\\d+$" },
		{ type: "embed-media", prefix: "discord:embed-media:", pattern: "^discord:embed-media:\\d+:\\d+:\\d+:(image|thumbnail|video)$" },
		{ type: "link-media", prefix: "discord:link-media:", pattern: "^discord:link-media:\\d+:\\d+:\\d+$" },
		{ type: "user", prefix: "discord:user:", pattern: "^discord:user:\\d+$" },
	],
	urlClaims: [
		{ hosts: ["discord.com", "www.discord.com", "canary.discord.com", "ptb.discord.com", "discordapp.com"], pathPrefix: "/channels/" },
	],
	queries: [
		{ id: "list", cost: "cpu" },
		{ id: "open", cost: "cpu" },
		{ id: "search", cost: "cpu" },
		{ id: "refresh", cost: "wait" },
	],
} as const;

export interface DiscordPluginOptions {
	dbPath: string;
	botToken: string;
	applicationId: Snowflake;
	discordApiBase?: string;
	publicUrl?: string | null;
	cacheDir?: string | null;
	personalGuildIds?: readonly Snowflake[];
	readonly?: boolean;
	guildAccessCacheTtlMs?: number;
	describer?: ImageDescriber;
	fetchImpl?: typeof fetch;
}

export interface SearchLaneHit {
	ref: string;
	containerRef: string;
	guildId: Snowflake;
	guildName: string;
	place: string | null;
	timestamp: string;
	authorDisplay: string | null;
	snippet: string;
	score: number;
	matchedIn: "message" | "forward";
	hasImages: boolean;
	hasAttachments: boolean;
}

export interface DiscordUrlBacklink {
	ref: string;
	channelRef: string;
	guildId: Snowflake;
	guildName: string;
	place: string | null;
	timestamp: string;
	authorDisplay: string | null;
	passage: string | null;
}

export interface DiscordPluginHandle {
	readonly apiVersion: typeof DISCORD_PLUGIN_API_VERSION;
	readonly id: "discord";
	readonly manifest: typeof DISCORD_PLUGIN_MANIFEST;
	readonly tools: typeof MCP_TOOLS;
	readonly store: DiscordStore;
	readonly control: ControlStore;
	readonly rest: DiscordRestClient;
	readonly reader: PrivacyReader;
	readonly mcp: McpHandler;
	ownsRef(ref: string): boolean;
	list(caller: CallerScope, opts?: { guildId?: Snowflake; channelId?: Snowflake; before?: Snowflake; after?: Snowflake; limit?: number; order?: "newest" | "oldest" }): Promise<unknown>;
	open(
		caller: CallerScope,
		ref: string,
		opts?: { before?: Snowflake; after?: Snowflake; around?: Snowflake; limit?: number; includeEdits?: boolean; fetchBytes?: boolean; skipIfLargerThanBytes?: number },
	): ReturnType<PrivacyReader["openRef"]>;
	search(
		caller: CallerScope,
		opts: {
			query?: string;
			guildId?: Snowflake;
			channelId?: Snowflake;
			authorId?: Snowflake;
			from?: string[];
			inChannels?: string[];
			mentions?: string[];
			has?: HasMediaKind[];
			pinned?: boolean | null;
			afterMs?: number;
			beforeMs?: number;
			sort?: SearchSortMode;
			offset?: number;
			limit?: number;
		},
	): ReturnType<PrivacyReader["searchAll"]>;
	/** O(1) corpus stability token for frozen search cursors (zero table scan). */
	revision(caller?: CallerScope): string;
	/** Ranked candidate lane for cross-source runtime search without duplicating Discord rows into another DB. */
	searchLane(
		caller: CallerScope,
		query: string,
		opts?: { guildId?: Snowflake; limit?: number; sort?: SearchSortMode; afterMs?: number; beforeMs?: number },
	): Promise<{
		hits: SearchLaneHit[];
		hasMore: boolean;
		truncated: boolean;
		partial: boolean;
		totalHits: number;
		revision: string;
	}>;
	/** First-class connection graph for any Discord message, channel, or thread (replies, forwards, citations, URL siblings). */
	connections(caller: CallerScope, ref: string, opts?: { limit?: number }): ReturnType<PrivacyReader["readConnections"]>;
	/** Live permission-checked URL backlinks directly from discord.db for cross-source runtime relations. */
	backlinksForUrl(caller: CallerScope, rawUrl: string, opts?: { limit?: number }): Promise<DiscordUrlBacklink[]>;
	callMcpTool(caller: CallerScope, name: string, args?: Record<string, unknown>): Promise<Record<string, unknown> | null>;
	close(): void;
}

export function ownsDiscordRef(ref: string): boolean {
	const trimmed = ref.trim();
	if (trimmed === "source:discord" || trimmed.startsWith("source:discord:")) return true;
	return parseDiscordRef(trimmed) !== null;
}

/**
 * Creates a self-contained in-process Discord plugin instance backed directly by a local discord.db.
 * Consumed both by standalone MCP/HTTP deployments and directly in-process by external runtimes.
 */
export function createDiscordPlugin(opts: DiscordPluginOptions): DiscordPluginHandle {
	const readonlyMode = opts.readonly === true;
	const store = new DiscordStore(opts.dbPath, { readonly: readonlyMode });
	const control = new ControlStore(store, { readonly: readonlyMode });
	for (const gid of opts.personalGuildIds ?? []) {
		parseSnowflake(gid);
		control.registerOwnerGrant(gid, createManifestOwnerGrant(`plugin_personal:${gid}`));
	}
	const rest = new DiscordRestClient({
		apiBase: opts.discordApiBase ?? "https://discord.com/api/v10",
		botToken: opts.botToken,
		applicationId: opts.applicationId,
		fetchImpl: opts.fetchImpl,
	});
	const reader = new PrivacyReader(control, rest, undefined, {
		readonly: readonlyMode,
		guildAccessCacheTtlMs: opts.guildAccessCacheTtlMs ?? (readonlyMode ? 5_000 : 0),
		publicUrl: opts.publicUrl ?? null,
		cacheDir: opts.cacheDir,
		describer: opts.describer,
	});
	const mcp = new McpHandler(reader);

	const readRevision = (caller?: CallerScope): string => {
		const dv = store.db.query<{ data_version: number }, []>("PRAGMA data_version").get()?.data_version ?? 0;
		const changeSeq = store.db.query<{ s: number | bigint }, []>("SELECT COALESCE(MAX(seq), 0) AS s FROM change_log").get()?.s ?? 0;
		const sharingSeq = store.db.query<{ s: number | bigint }, []>("SELECT COALESCE(MAX(seq), 0) FROM bot_sharing_log").get()?.s ?? 0;
		const scope = caller?.guildId ? `g:${caller.guildId}` : "all";
		return `discord:v1:${scope}:${dv}:${changeSeq}:${sharingSeq}`;
	};

	return {
		apiVersion: DISCORD_PLUGIN_API_VERSION,
		id: "discord",
		manifest: DISCORD_PLUGIN_MANIFEST,
		tools: MCP_TOOLS,
		store,
		control,
		rest,
		reader,
		mcp,

		ownsRef: ownsDiscordRef,
		revision: readRevision,

		async list(caller, listOpts = {}) {
			if (listOpts.channelId) {
				return reader.readMessages(caller, listOpts.channelId, {
					before: listOpts.before,
					after: listOpts.after,
					limit: listOpts.limit,
					order: listOpts.order,
				});
			}
			if (listOpts.guildId) return reader.listChannels(caller, listOpts.guildId);
			return { servers: await reader.listServers(caller) };
		},

		open(caller, ref, openOpts = {}) {
			return reader.openRef(caller, ref, openOpts);
		},

		search(caller, searchOpts) {
			return reader.searchAll(caller, { ...searchOpts, ...(readonlyMode ? { lightweight: true } : {}) });
		},

		async searchLane(caller, query, laneOpts = {}) {
			const revision = readRevision(caller);
			const res = await reader.searchLane(caller, {
				query,
				guildId: laneOpts.guildId,
				sort: laneOpts.sort,
				afterMs: laneOpts.afterMs,
				beforeMs: laneOpts.beforeMs,
				limit: laneOpts.limit ?? 25,
			});
			const maxRaw = res.hits.reduce((acc, h) => Math.max(acc, h.score), 0);
			const hits: SearchLaneHit[] = res.hits.map((h) => ({
				ref: h.ref,
				containerRef: h.containerRef,
				guildId: h.guildId,
				guildName: h.guildName,
				place: h.place,
				timestamp: h.timestamp,
				authorDisplay: h.authorDisplay,
				snippet: h.snippet,
				score: maxRaw > 0 ? Math.min(1, Math.max(0, h.score / maxRaw)) : 1,
				matchedIn: h.matchedIn,
				hasImages: h.hasImages,
				hasAttachments: h.hasAttachments,
			}));
			return {
				hits,
				hasMore: res.hasMore,
				truncated: res.hasMore,
				partial: false,
				totalHits: res.totalHits,
				revision,
			};
		},

		connections(caller, ref, connOpts = {}) {
			return reader.readConnections(caller, ref, connOpts);
		},

		async backlinksForUrl(caller, rawUrl, blOpts = {}) {
			const canon = canonicalUrl(rawUrl);
			if (!canon) return [];
			const limit = Math.min(Math.max(blOpts.limit ?? 50, 1), 200);
			const rows = store.db.query<{
				channel_id: bigint; message_id: bigint; guild_id: bigint | null; passage: string | null;
			}, [string, number]>(
				`SELECT DISTINCT channel_id, message_id, guild_id, passage
				 FROM urls
				 WHERE url_key = ?
				 ORDER BY message_id DESC
				 LIMIT ?`,
			).all(canon.key, limit * 3);

			const out: DiscordUrlBacklink[] = [];
			for (const r of rows) {
				if (!r.guild_id) continue;
				if (caller.guildId && caller.guildId !== r.guild_id.toString()) continue;
				try {
					const opened = await reader.openMessage(caller, r.channel_id.toString(), r.message_id.toString());
					if (opened.message.redacted || opened.message.deleted) continue;
					out.push({
						ref: formatMessageRef(r.channel_id, r.message_id),
						channelRef: formatContainerRef(r.channel_id, opened.channel.type),
						guildId: opened.message.guild_id,
						guildName: opened.guildName,
						place: opened.channel.place ?? `#${opened.channel.name}`,
						timestamp: opened.message.timestamp,
						authorDisplay: opened.message.author?.display ?? opened.message.author?.username ?? null,
						passage: r.passage ?? opened.message.rendered_content ?? opened.message.content,
					});
					if (out.length >= limit) break;
				} catch {
					// Hidden, withdrawn, or inaccessible channel/message -> skip without leaking
				}
			}
			return out;
		},

		async callMcpTool(caller, name, args = {}) {
			const res = await mcp.handle(caller, {
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name, arguments: args },
			});
			return res.body;
		},

		close() {
			store.close();
		},
	};
}
