export const DISCORD_EPOCH_MS = 1_420_070_400_000n;
const MAX_I64 = (1n << 63n) - 1n;
const SNOWFLAKE_RE = /^[0-9]{1,20}$/;

export type Snowflake = string;

export const ChannelType = {
	GUILD_TEXT: 0,
	DM: 1,
	GUILD_VOICE: 2,
	GROUP_DM: 3,
	GUILD_CATEGORY: 4,
	GUILD_ANNOUNCEMENT: 5,
	ANNOUNCEMENT_THREAD: 10,
	PUBLIC_THREAD: 11,
	PRIVATE_THREAD: 12,
	GUILD_STAGE_VOICE: 13,
	GUILD_DIRECTORY: 14,
	GUILD_FORUM: 15,
	GUILD_MEDIA: 16,
} as const;

export const MessageType = {
	DEFAULT: 0,
	RECIPIENT_ADD: 1,
	RECIPIENT_REMOVE: 2,
	CALL: 3,
	CHANNEL_NAME_CHANGE: 4,
	CHANNEL_ICON_CHANGE: 5,
	CHANNEL_PINNED_MESSAGE: 6,
	USER_JOIN: 7,
	THREAD_CREATED: 18,
	REPLY: 19,
	CHAT_INPUT_COMMAND: 20,
	THREAD_STARTER_MESSAGE: 21,
} as const;

export const MessageFlags = {
	CROSSPOSTED: 1 << 0,
	IS_CROSSPOST: 1 << 1,
	SUPPRESS_EMBEDS: 1 << 2,
	SOURCE_MESSAGE_DELETED: 1 << 3,
	HAS_THREAD: 1 << 5,
	EPHEMERAL: 1 << 6,
	LOADING: 1 << 7,
	IS_VOICE_MESSAGE: 1 << 13,
	HAS_SNAPSHOT: 1 << 14,
	IS_COMPONENTS_V2: 1 << 15,
} as const;

export function parseSnowflake(value: unknown, field = "snowflake"): bigint {
	if (typeof value === "bigint") {
		if (value < 0n || value > MAX_I64) throw new Error(`Invalid ${field}: out of signed 64-bit snowflake range`);
		return value;
	}
	if (typeof value !== "string" || !SNOWFLAKE_RE.test(value)) {
		throw new Error(`Invalid ${field}: expected decimal snowflake string`);
	}
	const parsed = BigInt(value);
	if (parsed < 0n || parsed > MAX_I64) throw new Error(`Invalid ${field}: out of signed 64-bit snowflake range`);
	return parsed;
}

export function parseOptionalSnowflake(value: unknown, field = "snowflake"): bigint | null {
	if (value === null || value === undefined) return null;
	return parseSnowflake(value, field);
}

export function formatSnowflake(id: bigint): Snowflake {
	return id.toString();
}

export function snowflakeToMs(id: bigint): number {
	return Number((id >> 22n) + DISCORD_EPOCH_MS);
}

export function snowflakeToIso(id: bigint): string {
	return new Date(snowflakeToMs(id)).toISOString();
}

export function msToMinSnowflake(ms: number): bigint {
	const delta = BigInt(Math.floor(ms)) - DISCORD_EPOCH_MS;
	if (delta <= 0n) return 0n;
	return delta << 22n;
}

export function msToMaxSnowflake(ms: number): bigint {
	const delta = BigInt(Math.floor(ms)) - DISCORD_EPOCH_MS;
	if (delta < 0n) return 0n;
	return (delta << 22n) | 0x3fffffn;
}

export function makeSnowflake(timestampMs: number, sequence = 0, worker = 0): bigint {
	const delta = BigInt(Math.floor(timestampMs)) - DISCORD_EPOCH_MS;
	if (delta < 0n) throw new Error("Timestamp predates Discord epoch (2015-01-01T00:00:00.000Z)");
	return (delta << 22n) | (BigInt(worker & 0x3ff) << 12n) | BigInt(sequence & 0xfff);
}

export function compareSnowflake(a: bigint, b: bigint): -1 | 0 | 1 {
	return a < b ? -1 : a > b ? 1 : 0;
}

export function isThreadType(channelType: number): boolean {
	return channelType === ChannelType.ANNOUNCEMENT_THREAD
		|| channelType === ChannelType.PUBLIC_THREAD
		|| channelType === ChannelType.PRIVATE_THREAD;
}

export function isDmType(channelType: number): boolean {
	return channelType === ChannelType.DM || channelType === ChannelType.GROUP_DM;
}

export function isForumType(channelType: number): boolean {
	return channelType === ChannelType.GUILD_FORUM || channelType === ChannelType.GUILD_MEDIA;
}

export function isCategoryType(channelType: number): boolean {
	return channelType === ChannelType.GUILD_CATEGORY;
}

export function containerRefKind(channelType: number): "category" | "channel" | "forum" | "thread" | "dm" {
	if (isCategoryType(channelType)) return "category";
	if (isThreadType(channelType)) return "thread";
	if (isForumType(channelType)) return "forum";
	if (isDmType(channelType)) return "dm";
	return "channel";
}

export function containerNoun(channelType: number, parentChannelType?: number | null): string {
	if (channelType === ChannelType.DM) return "DM";
	if (channelType === ChannelType.GROUP_DM) return "group DM";
	if (isCategoryType(channelType)) return "category";
	if (isForumType(channelType)) return "forum";
	if (isThreadType(channelType)) {
		return parentChannelType != null && isForumType(parentChannelType) ? "forum post" : "thread";
	}
	return "channel";
}

export type ParsedDiscordRef =
	| { kind: "guild"; guildId: bigint }
	| { kind: "container"; hint: "category" | "channel" | "forum" | "thread" | "dm" | "container"; channelId: bigint; guildId?: bigint | null }
	| { kind: "message"; channelId: bigint; messageId: bigint; guildId?: bigint | null }
	| { kind: "attachment"; channelId: bigint; messageId: bigint; attachmentId: bigint; guildId?: bigint | null }
	| { kind: "embed-media"; channelId: bigint; messageId: bigint; embedIndex: number; slot: "image" | "thumbnail" | "video" }
	| { kind: "link-media"; channelId: bigint; messageId: bigint; urlIndex: number }
	| { kind: "forward-snapshot"; channelId: bigint; messageId: bigint; index: number }
	| { kind: "user"; userId: bigint };

const DISCORD_WEB_HOSTS = new Set(["discord.com", "www.discord.com", "canary.discord.com", "ptb.discord.com", "discordapp.com"]);

export function parseDiscordRef(ref: string): ParsedDiscordRef | null {
	let match = /^discord:guild:([0-9]{1,20})$/.exec(ref);
	if (match) return { kind: "guild", guildId: parseSnowflake(match[1]) };

	match = /^discord:user:([0-9]{1,20})$/.exec(ref);
	if (match) return { kind: "user", userId: parseSnowflake(match[1]) };

	match = /^discord:(category|channel|forum|thread|dm|container):([0-9]{1,20})$/.exec(ref);
	if (match) {
		return {
			kind: "container",
			hint: match[1] as "category" | "channel" | "forum" | "thread" | "dm" | "container",
			channelId: parseSnowflake(match[2]),
		};
	}

	match = /^discord:message:([0-9]{1,20}):([0-9]{1,20})$/.exec(ref);
	if (match) {
		return { kind: "message", channelId: parseSnowflake(match[1]), messageId: parseSnowflake(match[2]) };
	}

	match = /^discord:attachment:([0-9]{1,20}):([0-9]{1,20}):([0-9]{1,20})$/.exec(ref);
	if (match) {
		return {
			kind: "attachment",
			channelId: parseSnowflake(match[1]),
			messageId: parseSnowflake(match[2]),
			attachmentId: parseSnowflake(match[3]),
		};
	}

	match = /^discord:embed-media:([0-9]{1,20}):([0-9]{1,20}):([0-9]+):(image|thumbnail|video)$/.exec(ref);
	if (match) {
		return {
			kind: "embed-media",
			channelId: parseSnowflake(match[1]),
			messageId: parseSnowflake(match[2]),
			embedIndex: Number(match[3]),
			slot: match[4] as "image" | "thumbnail" | "video",
		};
	}

	match = /^discord:link-media:([0-9]{1,20}):([0-9]{1,20}):([0-9]+)$/.exec(ref);
	if (match) {
		return {
			kind: "link-media",
			channelId: parseSnowflake(match[1]),
			messageId: parseSnowflake(match[2]),
			urlIndex: Number(match[3]),
		};
	}

	match = /^discord:forward-snapshot:([0-9]{1,20}):([0-9]{1,20}):([0-9]+)$/.exec(ref);
	if (match) {
		return {
			kind: "forward-snapshot",
			channelId: parseSnowflake(match[1]),
			messageId: parseSnowflake(match[2]),
			index: Number(match[3]),
		};
	}

	try {
		const url = new URL(ref);
		if (!DISCORD_WEB_HOSTS.has(url.hostname.toLowerCase())) return null;
		const parts = url.pathname.split("/").filter(Boolean);
		if (parts[0] !== "channels" || !parts[1] || !parts[2]) return null;
		const guildId = parts[1] === "@me" ? null : SNOWFLAKE_RE.test(parts[1]) ? parseSnowflake(parts[1]) : undefined;
		if (guildId === undefined || !SNOWFLAKE_RE.test(parts[2])) return null;
		const channelId = parseSnowflake(parts[2]);
		const attachmentParam = url.searchParams.get("attachment-id");
		if (parts[3] && SNOWFLAKE_RE.test(parts[3])) {
			const messageId = parseSnowflake(parts[3]);
			if (attachmentParam && SNOWFLAKE_RE.test(attachmentParam)) {
				return { kind: "attachment", guildId, channelId, messageId, attachmentId: parseSnowflake(attachmentParam) };
			}
			return { kind: "message", guildId, channelId, messageId };
		}
		return { kind: "container", hint: guildId === null ? "dm" : "container", guildId, channelId };
	} catch {
		return null;
	}
}

export function formatGuildRef(guildId: bigint): string {
	return `discord:guild:${guildId}`;
}

export function formatContainerRef(channelId: bigint, channelType: number): string {
	return `discord:${containerRefKind(channelType)}:${channelId}`;
}

export function formatMessageRef(channelId: bigint, messageId: bigint): string {
	return `discord:message:${channelId}:${messageId}`;
}

export function formatAttachmentRef(channelId: bigint, messageId: bigint, attachmentId: bigint): string {
	return `discord:attachment:${channelId}:${messageId}:${attachmentId}`;
}

export function formatEmbedMediaRef(channelId: bigint, messageId: bigint, embedIndex: number, slot: "image" | "thumbnail" | "video"): string {
	return `discord:embed-media:${channelId}:${messageId}:${embedIndex}:${slot}`;
}

export function formatLinkMediaRef(channelId: bigint, messageId: bigint, urlIndex: number): string {
	return `discord:link-media:${channelId}:${messageId}:${urlIndex}`;
}

export function formatForwardSnapshotRef(channelId: bigint, messageId: bigint, index: number): string {
	return `discord:forward-snapshot:${channelId}:${messageId}:${index}`;
}

export function formatUserRef(userId: bigint): string {
	return `discord:user:${userId}`;
}

export function discordJumpUrl(guildId: bigint | null, channelId: bigint, messageId?: bigint): string {
	const g = guildId === null ? "@me" : guildId.toString();
	return messageId === undefined
		? `https://discord.com/channels/${g}/${channelId}`
		: `https://discord.com/channels/${g}/${channelId}/${messageId}`;
}

const DISCORD_LINK_RE = /https?:\/\/(?:(?:www|canary|ptb)\.)?discord(?:app)?\.com\/channels\/(@me|[0-9]{1,20})\/([0-9]{1,20})(?:\/([0-9]{1,20}))?/gi;

export type DiscordCitation = {
	guildId: bigint | null;
	channelId: bigint;
	messageId: bigint | null;
	start: number;
	end: number;
};

export function extractDiscordCitations(text: string): DiscordCitation[] {
	if (!text.includes("discord")) return [];
	const results: DiscordCitation[] = [];
	const seen = new Set<string>();
	DISCORD_LINK_RE.lastIndex = 0;
	for (const match of text.matchAll(DISCORD_LINK_RE)) {
		const guildPart = match[1]!;
		const channelId = parseSnowflake(match[2]!);
		const messageId = match[3] ? parseSnowflake(match[3]) : null;
		const key = `${channelId}:${messageId ?? ""}`;
		if (seen.has(key)) continue;
		seen.add(key);
		results.push({
			guildId: guildPart === "@me" ? null : parseSnowflake(guildPart),
			channelId,
			messageId,
			start: match.index ?? 0,
			end: (match.index ?? 0) + match[0].length,
		});
	}
	return results;
}
