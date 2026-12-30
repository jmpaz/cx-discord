import { Database } from "bun:sqlite";
import { ChannelType, MessageFlags, MessageType, parseDiscordRef, parseSnowflake, snowflakeToMs } from "../snowflake.ts";
import { DiscordStore } from "../store.ts";
import {
	WIRE_SCHEMA,
	type AttachmentWire,
	type ComponentWire,
	type EmbedWire,
	type ForwardSnapshotWire,
	type MessageReferenceWire,
	type PollWire,
	type ReactionCountWire,
	type StickerWire,
	type UserInline,
	type WireBatch,
	type WireEvent,
	type Witness,
} from "../wire.ts";

export type CxRuntimeImportOptions = {
	includeDiscord?: boolean;
	includeVencord?: boolean;
	batchSize?: number;
};

export type CxRuntimeImportStats = {
	discordObservationsRead: number;
	vencordItemsRead: number;
	channelsUpserted: number;
	messagesInserted: number;
	messagesEdited: number;
	messagesDeduplicated: number;
	messagesDeleted: number;
	elapsedMs: number;
};

const CHANNEL_TYPE_MAP: Record<string, number> = {
	text: ChannelType.GUILD_TEXT,
	guild_text: ChannelType.GUILD_TEXT,
	dm: ChannelType.DM,
	voice: ChannelType.GUILD_VOICE,
	guild_voice: ChannelType.GUILD_VOICE,
	group_dm: ChannelType.GROUP_DM,
	category: ChannelType.GUILD_CATEGORY,
	guild_category: ChannelType.GUILD_CATEGORY,
	news: ChannelType.GUILD_ANNOUNCEMENT,
	announcement: ChannelType.GUILD_ANNOUNCEMENT,
	announcement_thread: ChannelType.ANNOUNCEMENT_THREAD,
	news_thread: ChannelType.ANNOUNCEMENT_THREAD,
	public_thread: ChannelType.PUBLIC_THREAD,
	private_thread: ChannelType.PRIVATE_THREAD,
	stage: ChannelType.GUILD_STAGE_VOICE,
	stage_voice: ChannelType.GUILD_STAGE_VOICE,
	forum: ChannelType.GUILD_FORUM,
	guild_forum: ChannelType.GUILD_FORUM,
	media: ChannelType.GUILD_MEDIA,
	guild_media: ChannelType.GUILD_MEDIA,
};

const MESSAGE_TYPE_MAP: Record<string, number> = {
	default: MessageType.DEFAULT,
	reply: MessageType.REPLY,
	chat_input_command: MessageType.CHAT_INPUT_COMMAND,
	thread_starter_message: MessageType.THREAD_STARTER_MESSAGE,
	thread_created: MessageType.THREAD_CREATED,
	channel_pinned_message: MessageType.CHANNEL_PINNED_MESSAGE,
	user_join: MessageType.USER_JOIN,
	context_menu_command: 23,
	auto_moderation_action: 24,
	poll_result: 46,
};

function parseChannelType(raw: unknown, fallbackKind?: string): number {
	if (typeof raw === "number" && Number.isInteger(raw)) return raw;
	if (typeof raw === "string") {
		const n = Number(raw);
		if (Number.isInteger(n) && raw.trim() !== "") return n;
		const mapped = CHANNEL_TYPE_MAP[raw.toLowerCase().replace(/[\s-]+/g, "_")];
		if (mapped !== undefined) return mapped;
	}
	if (fallbackKind === "category") return ChannelType.GUILD_CATEGORY;
	if (fallbackKind === "forum") return ChannelType.GUILD_FORUM;
	if (fallbackKind === "thread" || fallbackKind === "thread_snapshot") return ChannelType.PUBLIC_THREAD;
	return ChannelType.GUILD_TEXT;
}

function parseMessageType(raw: unknown): number {
	if (typeof raw === "number" && Number.isInteger(raw)) return raw;
	if (typeof raw === "string") {
		const n = Number(raw);
		if (Number.isInteger(n) && raw.trim() !== "") return n;
		const mapped = MESSAGE_TYPE_MAP[raw.toLowerCase().replace(/[\s-]+/g, "_")];
		if (mapped !== undefined) return mapped;
	}
	return MessageType.DEFAULT;
}

function asSnowflakeStr(v: unknown): string | null {
	if (v === null || v === undefined) return null;
	const s = typeof v === "bigint" ? v.toString() : String(v).trim();
	return /^[0-9]{1,20}$/.test(s) ? s : null;
}

function parseMs(v: unknown): number | null {
	if (typeof v === "number" && Number.isFinite(v)) return Math.trunc(v);
	if (typeof v === "string" && v.trim()) {
		const t = Date.parse(v);
		if (Number.isFinite(t)) return Math.trunc(t);
	}
	return null;
}

function refSnowflake(ref: string | null | undefined): string | null {
	if (!ref) return null;
	const parsed = parseDiscordRef(ref);
	if (!parsed) return null;
	if (parsed.kind === "message") return parsed.messageId.toString();
	if (parsed.kind === "container") return parsed.channelId.toString();
	if (parsed.kind === "guild") return parsed.guildId.toString();
	if (parsed.kind === "user") return parsed.userId.toString();
	return null;
}

function refChannelSnowflake(ref: string | null | undefined): string | null {
	if (!ref) return null;
	const parsed = parseDiscordRef(ref);
	if (!parsed) return null;
	if (parsed.kind === "message" || parsed.kind === "container") return parsed.channelId.toString();
	const parts = ref.split(":");
	if (parts.length >= 3 && /^[0-9]{1,20}$/.test(parts[2]!)) return parts[2]!;
	return null;
}

function mapUser(raw: any): UserInline | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const id = asSnowflakeStr(raw.id);
	if (!id) return undefined;
	return {
		id,
		...(typeof raw.username === "string" ? { username: raw.username } : {}),
		...(typeof raw.global_name === "string" ? { global_name: raw.global_name } : {}),
		...(typeof raw.display_name === "string" ? { display_name: raw.display_name } : {}),
		...(typeof raw.nick === "string" ? { nick: raw.nick } : {}),
		...(typeof raw.avatar === "string" ? { avatar: raw.avatar } : {}),
		...(raw.bot === true ? { bot: true } : {}),
		...(raw.system === true ? { system: true } : {}),
	};
}

function mapAttachments(raw: unknown): AttachmentWire[] | undefined {
	if (!Array.isArray(raw) || raw.length === 0) return undefined;
	const out: AttachmentWire[] = [];
	for (let i = 0; i < raw.length; i++) {
		const a = raw[i];
		if (!a || typeof a !== "object") continue;
		const id = asSnowflakeStr(a.id) ?? String(i + 1);
		const filename = typeof a.filename === "string" && a.filename ? a.filename : `attachment-${id}`;
		out.push({
			id,
			filename,
			...(typeof a.content_type === "string" ? { content_type: a.content_type } : {}),
			...(typeof a.size === "number" ? { size: a.size } : {}),
			...(typeof a.width === "number" ? { width: a.width } : {}),
			...(typeof a.height === "number" ? { height: a.height } : {}),
			...(typeof a.description === "string" && a.description ? { description: a.description } : {}),
			...(typeof a.url === "string" ? { url: a.url } : {}),
			...(typeof a.proxy_url === "string" ? { proxy_url: a.proxy_url } : {}),
			...(typeof a.duration_secs === "number" ? { duration_secs: a.duration_secs } : {}),
			...(typeof a.waveform === "string" ? { waveform: a.waveform } : {}),
		});
	}
	return out.length ? out : undefined;
}

function mapEmbeds(raw: unknown): EmbedWire[] | undefined {
	if (!Array.isArray(raw) || raw.length === 0) return undefined;
	const out: EmbedWire[] = [];
	for (const e of raw) {
		if (!e || typeof e !== "object") continue;
		const em: EmbedWire = {};
		if (typeof e.type === "string") em.type = e.type;
		if (typeof e.url === "string") em.url = e.url;
		if (typeof e.title === "string") em.title = e.title;
		if (typeof e.description === "string") em.description = e.description;
		if (typeof e.provider?.name === "string") em.site_name = e.provider.name;
		else if (typeof e.site_name === "string") em.site_name = e.site_name;
		if (typeof e.thumbnail?.url === "string") em.thumbnail_url = e.thumbnail.url;
		else if (typeof e.thumbnail_url === "string") em.thumbnail_url = e.thumbnail_url;
		if (typeof e.image?.url === "string") em.image_url = e.image.url;
		else if (typeof e.image_url === "string") em.image_url = e.image_url;
		if (typeof e.video?.url === "string") em.video_url = e.video.url;
		else if (typeof e.video_url === "string") em.video_url = e.video_url;
		if (e.author && typeof e.author.name === "string") {
			em.author = {
				name: e.author.name,
				...(typeof e.author.url === "string" ? { url: e.author.url } : {}),
				...(typeof e.author.icon_url === "string" ? { icon_url: e.author.icon_url } : {}),
			};
		}
		if (Array.isArray(e.fields) && e.fields.length) {
			em.fields = e.fields
				.filter((f: any) => f && (typeof f.name === "string" || typeof f.value === "string"))
				.map((f: any) => ({ name: String(f.name ?? ""), value: String(f.value ?? ""), ...(typeof f.inline === "boolean" ? { inline: f.inline } : {}) }));
		}
		if (e.footer && typeof e.footer.text === "string") {
			em.footer = { text: e.footer.text, ...(typeof e.footer.icon_url === "string" ? { icon_url: e.footer.icon_url } : {}) };
		}
		if (typeof e.timestamp === "string") em.timestamp = e.timestamp;
		if (typeof e.color === "number") em.color = e.color;
		out.push(em);
	}
	return out.length ? out : undefined;
}

function mapStickers(raw: unknown): StickerWire[] | undefined {
	if (!Array.isArray(raw) || raw.length === 0) return undefined;
	const out: StickerWire[] = [];
	for (const s of raw) {
		if (!s || typeof s !== "object" || typeof s.name !== "string") continue;
		const id = asSnowflakeStr(s.id);
		out.push({ ...(id ? { id } : {}), name: s.name });
	}
	return out.length ? out : undefined;
}

function mapReactions(raw: unknown): ReactionCountWire[] | undefined {
	if (!Array.isArray(raw) || raw.length === 0) return undefined;
	const out: ReactionCountWire[] = [];
	for (const r of raw) {
		if (!r || typeof r !== "object") continue;
		const emojiObj = r.emoji && typeof r.emoji === "object" ? r.emoji : { name: String(r.emoji ?? "") };
		const name = typeof emojiObj.name === "string" ? emojiObj.name : "";
		if (!name) continue;
		const eid = asSnowflakeStr(emojiObj.id);
		const count = typeof r.count === "number" ? r.count : 1;
		out.push({
			emoji: { ...(eid ? { id: eid } : {}), name, ...(emojiObj.animated ? { animated: true } : {}) },
			count,
			...(typeof r.count_details?.burst === "number" ? { burst_count: r.count_details.burst } : {}),
			...(typeof r.me === "boolean" ? { me: r.me } : {}),
		});
	}
	return out.length ? out : undefined;
}

function mapSnapshots(raw: unknown, fallbackGuild: string | null, fallbackChannel: string | null, fallbackMsg: string | null): ForwardSnapshotWire[] | undefined {
	if (!Array.isArray(raw) || raw.length === 0) return undefined;
	const out: ForwardSnapshotWire[] = [];
	for (let i = 0; i < raw.length; i++) {
		const item = raw[i];
		if (!item || typeof item !== "object") continue;
		const msg = item.message && typeof item.message === "object" ? item.message : item;
		const originAuthor = mapUser(msg.author);
		const originAuthorId = asSnowflakeStr(msg.author_id) ?? originAuthor?.id ?? null;
		const sentAt = parseMs(msg.timestamp ?? msg.created_at ?? msg.sent_at_ms);
		const editedAt = parseMs(msg.edited_timestamp ?? msg.edited_at ?? msg.edited_at_ms);
		out.push({
			index: i,
			origin_guild_id: asSnowflakeStr(item.guild_id ?? msg.guild_id) ?? fallbackGuild,
			origin_channel_id: asSnowflakeStr(item.channel_id ?? msg.channel_id) ?? fallbackChannel,
			origin_message_id: asSnowflakeStr(item.message_id ?? msg.id) ?? fallbackMsg,
			origin_author_id: originAuthorId,
			...(originAuthor ? { origin_author: originAuthor } : {}),
			...(sentAt !== null ? { sent_at_ms: sentAt } : {}),
			...(editedAt !== null ? { edited_at_ms: editedAt } : {}),
			...(typeof msg.content === "string" ? { content: msg.content } : {}),
			...(typeof msg.flags === "number" ? { flags: msg.flags } : {}),
			...(mapAttachments(msg.attachments) ? { attachments: mapAttachments(msg.attachments) } : {}),
			...(mapEmbeds(msg.embeds) ? { embeds: mapEmbeds(msg.embeds) } : {}),
			...(mapStickers(msg.sticker_items ?? msg.stickers) ? { stickers: mapStickers(msg.sticker_items ?? msg.stickers) } : {}),
		});
	}
	return out.length ? out : undefined;
}

function mapReference(p: any, fallbackGuildId: string | null, fallbackChannelId: string): MessageReferenceWire | null {
	const rawRef = p.message_reference ?? p.reply_to;
	if (!rawRef || typeof rawRef !== "object") return null;
	const chId = asSnowflakeStr(rawRef.channel_id) ?? fallbackChannelId;
	const msgId = asSnowflakeStr(rawRef.message_id ?? rawRef.id);
	const gId = asSnowflakeStr(rawRef.guild_id) ?? fallbackGuildId;
	const hasSnaps = Array.isArray(p.message_snapshots) && p.message_snapshots.length > 0;
	const isForward = rawRef.type === 1 || rawRef.type === "forward" || hasSnaps;
	const msgType = parseMessageType(p.type);
	const kind: MessageReferenceWire["kind"] = isForward
		? "forward"
		: msgType === MessageType.THREAD_STARTER_MESSAGE
			? "thread_starter"
			: "reply";
	return {
		kind,
		guild_id: gId,
		channel_id: chId,
		...(msgId ? { message_id: msgId } : {}),
	};
}

function messageContainer(p: { channel_id?: unknown; position?: { channelId?: unknown; threadId?: unknown } }): string | null {
	return asSnowflakeStr(p.channel_id ?? p.position?.threadId ?? p.position?.channelId);
}

function buildMessageUpsert(
	p: any,
	fallback: {
		messageId?: string | null;
		channelId?: string | null;
		guildId?: string | null;
		authorId?: string | null;
		observedAtMs: number;
		defaultDm?: boolean;
	},
): WireEvent | null {
	const id = asSnowflakeStr(p.id) ?? fallback.messageId ?? null;
	const channelId = messageContainer(p) ?? fallback.channelId ?? null;
	if (!id || !channelId) return null;

	const guildId = fallback.defaultDm ? null : (asSnowflakeStr(p.guild_id ?? p.position?.guildId) ?? fallback.guildId ?? null);
	const authorObj = mapUser(p.author);
	const authorId = authorObj?.id ?? asSnowflakeStr(p.author_id) ?? fallback.authorId ?? null;
	const msgType = parseMessageType(p.type);
	const flags = typeof p.flags === "number" ? p.flags : 0;
	const sentAtMs = parseMs(p.created_at ?? p.timestamp ?? p.sent_at_ms) ?? snowflakeToMs(parseSnowflake(id));
	const editedAtMs = parseMs(p.edited_at ?? p.edited_timestamp ?? p.edited_at_ms);

	const mentionUsers: UserInline[] = [];
	const mentionUserIds: string[] = [];
	if (Array.isArray(p.mentions)) {
		for (const m of p.mentions) {
			if (typeof m === "string" || typeof m === "number") {
				const s = asSnowflakeStr(m);
				if (s) mentionUserIds.push(s);
			} else {
				const u = mapUser(m);
				if (u) {
					mentionUsers.push(u);
					mentionUserIds.push(u.id);
				}
			}
		}
	}
	const mentionRoleIds = Array.isArray(p.mention_roles)
		? p.mention_roles.map(asSnowflakeStr).filter((x: string | null): x is string => x !== null)
		: [];
	const mentionChannelIds = Array.isArray(p.mention_channels)
		? p.mention_channels.map((c: any) => asSnowflakeStr(typeof c === "object" ? c?.id : c)).filter((x: string | null): x is string => x !== null)
		: [];

	const reference = mapReference(p, guildId, channelId);
	const snapshots = mapSnapshots(
		p.message_snapshots,
		reference?.kind === "forward" ? (reference.guild_id ?? guildId) : guildId,
		reference?.kind === "forward" ? reference.channel_id : null,
		reference?.kind === "forward" ? (reference.message_id ?? null) : null,
	);
	const effectiveFlags = snapshots?.length ? (flags | MessageFlags.HAS_SNAPSHOT) : flags;

	const attachments = mapAttachments(p.attachments);
	const embeds = mapEmbeds(p.embeds);
	const stickers = mapStickers(p.sticker_items ?? p.stickers);
	const reactions = mapReactions(p.reactions);
	const poll: PollWire | undefined = p.poll && typeof p.poll === "object" && typeof p.poll.question?.text === "string"
		? {
			question: p.poll.question.text,
			multiple: Boolean(p.poll.allow_multiselect),
			options: Array.isArray(p.poll.answers)
				? p.poll.answers.map((ans: any) => ({
					id: typeof ans.answer_id === "number" ? ans.answer_id : undefined,
					text: String(ans.poll_media?.text ?? ""),
				}))
				: [],
		}
		: undefined;
	const components: ComponentWire[] | undefined = Array.isArray(p.components) && p.components.length
		? p.components.filter((c: any) => c && typeof c === "object").map((c: any) => ({
			kind: String(c.type ?? c.kind ?? "component"),
			...(typeof c.content === "string" ? { text: c.content } : {}),
			...(typeof c.label === "string" ? { label: c.label } : {}),
			...(typeof c.url === "string" ? { url: c.url } : {}),
		}))
		: undefined;

	return {
		kind: "message_upsert",
		id,
		channel_id: channelId,
		guild_id: guildId,
		author_id: authorId,
		...(authorObj ? { author: authorObj } : {}),
		...(asSnowflakeStr(p.webhook_id) ? { webhook_id: asSnowflakeStr(p.webhook_id) } : {}),
		message_type: msgType,
		flags: effectiveFlags,
		sent_at_ms: sentAtMs,
		edited_at_ms: editedAtMs,
		content: typeof p.content === "string" ? p.content : "",
		pinned: Boolean(p.pinned),
		tts: Boolean(p.tts),
		mention_everyone: Boolean(p.mention_everyone),
		...(mentionUserIds.length ? { mention_user_ids: mentionUserIds } : {}),
		...(mentionUsers.length ? { mention_users: mentionUsers } : {}),
		...(mentionRoleIds.length ? { mention_role_ids: mentionRoleIds } : {}),
		...(mentionChannelIds.length ? { mention_channel_ids: mentionChannelIds } : {}),
		...(reference ? { reference } : {}),
		...(attachments ? { attachments } : {}),
		...(embeds ? { embeds } : {}),
		...(snapshots ? { snapshots } : {}),
		...(stickers ? { stickers } : {}),
		...(poll ? { poll } : {}),
		...(components ? { components } : {}),
		...(reactions ? { reactions } : {}),
		observed_at_ms: fallback.observedAtMs,
	};
}

/**
 * Imports Discord and/or Discord-Vencord data from a cx-runtime graph.db (read-only) into a normalized DiscordStore.
 * Unifies both witnesses into a single u64 snowflake space, healing split discord:channel / discord:thread identities.
 */
export function importFromCxRuntimeGraphDb(
	sourceDbPath: string,
	target: DiscordStore,
	options: CxRuntimeImportOptions = {},
): CxRuntimeImportStats {
	const t0 = performance.now();
	const includeDiscord = options.includeDiscord !== false;
	const includeVencord = options.includeVencord !== false;
	const batchSize = options.batchSize ?? 2000;

	const src = new Database(sourceDbPath, { readonly: true });
	const stats: CxRuntimeImportStats = {
		discordObservationsRead: 0,
		vencordItemsRead: 0,
		channelsUpserted: 0,
		messagesInserted: 0,
		messagesEdited: 0,
		messagesDeduplicated: 0,
		messagesDeleted: 0,
		elapsedMs: 0,
	};

	const commit = (batches: WireBatch[]) => {
		if (!batches.length) return;
		const r = target.ingestBatches(batches, { skipValidation: true });
		stats.messagesInserted += r.messagesInserted;
		stats.messagesEdited += r.messagesEdited;
		stats.messagesDeduplicated += r.messagesDeduplicated;
		stats.messagesDeleted += r.messagesDeleted;
	};
	const flush = (witness: Witness, events: WireEvent[]) => {
		if (events.length) commit([{ schema: WIRE_SCHEMA, witness, events }]);
		events.length = 0;
	};

	try {
		if (includeDiscord) {
			const seenGuilds = new Set<string>();
			const containerEvents: WireEvent[] = [];
			const botWitness: Witness = { id: "cx-runtime:discord-bot", kind: "bot_gateway", mode: "reconcile" };
			const restWitness: Witness = { id: "cx-runtime:discord-rest", kind: "bot_rest", mode: "backfill" };

			const ensureGuild = (gid: string | null, name: string | null, obsMs: number, out: WireEvent[]) => {
				if (!gid || seenGuilds.has(gid)) return;
				seenGuilds.add(gid);
				out.push({ kind: "guild_upsert", id: gid, name: name ?? `guild-${gid}`, observed_at_ms: obsMs });
			};

			// Check for guild items in graph_items_v2
			const guildItems = src.query<{ native_id: string | null; canonical_key: string; observed_at: string | null }, []>(`
				SELECT native_id, canonical_key, observed_at
				FROM graph_items_v2
				WHERE provider = 'discord' AND native_kind = 'guild'
			`).all();
			for (const g of guildItems) {
				const gid = asSnowflakeStr(g.native_id) ?? refSnowflake(g.canonical_key);
				ensureGuild(gid, null, parseMs(g.observed_at) ?? Date.now(), containerEvents);
			}

			// Establish thread parents before routing message observations.
			const contRows = src.query<{
				native_kind: string;
				action: string;
				object_ref: string;
				occurred_at: string;
				payload: string | null;
				provenance: string | null;
			}, []>(`
				SELECT native_kind, action, object_ref, occurred_at, payload, provenance
				FROM observations
				WHERE provider = 'discord'
				  AND native_kind IN ('category', 'forum', 'channel', 'channel_snapshot', 'thread', 'thread_snapshot')
				ORDER BY sequence ASC
			`).iterate();

			for (const row of contRows) {
				stats.discordObservationsRead++;
				if (!row.payload) continue;
				let p: any;
				let prov: any = {};
				try { p = JSON.parse(row.payload); } catch { continue; }
				try { if (row.provenance) prov = JSON.parse(row.provenance); } catch {}
				const chId = asSnowflakeStr(p.id) ?? refSnowflake(row.object_ref);
				if (!chId) continue;
				const obsMs = parseMs(row.occurred_at) ?? Date.now();
				const chType = parseChannelType(p.type, row.native_kind);
				const guildId = chType === ChannelType.DM || chType === ChannelType.GROUP_DM
					? null
					: (asSnowflakeStr(p.guild_id ?? prov.guildId) ?? (seenGuilds.size === 1 ? [...seenGuilds][0]! : null));
				if (guildId) ensureGuild(guildId, typeof p.guild_name === "string" ? p.guild_name : null, obsMs, containerEvents);

				const parentId = asSnowflakeStr(p.parent_id ?? p.category_id);
				const tm = p.thread_metadata && typeof p.thread_metadata === "object" ? p.thread_metadata : null;
				const isThread = chType === ChannelType.ANNOUNCEMENT_THREAD || chType === ChannelType.PUBLIC_THREAD || chType === ChannelType.PRIVATE_THREAD;
				containerEvents.push({
					kind: "channel_upsert",
					id: chId,
					guild_id: guildId,
					channel_type: chType,
					...(typeof p.name === "string" ? { name: p.name } : {}),
					...(typeof p.topic === "string" ? { topic: p.topic } : {}),
					...(parentId ? { parent_id: parentId } : {}),
					...(typeof p.position === "number" ? { position: p.position } : {}),
					...(typeof p.nsfw === "boolean" ? { nsfw: p.nsfw } : {}),
					...(typeof p.flags === "number" ? { flags: p.flags } : {}),
					...(asSnowflakeStr(p.owner_id) ? { owner_id: asSnowflakeStr(p.owner_id) } : {}),
					...(asSnowflakeStr(p.last_message_id) ? { last_message_id: asSnowflakeStr(p.last_message_id) } : {}),
					...(isThread ? {
						thread_metadata: {
							archived: Boolean(tm?.archived ?? p.archived ?? row.action === "archived"),
							...(typeof (tm?.locked ?? p.locked) === "boolean" ? { locked: Boolean(tm?.locked ?? p.locked) } : {}),
							...(typeof (tm?.auto_archive_duration ?? p.auto_archive_duration) === "number" ? { auto_archive_duration: Number(tm?.auto_archive_duration ?? p.auto_archive_duration) } : {}),
							...(parseMs(tm?.archive_timestamp ?? p.archive_timestamp) !== null ? { archive_timestamp_ms: parseMs(tm?.archive_timestamp ?? p.archive_timestamp) } : {}),
							...(parseMs(tm?.create_timestamp ?? p.created_at) !== null ? { create_timestamp_ms: parseMs(tm?.create_timestamp ?? p.created_at) } : {}),
						},
					} : {}),
					observed_at_ms: obsMs,
				});
				stats.channelsUpserted++;
				if (containerEvents.length >= batchSize) flush(botWitness, containerEvents);
			}
			flush(botWitness, containerEvents);

			const msgRows = src.query<{
				native_kind: string;
				action: string;
				object_ref: string;
				occurred_at: string;
				payload: string | null;
				provenance: string | null;
			}, []>(`
				SELECT native_kind, action, object_ref, occurred_at, payload, provenance
				FROM observations
				WHERE provider = 'discord'
				  AND native_kind IN ('message', 'message_snapshot', 'reaction')
				ORDER BY sequence ASC
			`).iterate();

			const batches: WireBatch[] = [];
			let buffered = 0;
			for (const row of msgRows) {
				stats.discordObservationsRead++;
				let p: any = {};
				let prov: any = {};
				try { if (row.payload) p = JSON.parse(row.payload); } catch {}
				try { if (row.provenance) prov = JSON.parse(row.provenance); } catch {}
				const obsMs = parseMs(row.occurred_at) ?? Date.now();
				const isRest = row.native_kind === "message_snapshot" || prov.kind === "discord-rest";
				const targetBuf: WireEvent[] = [];
				const defaultGuildId = asSnowflakeStr(p.guild_id ?? p.position?.guildId ?? prov.guildId) ?? (seenGuilds.size === 1 ? [...seenGuilds][0]! : null);
				if (defaultGuildId) ensureGuild(defaultGuildId, null, obsMs, targetBuf);

				if (row.native_kind === "message" && row.action === "deleted") {
					const parsed = parseDiscordRef(row.object_ref);
					const msgId = asSnowflakeStr(p.id) ?? (parsed?.kind === "message" ? parsed.messageId.toString() : null);
					const chId = messageContainer(p) ?? refChannelSnowflake(row.object_ref);
					if (msgId && chId) {
						targetBuf.push({
							kind: "message_delete",
							channel_id: chId,
							guild_id: defaultGuildId,
							message_ids: [msgId],
							observed_at_ms: obsMs,
						});
					}
				} else if (row.native_kind === "reaction") {
					const msgId = asSnowflakeStr(p.messageId ?? p.message_id);
					const chId = messageContainer(p);
					const emojiObj = p.emoji && typeof p.emoji === "object" ? p.emoji : (typeof p.emoji === "string" ? { name: p.emoji } : null);
					if (msgId && chId && emojiObj?.name) {
						targetBuf.push({
							kind: "reaction_delta",
							channel_id: chId,
							message_id: msgId,
							guild_id: defaultGuildId,
							op: row.action === "removed" ? "remove" : "add",
							emoji: { ...(asSnowflakeStr(emojiObj.id) ? { id: asSnowflakeStr(emojiObj.id) } : {}), name: String(emojiObj.name) },
							...(asSnowflakeStr(p.userId ?? p.user_id) ? { user_id: asSnowflakeStr(p.userId ?? p.user_id)! } : {}),
							observed_at_ms: obsMs,
						});
					}
				} else {
					const parsedObj = parseDiscordRef(row.object_ref);
					const ev = buildMessageUpsert(p, {
						messageId: parsedObj?.kind === "message" ? parsedObj.messageId.toString() : null,
						channelId: parsedObj?.kind === "message" ? parsedObj.channelId.toString() : refChannelSnowflake(row.object_ref),
						guildId: defaultGuildId,
						observedAtMs: obsMs,
					});
					if (ev) targetBuf.push(ev);
				}

				if (!targetBuf.length) continue;
				const witness = isRest ? restWitness : botWitness;
				const last = batches.at(-1);
				if (last?.witness === witness) last.events.push(...targetBuf);
				else batches.push({ schema: WIRE_SCHEMA, witness, events: targetBuf });
				buffered += targetBuf.length;
				if (buffered >= batchSize) {
					commit(batches);
					batches.length = buffered = 0;
				}
			}
			commit(batches);
		}

		if (includeVencord) {
			const vWitness: Witness = { id: "cx-runtime:discord-vencord", kind: "client_vesktop", mode: "scroll" };
			const vEvents: WireEvent[] = [];
			const seenGuilds = new Set<string>();
			const dmChannels = new Set<string>();

			// 1. Vencord chats (channels, DMs, Group DMs)
			const chatItems = src.query<{ item_id: string; native_id: string | null; observed_at: string | null }, []>(`
				SELECT item_id, native_id, observed_at
				FROM graph_items_v2
				WHERE provider = 'discord-vencord' AND native_kind = 'chat'
			`).all();
			const getLatestRep = src.prepare<{ payload: string | null; observed_at: string | null }, [string, string]>(`
				SELECT payload, observed_at FROM graph_representations_v2
				WHERE item_id = ? AND kind = ?
				ORDER BY recorded_at DESC, rowid DESC LIMIT 1
			`);

			for (const item of chatItems) {
				stats.vencordItemsRead++;
				const capRep = getLatestRep.get(item.item_id, "vencord-channel-capture");
				const chatRep = getLatestRep.get(item.item_id, "chat");
				const cap = capRep?.payload ? JSON.parse(capRep.payload) : null;
				const chat = chatRep?.payload ? JSON.parse(chatRep.payload) : null;
				const ch = cap?.channel ?? {};
				const rawCh = ch.raw ?? {};
				const chId = asSnowflakeStr(ch.channel_id ?? chat?.sourceChannelId ?? item.native_id);
				if (!chId) continue;
				const obsMs = parseMs(ch.captured_at ?? capRep?.observed_at ?? item.observed_at) ?? Date.now();
				const chType = parseChannelType(ch.channel_type ?? rawCh.type, chat?.style === "dm" ? "dm" : chat?.style === "group" ? "group_dm" : undefined);
				const isDm = chType === ChannelType.DM || chType === ChannelType.GROUP_DM || !asSnowflakeStr(ch.guild_id ?? chat?.sourceGuildId);
				const effectiveType = isDm ? (chType === ChannelType.GROUP_DM ? ChannelType.GROUP_DM : ChannelType.DM) : chType;
				const guildId = isDm ? null : asSnowflakeStr(ch.guild_id ?? chat?.sourceGuildId);
				if (isDm) dmChannels.add(chId);
				if (guildId && !seenGuilds.has(guildId)) {
					seenGuilds.add(guildId);
					vEvents.push({ kind: "guild_upsert", id: guildId, name: typeof rawCh.guild_name === "string" ? rawCh.guild_name : `guild-${guildId}`, observed_at_ms: obsMs });
				}

				const recipientUsers: UserInline[] = [];
				const recipients: string[] = [];
				const rawRecipients = Array.isArray(rawCh.recipients) ? rawCh.recipients : Array.isArray(chat?.members) ? chat.members : [];
				for (const r of rawRecipients) {
					const u = mapUser(r);
					if (u) { recipientUsers.push(u); recipients.push(u.id); }
					else if (asSnowflakeStr(r)) recipients.push(asSnowflakeStr(r)!);
				}

				vEvents.push({
					kind: "channel_upsert",
					id: chId,
					guild_id: guildId,
					channel_type: effectiveType,
					...(typeof (ch.name ?? chat?.title ?? rawCh.name) === "string" ? { name: ch.name ?? chat?.title ?? rawCh.name } : {}),
					...(typeof rawCh.topic === "string" ? { topic: rawCh.topic } : {}),
					...(asSnowflakeStr(rawCh.parent_id) ? { parent_id: asSnowflakeStr(rawCh.parent_id) } : {}),
					...(recipients.length ? { recipients } : {}),
					...(recipientUsers.length ? { recipient_users: recipientUsers } : {}),
					observed_at_ms: obsMs,
				});
				stats.channelsUpserted++;
			}
			flush(vWitness, vEvents);

			// 2. Vencord messages (chronologically by representation recorded_at so edits are preserved!)
			const msgItems = src.query<{ item_id: string; native_id: string | null }, []>(`
				SELECT item_id, native_id
				FROM graph_items_v2
				WHERE provider = 'discord-vencord' AND native_kind = 'message'
			`).all();
			const getAllCaptures = src.prepare<{ payload: string | null; observed_at: string | null }, [string]>(`
				SELECT payload, observed_at FROM graph_representations_v2
				WHERE item_id = ? AND kind = 'vencord-capture'
				ORDER BY recorded_at ASC, rowid ASC
			`);

			for (const item of msgItems) {
				stats.vencordItemsRead++;
				const reps = getAllCaptures.all(item.item_id);
				for (const rep of reps) {
					if (!rep.payload) continue;
					let parsed: any;
					try { parsed = JSON.parse(rep.payload); } catch { continue; }
					const raw = parsed.raw;
					if (!raw || typeof raw !== "object") continue;
					const chId = asSnowflakeStr(raw.channel_id);
					const obsMs = parseMs(parsed.capturedAt ?? rep.observed_at) ?? Date.now();
					const isDm = (chId ? dmChannels.has(chId) : false) || raw.channel_type === ChannelType.DM || raw.channel_type === ChannelType.GROUP_DM || !asSnowflakeStr(raw.guild_id);
					const ev = buildMessageUpsert(raw, {
						channelId: chId,
						guildId: isDm ? null : asSnowflakeStr(raw.guild_id),
						observedAtMs: obsMs,
						defaultDm: isDm,
					});
					if (ev) vEvents.push(ev);
				}
				if (vEvents.length >= batchSize) flush(vWitness, vEvents);
			}
			flush(vWitness, vEvents);
		}
	} finally {
		src.close();
	}

	stats.elapsedMs = Number((performance.now() - t0).toFixed(2));
	return stats;
}
