import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { SCHEMA_SQL, STORE_SCHEMA_VERSION } from "./schema.ts";
import {
	extractDiscordCitations,
	isThreadType,
	MessageFlags,
	MessageType,
	parseOptionalSnowflake,
	parseSnowflake,
	snowflakeToMs,
} from "./snowflake.ts";
import { canonicalUrl, extractUrlsFromText, isDiscordMediaHost, stripDiscordCdnQuery } from "./url.ts";
import {
	canonicalEmojiKey,
	validateWireBatch,
	type AttachmentWire,
	type ChannelDeleteEvent,
	type ChannelUpsertEvent,
	type ComponentWire,
	type ConsentChangeEvent,
	type CoverageSpanEvent,
	type DeletedMessagePolicy,
	type EmbedWire,
	type ForwardSnapshotWire,
	type GuildUpsertEvent,
	type MessageDeleteEvent,
	type MessagePatchEvent,
	type MessageUpsertEvent,
	type PermissionEpochEvent,
	type PinDeltaEvent,
	type PinSnapshotEvent,
	type PollWire,
	type ReactionDeltaEvent,
	type ReactionSnapshotEvent,
	type ServerConsentSettings,
	type StickerWire,
	type UserInline,
	type UserUpsertEvent,
	type WireBatch,
	type WireEvent,
	type Witness,
} from "./wire.ts";

export const MessageState = {
	LIVE: 0,
	DELETED: 1,
	WITHDRAWN: 2,
	UNCHECKED_STUB: 3,
} as const;

export const MentionKind = {
	USER: 0,
	ROLE: 1,
	CHANNEL: 2,
} as const;

export type StoredMessageBody = {
	content: string;
	embeds?: EmbedWire[];
	stickers?: StickerWire[];
	poll?: PollWire | null;
	components?: ComponentWire[];
	call?: { ended_at_ms?: number | null; participant_ids?: string[] } | null;
};

type MessageRow = {
	channel_id: bigint;
	message_id: bigint;
	guild_id: bigint | null;
	author_id: bigint | null;
	webhook_id: bigint | null;
	flags: bigint;
	edited_ms: bigint | null;
	state: bigint;
	pinned: bigint;
	mention_everyone: bigint;
	current_rev: bigint;
	content_hash: string | null;
	body_zstd: Uint8Array | null;
};

function isEarlierVersion(row: MessageRow, event: MessageUpsertEvent | MessagePatchEvent): boolean {
	if (Number(row.state) !== MessageState.LIVE || row.edited_ms === null) return false;
	if (event.edited_at_ms == null) return event.kind === "message_upsert";
	return BigInt(event.edited_at_ms) < row.edited_ms;
}

export type StoredForwardBody = {
	origin_author?: UserInline;
	sent_at_ms?: number;
	edited_at_ms?: number | null;
	content?: string;
	flags?: number;
	attachments?: AttachmentWire[];
	embeds?: EmbedWire[];
	stickers?: StickerWire[];
	components?: ComponentWire[];
};

export type StoredInlineQuote = {
	author?: UserInline;
	sent_at_ms?: number;
	content?: string;
	redacted?: boolean;
	quoted?: "part" | "whole";
};

export type IngestReceipt = {
	events: number;
	messagesInserted: number;
	messagesEdited: number;
	messagesDeduplicated: number;
	messagesDeleted: number;
	withdrawals: number;
};

export type PhysicalErasureReceipt = {
	ok: boolean;
	busy: boolean;
	logFrames: number;
	checkpointedFrames: number;
	ftsOptimized: boolean;
	pendingRecovery: boolean;
};

const ERASURE_CHECKPOINT_PENDING_KEY = "erasure_checkpoint_pending";

export function mediaCacheKey(channelId: string | bigint, messageId: string | bigint, attachmentId: string | bigint): string {
	return createHash("sha256").update(`${channelId}:${messageId}:${attachmentId}`).digest("hex");
}

export function defaultMediaCacheDirForDb(dbPath: string): string | null {
	if (!dbPath || dbPath === ":memory:") return null;
	return join(dirname(dbPath), "media-cache");
}

export interface MediaCacheOrphanReport {
	totalEntries: number;
	orphanEntries: number;
	liveEntries: number;
	orphanFiles: string[];
	orphanStems: string[];
}
const AUTHOR_KEY_NULL = -1n;

function authorStatKey(authorId: bigint | null): bigint {
	return authorId ?? AUTHOR_KEY_NULL;
}

function webhookFlagOf(webhookId: bigint | null): number {
	return webhookId !== null ? 1 : 0;
}

export type StoreOptions = {
	readonly?: boolean;
	cacheSizeKb?: number;
	/** When true, single physical_erase message_delete events also run synchronous full FTS5 optimize instead of O(1) incremental merge. */
	strictSingleDeleteFtsOptimize?: boolean;
};

type PendingAuthorStat = {
	channelId: bigint;
	authorKey: bigint;
	webhookFlag: number;
	guildId: bigint | null;
	count: number;
	minId: bigint;
	maxId: bigint;
};

const MENTION_TOKEN_RE = /<(#|@&|@!?)([0-9]{1,20})>/g;

export function compressBody(value: unknown): Uint8Array {
	return Bun.zstdCompressSync(Buffer.from(JSON.stringify(value), "utf8"));
}

export function decompressBody<T>(blob: Uint8Array | null | undefined): T | null {
	if (!blob || blob.byteLength === 0) return null;
	return JSON.parse(Buffer.from(Bun.zstdDecompressSync(blob)).toString("utf8")) as T;
}

function countWords(text: string): number {
	const trimmed = text.trim();
	if (!trimmed) return 0;
	return trimmed.split(/\s+/).length;
}

function canonicalAttachmentForHash(a: AttachmentWire): Record<string, unknown> {
	return {
		id: a.id,
		filename: a.filename,
		content_type: a.content_type ?? null,
		size: a.size ?? null,
		description: a.description ?? null,
		url: a.url ? stripDiscordCdnQuery(a.url) : null,
	};
}

function computeContentHash(body: StoredMessageBody, attachments: readonly AttachmentWire[] | undefined, flags: number): string {
	const payload = {
		content: body.content,
		flags,
		attachments: (attachments ?? []).map(canonicalAttachmentForHash),
		embeds: body.embeds ?? [],
		stickers: body.stickers ?? [],
		poll: body.poll ?? null,
		components: body.components ?? [],
	};
	return createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 32);
}

function buildFtsText(
	body: StoredMessageBody,
	attachments: readonly AttachmentWire[] | undefined,
	extraTexts?: readonly string[],
): string {
	const parts: string[] = [];
	if (body.content.trim()) parts.push(body.content);
	for (const e of body.embeds ?? []) {
		if (e.title) parts.push(e.title);
		if (e.description) parts.push(e.description);
		for (const f of e.fields ?? []) {
			if (f.name) parts.push(f.name);
			if (f.value) parts.push(f.value);
		}
	}
	if (body.poll?.question) {
		parts.push(body.poll.question);
		for (const opt of body.poll.options) parts.push(opt.text);
	}
	for (const c of body.components ?? []) {
		if (c.text) parts.push(c.text);
		if (c.label) parts.push(c.label);
	}
	for (const a of attachments ?? []) {
		if (a.filename) parts.push(a.filename);
		if (a.description) parts.push(a.description);
	}
	for (const t of extraTexts ?? []) {
		if (t.trim()) parts.push(t.trim());
	}
	return parts.join("\n").trim();
}

function buildForwardFtsText(body: StoredForwardBody): string {
	const parts: string[] = [];
	if (body.content?.trim()) parts.push(body.content);
	for (const e of body.embeds ?? []) {
		if (e.title) parts.push(e.title);
		if (e.description) parts.push(e.description);
	}
	for (const a of body.attachments ?? []) {
		if (a.filename) parts.push(a.filename);
		if (a.description) parts.push(a.description);
	}
	return parts.join("\n").trim();
}

export class DiscordStore {
	readonly db: Database;
	readonly dbPath: string;
	readonly readonly: boolean;
	private readonly strictSingleDeleteFtsOptimize: boolean;
	lastErasureReceipt: PhysicalErasureReceipt | null = null;
	private pendingAuthorStats = new Map<string, PendingAuthorStat>();
	private readonly mediaCacheDirs = new Set<string>();
	private readonly pendingMediaPurge = new Map<string, { channelId: bigint; messageId: bigint; attachmentId: bigint }>();
	private stmts!: ReturnType<DiscordStore["prepareStatements"]>;

	constructor(dbPath: string, options: StoreOptions = {}) {
		this.dbPath = dbPath;
		this.readonly = options.readonly === true;
		this.strictSingleDeleteFtsOptimize = options.strictSingleDeleteFtsOptimize === true;
		const isMemory = dbPath === ":memory:";
		if (!isMemory && !this.readonly) mkdirSync(dirname(dbPath), { recursive: true });
		const defaultMediaDir = defaultMediaCacheDirForDb(dbPath);
		if (defaultMediaDir && !this.readonly) this.mediaCacheDirs.add(defaultMediaDir);
		this.db = new Database(dbPath, { safeIntegers: true, readonly: this.readonly });

		try {
			this.initialize(options.cacheSizeKb ?? 16384);
		} catch (err) {
			this.db.close();
			throw err;
		}
	}

	registerMediaCacheDir(dir: string | null | undefined): void {
		if (!dir || this.readonly) return;
		if (!this.mediaCacheDirs.has(dir)) {
			this.mediaCacheDirs.add(dir);
			this.purgeOrphanedMediaCache([dir]);
		}
	}

	hasLiveAttachment(channelId: string | bigint, messageId: string | bigint, attachmentId: string | bigint): boolean {
		const cid = typeof channelId === "bigint" ? channelId : parseSnowflake(channelId);
		const mid = typeof messageId === "bigint" ? messageId : parseSnowflake(messageId);
		const aid = typeof attachmentId === "bigint" ? attachmentId : parseSnowflake(attachmentId);
		const row = this.db.query<{ ok: bigint }, [bigint, bigint, bigint]>(`
			SELECT 1 AS ok FROM attachments a
			JOIN messages m ON m.channel_id = a.channel_id AND m.message_id = a.message_id
			WHERE a.channel_id = ? AND a.message_id = ? AND a.attachment_id = ?
			  AND (m.state = 0 OR (m.state = 1 AND m.body_zstd IS NOT NULL))
			LIMIT 1
		`).get(cid, mid, aid);
		return row !== null && row !== undefined;
	}

	private queueMediaPurgeRows(rows: ReadonlyArray<{ channel_id: bigint; message_id: bigint; attachment_id: bigint }>): void {
		for (const r of rows) {
			this.pendingMediaPurge.set(`${r.channel_id}:${r.message_id}:${r.attachment_id}`, {
				channelId: r.channel_id,
				messageId: r.message_id,
				attachmentId: r.attachment_id,
			});
		}
	}

	flushPendingMediaPurges(): boolean {
		if (this.readonly || this.pendingMediaPurge.size === 0) return true;
		const items = [...this.pendingMediaPurge.entries()];
		this.pendingMediaPurge.clear();
		let allOk = true;
		for (const [k, item] of items) {
			if (this.hasLiveAttachment(item.channelId, item.messageId, item.attachmentId)) continue;
			const hash = mediaCacheKey(item.channelId, item.messageId, item.attachmentId);
			let itemOk = true;
			for (const dir of this.mediaCacheDirs) {
				if (!existsSync(dir)) continue;
				for (const ext of [".bin", ".json"]) {
					try {
						rmSync(join(dir, `${hash}${ext}`), { force: true });
					} catch {
						itemOk = false;
						allOk = false;
					}
				}
			}
			if (!itemOk) this.pendingMediaPurge.set(k, item);
		}
		return allOk;
	}

	inspectOrphanedMediaCache(dirs?: readonly string[]): MediaCacheOrphanReport {
		const targetDirs = dirs
			? [...dirs]
			: this.mediaCacheDirs.size > 0
				? [...this.mediaCacheDirs]
				: (() => {
					const d = defaultMediaCacheDirForDb(this.dbPath);
					return d ? [d] : [];
				})();
		let totalEntries = 0;
		let orphanEntries = 0;
		let liveEntries = 0;
		const orphanFiles: string[] = [];
		const orphanStems: string[] = [];

		for (const dir of targetDirs) {
			if (!dir || !existsSync(dir)) continue;
			let names: string[];
			try {
				names = readdirSync(dir);
			} catch {
				continue;
			}
			const stems = new Map<string, { bin?: string; json?: string }>();
			for (const name of names) {
				const full = join(dir, name);
				if (name.includes(".tmp.")) {
					orphanFiles.push(full);
					continue;
				}
				if (name.endsWith(".bin")) {
					const stem = name.slice(0, -4);
					const entry = stems.get(stem) ?? {};
					entry.bin = full;
					stems.set(stem, entry);
				} else if (name.endsWith(".json")) {
					const stem = name.slice(0, -5);
					const entry = stems.get(stem) ?? {};
					entry.json = full;
					stems.set(stem, entry);
				}
			}
			for (const [stem, entry] of stems) {
				totalEntries++;
				let live = false;
				if (entry.json) {
					try {
						const meta = JSON.parse(readFileSync(entry.json, "utf8")) as {
							channelId?: unknown;
							messageId?: unknown;
							attachmentId?: unknown;
						};
						if (
							typeof meta.channelId === "string"
							&& typeof meta.messageId === "string"
							&& typeof meta.attachmentId === "string"
							&& mediaCacheKey(meta.channelId, meta.messageId, meta.attachmentId) === stem
						) {
							live = this.hasLiveAttachment(meta.channelId, meta.messageId, meta.attachmentId);
						}
					} catch {
						live = false;
					}
				}
				if (live) {
					liveEntries++;
				} else {
					orphanEntries++;
					orphanStems.push(stem);
					if (entry.bin) orphanFiles.push(entry.bin);
					if (entry.json) orphanFiles.push(entry.json);
				}
			}
		}
		return { totalEntries, orphanEntries, liveEntries, orphanFiles, orphanStems };
	}

	purgeOrphanedMediaCache(dirs?: readonly string[]): { removedEntries: number; removedFiles: number; keptEntries: number } {
		if (this.readonly) return { removedEntries: 0, removedFiles: 0, keptEntries: 0 };
		const report = this.inspectOrphanedMediaCache(dirs);
		let removedFiles = 0;
		for (const filePath of report.orphanFiles) {
			try {
				rmSync(filePath, { force: true });
				removedFiles++;
			} catch {}
		}
		return { removedEntries: report.orphanEntries, removedFiles, keptEntries: report.liveEntries };
	}

	private initialize(cacheKb: number): void {
		if (!this.readonly) {
			this.db.exec(`
				PRAGMA journal_mode = WAL;
				PRAGMA synchronous = NORMAL;
				PRAGMA secure_delete = ON;
				PRAGMA foreign_keys = OFF;
				PRAGMA page_size = 4096;
				PRAGMA cache_size = -${cacheKb};
			`);
			this.db.transaction(() => this.initializeSchema()).immediate();
		} else {
			this.db.exec(`PRAGMA cache_size = -${cacheKb};`);
		}

		this.stmts = this.prepareStatements();
		if (!this.readonly) {
			this.recoverPendingErasure();
			this.purgeOrphanedMediaCache();
		}
	}

	private initializeSchema(): void {
		const columns = (table: string) => new Set(this.db.query<{ name: string }, [string]>(
			"SELECT name FROM pragma_table_info(?)",
		).all(table).map((row) => row.name));
		const urls = columns("urls");
		const messages = columns("messages");
		const deletions = columns("deleted_messages");
		if (urls.size && !urls.has("origin_message_id")) this.db.exec("ALTER TABLE urls ADD COLUMN origin_message_id INTEGER");
		if (messages.size && !messages.has("deleted_ms")) this.db.exec("ALTER TABLE messages ADD COLUMN deleted_ms INTEGER");
		const addGuild = deletions.size > 0 && !deletions.has("guild_id");
		if (addGuild) this.db.exec("ALTER TABLE deleted_messages ADD COLUMN guild_id INTEGER");

		this.db.exec(SCHEMA_SQL);
		this.db.exec("DROP INDEX IF EXISTS idx_cas_author; DROP INDEX IF EXISTS idx_cas_guild_author;");
		if (addGuild) {
			this.db.exec("UPDATE deleted_messages SET guild_id = (SELECT guild_id FROM channels c WHERE c.channel_id = deleted_messages.channel_id) WHERE guild_id IS NULL");
		}
		const prevVer = Number(this.db.query<{ value: string }, []>("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value ?? 0);
		if (deletions.size === 0 || prevVer < STORE_SCHEMA_VERSION) {
			this.db.exec(`
				INSERT OR IGNORE INTO deleted_messages (channel_id, message_id, guild_id, deleted_ms)
				SELECT channel_id, message_id, guild_id, COALESCE(deleted_ms, sent_ms)
				FROM messages WHERE state = 1
			`);
			this.db.exec(`
				INSERT OR IGNORE INTO deleted_messages (channel_id, message_id, guild_id, deleted_ms)
				SELECT channel_id, message_id, guild_id, observed_ms
				FROM change_log
				WHERE kind = 'message_delete' AND channel_id IS NOT NULL AND message_id IS NOT NULL
			`);
		}
		const hasStats = this.db.query<{ ok: bigint }, []>("SELECT 1 AS ok FROM channel_author_stats LIMIT 1").get();
		if (!hasStats) {
			const hasLive = this.db.query<{ ok: bigint }, []>("SELECT 1 AS ok FROM messages WHERE state = 0 LIMIT 1").get();
			if (hasLive) {
				this.db.exec(`
					INSERT OR IGNORE INTO channel_author_stats (channel_id, author_key, webhook_flag, guild_id, live_count, first_msg_id, last_msg_id)
					SELECT
						channel_id,
						COALESCE(author_id, -1),
						CASE WHEN webhook_id IS NOT NULL THEN 1 ELSE 0 END,
						guild_id,
						COUNT(*),
						MIN(message_id),
						MAX(message_id)
					FROM messages
					WHERE state = 0
					GROUP BY channel_id, COALESCE(author_id, -1), CASE WHEN webhook_id IS NOT NULL THEN 1 ELSE 0 END, guild_id
				`);
			}
		}
		this.db.query("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?)").run(String(STORE_SCHEMA_VERSION));
	}

	private prepareStatements() {
		const d = this.db;
		const legacyIds = d.query("SELECT 1 FROM sqlite_schema WHERE name = 'deleted_message_ids' AND type = 'table'").get();
		const deletionScope = "guild_id = ? OR channel_id IN (SELECT channel_id FROM channels WHERE guild_id = ?)";
		return {
			getWitness: d.prepare<{ witness_id: bigint }, [string]>("SELECT witness_id FROM witnesses WHERE name = ?"),
			insWitness: d.prepare("INSERT INTO witnesses (name, kind, account_id, endpoint, connector_account) VALUES (?, ?, ?, ?, ?)"),
			upsertGuild: d.prepare(`
				INSERT INTO guilds (guild_id, name, owner_id, icon, updated_at_ms)
				VALUES (?, ?, ?, ?, ?)
				ON CONFLICT(guild_id) DO UPDATE SET
					name = excluded.name,
					owner_id = COALESCE(excluded.owner_id, guilds.owner_id),
					icon = COALESCE(excluded.icon, guilds.icon),
					updated_at_ms = MAX(guilds.updated_at_ms, excluded.updated_at_ms)
			`),
			getChannel: d.prepare<{
				channel_id: bigint;
				guild_id: bigint | null;
				channel_type: bigint;
				parent_id: bigint | null;
				owner_id: bigint | null;
				starter_message_id: bigint | null;
				starter_author_id: bigint | null;
			}, [bigint]>("SELECT channel_id, guild_id, channel_type, parent_id, owner_id, starter_message_id, starter_author_id FROM channels WHERE channel_id = ?"),
			upsertChannel: d.prepare(`
				INSERT INTO channels (
					channel_id, guild_id, channel_type, parent_id, name, topic, position, nsfw, flags,
					owner_id, starter_message_id, starter_author_id, archived, locked, create_ms, archive_ms,
					last_msg_id, updated_at_ms
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT(channel_id) DO UPDATE SET
					guild_id = COALESCE(excluded.guild_id, channels.guild_id),
					channel_type = CASE WHEN excluded.channel_type IN (10,11,12) THEN excluded.channel_type ELSE COALESCE(NULLIF(channels.channel_type, 0), excluded.channel_type) END,
					parent_id = COALESCE(excluded.parent_id, channels.parent_id),
					name = COALESCE(excluded.name, channels.name),
					topic = COALESCE(excluded.topic, channels.topic),
					position = COALESCE(excluded.position, channels.position),
					nsfw = excluded.nsfw,
					flags = CASE WHEN excluded.flags != 0 THEN excluded.flags ELSE channels.flags END,
					owner_id = COALESCE(excluded.owner_id, channels.owner_id),
					starter_message_id = COALESCE(excluded.starter_message_id, channels.starter_message_id),
					starter_author_id = COALESCE(excluded.starter_author_id, channels.starter_author_id),
					archived = COALESCE(excluded.archived, channels.archived),
					locked = COALESCE(excluded.locked, channels.locked),
					create_ms = COALESCE(excluded.create_ms, channels.create_ms),
					archive_ms = COALESCE(excluded.archive_ms, channels.archive_ms),
					last_msg_id = CASE WHEN excluded.last_msg_id IS NOT NULL AND (channels.last_msg_id IS NULL OR excluded.last_msg_id > channels.last_msg_id) THEN excluded.last_msg_id ELSE channels.last_msg_id END,
					updated_at_ms = MAX(channels.updated_at_ms, excluded.updated_at_ms)
			`),
			incParentThreads: d.prepare("UPDATE channels SET thread_count = thread_count + 1 WHERE channel_id = ?"),
			ensureChannelPlaceholder: d.prepare(`
				INSERT OR IGNORE INTO channels (channel_id, guild_id, channel_type, updated_at_ms)
				VALUES (?, ?, ?, ?)
			`),
			bumpChannelMsgStats: d.prepare(`
				UPDATE channels SET
					msg_count = msg_count + 1,
					first_msg_id = CASE WHEN first_msg_id IS NULL OR ? < first_msg_id THEN ? ELSE first_msg_id END,
					last_msg_id = CASE WHEN last_msg_id IS NULL OR ? > last_msg_id THEN ? ELSE last_msg_id END,
					updated_at_ms = MAX(updated_at_ms, ?)
				WHERE channel_id = ?
			`),
			upsertDmRecipient: d.prepare("INSERT OR IGNORE INTO dm_recipients (channel_id, user_id) VALUES (?, ?)"),
			upsertUser: d.prepare(`
				INSERT INTO users (user_id, username, global_name, avatar, bot, system, updated_at_ms)
				VALUES (?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT(user_id) DO UPDATE SET
					username = COALESCE(excluded.username, users.username),
					global_name = COALESCE(excluded.global_name, users.global_name),
					avatar = COALESCE(excluded.avatar, users.avatar),
					bot = CASE WHEN excluded.bot = 1 THEN 1 ELSE users.bot END,
					system = CASE WHEN excluded.system = 1 THEN 1 ELSE users.system END,
					updated_at_ms = MAX(users.updated_at_ms, excluded.updated_at_ms)
			`),
			upsertNick: d.prepare(`
				INSERT INTO guild_nicks (guild_id, user_id, nick) VALUES (?, ?, ?)
				ON CONFLICT(guild_id, user_id) DO UPDATE SET nick = excluded.nick
			`),
			getMessage: d.prepare<MessageRow, [bigint, bigint]>(`
				SELECT channel_id, message_id, guild_id, author_id, webhook_id, flags, edited_ms, state, pinned,
					mention_everyone, current_rev, content_hash, body_zstd
				FROM messages WHERE channel_id = ? AND message_id = ?
			`),
			getAuthorByMsgId: d.prepare<{ author_id: bigint | null }, [bigint]>("SELECT author_id FROM messages WHERE message_id = ?"),
			getOriginStateByMsgId: d.prepare<{ guild_id: bigint | null; author_id: bigint | null; state: bigint }, [bigint]>(
				"SELECT guild_id, author_id, state FROM messages WHERE message_id = ?",
			),
			isDeleted: d.prepare<{ found: bigint }, [bigint]>(
				"SELECT 1 AS found FROM deleted_messages WHERE message_id = ?1"
				+ (legacyIds ? " UNION ALL SELECT 1 FROM deleted_message_ids WHERE message_id = ?1" : ""),
			),
			purgeLegacyDeletions: legacyIds ? d.prepare(
				`DELETE FROM deleted_message_ids WHERE message_id IN (SELECT message_id FROM deleted_messages WHERE ${deletionScope})`,
			) : null,
			purgeDeletions: d.prepare(`DELETE FROM deleted_messages WHERE ${deletionScope}`),
			insDeletedMessage: d.prepare(
				"INSERT OR IGNORE INTO deleted_messages (channel_id, message_id, guild_id, deleted_ms) VALUES (?, ?, ?, ?)",
			),
			incChannelAuthorStatBatch: d.prepare(`
				INSERT INTO channel_author_stats (channel_id, author_key, webhook_flag, guild_id, live_count, first_msg_id, last_msg_id)
				VALUES (?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT(channel_id, author_key, webhook_flag) DO UPDATE SET
					live_count = channel_author_stats.live_count + excluded.live_count,
					first_msg_id = MIN(channel_author_stats.first_msg_id, excluded.first_msg_id),
					last_msg_id = MAX(channel_author_stats.last_msg_id, excluded.last_msg_id)
			`),
			insMessage: d.prepare(`
				INSERT INTO messages (
					channel_id, message_id, guild_id, author_id, webhook_id, message_type, flags,
					sent_ms, edited_ms, state, pinned, mention_everyone,
					reply_to_channel, reply_to_msg, forward_origin_guild, forward_origin_channel, forward_origin_msg,
					word_count, attachment_count, url_count, reaction_count, current_rev, content_hash,
					redacted_placeholder, body_zstd
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
			`),
			updMessageRevision: d.prepare(`
				UPDATE messages SET
					flags = ?, edited_ms = COALESCE(?, edited_ms), mention_everyone = ?,
					word_count = ?, attachment_count = ?, url_count = ?, current_rev = ?,
					content_hash = ?, state = ?, body_zstd = ?
				WHERE channel_id = ? AND message_id = ?
			`),
			archiveOriginal: d.prepare(`
				INSERT OR IGNORE INTO message_revisions (
					channel_id, message_id, rev_seq, guild_id, author_id, edited_ms, observed_ms, witness_id, content_hash, body_zstd
				)
				SELECT m.channel_id, m.message_id, ?, m.guild_id, m.author_id, m.edited_ms,
					w.first_observed_ms, w.witness_id, m.content_hash, m.body_zstd
				FROM messages m JOIN message_witnesses w USING (channel_id, message_id)
				WHERE m.channel_id = ? AND m.message_id = ? AND m.current_rev = 0 AND m.body_zstd IS NOT NULL
				ORDER BY w.first_observed_ms, w.witness_id LIMIT 1
			`),
			seenRevision: d.prepare(`
				SELECT 1 FROM message_revisions WHERE channel_id = ? AND message_id = ?
					AND edited_ms IS ? AND content_hash = ? AND (? OR observed_ms = ?) LIMIT 1
			`),
			nextRevision: d.prepare<{ seq: bigint }, [bigint, bigint]>(`
				SELECT COALESCE(MAX(rev_seq), 0) + 1 AS seq FROM message_revisions WHERE channel_id = ? AND message_id = ?
			`),
			insRevision: d.prepare(`
				INSERT OR IGNORE INTO message_revisions (
					channel_id, message_id, rev_seq, guild_id, author_id, edited_ms, observed_ms, witness_id, content_hash, body_zstd
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			`),
			upsertMsgWitness: d.prepare(`
				INSERT INTO message_witnesses (channel_id, message_id, witness_id, first_observed_ms, last_observed_ms)
				VALUES (?, ?, ?, ?, ?)
				ON CONFLICT(channel_id, message_id, witness_id) DO UPDATE SET
					first_observed_ms = MIN(message_witnesses.first_observed_ms, excluded.first_observed_ms),
					last_observed_ms = MAX(message_witnesses.last_observed_ms, excluded.last_observed_ms)
			`),
			insChannelWitness: d.prepare("INSERT OR IGNORE INTO channel_witnesses (channel_id, witness_id) VALUES (?, ?)"),
			delAttachments: d.prepare("DELETE FROM attachments WHERE channel_id = ? AND message_id = ?"),
			insAttachment: d.prepare(`
				INSERT INTO attachments (
					channel_id, message_id, attachment_id, guild_id, author_id, filename, content_type,
					size, width, height, description, url_clean, proxy_url_clean, duration_secs, waveform, voice
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT(channel_id, message_id, attachment_id) DO UPDATE SET
					guild_id = excluded.guild_id,
					author_id = excluded.author_id,
					filename = excluded.filename,
					content_type = excluded.content_type,
					size = excluded.size,
					width = excluded.width,
					height = excluded.height,
					description = excluded.description,
					url_clean = excluded.url_clean,
					proxy_url_clean = excluded.proxy_url_clean,
					duration_secs = excluded.duration_secs,
					waveform = excluded.waveform,
					voice = excluded.voice
			`),
			delUrls: d.prepare("DELETE FROM urls WHERE channel_id = ? AND message_id = ?"),
			insUrl: d.prepare(`
				INSERT OR IGNORE INTO urls (
					url_key, channel_id, message_id, field, subfield, guild_id, author_id, origin_message_id, span_start, span_end, passage
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			`),
			delMentions: d.prepare("DELETE FROM mentions WHERE channel_id = ? AND message_id = ?"),
			insMention: d.prepare("INSERT OR IGNORE INTO mentions (target_kind, target_id, channel_id, message_id) VALUES (?, ?, ?, ?)"),
			delCitations: d.prepare("DELETE FROM citations WHERE source_channel_id = ? AND source_message_id = ?"),
			insCitation: d.prepare(`
				INSERT OR IGNORE INTO citations (
					target_channel_id, target_message_id, source_channel_id, source_message_id, source_guild_id, source_author_id
				) VALUES (?, ?, ?, ?, ?, ?)
			`),
			upsertInlineQuote: d.prepare(`
				INSERT OR REPLACE INTO inline_quotes (
					channel_id, message_id, target_channel_id, target_message_id, target_guild_id, target_author_id, quoted_mode, body_zstd
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
			`),
			insFts: d.prepare("INSERT INTO msg_fts (rowid, content) VALUES (?, ?)"),
			delFts: d.prepare("DELETE FROM msg_fts WHERE rowid = ?"),
			insFwdFts: d.prepare("INSERT INTO fwd_fts (rowid, content) VALUES (?, ?)"),
			delFwdFts: d.prepare("DELETE FROM fwd_fts WHERE rowid = ?"),
			insChange: d.prepare(`
				INSERT INTO change_log (observed_ms, kind, guild_id, channel_id, message_id, author_id, detail_json)
				VALUES (?, ?, ?, ?, ?, ?, ?)
			`),
			setMeta: d.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)"),
		};
	}

	private resolveWitnessId(witness: Witness): bigint {
		const existing = this.stmts.getWitness.get(witness.id);
		if (existing) return existing.witness_id;
		const acc = witness.account_id ? parseSnowflake(witness.account_id) : null;
		this.stmts.insWitness.run(witness.id, witness.kind, acc, witness.endpoint ?? null, witness.connector_account ?? null);
		return this.stmts.getWitness.get(witness.id)!.witness_id;
	}

	private recordMessageWitness(channelId: bigint, messageId: bigint, witnessId: bigint, observedAtMs: number): void {
		const at = BigInt(observedAtMs);
		this.stmts.upsertMsgWitness.run(channelId, messageId, witnessId, at, at);
		this.stmts.insChannelWitness.run(channelId, witnessId);
	}

	private upsertInlineUser(user: UserInline | undefined, guildId: bigint | null, observedMs: number): void {
		if (!user) return;
		const uid = parseSnowflake(user.id);
		this.stmts.upsertUser.run(
			uid,
			user.username ?? null,
			user.global_name ?? user.display_name ?? null,
			user.avatar ?? null,
			user.bot ? 1 : 0,
			user.system ? 1 : 0,
			BigInt(observedMs),
		);
		if (guildId !== null && user.nick) {
			this.stmts.upsertNick.run(guildId, uid, user.nick);
		}
	}

	private queueChannelAuthorStat(channelId: bigint, authorId: bigint | null, webhookId: bigint | null, guildId: bigint | null, msgId: bigint): void {
		const authorKey = authorStatKey(authorId);
		const webhookFlag = webhookFlagOf(webhookId);
		const k = `${channelId}:${authorKey}:${webhookFlag}`;
		const cur = this.pendingAuthorStats.get(k);
		if (cur) {
			cur.count++;
			if (msgId < cur.minId) cur.minId = msgId;
			if (msgId > cur.maxId) cur.maxId = msgId;
		} else {
			this.pendingAuthorStats.set(k, { channelId, authorKey, webhookFlag, guildId, count: 1, minId: msgId, maxId: msgId });
		}
	}

	private flushPendingAuthorStats(): void {
		if (this.pendingAuthorStats.size === 0) return;
		for (const s of this.pendingAuthorStats.values()) {
			this.stmts.incChannelAuthorStatBatch.run(s.channelId, s.authorKey, s.webhookFlag, s.guildId, s.count, s.minId, s.maxId);
		}
		this.pendingAuthorStats.clear();
	}

	ingestBatch(batch: WireBatch, options: { skipValidation?: boolean } = {}): IngestReceipt {
		return this.ingestBatches([batch], options);
	}

	ingestBatches(batches: readonly WireBatch[], options: { skipValidation?: boolean } = {}): IngestReceipt {
		if (this.readonly) throw new Error("Cannot ingest into a read-only DiscordStore");
		const receipt: IngestReceipt = {
			events: 0,
			messagesInserted: 0,
			messagesEdited: 0,
			messagesDeduplicated: 0,
			messagesDeleted: 0,
			withdrawals: 0,
		};
		const txOutcome = this.db.transaction((): { level: "none" | "soft_delete" | "physical_delete" | "withdraw"; pendingToken: string | null } => {
			this.stmts.setMeta.run("store_revision", crypto.randomUUID());
			let level: "none" | "soft_delete" | "physical_delete" | "withdraw" = "none";
			const rank = (l: "none" | "soft_delete" | "physical_delete" | "withdraw") =>
				l === "withdraw" ? 3 : l === "physical_delete" ? 2 : l === "soft_delete" ? 1 : 0;
			try {
				for (const rawBatch of batches) {
					const checked = options.skipValidation ? rawBatch : validateWireBatch(rawBatch);
					receipt.events += checked.events.length;
					const defaultWitnessId = this.resolveWitnessId(checked.witness);
					for (const event of checked.events) {
						const wId = event.witness_id && event.witness_id !== checked.witness.id
							? this.resolveWitnessId({ ...checked.witness, id: event.witness_id })
							: defaultWitnessId;
						const evErase = this.applyEvent(event, wId, receipt);
						if (rank(evErase) > rank(level)) level = evErase;
					}
				}
				this.flushPendingAuthorStats();
			} catch (err) {
				this.pendingAuthorStats.clear();
				this.pendingMediaPurge.clear();
				throw err;
			}
			const pendingLevel = level === "withdraw" || (level === "physical_delete" && this.strictSingleDeleteFtsOptimize)
				? "full"
				: level === "physical_delete"
					? "checkpoint"
					: null;
			const pendingToken = pendingLevel ? this.markErasurePendingInTx(pendingLevel) : null;
			return { level, pendingToken };
		})();
		if (this.db.inTransaction) return receipt;
		this.flushPendingMediaPurges();
		if (txOutcome.level === "withdraw" || (txOutcome.level === "physical_delete" && this.strictSingleDeleteFtsOptimize)) {
			this.finalizePhysicalErasure({ optimizeFts: true, expectedPendingToken: txOutcome.pendingToken });
		} else if (txOutcome.level === "physical_delete") {
			this.compactIncrementalFts(16);
			this.finalizePhysicalErasure({ optimizeFts: false, expectedPendingToken: txOutcome.pendingToken });
		} else if (txOutcome.level === "soft_delete") {
			this.compactIncrementalFts(8);
			if (this.hasPendingErasureCheckpoint()) this.recoverPendingErasure();
		} else if (this.hasPendingErasureCheckpoint()) {
			this.recoverPendingErasure();
		}
		return receipt;
	}

	private applyEvent(event: WireEvent, witnessId: bigint, receipt: IngestReceipt): "none" | "soft_delete" | "physical_delete" | "withdraw" {
		switch (event.kind) {
			case "guild_upsert":
				this.applyGuildUpsert(event);
				return "none";
			case "channel_upsert":
				this.applyChannelUpsert(event);
				return "none";
			case "channel_delete":
				this.applyChannelDelete(event);
				return "none";
			case "user_upsert":
				this.applyUserUpsert(event);
				return "none";
			case "message_upsert":
				return this.applyMessageUpsert(event, witnessId, receipt) ? "withdraw" : "none";
			case "message_patch":
				this.applyMessagePatch(event, witnessId, receipt);
				return "none";
			case "message_delete":
				return this.applyMessageDelete(event, receipt);
			case "reaction_delta":
				this.applyReactionDelta(event);
				return "none";
			case "reaction_snapshot":
				this.applyReactionSnapshot(event);
				return "none";
			case "pin_delta":
				this.applyPinDelta(event);
				return "none";
			case "pin_snapshot":
				this.applyPinSnapshot(event);
				return "none";
			case "coverage_span":
				this.applyCoverageSpan(event, witnessId);
				return "none";
			case "consent_change":
				return this.applyConsentChange(event, receipt) ? "withdraw" : "none";
			case "permission_epoch":
				this.applyPermissionEpoch(event);
				return "none";
		}
	}

	private markErasurePendingInTx(level: "checkpoint" | "full" = "checkpoint"): string {
		const cur = this.db.query<{ value: string }, [string]>("SELECT value FROM meta WHERE key = ?").get(ERASURE_CHECKPOINT_PENDING_KEY)?.value;
		const effectiveLevel: "checkpoint" | "full" = cur?.startsWith("full:") ? "full" : level;
		const token = `${effectiveLevel}:${randomUUID()}`;
		this.stmts.setMeta.run(ERASURE_CHECKPOINT_PENDING_KEY, token);
		return token;
	}

	private isOriginWithheldOrScrubbed(
		originGuild: bigint | null,
		originAuthor: bigint | null,
		originMsg: bigint | null,
		carrierGuild: bigint | null = null,
	): boolean {
		let gId = originGuild;
		let aId = originAuthor;
		if (originMsg !== null) {
			if (this.stmts.isDeleted.get(originMsg)) return true;
			const row = this.stmts.getOriginStateByMsgId.get(originMsg);
			if (row) {
				const st = Number(row.state);
				if (st === MessageState.DELETED || st === MessageState.WITHDRAWN) return true;
				if (gId === null) gId = row.guild_id;
				if (aId === null) aId = row.author_id;
			}
		}
		if (gId !== null) {
			const gRow = this.db.query<{ consent_state: string }, [bigint]>(
				"SELECT consent_state FROM guilds WHERE guild_id = ?",
			).get(gId);
			if (gRow && (gRow.consent_state === "paused" || gRow.consent_state === "left")) return true;
			if (aId !== null) {
				const wRow = this.db.query<{ withheld_at_ms: bigint }, [bigint, bigint]>(
					"SELECT withheld_at_ms FROM consent_withheld WHERE guild_id = ? AND user_id = ?",
				).get(gId, aId);
				if (wRow) return true;
			}
		}
		if (carrierGuild !== null && carrierGuild !== gId && aId !== null) {
			const cwRow = this.db.query<{ withheld_at_ms: bigint }, [bigint, bigint]>(
				"SELECT withheld_at_ms FROM consent_withheld WHERE guild_id = ? AND user_id = ?",
			).get(carrierGuild, aId);
			if (cwRow) return true;
		}
		return false;
	}

	private decChannelAuthorStat(channelId: bigint, authorId: bigint | null, webhookId: bigint | null, removedMsgId: bigint): void {
		this.flushPendingAuthorStats();
		const aKey = authorStatKey(authorId);
		const wFlag = webhookFlagOf(webhookId);
		const cur = this.db.query<{ live_count: bigint; first_msg_id: bigint | null; last_msg_id: bigint | null }, [bigint, bigint, number]>(
			"SELECT live_count, first_msg_id, last_msg_id FROM channel_author_stats WHERE channel_id = ? AND author_key = ? AND webhook_flag = ?",
		).get(channelId, aKey, wFlag);
		if (!cur) return;
		const nextCount = Number(cur.live_count) - 1;
		if (nextCount <= 0) {
			this.db.query("DELETE FROM channel_author_stats WHERE channel_id = ? AND author_key = ? AND webhook_flag = ?").run(channelId, aKey, wFlag);
			return;
		}
		let firstId = cur.first_msg_id;
		let lastId = cur.last_msg_id;
		const authorPred = authorId === null ? "author_id IS NULL" : "author_id = ?";
		const webhookPred = webhookId === null ? "webhook_id IS NULL" : "webhook_id IS NOT NULL";
		const predParams: bigint[] = authorId === null ? [channelId] : [channelId, authorId];
		if (firstId === removedMsgId) {
			firstId = this.db.query<{ message_id: bigint }, bigint[]>(
				`SELECT message_id FROM messages WHERE channel_id = ? AND state = 0 AND ${authorPred} AND ${webhookPred} ORDER BY message_id ASC LIMIT 1`,
			).get(...predParams)?.message_id ?? null;
		}
		if (lastId === removedMsgId) {
			lastId = this.db.query<{ message_id: bigint }, bigint[]>(
				`SELECT message_id FROM messages WHERE channel_id = ? AND state = 0 AND ${authorPred} AND ${webhookPred} ORDER BY message_id DESC LIMIT 1`,
			).get(...predParams)?.message_id ?? null;
		}
		this.db.query("UPDATE channel_author_stats SET live_count = ?, first_msg_id = ?, last_msg_id = ? WHERE channel_id = ? AND author_key = ? AND webhook_flag = ?")
			.run(BigInt(nextCount), firstId, lastId, channelId, aKey, wFlag);
	}

	private applyGuildUpsert(ev: GuildUpsertEvent): void {
		const guildId = parseSnowflake(ev.id);
		const ownerId = parseOptionalSnowflake(ev.owner_id);
		this.stmts.upsertGuild.run(guildId, ev.name, ownerId, ev.icon ?? null, BigInt(ev.observed_at_ms));
	}

	private applyChannelUpsert(ev: ChannelUpsertEvent): void {
		const chId = parseSnowflake(ev.id);
		const guildId = parseOptionalSnowflake(ev.guild_id);
		const parentId = parseOptionalSnowflake(ev.parent_id);
		const ownerId = parseOptionalSnowflake(ev.owner_id);
		const starterMsgId = parseOptionalSnowflake(ev.starter_message_id);
		let starterAuthorId = parseOptionalSnowflake(ev.starter_author_id);
		if (starterAuthorId === null && starterMsgId !== null) {
			starterAuthorId = this.stmts.getAuthorByMsgId.get(starterMsgId)?.author_id ?? null;
		}
		const prev = this.stmts.getChannel.get(chId);
		const isNewThread = !prev && isThreadType(ev.channel_type) && parentId !== null;
		const createMs = ev.thread_metadata?.create_timestamp_ms ?? snowflakeToMs(chId);
		const archiveMs = ev.thread_metadata?.archive_timestamp_ms ?? null;
		const lastMsgId = parseOptionalSnowflake(ev.last_message_id);
		const redactThreadTitle =
			isThreadType(ev.channel_type)
			&& guildId !== null
			&& (
				(ownerId !== null && this.isOriginWithheldOrScrubbed(guildId, ownerId, null))
				|| (starterAuthorId !== null && this.isOriginWithheldOrScrubbed(guildId, starterAuthorId, null))
				|| (starterMsgId !== null && this.isOriginWithheldOrScrubbed(guildId, null, starterMsgId))
			);
		const channelName = redactThreadTitle ? "[redacted]" : (ev.name ?? null);

		this.stmts.upsertChannel.run(
			chId,
			guildId,
			BigInt(ev.channel_type),
			parentId,
			channelName,
			ev.topic ?? null,
			ev.position !== undefined ? BigInt(ev.position) : null,
			ev.nsfw ? 1 : 0,
			BigInt(ev.flags ?? 0),
			ownerId,
			starterMsgId,
			starterAuthorId,
			ev.thread_metadata ? (ev.thread_metadata.archived ? 1 : 0) : null,
			ev.thread_metadata?.locked !== undefined ? (ev.thread_metadata.locked ? 1 : 0) : null,
			BigInt(createMs),
			archiveMs !== null ? BigInt(archiveMs) : null,
			lastMsgId,
			BigInt(ev.observed_at_ms),
		);
		if (isNewThread && parentId !== null) {
			this.stmts.incParentThreads.run(parentId);
		}
		if (ev.recipients) {
			for (const r of ev.recipients) this.stmts.upsertDmRecipient.run(chId, parseSnowflake(r));
		}
		if (ev.recipient_users) {
			for (const u of ev.recipient_users) {
				this.upsertInlineUser(u, null, ev.observed_at_ms);
				this.stmts.upsertDmRecipient.run(chId, parseSnowflake(u.id));
			}
		}
	}

	private applyChannelDelete(ev: ChannelDeleteEvent): void {
		const chId = parseSnowflake(ev.id);
		this.db.query("UPDATE channels SET deleted = 1, updated_at_ms = MAX(updated_at_ms, ?) WHERE channel_id = ?").run(BigInt(ev.observed_at_ms), chId);
		this.stmts.insChange.run(BigInt(ev.observed_at_ms), "channel_delete", parseOptionalSnowflake(ev.guild_id), chId, null, null, null);
	}

	private applyUserUpsert(ev: UserUpsertEvent): void {
		const guildId = parseOptionalSnowflake(ev.guild_id);
		this.upsertInlineUser(ev, guildId, ev.observed_at_ms);
	}

	private syncMentions(
		channel: bigint, message: bigint, content: string, ev: MessageUpsertEvent | MessagePatchEvent,
		mode: "insert" | "replace" | "merge",
	): boolean {
		const lists = [ev.mention_user_ids, ev.mention_role_ids, ev.mention_channel_ids];
		if (mode === "merge" && lists.every(ids => ids === undefined)) return false;
		if (mode !== "merge" && !content.includes("<") && !lists.some(ids => ids?.length)) {
			return mode === "replace" && this.stmts.delMentions.run(channel, message).changes > 0;
		}

		const targets = lists.map(ids => new Set(ids?.map(id => parseSnowflake(id))));
		for (const match of content.matchAll(MENTION_TOKEN_RE)) {
			const kind = match[1] === "#" ? MentionKind.CHANNEL : match[1] === "@&" ? MentionKind.ROLE : MentionKind.USER;
			targets[kind]!.add(parseSnowflake(match[2]!));
		}

		let changed = false;
		if (mode !== "insert") {
			const previous = this.db.query<{ target_kind: bigint; target_id: bigint }, [bigint, bigint]>(
				"SELECT target_kind, target_id FROM mentions WHERE channel_id = ? AND message_id = ?",
			).all(channel, message);
			for (const { target_kind, target_id } of previous) {
				const kind = Number(target_kind);
				if (targets[kind]!.delete(target_id) || (mode === "merge" && lists[kind] === undefined)) continue;
				this.db.query("DELETE FROM mentions WHERE target_kind = ? AND target_id = ? AND channel_id = ? AND message_id = ?")
					.run(kind, target_id, channel, message);
				changed = true;
			}
		}
		for (const [kind, ids] of targets.entries()) {
			for (const id of ids) {
				this.stmts.insMention.run(kind, id, channel, message);
				changed = true;
			}
		}
		return changed;
	}

	/** Rebuilds a single live message's FTS5 entry with optional caller-supplied enrichment text (e.g. alt text or transcripts). */
	reindexMessageFts(channelId: bigint, messageId: bigint, extraTexts?: readonly string[]): boolean {
		if (this.readonly) return false;
		const row = this.stmts.getMessage.get(channelId, messageId);
		if (!row || Number(row.state) !== MessageState.LIVE || !row.body_zstd) return false;
		const body = decompressBody<StoredMessageBody>(row.body_zstd);
		if (!body) return false;
		const atts = this.db.query<{ attachment_id: bigint; filename: string; description: string | null }, [bigint, bigint]>(
			"SELECT attachment_id, filename, description FROM attachments WHERE channel_id = ? AND message_id = ? ORDER BY attachment_id ASC",
		).all(channelId, messageId).map((a): AttachmentWire => ({
			id: a.attachment_id.toString(),
			filename: a.filename,
			...(a.description ? { description: a.description } : {}),
		}));
		this.stmts.delFts.run(messageId);
		const ftsText = buildFtsText(body, atts, extraTexts);
		if (ftsText) this.stmts.insFts.run(messageId, ftsText);
		return true;
	}

	private indexDerivedForMessage(
		channelId: bigint,
		messageId: bigint,
		guildId: bigint | null,
		authorId: bigint | null,
		body: StoredMessageBody,
		attachments: readonly AttachmentWire[] | undefined,
		flags: number,
		isUpdate: boolean,
	): { attachmentCount: number; urlCount: number } {
		const atts = attachments ?? [];
		if (isUpdate) {
			if (atts.length === 0) {
				this.queueMediaPurgeRows(this.db.query<{ channel_id: bigint; message_id: bigint; attachment_id: bigint }, [bigint, bigint]>(
					"SELECT channel_id, message_id, attachment_id FROM attachments WHERE channel_id = ? AND message_id = ?",
				).all(channelId, messageId));
				this.stmts.delAttachments.run(channelId, messageId);
			} else {
				const keepIds = atts.map((a) => parseSnowflake(a.id));
				const marks = keepIds.map(() => "?").join(",");
				this.queueMediaPurgeRows(this.db.query<{ channel_id: bigint; message_id: bigint; attachment_id: bigint }, bigint[]>(
					`SELECT channel_id, message_id, attachment_id FROM attachments WHERE channel_id = ? AND message_id = ? AND attachment_id NOT IN (${marks})`,
				).all(channelId, messageId, ...keepIds));
				this.db.query(`DELETE FROM attachments WHERE channel_id = ? AND message_id = ? AND attachment_id NOT IN (${marks})`)
					.run(channelId, messageId, ...keepIds);
			}
		}
		for (const a of atts) {
			const attId = parseSnowflake(a.id);
			const voice = a.voice === true || (((flags & MessageFlags.IS_VOICE_MESSAGE) !== 0) && Boolean(a.content_type?.toLowerCase().startsWith("audio/") || a.duration_secs !== undefined));
			this.stmts.insAttachment.run(
				channelId,
				messageId,
				attId,
				guildId,
				authorId,
				a.filename,
				a.content_type ?? null,
				a.size !== undefined ? BigInt(a.size) : null,
				a.width !== undefined ? BigInt(a.width) : null,
				a.height !== undefined ? BigInt(a.height) : null,
				a.description ?? null,
				a.url ? stripDiscordCdnQuery(a.url) : null,
				a.proxy_url ? stripDiscordCdnQuery(a.proxy_url) : null,
				a.duration_secs ?? null,
				a.waveform ?? null,
				voice ? 1 : 0,
			);
		}

		// External URLs (cx-runtime canonicalUrl rules) + intra-Discord citations
		if (isUpdate) {
			this.stmts.delUrls.run(channelId, messageId);
			this.stmts.delCitations.run(channelId, messageId);
		}
		let urlCount = 0;
		const seenUrls = new Set<string>();
		const recordUrl = (key: string, field: string, subfield: string, start: number | null, end: number | null, passage: string | null) => {
			const dedup = `${key}\0${field}\0${subfield}`;
			if (seenUrls.has(dedup)) return;
			seenUrls.add(dedup);
			this.stmts.insUrl.run(key, channelId, messageId, field, subfield, guildId, authorId, null, start, end, passage);
			urlCount++;
		};
		for (const u of extractUrlsFromText(body.content)) {
			recordUrl(u.key, "message", "", u.start, u.end, u.passage);
		}
		for (const e of body.embeds ?? []) {
			for (const rawUrl of [e.url, e.author?.url]) {
				if (rawUrl && !isDiscordMediaHost(rawUrl)) {
					const c = canonicalUrl(rawUrl);
					if (c) recordUrl(c.key, "message", "embed", null, null, (e.title ?? e.description ?? "").slice(0, 300) || null);
				}
			}
			for (const txt of [e.title, e.description, ...(e.fields ?? []).map((f) => f.value)]) {
				if (!txt) continue;
				for (const u of extractUrlsFromText(txt)) recordUrl(u.key, "message", "embed", u.start, u.end, u.passage);
			}
		}
		for (const a of atts) {
			for (const rawUrl of [a.url, a.proxy_url]) {
				if (!rawUrl) continue;
				const unsigned = stripDiscordCdnQuery(rawUrl);
				if (isDiscordMediaHost(unsigned)) continue;
				const c = canonicalUrl(unsigned);
				if (c) recordUrl(c.key, "message", "attachment", null, null, a.filename);
			}
		}
		for (const cite of extractDiscordCitations(body.content)) {
			this.stmts.insCitation.run(cite.channelId, cite.messageId ?? 0n, channelId, messageId, guildId, authorId);
		}

		// Clean human-text FTS5 index (keyed directly by snowflake rowid)
		if (isUpdate) this.stmts.delFts.run(messageId);
		const ftsText = buildFtsText(body, atts);
		if (ftsText) this.stmts.insFts.run(messageId, ftsText);

		return { attachmentCount: atts.length, urlCount };
	}

	private indexForwardSnapshots(
		channelId: bigint,
		messageId: bigint,
		snapshots: readonly ForwardSnapshotWire[] | undefined,
		fallbackGuild: bigint | null,
		fallbackChannel: bigint | null,
		fallbackMsg: bigint | null,
		carrierGuild: bigint | null = null,
	): void {
		if (!snapshots || snapshots.length === 0) return;
		const existingSnaps = this.db.query<{ snap_id: bigint }, [bigint, bigint]>(
			"SELECT snap_id FROM forward_snapshots WHERE channel_id = ? AND message_id = ?",
		).all(channelId, messageId);
		for (const row of existingSnaps) this.stmts.delFwdFts.run(row.snap_id);
		this.db.query("DELETE FROM forward_snapshots WHERE channel_id = ? AND message_id = ?").run(channelId, messageId);
		this.db.query("DELETE FROM urls WHERE channel_id = ? AND message_id = ? AND subfield = 'forward'").run(channelId, messageId);

		for (const snap of snapshots) {
			const originGuild = parseOptionalSnowflake(snap.origin_guild_id) ?? fallbackGuild;
			const originChannel = parseOptionalSnowflake(snap.origin_channel_id) ?? fallbackChannel;
			const originMsg = parseOptionalSnowflake(snap.origin_message_id) ?? fallbackMsg;
			let originAuthor = parseOptionalSnowflake(snap.origin_author_id);
			if (originAuthor === null && originMsg !== null) {
				originAuthor = this.stmts.getAuthorByMsgId.get(originMsg)?.author_id ?? null;
			}
			const originBlocked = this.isOriginWithheldOrScrubbed(originGuild, originAuthor, originMsg, carrierGuild);
			const state = (snap.redacted === "consent_withheld" || originBlocked)
				? MessageState.WITHDRAWN
				: snap.redacted === "budget_unchecked"
					? MessageState.UNCHECKED_STUB
					: MessageState.LIVE;

			const body: StoredForwardBody | null = state === MessageState.LIVE
				? {
					...(snap.origin_author ? { origin_author: snap.origin_author } : {}),
					...(snap.sent_at_ms !== undefined ? { sent_at_ms: snap.sent_at_ms } : {}),
					...(snap.edited_at_ms !== undefined ? { edited_at_ms: snap.edited_at_ms } : {}),
					...(snap.content !== undefined ? { content: snap.content } : {}),
					...(snap.flags !== undefined ? { flags: snap.flags } : {}),
					...(snap.attachments?.length ? { attachments: snap.attachments } : {}),
					...(snap.embeds?.length ? { embeds: snap.embeds } : {}),
					...(snap.stickers?.length ? { stickers: snap.stickers } : {}),
					...(snap.components?.length ? { components: snap.components } : {}),
				}
				: null;

			this.db.query(`
				INSERT INTO forward_snapshots (
					channel_id, message_id, snap_idx, origin_guild_id, origin_channel_id, origin_message_id, origin_author_id, state, body_zstd
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
			`).run(channelId, messageId, BigInt(snap.index), originGuild, originChannel, originMsg, originAuthor, state, body ? compressBody(body) : null);

			if (body) {
				const row = this.db.query<{ snap_id: bigint }, [bigint, bigint, bigint]>(
					"SELECT snap_id FROM forward_snapshots WHERE channel_id = ? AND message_id = ? AND snap_idx = ?",
				).get(channelId, messageId, BigInt(snap.index))!;
				const fts = buildForwardFtsText(body);
				if (fts) this.stmts.insFwdFts.run(row.snap_id, fts);
				const fwdSeen = new Set<string>();
				const recordFwdUrl = (key: string, start: number | null, end: number | null, passage: string | null) => {
					if (fwdSeen.has(key)) return;
					fwdSeen.add(key);
					this.stmts.insUrl.run(key, channelId, messageId, "message", "forward", originGuild, originAuthor, originMsg, start, end, passage);
				};
				if (body.content) {
					for (const u of extractUrlsFromText(body.content)) recordFwdUrl(u.key, u.start, u.end, u.passage);
				}
				for (const e of body.embeds ?? []) {
					for (const rawUrl of [e.url, e.author?.url]) {
						if (rawUrl && !isDiscordMediaHost(rawUrl)) {
							const c = canonicalUrl(rawUrl);
							if (c) recordFwdUrl(c.key, null, null, (e.title ?? e.description ?? "").slice(0, 300) || null);
						}
					}
					for (const txt of [e.title, e.description, ...(e.fields ?? []).map((f) => f.value)]) {
						if (!txt) continue;
						for (const u of extractUrlsFromText(txt)) recordFwdUrl(u.key, u.start, u.end, u.passage);
					}
				}
			}
		}
	}

	private applyMessageUpsert(ev: MessageUpsertEvent, witnessId: bigint, receipt: IngestReceipt): boolean {
		const channelId = parseSnowflake(ev.channel_id);
		const messageId = parseSnowflake(ev.id);
		const guildId = parseOptionalSnowflake(ev.guild_id);
		const authorId = parseOptionalSnowflake(ev.author_id);
		const webhookId = parseOptionalSnowflake(ev.webhook_id);
		const sentMs = ev.sent_at_ms ?? snowflakeToMs(messageId);
		const flags = ev.flags ?? 0;

		this.stmts.ensureChannelPlaceholder.run(channelId, guildId, guildId === null ? 1 : 0, BigInt(ev.observed_at_ms));

		// If the message is a consent-withheld stub, scrub it and trigger author withdrawal if known
		if (ev.redacted?.reason === "consent_withheld") {
			const existing = this.stmts.getMessage.get(channelId, messageId);
			let withdrew = false;
			if (guildId !== null && authorId !== null) {
				this.withdrawAuthorInTx(guildId, authorId, ev.observed_at_ms, receipt);
				withdrew = true;
			}
			if (!existing) {
				this.stmts.insMessage.run(
					channelId, messageId, guildId, authorId, webhookId,
					ev.message_type, flags, BigInt(sentMs), null, MessageState.WITHDRAWN,
					0, 0, null, null, null, null, null,
					ev.redacted.word_count ?? 0, 0, 0, 0, "withheld",
					ev.redacted.author_placeholder ?? null, null,
				);
				this.stmts.bumpChannelMsgStats.run(messageId, messageId, messageId, messageId, BigInt(ev.observed_at_ms), channelId);
			} else if (Number(existing.state) !== MessageState.WITHDRAWN) {
				this.scrubSingleMessageInTx(channelId, messageId, MessageState.WITHDRAWN, ev.observed_at_ms, ev.redacted.author_placeholder ?? null);
				withdrew = true;
			}
			this.recordMessageWitness(channelId, messageId, witnessId, ev.observed_at_ms);
			return withdrew;
		}

		// Fail closed on any replay or clock-skewed backfill while author remains withdrawn in this guild
		if (guildId !== null && authorId !== null) {
			const withheld = this.db.query<{ withheld_at_ms: bigint }, [bigint, bigint]>(
				"SELECT withheld_at_ms FROM consent_withheld WHERE guild_id = ? AND user_id = ?",
			).get(guildId, authorId);
			if (withheld) {
				return false;
			}
		}

		// Never resurrect a message already marked deleted (including early-delete before original arrival or delete before withdraw+re-share)
		if (this.stmts.isDeleted.get(messageId)) {
			receipt.messagesDeduplicated++;
			return false;
		}

		if (ev.author) this.upsertInlineUser(ev.author, guildId, ev.observed_at_ms);
		if (ev.mention_users) for (const u of ev.mention_users) this.upsertInlineUser(u, guildId, ev.observed_at_ms);
		if (ev.thread) {
			this.applyChannelUpsert({
				kind: "channel_upsert",
				...ev.thread,
				starter_message_id: ev.thread.starter_message_id ?? ev.id,
				starter_author_id: ev.thread.starter_author_id ?? ev.author_id ?? undefined,
				observed_at_ms: ev.observed_at_ms,
			});
		}

		const state = ev.redacted?.reason === "budget_unchecked" ? MessageState.UNCHECKED_STUB : MessageState.LIVE;
		const body: StoredMessageBody = {
			content: state === MessageState.LIVE ? ev.content : "",
			...(ev.embeds?.length ? { embeds: ev.embeds } : {}),
			...(ev.stickers?.length ? { stickers: ev.stickers } : {}),
			...(ev.poll ? { poll: ev.poll } : {}),
			...(ev.components?.length ? { components: ev.components } : {}),
			...(ev.call ? { call: ev.call } : {}),
		};
		const ref = ev.reference;
		let replyToChannel: bigint | null = null;
		let replyToMsg: bigint | null = null;
		let fwdGuild: bigint | null = null;
		let fwdChannel: bigint | null = null;
		let fwdMsg: bigint | null = null;
		if (ref?.kind === "reply" && ref.message_id) {
			replyToChannel = parseSnowflake(ref.channel_id);
			replyToMsg = parseSnowflake(ref.message_id);
		} else if (ev.message_type === MessageType.THREAD_CREATED && (ref?.channel_id || ev.thread?.id)) {
			replyToChannel = parseSnowflake(ref?.channel_id ?? ev.thread!.id);
		} else if (ref?.kind === "forward") {
			fwdGuild = parseOptionalSnowflake(ref.guild_id);
			fwdChannel = parseSnowflake(ref.channel_id);
			fwdMsg = parseOptionalSnowflake(ref.message_id);
		} else if (ref?.kind === "thread_starter" && ref.message_id) {
			const starterCh = parseSnowflake(ref.channel_id);
			const starterId = parseSnowflake(ref.message_id);
			const starterAuthor = this.stmts.getAuthorByMsgId.get(starterId)?.author_id ?? null;
			this.db.query(`
				UPDATE channels SET
					parent_id = COALESCE(parent_id, ?),
					starter_message_id = COALESCE(starter_message_id, ?),
					starter_author_id = COALESCE(starter_author_id, ?)
				WHERE channel_id = ?
			`).run(starterCh, starterId, starterAuthor, channelId);
		}

		const existing = this.stmts.getMessage.get(channelId, messageId);
		if (!existing) {
			const contentHash = computeContentHash(body, ev.attachments, flags);
			const bodyBlob = state === MessageState.LIVE ? compressBody(body) : null;
			const { attachmentCount, urlCount } = state === MessageState.LIVE
				? this.indexDerivedForMessage(channelId, messageId, guildId, authorId, body, ev.attachments, flags, false)
				: { attachmentCount: 0, urlCount: 0 };
			if (state === MessageState.LIVE) this.syncMentions(channelId, messageId, body.content, ev, "insert");
			const wc = state === MessageState.LIVE ? countWords(ev.content) : (ev.redacted?.word_count ?? 0);
			this.stmts.insMessage.run(
				channelId, messageId, guildId, authorId, webhookId,
				ev.message_type, flags, BigInt(sentMs), ev.edited_at_ms != null ? BigInt(ev.edited_at_ms) : null,
				state, ev.pinned ? 1 : 0, ev.mention_everyone ? 1 : 0,
				replyToChannel, replyToMsg, fwdGuild, fwdChannel, fwdMsg,
				wc, attachmentCount, urlCount, 0, contentHash,
				ev.redacted?.author_placeholder ?? null, bodyBlob,
			);
			this.stmts.bumpChannelMsgStats.run(messageId, messageId, messageId, messageId, BigInt(ev.observed_at_ms), channelId);
			if (state === MessageState.LIVE) {
				this.queueChannelAuthorStat(channelId, authorId, webhookId, guildId, messageId);
			}
			if (authorId !== null) {
				this.db.query("UPDATE channels SET starter_author_id = ? WHERE starter_message_id = ? AND starter_author_id IS NULL").run(authorId, messageId);
			}
			this.recordMessageWitness(channelId, messageId, witnessId, ev.observed_at_ms);

			if (ev.snapshots?.length) this.indexForwardSnapshots(channelId, messageId, ev.snapshots, fwdGuild, fwdChannel, fwdMsg, guildId);
			if (ev.inline_quote && !ev.inline_quote.redacted) {
				const tCh = parseSnowflake(ev.inline_quote.channel_id);
				const tMsg = parseSnowflake(ev.inline_quote.message_id);
				let tAuth = parseOptionalSnowflake(ev.inline_quote.author_id);
				if (tAuth === null) {
					tAuth = this.stmts.getAuthorByMsgId.get(tMsg)?.author_id ?? null;
				}
				if (!this.isOriginWithheldOrScrubbed(guildId, tAuth, tMsg)) {
					const iq: StoredInlineQuote = {
						...(ev.inline_quote.author ? { author: ev.inline_quote.author } : {}),
						...(ev.inline_quote.sent_at_ms !== undefined ? { sent_at_ms: ev.inline_quote.sent_at_ms } : {}),
						...(ev.inline_quote.content !== undefined ? { content: ev.inline_quote.content } : {}),
						...(ev.inline_quote.quoted ? { quoted: ev.inline_quote.quoted } : {}),
					};
					this.stmts.upsertInlineQuote.run(channelId, messageId, tCh, tMsg, guildId, tAuth, ev.inline_quote.quoted ?? null, compressBody(iq));
				}
			}
			if (ev.reactions?.length) {
				this.applyReactionSnapshot({
					kind: "reaction_snapshot",
					channel_id: ev.channel_id,
					message_id: ev.id,
					mode: ev.reactions.every((r) => Array.isArray(r.user_ids)) ? "exact" : "count_only",
					reactions: ev.reactions,
					observed_at_ms: ev.observed_at_ms,
				});
			}

			this.stmts.insChange.run(BigInt(ev.observed_at_ms), "message_upsert", guildId, channelId, messageId, authorId, null);
			receipt.messagesInserted++;
			return false;
		}

		const existingState = Number(existing.state);
		if (existingState === MessageState.DELETED || existingState === MessageState.WITHDRAWN) {
			this.recordMessageWitness(channelId, messageId, witnessId, ev.observed_at_ms);
			receipt.messagesDeduplicated++;
			return false;
		}
		const revised = this.applyRevision(existing, ev, witnessId, receipt, body, ev.attachments, flags, state);
		if (revised && existingState !== MessageState.LIVE && state === MessageState.LIVE) {
			this.queueChannelAuthorStat(channelId, authorId, webhookId, guildId, messageId);
		}
		if (ev.snapshots?.length && state === MessageState.LIVE) {
			if (revised || this.shouldUpdateForwardSnapshots(channelId, messageId, ev.snapshots)) {
				this.indexForwardSnapshots(channelId, messageId, ev.snapshots, fwdGuild, fwdChannel, fwdMsg, guildId);
			}
		}
		return false;
	}

	private shouldUpdateForwardSnapshots(channelId: bigint, messageId: bigint, incoming: readonly ForwardSnapshotWire[]): boolean {
		const existing = this.db.query<{ snap_idx: bigint; state: bigint; body_zstd: Uint8Array | null }, [bigint, bigint]>(
			"SELECT snap_idx, state, body_zstd FROM forward_snapshots WHERE channel_id = ? AND message_id = ? ORDER BY snap_idx ASC",
		).all(channelId, messageId);
		if (existing.length !== incoming.length) return true;
		for (let i = 0; i < incoming.length; i++) {
			const cur = existing[i]!, next = incoming[i]!;
			const incomingLive = next.redacted !== "consent_withheld" && next.redacted !== "budget_unchecked";
			if (Number(cur.state) !== MessageState.LIVE && incomingLive) return true;
			if (Number(cur.state) === MessageState.LIVE && incomingLive && cur.body_zstd) {
				const prev = decompressBody<StoredForwardBody>(cur.body_zstd);
				if ((prev?.content ?? "") !== (next.content ?? "") || (prev?.edited_at_ms ?? null) !== (next.edited_at_ms ?? null)) {
					return true;
				}
			}
		}
		return false;
	}

	private applyRevision(
		row: MessageRow, ev: MessageUpsertEvent | MessagePatchEvent, witnessId: bigint, receipt: IngestReceipt,
		body: StoredMessageBody, attachments: AttachmentWire[] | undefined, flags: number, state: number,
		mentionMode: "merge" | "replace" = "replace",
	): boolean {
		const { channel_id: channel, message_id: message, guild_id: guild, author_id: author } = row;
		const observed = BigInt(ev.observed_at_ms);
		const edited = ev.edited_at_ms != null ? BigInt(ev.edited_at_ms) : ev.kind === "message_patch" ? row.edited_ms : null;
		const earlier = isEarlierVersion(row, ev);
		const hash = computeContentHash(body, attachments, flags);
		const live = Number(row.state) === MessageState.LIVE;
		const unchanged = state === Number(row.state) && row.content_hash === hash && row.edited_ms === edited;
		const mayRepeat = earlier || row.edited_ms === edited;
		const repeated = !unchanged && mayRepeat && row.current_rev > 0n && this.stmts.seenRevision.get(
			channel, message, edited, hash, earlier ? 1 : 0, observed,
		) !== null;
		const skip = unchanged || repeated || (live && state === MessageState.UNCHECKED_STUB);
		const firstEdit = row.current_rev === 0n;
		if (!skip && firstEdit) this.stmts.archiveOriginal.run(earlier ? 1 : 0, channel, message);
		this.recordMessageWitness(channel, message, witnessId, ev.observed_at_ms);
		const everyone = Number(ev.mention_everyone ?? (ev.kind === "message_patch" && Boolean(row.mention_everyone)));
		if (!earlier && !repeated && state === MessageState.LIVE) {
			this.applyObservedPin(ev, row.pinned);
			const changed = this.syncMentions(channel, message, body.content, ev, mentionMode);
			const flagChanged = everyone !== Number(row.mention_everyone);
			if (unchanged && flagChanged) {
				this.db.query("UPDATE messages SET mention_everyone = ? WHERE channel_id = ? AND message_id = ?")
					.run(everyone, channel, message);
			}
			if (unchanged && (changed || flagChanged)) {
				this.stmts.insChange.run(observed, "message_upsert", guild, channel, message, author, null);
			}
		}
		if (skip) {
			receipt.messagesDeduplicated++;
			return false;
		}

		const rev = firstEdit ? (earlier ? 0 : 1) : Number(this.stmts.nextRevision.get(channel, message)!.seq);
		const blob = state === MessageState.LIVE ? compressBody(body) : null;
		this.stmts.insRevision.run(channel, message, rev, guild, author, edited, observed, witnessId, hash, blob);
		if (earlier) {
			if (firstEdit) this.db.query("UPDATE messages SET current_rev = 1 WHERE channel_id = ? AND message_id = ?").run(channel, message);
		} else {
			const { attachmentCount, urlCount } = this.indexDerivedForMessage(
				channel, message, guild, author, body, attachments, flags, true,
			);
			this.stmts.updMessageRevision.run(
				flags, edited, everyone, countWords(body.content), attachmentCount, urlCount,
				rev, hash, state, blob, channel, message,
			);
		}
		this.stmts.insChange.run(observed, "message_edit", guild, channel, message, author, JSON.stringify({
			rev, ...(ev.kind === "message_patch" ? { patch: true } : {}), ...(earlier ? { historical: true } : {}),
		}));
		receipt.messagesEdited++;
		return !earlier;
	}

	private applyMessagePatch(ev: MessagePatchEvent, witnessId: bigint, receipt: IngestReceipt): void {
		const channelId = parseSnowflake(ev.channel_id);
		const messageId = parseSnowflake(ev.id);
		if (this.stmts.isDeleted.get(messageId)) return;
		const existing = this.stmts.getMessage.get(channelId, messageId);
		if (!existing) return;
		if (existing.guild_id !== null && existing.author_id !== null) {
			const withheld = this.db.query<{ withheld_at_ms: bigint }, [bigint, bigint]>(
				"SELECT withheld_at_ms FROM consent_withheld WHERE guild_id = ? AND user_id = ?",
			).get(existing.guild_id, existing.author_id);
			if (withheld) return;
		}
		if (Number(existing.state) !== MessageState.LIVE) return;

		const earlier = isEarlierVersion(existing, ev);
		if (earlier && ev.content === undefined) {
			this.recordMessageWitness(channelId, messageId, witnessId, ev.observed_at_ms);
			return;
		}
		const prevBody = (!earlier && decompressBody<StoredMessageBody>(existing.body_zstd)) || { content: "" };
		const nextBody: StoredMessageBody = {
			content: ev.content !== undefined ? ev.content : prevBody.content,
			...(ev.embeds !== undefined ? (ev.embeds.length ? { embeds: ev.embeds } : {}) : prevBody.embeds ? { embeds: prevBody.embeds } : {}),
			...(prevBody.stickers ? { stickers: prevBody.stickers } : {}),
			...(ev.poll !== undefined ? (ev.poll ? { poll: ev.poll } : {}) : prevBody.poll ? { poll: prevBody.poll } : {}),
			...(ev.components !== undefined ? (ev.components.length ? { components: ev.components } : {}) : prevBody.components ? { components: prevBody.components } : {}),
			...(prevBody.call ? { call: prevBody.call } : {}),
		};
		const prevAttachments = earlier || ev.attachments !== undefined ? [] : this.db.query<{
			attachment_id: bigint; filename: string; content_type: string | null; size: bigint | null;
			width: bigint | null; height: bigint | null; description: string | null;
			url_clean: string | null; proxy_url_clean: string | null; duration_secs: number | null;
			waveform: string | null; voice: bigint;
		}, [bigint, bigint]>("SELECT * FROM attachments WHERE channel_id = ? AND message_id = ?").all(channelId, messageId)
			.map((a): AttachmentWire => ({
				id: a.attachment_id.toString(),
				filename: a.filename,
				...(a.content_type ? { content_type: a.content_type } : {}),
				...(a.size !== null ? { size: Number(a.size) } : {}),
				...(a.width !== null ? { width: Number(a.width) } : {}),
				...(a.height !== null ? { height: Number(a.height) } : {}),
				...(a.description ? { description: a.description } : {}),
				...(a.url_clean ? { url: a.url_clean } : {}),
				...(a.proxy_url_clean ? { proxy_url: a.proxy_url_clean } : {}),
				...(a.duration_secs !== null ? { duration_secs: a.duration_secs } : {}),
				...(a.waveform ? { waveform: a.waveform } : {}),
				...(Number(a.voice) === 1 ? { voice: true } : {}),
			}));

		const flags = ev.flags ?? (earlier ? 0 : Number(existing.flags));
		this.applyRevision(existing, ev, witnessId, receipt, nextBody, ev.attachments ?? prevAttachments, flags,
			MessageState.LIVE, nextBody.content === prevBody.content ? "merge" : "replace");
		if (!earlier && ev.snapshots?.length) {
			this.indexForwardSnapshots(
				channelId,
				messageId,
				ev.snapshots,
				existing.fwd_origin_guild,
				existing.fwd_origin_channel,
				existing.fwd_origin_msg,
				existing.guild_id,
			);
		}
	}

	private effectiveDeletePolicy(guildId: bigint | null): DeletedMessagePolicy {
		if (guildId === null) return "retain_hidden";
		const row = this.db.query<{ consent_state: string; settings_json: string | null }, [bigint]>(
			"SELECT consent_state, settings_json FROM guilds WHERE guild_id = ?",
		).get(guildId);
		if (row?.settings_json) {
			try {
				const s = JSON.parse(row.settings_json) as ServerConsentSettings;
				if (s.deleted_messages === "retain_hidden" || s.deleted_messages === "retain_marked" || s.deleted_messages === "physical_erase") {
					return s.deleted_messages;
				}
				if (s.membership_mode === "open") return "retain_hidden";
			} catch {}
		}
		if (row?.consent_state === "inherent") return "retain_hidden";
		return "physical_erase";
	}

	private scrubSingleMessageInTx(
		channelId: bigint,
		messageId: bigint,
		newState: number,
		observedMs: number,
		placeholder: string | null = null,
		preservePrivateHistory = false,
		guildIdHint: bigint | null = null,
	): { deleted: boolean; physicalErase: boolean } {
		const existing = this.stmts.getMessage.get(channelId, messageId);
		if (newState === MessageState.DELETED) {
			const delGuild = existing?.guild_id ?? guildIdHint ?? this.stmts.getChannel.get(channelId)?.guild_id ?? null;
			this.stmts.insDeletedMessage.run(channelId, messageId, delGuild, BigInt(observedMs));
		}

		if (!existing) {
			// Early deletion (before local original arrived): scrub any already-ingested forward/quote copies referencing this ID
			const urlDel = this.db.query("DELETE FROM urls WHERE origin_message_id = ?").run(messageId).changes;
			const iqDel = this.db.query("DELETE FROM inline_quotes WHERE (channel_id = ? AND message_id = ?) OR target_message_id = ?").run(channelId, messageId, messageId).changes;
			const ownedSnaps = this.db.query<{ snap_id: bigint }, [bigint, bigint, bigint, number]>(
				"SELECT snap_id FROM forward_snapshots WHERE ((channel_id = ? AND message_id = ?) OR origin_message_id = ?) AND (state != ? OR body_zstd IS NOT NULL)",
			).all(channelId, messageId, messageId, newState);
			for (const s of ownedSnaps) this.stmts.delFwdFts.run(s.snap_id);
			if (ownedSnaps.length > 0) {
				this.db.query("UPDATE forward_snapshots SET state = ?, body_zstd = NULL WHERE (channel_id = ? AND message_id = ?) OR origin_message_id = ?")
					.run(newState, channelId, messageId, messageId);
			}
			const scrubbedCopies = urlDel > 0 || iqDel > 0 || ownedSnaps.length > 0;
			return { deleted: scrubbedCopies, physicalErase: scrubbedCopies };
		}
		if (Number(existing.state) === newState && (preservePrivateHistory || existing.body_zstd === null)) {
			return { deleted: false, physicalErase: false };
		}

		const retainBody = preservePrivateHistory && newState === MessageState.DELETED;
		// Always remove deleted/withdrawn messages from active search, links, mentions, citations, and inline quotes
		this.stmts.delUrls.run(channelId, messageId);
		this.db.query("DELETE FROM urls WHERE origin_message_id = ?").run(messageId);
		this.stmts.delMentions.run(channelId, messageId);
		this.stmts.delCitations.run(channelId, messageId);
		this.stmts.delFts.run(messageId);
		this.db.query("DELETE FROM inline_quotes WHERE (channel_id = ? AND message_id = ?) OR target_message_id = ?").run(channelId, messageId, messageId);

		const ownedSnaps = this.db.query<{ snap_id: bigint }, [bigint, bigint, bigint]>(
			"SELECT snap_id FROM forward_snapshots WHERE (channel_id = ? AND message_id = ?) OR origin_message_id = ?",
		).all(channelId, messageId, messageId);
		for (const s of ownedSnaps) this.stmts.delFwdFts.run(s.snap_id);

		const wasLive = Number(existing.state) === MessageState.LIVE;
		if (newState === MessageState.DELETED && Number(existing.state) !== MessageState.DELETED) {
			this.db.query("UPDATE channels SET deleted_count = deleted_count + 1 WHERE channel_id = ?").run(channelId);
		}

		if (retainBody) {
			this.db.query("UPDATE forward_snapshots SET state = ? WHERE (channel_id = ? AND message_id = ?) OR origin_message_id = ?")
				.run(newState, channelId, messageId, messageId);
			this.db.query(`
				UPDATE messages SET
					state = ?, deleted_ms = COALESCE(deleted_ms, ?), pinned = 0, url_count = 0
				WHERE channel_id = ? AND message_id = ?
			`).run(newState, BigInt(observedMs), channelId, messageId);
		} else {
			this.db.query("DELETE FROM message_revisions WHERE channel_id = ? AND message_id = ?").run(channelId, messageId);
			this.queueMediaPurgeRows(this.db.query<{ channel_id: bigint; message_id: bigint; attachment_id: bigint }, [bigint, bigint]>(
				"SELECT channel_id, message_id, attachment_id FROM attachments WHERE channel_id = ? AND message_id = ?",
			).all(channelId, messageId));
			this.stmts.delAttachments.run(channelId, messageId);
			this.db.query("UPDATE forward_snapshots SET state = ?, body_zstd = NULL WHERE (channel_id = ? AND message_id = ?) OR origin_message_id = ?")
				.run(newState, channelId, messageId, messageId);
			this.db.query(`
				UPDATE messages SET
					state = ?, deleted_ms = CASE WHEN ? = 1 THEN COALESCE(deleted_ms, ?) ELSE deleted_ms END,
					pinned = 0, word_count = 0, attachment_count = 0, url_count = 0,
					content_hash = NULL, redacted_placeholder = COALESCE(?, redacted_placeholder), body_zstd = NULL
				WHERE channel_id = ? AND message_id = ?
			`).run(newState, newState, BigInt(observedMs), placeholder, channelId, messageId);
		}

		if (wasLive) {
			this.decChannelAuthorStat(channelId, existing.author_id, existing.webhook_id, messageId);
		}

		this.stmts.insChange.run(
			BigInt(observedMs),
			newState === MessageState.WITHDRAWN ? "message_withdrawn" : "message_delete",
			existing.guild_id,
			channelId,
			messageId,
			existing.author_id,
			null,
		);
		return { deleted: true, physicalErase: !retainBody };
	}

	private applyMessageDelete(ev: MessageDeleteEvent, receipt: IngestReceipt): "none" | "soft_delete" | "physical_delete" {
		const channelId = parseSnowflake(ev.channel_id);
		const guildId = parseOptionalSnowflake(ev.guild_id) ?? this.stmts.getChannel.get(channelId)?.guild_id ?? null;
		const preserveHistory = this.effectiveDeletePolicy(guildId) !== "physical_erase";
		let anyDeleted = false;
		let anyPhysical = false;
		for (const rawId of ev.message_ids) {
			const msgId = parseSnowflake(rawId);
			const res = this.scrubSingleMessageInTx(channelId, msgId, MessageState.DELETED, ev.observed_at_ms, null, preserveHistory, guildId);
			if (res.deleted) {
				receipt.messagesDeleted++;
				anyDeleted = true;
			}
			if (res.physicalErase) anyPhysical = true;
		}
		return anyPhysical ? "physical_delete" : anyDeleted ? "soft_delete" : "none";
	}

	private applyReactionDelta(ev: ReactionDeltaEvent): void {
		const chId = parseSnowflake(ev.channel_id);
		const msgId = parseSnowflake(ev.message_id);
		if (ev.op === "clear_all") {
			this.db.query("DELETE FROM reaction_users WHERE channel_id = ? AND message_id = ?").run(chId, msgId);
			this.db.query("DELETE FROM reactions_meta WHERE channel_id = ? AND message_id = ?").run(chId, msgId);
			this.db.query("UPDATE messages SET reaction_count = 0 WHERE channel_id = ? AND message_id = ?").run(chId, msgId);
			return;
		}
		if (!ev.emoji) return;
		const key = canonicalEmojiKey(ev.emoji);
		if (ev.op === "remove_emoji") {
			this.db.query("DELETE FROM reaction_users WHERE channel_id = ? AND message_id = ? AND emoji_key = ?").run(chId, msgId, key);
			this.db.query("DELETE FROM reactions_meta WHERE channel_id = ? AND message_id = ? AND emoji_key = ?").run(chId, msgId, key);
		} else if (ev.op === "add" && ev.user_id) {
			const uid = parseSnowflake(ev.user_id);
			const burst = ev.burst ? 1 : 0;
			const ins = this.db.query(
				"INSERT OR IGNORE INTO reaction_users (channel_id, message_id, emoji_key, user_id, burst, observed_ms) VALUES (?, ?, ?, ?, ?, ?)",
			).run(chId, msgId, key, uid, burst, BigInt(ev.observed_at_ms));
			const meta = this.db.query<{ mode: bigint; count: bigint; burst_count: bigint }, [bigint, bigint, string]>(
				"SELECT mode, count, burst_count FROM reactions_meta WHERE channel_id = ? AND message_id = ? AND emoji_key = ?",
			).get(chId, msgId, key);
			if (!meta) {
				this.db.query("INSERT INTO reactions_meta (channel_id, message_id, emoji_key, mode, count, burst_count, me) VALUES (?, ?, ?, 1, 1, ?, 0)")
					.run(chId, msgId, key, burst);
			} else if (ins.changes > 0) {
				this.db.query("UPDATE reactions_meta SET count = count + 1, burst_count = burst_count + ? WHERE channel_id = ? AND message_id = ? AND emoji_key = ?")
					.run(burst, chId, msgId, key);
			}
		} else if (ev.op === "remove" && ev.user_id) {
			const uid = parseSnowflake(ev.user_id);
			const row = this.db.query<{ burst: bigint }, [bigint, bigint, string, bigint]>(
				"SELECT burst FROM reaction_users WHERE channel_id = ? AND message_id = ? AND emoji_key = ? AND user_id = ?",
			).get(chId, msgId, key, uid);
			const del = this.db.query("DELETE FROM reaction_users WHERE channel_id = ? AND message_id = ? AND emoji_key = ? AND user_id = ?")
				.run(chId, msgId, key, uid);
			const burstDec = row ? Number(row.burst) : (ev.burst ? 1 : 0);
			if (del.changes > 0 || row === null) {
				this.db.query("UPDATE reactions_meta SET count = MAX(0, count - 1), burst_count = MAX(0, burst_count - ?) WHERE channel_id = ? AND message_id = ? AND emoji_key = ?")
					.run(burstDec, chId, msgId, key);
				this.db.query("DELETE FROM reactions_meta WHERE channel_id = ? AND message_id = ? AND emoji_key = ? AND count <= 0").run(chId, msgId, key);
			}
		}
		const sum = this.db.query<{ s: bigint }, [bigint, bigint]>(
			"SELECT COALESCE(SUM(count), 0) AS s FROM reactions_meta WHERE channel_id = ? AND message_id = ?",
		).get(chId, msgId)?.s ?? 0n;
		this.db.query("UPDATE messages SET reaction_count = ? WHERE channel_id = ? AND message_id = ?").run(sum, chId, msgId);
		this.stmts.insChange.run(BigInt(ev.observed_at_ms), "reaction_delta", parseOptionalSnowflake(ev.guild_id), chId, msgId, parseOptionalSnowflake(ev.user_id), JSON.stringify({ op: ev.op, emoji: key }));
	}

	private applyReactionSnapshot(ev: ReactionSnapshotEvent): void {
		const chId = parseSnowflake(ev.channel_id);
		const msgId = parseSnowflake(ev.message_id);
		const mode = ev.mode === "exact" ? 1 : 0;
		this.db.query("DELETE FROM reactions_meta WHERE channel_id = ? AND message_id = ?").run(chId, msgId);
		if (mode === 1) this.db.query("DELETE FROM reaction_users WHERE channel_id = ? AND message_id = ?").run(chId, msgId);
		let total = 0;
		for (const r of ev.reactions) {
			const key = canonicalEmojiKey(r.emoji);
			const burstSet = new Set((r.burst_user_ids ?? []).map((u) => parseSnowflake(u)));
			if (mode === 1 && r.user_ids) {
				for (const rawU of r.user_ids) {
					const uid = parseSnowflake(rawU);
					this.db.query("INSERT OR REPLACE INTO reaction_users (channel_id, message_id, emoji_key, user_id, burst, observed_ms) VALUES (?, ?, ?, ?, ?, ?)")
						.run(chId, msgId, key, uid, burstSet.has(uid) ? 1 : 0, BigInt(ev.observed_at_ms));
				}
			}
			const count = mode === 1 && r.user_ids ? r.user_ids.length : r.count;
			const burstCount = r.burst_count ?? burstSet.size;
			this.db.query("INSERT INTO reactions_meta (channel_id, message_id, emoji_key, mode, count, burst_count, me) VALUES (?, ?, ?, ?, ?, ?, ?)")
				.run(chId, msgId, key, mode, count, burstCount, r.me ? 1 : 0);
			total += count;
		}
		this.db.query("UPDATE messages SET reaction_count = ? WHERE channel_id = ? AND message_id = ?").run(total, chId, msgId);
	}

	private applyObservedPin(ev: MessageUpsertEvent | MessagePatchEvent, previous: bigint): void {
		if (ev.pinned === undefined || ev.pinned === Boolean(previous)) return;
		this.applyPinDelta({
			kind: "pin_delta", channel_id: ev.channel_id, message_id: ev.id,
			pinned: ev.pinned, observed_at_ms: ev.observed_at_ms,
		});
	}

	private applyPinDelta(ev: PinDeltaEvent): void {
		const chId = parseSnowflake(ev.channel_id);
		const msgId = parseSnowflake(ev.message_id);
		const ch = this.db.query<{ guild_id: bigint | null }, [bigint]>("SELECT guild_id FROM channels WHERE channel_id = ?").get(chId);
		const guildId = ch?.guild_id ?? null;
		this.db.query("UPDATE messages SET pinned = ?, pinned_at_ms = ? WHERE channel_id = ? AND message_id = ?")
			.run(ev.pinned ? 1 : 0, ev.pinned ? BigInt(ev.pinned_at_ms ?? ev.observed_at_ms) : null, chId, msgId);
		this.stmts.insChange.run(BigInt(ev.observed_at_ms), "pin_delta", guildId, chId, msgId, null, JSON.stringify({ pinned: ev.pinned }));
	}

	private applyPinSnapshot(ev: PinSnapshotEvent): void {
		const chId = parseSnowflake(ev.channel_id);
		this.db.query("UPDATE messages SET pinned = 0, pinned_at_ms = NULL WHERE channel_id = ? AND pinned = 1").run(chId);
		for (const rawId of ev.pinned_message_ids) {
			const msgId = parseSnowflake(rawId);
			this.db.query("UPDATE messages SET pinned = 1, pinned_at_ms = COALESCE(pinned_at_ms, ?) WHERE channel_id = ? AND message_id = ?")
				.run(BigInt(ev.last_pin_at_ms ?? ev.observed_at_ms), chId, msgId);
		}
	}

	private applyCoverageSpan(ev: CoverageSpanEvent, witnessId: bigint): void {
		const chId = parseSnowflake(ev.channel_id);
		const low = parseOptionalSnowflake(ev.low_message_id) ?? 0n;
		const high = parseOptionalSnowflake(ev.high_message_id) ?? 0n;
		this.db.query(`
			INSERT INTO coverage_spans (channel_id, witness_id, low_msg_id, high_msg_id, reaches_start, reaches_head, complete, reason, observed_ms)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(channel_id, witness_id, low_msg_id) DO UPDATE SET
				high_msg_id = MAX(coverage_spans.high_msg_id, excluded.high_msg_id),
				reaches_start = MAX(coverage_spans.reaches_start, excluded.reaches_start),
				reaches_head = MAX(coverage_spans.reaches_head, excluded.reaches_head),
				complete = excluded.complete,
				reason = excluded.reason,
				observed_ms = MAX(coverage_spans.observed_ms, excluded.observed_ms)
		`).run(chId, witnessId, low, high, ev.reaches_start ? 1 : 0, ev.reaches_head ? 1 : 0, ev.complete ? 1 : 0, ev.reason ?? null, BigInt(ev.observed_at_ms));
	}

	private withdrawAuthorInTx(guildId: bigint, userId: bigint, observedMs: number, receipt: IngestReceipt, actorUserId: bigint | null = null): number {
		this.flushPendingAuthorStats();
		this.db.query("INSERT OR REPLACE INTO consent_withheld (guild_id, user_id, withheld_at_ms) VALUES (?, ?, ?)").run(guildId, userId, BigInt(observedMs));
		this.db.query("DELETE FROM consent_grants WHERE guild_id = ? AND user_id = ?").run(guildId, userId);

		const affectedCount = Number(
			this.db.query<{ n: bigint }, [bigint, bigint]>("SELECT COUNT(*) AS n FROM messages WHERE guild_id = ? AND author_id = ?").get(guildId, userId)?.n ?? 0n,
		);

		// Delete FTS5 entries for all messages by this author in this guild
		this.db.query("DELETE FROM msg_fts WHERE rowid IN (SELECT message_id FROM messages WHERE guild_id = ? AND author_id = ?)").run(guildId, userId);

		// Delete FTS5 entries & scrub forward snapshots originating from (even with NULL origin_author_id, or forwarded from outside into this guild) OR carried by this author
		const fwdSnaps = this.db.query<{ snap_id: bigint }, [bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint]>(`
			SELECT snap_id FROM forward_snapshots
			WHERE (origin_guild_id = ? AND origin_author_id = ?)
			   OR (origin_author_id = ? AND (channel_id, message_id) IN (SELECT channel_id, message_id FROM messages WHERE guild_id = ?))
			   OR origin_message_id IN (SELECT message_id FROM messages WHERE guild_id = ? AND author_id = ?)
			   OR (channel_id, message_id) IN (SELECT channel_id, message_id FROM messages WHERE guild_id = ? AND author_id = ?)
		`).all(guildId, userId, userId, guildId, guildId, userId, guildId, userId);
		for (const s of fwdSnaps) this.stmts.delFwdFts.run(s.snap_id);
		this.db.query(`
			UPDATE forward_snapshots SET state = ?, body_zstd = NULL
			WHERE (origin_guild_id = ? AND origin_author_id = ?)
			   OR (origin_author_id = ? AND (channel_id, message_id) IN (SELECT channel_id, message_id FROM messages WHERE guild_id = ?))
			   OR origin_message_id IN (SELECT message_id FROM messages WHERE guild_id = ? AND author_id = ?)
			   OR (channel_id, message_id) IN (SELECT channel_id, message_id FROM messages WHERE guild_id = ? AND author_id = ?)
		`).run(MessageState.WITHDRAWN, guildId, userId, userId, guildId, guildId, userId, guildId, userId);

		// Scrub all revisions, attachments, URLs (both authored and carried on author's forwards), inline quotes, citations, guild nicks, and message bodies
		const affectedChannels = this.db.query<{ channel_id: bigint }, [bigint, bigint]>(
			"SELECT DISTINCT channel_id FROM messages WHERE guild_id = ? AND author_id = ?",
		).all(guildId, userId).map((r) => r.channel_id);
		this.db.query("DELETE FROM message_revisions WHERE guild_id = ? AND author_id = ?").run(guildId, userId);
		this.queueMediaPurgeRows(this.db.query<{ channel_id: bigint; message_id: bigint; attachment_id: bigint }, [bigint, bigint]>(
			"SELECT channel_id, message_id, attachment_id FROM attachments WHERE guild_id = ? AND author_id = ?",
		).all(guildId, userId));
		this.db.query("DELETE FROM attachments WHERE guild_id = ? AND author_id = ?").run(guildId, userId);
		this.db.query(`
			DELETE FROM urls
			WHERE (guild_id = ? AND author_id = ?)
			   OR (author_id = ? AND (channel_id, message_id) IN (SELECT channel_id, message_id FROM messages WHERE guild_id = ?))
			   OR (channel_id, message_id) IN (SELECT channel_id, message_id FROM messages WHERE guild_id = ? AND author_id = ?)
			   OR origin_message_id IN (SELECT message_id FROM messages WHERE guild_id = ? AND author_id = ?)
		`).run(guildId, userId, userId, guildId, guildId, userId, guildId, userId);
		this.db.query("DELETE FROM citations WHERE source_guild_id = ? AND source_author_id = ?").run(guildId, userId);
		this.db.query(`
			DELETE FROM inline_quotes
			WHERE (target_guild_id = ? AND target_author_id = ?)
			   OR target_message_id IN (SELECT message_id FROM messages WHERE guild_id = ? AND author_id = ?)
			   OR (channel_id, message_id) IN (SELECT channel_id, message_id FROM messages WHERE guild_id = ? AND author_id = ?)
		`).run(guildId, userId, guildId, userId, guildId, userId);
		this.db.query("DELETE FROM guild_nicks WHERE guild_id = ? AND user_id = ?").run(guildId, userId);
		this.db.query(`
			DELETE FROM mentions WHERE (channel_id, message_id) IN (
				SELECT channel_id, message_id FROM messages WHERE guild_id = ? AND author_id = ?
			)
		`).run(guildId, userId);

		// Redact thread titles authored or started by this user (including out-of-order threads whose starter_author_id was NULL)
		this.db.query(`
			UPDATE channels SET name = '[redacted]'
			WHERE guild_id = ? AND channel_type IN (10,11,12)
			  AND (
				owner_id = ?
				OR starter_author_id = ?
				OR starter_message_id IN (SELECT message_id FROM messages WHERE guild_id = ? AND author_id = ?)
			  )
		`).run(guildId, userId, userId, guildId, userId);
		for (const chId of affectedChannels) {
			this.db.query("DELETE FROM channel_author_stats WHERE channel_id = ? AND author_key = ?").run(chId, userId);
		}

		// Remove user's exact reactions in this guild's channels & refresh messages.reaction_count
		const userReactions = this.db.query<{ channel_id: bigint; message_id: bigint; emoji_key: string; burst: bigint }, [bigint, bigint]>(`
			SELECT ru.channel_id, ru.message_id, ru.emoji_key, ru.burst
			FROM reaction_users ru
			JOIN channels c ON c.channel_id = ru.channel_id
			WHERE c.guild_id = ? AND ru.user_id = ?
		`).all(guildId, userId);
		const touchedReactionMsgs = new Map<string, [bigint, bigint]>();
		for (const r of userReactions) {
			this.db.query("DELETE FROM reaction_users WHERE channel_id = ? AND message_id = ? AND emoji_key = ? AND user_id = ?")
				.run(r.channel_id, r.message_id, r.emoji_key, userId);
			this.db.query("UPDATE reactions_meta SET count = MAX(0, count - 1), burst_count = MAX(0, burst_count - ?) WHERE channel_id = ? AND message_id = ? AND emoji_key = ?")
				.run(r.burst, r.channel_id, r.message_id, r.emoji_key);
			this.db.query("DELETE FROM reactions_meta WHERE channel_id = ? AND message_id = ? AND emoji_key = ? AND count <= 0")
				.run(r.channel_id, r.message_id, r.emoji_key);
			touchedReactionMsgs.set(`${r.channel_id}:${r.message_id}`, [r.channel_id, r.message_id]);
		}
		for (const [chId, msgId] of touchedReactionMsgs.values()) {
			const sum = this.db.query<{ s: bigint }, [bigint, bigint]>(
				"SELECT COALESCE(SUM(count), 0) AS s FROM reactions_meta WHERE channel_id = ? AND message_id = ?",
			).get(chId, msgId)?.s ?? 0n;
			this.db.query("UPDATE messages SET reaction_count = ? WHERE channel_id = ? AND message_id = ?").run(sum, chId, msgId);
		}

		// Mark all messages withdrawn & clear bodies, then refresh affected channel counters
		this.db.query(`
			UPDATE messages SET
				state = ?, pinned = 0, word_count = 0, attachment_count = 0, url_count = 0, reaction_count = 0,
				content_hash = NULL, body_zstd = NULL
			WHERE guild_id = ? AND author_id = ?
		`).run(MessageState.WITHDRAWN, guildId, userId);
		for (const chId of affectedChannels) {
			const stats = this.db.query<{ cnt: bigint; del_cnt: bigint; first_id: bigint | null; last_id: bigint | null }, [bigint]>(`
				SELECT
					SUM(CASE WHEN state IN (0, 1) THEN 1 ELSE 0 END) AS cnt,
					SUM(CASE WHEN state = 1 THEN 1 ELSE 0 END) AS del_cnt,
					MIN(CASE WHEN state = 0 THEN message_id END) AS first_id,
					MAX(CASE WHEN state = 0 THEN message_id END) AS last_id
				FROM messages WHERE channel_id = ?
			`).get(chId);
			this.db.query("UPDATE channels SET msg_count = ?, deleted_count = ?, first_msg_id = ?, last_msg_id = ? WHERE channel_id = ?")
				.run(stats?.cnt ?? 0n, stats?.del_cnt ?? 0n, stats?.first_id ?? null, stats?.last_id ?? null, chId);
		}

		this.stmts.insChange.run(
			BigInt(observedMs),
			"author_withdraw",
			guildId,
			null,
			null,
			userId,
			JSON.stringify({ scrubbed: affectedCount, ...(actorUserId !== null ? { set_by: actorUserId.toString() } : {}) }),
		);
		receipt.withdrawals += affectedCount;
		return affectedCount;
	}

	private withdrawGuildInTx(guildId: bigint, action: "server_paused" | "server_left", observedMs: number, receipt: IngestReceipt): number {
		this.flushPendingAuthorStats();
		this.db.query("UPDATE guilds SET consent_state = ?, updated_at_ms = MAX(updated_at_ms, ?) WHERE guild_id = ?")
			.run(action === "server_left" ? "left" : "paused", BigInt(observedMs), guildId);

		const affectedCount = Number(
			this.db.query<{ n: bigint }, [bigint]>("SELECT COUNT(*) AS n FROM messages WHERE guild_id = ?").get(guildId)?.n ?? 0n,
		);

		this.db.query("DELETE FROM msg_fts WHERE rowid IN (SELECT message_id FROM messages WHERE guild_id = ?)").run(guildId);
		const snaps = this.db.query<{ snap_id: bigint }, [bigint, bigint]>(
			"SELECT snap_id FROM forward_snapshots WHERE origin_guild_id = ? OR channel_id IN (SELECT channel_id FROM channels WHERE guild_id = ?)",
		).all(guildId, guildId);
		for (const s of snaps) this.stmts.delFwdFts.run(s.snap_id);
		this.db.query("UPDATE forward_snapshots SET state = ?, body_zstd = NULL WHERE origin_guild_id = ? OR channel_id IN (SELECT channel_id FROM channels WHERE guild_id = ?)")
			.run(MessageState.WITHDRAWN, guildId, guildId);
		this.db.query("DELETE FROM message_revisions WHERE guild_id = ?").run(guildId);
		this.queueMediaPurgeRows(this.db.query<{ channel_id: bigint; message_id: bigint; attachment_id: bigint }, [bigint]>(
			"SELECT channel_id, message_id, attachment_id FROM attachments WHERE guild_id = ?",
		).all(guildId));
		this.db.query("DELETE FROM attachments WHERE guild_id = ?").run(guildId);
		this.db.query(`
			DELETE FROM urls
			WHERE guild_id = ?
			   OR channel_id IN (SELECT channel_id FROM channels WHERE guild_id = ?)
			   OR origin_message_id IN (SELECT message_id FROM messages WHERE guild_id = ?)
		`).run(guildId, guildId, guildId);
		this.db.query("DELETE FROM citations WHERE source_guild_id = ?").run(guildId);
		this.db.query("DELETE FROM inline_quotes WHERE target_guild_id = ? OR channel_id IN (SELECT channel_id FROM channels WHERE guild_id = ?)").run(guildId, guildId);
		this.db.query("DELETE FROM mentions WHERE channel_id IN (SELECT channel_id FROM channels WHERE guild_id = ?)").run(guildId);
		this.db.query("DELETE FROM reaction_users WHERE channel_id IN (SELECT channel_id FROM channels WHERE guild_id = ?)").run(guildId);
		this.db.query("DELETE FROM reactions_meta WHERE channel_id IN (SELECT channel_id FROM channels WHERE guild_id = ?)").run(guildId);
		this.db.query("DELETE FROM guild_nicks WHERE guild_id = ?").run(guildId);
		this.db.query("DELETE FROM channel_author_stats WHERE channel_id IN (SELECT channel_id FROM channels WHERE guild_id = ?)").run(guildId);
		this.stmts.purgeLegacyDeletions?.run(guildId, guildId);
		this.stmts.purgeDeletions.run(guildId, guildId);
		this.db.query("UPDATE channels SET name = CASE WHEN channel_type IN (10,11,12) THEN '[redacted]' ELSE name END, topic = NULL, msg_count = 0, deleted_count = 0, first_msg_id = NULL, last_msg_id = NULL WHERE guild_id = ?").run(guildId);
		this.db.query("UPDATE messages SET state = ?, pinned = 0, word_count = 0, attachment_count = 0, url_count = 0, reaction_count = 0, content_hash = NULL, body_zstd = NULL WHERE guild_id = ?")
			.run(MessageState.WITHDRAWN, guildId);

		this.stmts.insChange.run(BigInt(observedMs), action, guildId, null, null, null, JSON.stringify({ scrubbed: affectedCount }));
		receipt.withdrawals += affectedCount;
		return affectedCount;
	}

	private applyConsentChange(ev: ConsentChangeEvent, receipt: IngestReceipt): boolean {
		const guildId = parseSnowflake(ev.guild_id);
		const userId = parseOptionalSnowflake(ev.user_id);
		const actorUserId = parseOptionalSnowflake(ev.actor_user_id);
		switch (ev.action) {
			case "member_shared": {
				if (userId !== null) {
					this.db.query("DELETE FROM consent_withheld WHERE guild_id = ? AND user_id = ?").run(guildId, userId);
					// Clear prior empty WITHDRAWN tombstones so re-sharing members can be cleanly backfilled
					this.db.query("DELETE FROM messages WHERE guild_id = ? AND author_id = ? AND state = ?").run(guildId, userId, MessageState.WITHDRAWN);
					for (const rawCh of ev.confirmed_channel_ids ?? []) {
						this.db.query("INSERT OR REPLACE INTO consent_grants (guild_id, user_id, channel_id, granted_at_ms) VALUES (?, ?, ?, ?)")
							.run(guildId, userId, parseSnowflake(rawCh), BigInt(ev.observed_at_ms));
					}
					this.stmts.insChange.run(
						BigInt(ev.observed_at_ms),
						"member_shared",
						guildId,
						null,
						null,
						userId,
						actorUserId !== null ? JSON.stringify({ set_by: actorUserId.toString() }) : null,
					);
				}
				return false;
			}
			case "member_withheld": {
				if (userId !== null) this.withdrawAuthorInTx(guildId, userId, ev.observed_at_ms, receipt, actorUserId);
				return true;
			}
			case "server_activated": {
				const state = ev.reason === "personal_manifest" ? "inherent" : "active";
				this.db.query("INSERT OR IGNORE INTO guilds (guild_id, name, consent_state, updated_at_ms) VALUES (?, '', ?, ?)")
					.run(guildId, state, BigInt(ev.observed_at_ms));
				this.db.query("UPDATE guilds SET consent_state = ?, updated_at_ms = MAX(updated_at_ms, ?) WHERE guild_id = ?")
					.run(state, BigInt(ev.observed_at_ms), guildId);
				// Clear prior guild-pause WITHDRAWN tombstones for non-withheld authors so unpause/reactivation can refill messages and thread titles cleanly
				this.db.query(`
					DELETE FROM message_witnesses
					WHERE (channel_id, message_id) IN (
						SELECT channel_id, message_id FROM messages
						WHERE guild_id = ? AND state = ?
							AND (author_id IS NULL OR author_id NOT IN (SELECT user_id FROM consent_withheld WHERE guild_id = ?))
					)
				`).run(guildId, MessageState.WITHDRAWN, guildId);
				this.db.query(`
					DELETE FROM messages
					WHERE guild_id = ? AND state = ?
						AND (author_id IS NULL OR author_id NOT IN (SELECT user_id FROM consent_withheld WHERE guild_id = ?))
				`).run(guildId, MessageState.WITHDRAWN, guildId);
				if (ev.confirmed_channel_ids) {
					this.db.query("DELETE FROM guild_confirmed_channels WHERE guild_id = ?").run(guildId);
					for (const rawCh of ev.confirmed_channel_ids) {
						this.db.query("INSERT OR IGNORE INTO guild_confirmed_channels (guild_id, channel_id) VALUES (?, ?)")
							.run(guildId, parseSnowflake(rawCh));
					}
				}
				this.stmts.insChange.run(BigInt(ev.observed_at_ms), "server_activated", guildId, null, null, null, ev.reason ? JSON.stringify({ reason: ev.reason }) : null);
				return false;
			}
			case "server_paused":
			case "server_left": {
				this.withdrawGuildInTx(guildId, ev.action, ev.observed_at_ms, receipt);
				return true;
			}
			case "server_settings": {
				let erasedRetainedDeletes = false;
				if (ev.settings) {
					this.db.query("INSERT OR IGNORE INTO guilds (guild_id, name, consent_state, updated_at_ms) VALUES (?, '', 'pending', ?)")
						.run(guildId, BigInt(ev.observed_at_ms));
					const curRow = this.db.query<{ settings_json: string | null }, [bigint]>("SELECT settings_json FROM guilds WHERE guild_id = ?").get(guildId);
					let merged: Record<string, unknown> = {};
					if (curRow?.settings_json) {
						try { merged = JSON.parse(curRow.settings_json) as Record<string, unknown>; } catch {}
					}
					merged = { ...merged, ...ev.settings };
					delete merged.forwards;
					this.db.query("UPDATE guilds SET settings_json = ?, updated_at_ms = MAX(updated_at_ms, ?) WHERE guild_id = ?")
						.run(JSON.stringify(merged), BigInt(ev.observed_at_ms), guildId);
					// Switching a server to physical_erase retroactively scrubs any previously retained deleted message bodies/revisions/attachments
					if (ev.settings.deleted_messages === "physical_erase") {
						const retainedDeleted = this.db.query<{ channel_id: bigint; message_id: bigint }, [bigint]>(
							"SELECT channel_id, message_id FROM messages WHERE guild_id = ? AND state = 1 AND body_zstd IS NOT NULL",
						).all(guildId);
						for (const row of retainedDeleted) {
							this.scrubSingleMessageInTx(row.channel_id, row.message_id, MessageState.DELETED, ev.observed_at_ms, null, false);
							erasedRetainedDeletes = true;
						}
					}
				}
				this.stmts.insChange.run(BigInt(ev.observed_at_ms), "server_settings", guildId, null, null, null, ev.settings ? JSON.stringify(ev.settings) : null);
				return erasedRetainedDeletes;
			}
		}
	}

	private applyPermissionEpoch(ev: PermissionEpochEvent): void {
		const guildId = parseSnowflake(ev.guild_id);
		this.db.query("INSERT INTO permission_epochs (guild_id, effective_at_ms, complete, observed_ms) VALUES (?, ?, ?, ?)")
			.run(guildId, BigInt(ev.effective_at_ms), ev.complete ? 1 : 0, BigInt(ev.observed_at_ms));
		const epochId = this.db.query<{ id: bigint }, []>("SELECT last_insert_rowid() AS id").get()!.id;

		for (const r of ev.roles ?? []) {
			this.db.query("INSERT OR REPLACE INTO epoch_roles (epoch_id, role_id, name, permissions, position, managed, deleted) VALUES (?, ?, ?, ?, ?, ?, ?)")
				.run(epochId, parseSnowflake(r.id), r.name, BigInt(r.permissions), BigInt(r.position), r.managed ? 1 : 0, r.deleted ? 1 : 0);
		}
		for (const m of ev.member_roles ?? []) {
			this.db.query("INSERT OR REPLACE INTO epoch_member_roles (epoch_id, user_id, present, role_ids_json) VALUES (?, ?, ?, ?)")
				.run(epochId, parseSnowflake(m.user_id), m.present ? 1 : 0, JSON.stringify(m.role_ids));
		}
		for (const co of ev.channel_overwrites ?? []) {
			const chId = parseSnowflake(co.channel_id);
			// Record sentinel row if overwrites were explicitly cleared to empty array
			if (co.overwrites.length === 0) {
				this.db.query("INSERT OR REPLACE INTO epoch_overwrites (epoch_id, channel_id, target_id, target_type, allow, deny) VALUES (?, ?, 0, -1, 0, 0)")
					.run(epochId, chId);
			}
			for (const ov of co.overwrites) {
				this.db.query("INSERT OR REPLACE INTO epoch_overwrites (epoch_id, channel_id, target_id, target_type, allow, deny) VALUES (?, ?, ?, ?, ?, ?)")
					.run(epochId, chId, parseSnowflake(ov.target_id), ov.target_type === "member" ? 1 : 0, BigInt(ov.allow), BigInt(ov.deny));
			}
		}
		for (const tm of ev.thread_members ?? []) {
			this.db.query("INSERT OR REPLACE INTO epoch_thread_members (epoch_id, thread_id, user_id, present) VALUES (?, ?, ?, ?)")
				.run(epochId, parseSnowflake(tm.thread_id), parseSnowflake(tm.user_id), tm.present ? 1 : 0);
		}
		this.stmts.insChange.run(BigInt(ev.observed_at_ms), "permission_epoch", guildId, null, null, null, JSON.stringify({ epochId: epochId.toString(), complete: ev.complete }));
	}

	withdrawAuthor(guildId: bigint, userId: bigint, observedMs = Date.now()): number {
		if (this.readonly) throw new Error("Cannot withdraw on read-only DiscordStore");
		const receipt: IngestReceipt = { events: 0, messagesInserted: 0, messagesEdited: 0, messagesDeduplicated: 0, messagesDeleted: 0, withdrawals: 0 };
		const { count, pendingToken } = this.db.transaction(() => {
			this.stmts.setMeta.run("store_revision", crypto.randomUUID());
			const c = this.withdrawAuthorInTx(guildId, userId, observedMs, receipt);
			const token = this.markErasurePendingInTx("full");
			return { count: c, pendingToken: token };
		})();
		if (!this.db.inTransaction) this.finalizePhysicalErasure({ optimizeFts: true, expectedPendingToken: pendingToken });
		return count;
	}

	withdrawGuild(guildId: bigint, action: "server_paused" | "server_left" = "server_paused", observedMs = Date.now()): number {
		if (this.readonly) throw new Error("Cannot withdraw on read-only DiscordStore");
		const receipt: IngestReceipt = { events: 0, messagesInserted: 0, messagesEdited: 0, messagesDeduplicated: 0, messagesDeleted: 0, withdrawals: 0 };
		const { count, pendingToken } = this.db.transaction(() => {
			this.stmts.setMeta.run("store_revision", crypto.randomUUID());
			const c = this.withdrawGuildInTx(guildId, action, observedMs, receipt);
			const token = this.markErasurePendingInTx("full");
			return { count: c, pendingToken: token };
		})();
		if (!this.db.inTransaction) this.finalizePhysicalErasure({ optimizeFts: true, expectedPendingToken: pendingToken });
		return count;
	}

	/** Bounded incremental FTS5 merge for ordinary live deletes so single deletes stay O(1) without stalling the event loop. */
	private compactIncrementalFts(pages = 8): void {
		if (this.readonly) return;
		this.db.query("INSERT INTO msg_fts(msg_fts, rank) VALUES('merge', ?)").run(pages);
		this.db.query("INSERT INTO fwd_fts(fwd_fts, rank) VALUES('merge', ?)").run(pages);
	}

	/** Returns true when a prior physical erasure WAL checkpoint was blocked by concurrent readers and awaits recovery. */
	hasPendingErasureCheckpoint(): boolean {
		const row = this.db.query<{ value: string }, [string]>("SELECT value FROM meta WHERE key = ?").get(ERASURE_CHECKPOINT_PENDING_KEY);
		return row !== null && row !== undefined;
	}

	/** Retries any pending 2-level physical erasure recorded when a crash or concurrent reader interrupted finalization. */
	recoverPendingErasure(): PhysicalErasureReceipt | null {
		if (this.readonly || !this.hasPendingErasureCheckpoint()) return null;
		const curToken = this.db.query<{ value: string }, [string]>("SELECT value FROM meta WHERE key = ?").get(ERASURE_CHECKPOINT_PENDING_KEY)?.value ?? null;
		const needsFull = curToken?.startsWith("full:") ?? false;
		if (!needsFull) this.compactIncrementalFts(16);
		return this.finalizePhysicalErasure({ optimizeFts: needsFull, expectedPendingToken: curToken });
	}

	/** Flushes FTS5 tombstoned segments and truncates WAL, inspecting SQLite's checkpoint row and persisting pending recovery if busy. */
	finalizePhysicalErasure(options: { optimizeFts?: boolean; expectedPendingToken?: string | null } = {}): PhysicalErasureReceipt {
		const optimizeFts = options.optimizeFts !== false;
		if (this.readonly) {
			return { ok: false, busy: false, logFrames: 0, checkpointedFrames: 0, ftsOptimized: false, pendingRecovery: this.hasPendingErasureCheckpoint() };
		}
		const mediaFlushed = this.flushPendingMediaPurges();
		if (optimizeFts) {
			this.db.exec("INSERT INTO msg_fts(msg_fts) VALUES('optimize')");
			this.db.exec("INSERT INTO fwd_fts(fwd_fts) VALUES('optimize')");
		}
		if (this.dbPath === ":memory:") {
			if (mediaFlushed) {
				if (options.expectedPendingToken) {
					this.db.query("DELETE FROM meta WHERE key = ? AND value = ?").run(ERASURE_CHECKPOINT_PENDING_KEY, options.expectedPendingToken);
				} else {
					this.db.query("DELETE FROM meta WHERE key = ?").run(ERASURE_CHECKPOINT_PENDING_KEY);
				}
			}
			const r: PhysicalErasureReceipt = { ok: mediaFlushed, busy: false, logFrames: 0, checkpointedFrames: 0, ftsOptimized: optimizeFts, pendingRecovery: !mediaFlushed };
			this.lastErasureReceipt = r;
			return r;
		}
		const chk = this.db.query<{ busy: bigint; log: bigint; checkpointed: bigint }, []>("PRAGMA wal_checkpoint(TRUNCATE)").get();
		const busy = Number(chk?.busy ?? 1n) !== 0;
		const logFrames = Number(chk?.log ?? 0n);
		const checkpointedFrames = Number(chk?.checkpointed ?? 0n);
		const ok = mediaFlushed && !busy && logFrames === 0;
		if (!ok) {
			if (!this.hasPendingErasureCheckpoint()) this.markErasurePendingInTx(optimizeFts ? "full" : "checkpoint");
			const r: PhysicalErasureReceipt = { ok: false, busy, logFrames, checkpointedFrames, ftsOptimized: optimizeFts, pendingRecovery: true };
			this.lastErasureReceipt = r;
			return r;
		}
		const curToken = this.db.query<{ value: string }, [string]>("SELECT value FROM meta WHERE key = ?").get(ERASURE_CHECKPOINT_PENDING_KEY)?.value ?? null;
		if (curToken !== null) {
			if (options.expectedPendingToken && curToken !== options.expectedPendingToken) {
				const r: PhysicalErasureReceipt = { ok: false, busy: false, logFrames: 0, checkpointedFrames, ftsOptimized: optimizeFts, pendingRecovery: true };
				this.lastErasureReceipt = r;
				return r;
			}
			this.db.query("DELETE FROM meta WHERE key = ? AND value = ?").run(ERASURE_CHECKPOINT_PENDING_KEY, curToken);
			// Ensure the meta deletion itself is also truncated out of WAL
			const post = this.db.query<{ busy: bigint; log: bigint; checkpointed: bigint }, []>("PRAGMA wal_checkpoint(TRUNCATE)").get();
			const postBusy = Number(post?.busy ?? 1n) !== 0;
			const postLog = Number(post?.log ?? 0n);
			if (postBusy || postLog !== 0) {
				this.markErasurePendingInTx(optimizeFts ? "full" : "checkpoint");
				const r: PhysicalErasureReceipt = { ok: false, busy: postBusy, logFrames: postLog, checkpointedFrames: Number(post?.checkpointed ?? 0n), ftsOptimized: optimizeFts, pendingRecovery: true };
				this.lastErasureReceipt = r;
				return r;
			}
		}
		const r: PhysicalErasureReceipt = { ok: true, busy: false, logFrames: 0, checkpointedFrames, ftsOptimized: optimizeFts, pendingRecovery: false };
		this.lastErasureReceipt = r;
		return r;
	}

	checkpoint(): PhysicalErasureReceipt {
		if (this.readonly || this.dbPath === ":memory:") {
			return { ok: !this.readonly, busy: false, logFrames: 0, checkpointedFrames: 0, ftsOptimized: false, pendingRecovery: false };
		}
		return this.finalizePhysicalErasure({ optimizeFts: false });
	}

	diskFootprintBytes(): { db: number; wal: number; shm: number; total: number } {
		const sizeOf = (p: string) => (existsSync(p) ? statSync(p).size : 0);
		const db = this.dbPath === ":memory:" ? 0 : sizeOf(this.dbPath);
		const wal = this.dbPath === ":memory:" ? 0 : sizeOf(`${this.dbPath}-wal`);
		const shm = this.dbPath === ":memory:" ? 0 : sizeOf(`${this.dbPath}-shm`);
		return { db, wal, shm, total: db + wal + shm };
	}

	close(): void {
		this.db.close();
	}
}
