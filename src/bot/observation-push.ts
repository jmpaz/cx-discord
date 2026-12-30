import { isThreadType, parseSnowflake, snowflakeToIso, type Snowflake } from "../snowflake.ts";
import { decompressBody, MentionKind, MessageState, type StoredForwardBody, type StoredMessageBody } from "../store.ts";
import { stripDiscordCdnQuery } from "../url.ts";
import { DiscordMediaResolver, isDiscordCdnUrl } from "../api/media.ts";
import { ControlStore, isGuildActive, type GuildControl } from "./control-store.ts";
import type { DiscordRestClient } from "./discord-rest.ts";
import type { ObservationPushConfig } from "./manifest.ts";

export interface PushedObservation {
	provider: "discord";
	nativeId: string;
	nativeKind: "channel" | "thread" | "message" | "reaction" | "pin-state";
	action: string;
	occurredAt: string;
	observedAt: string;
	object: string;
	container: string;
	target?: string;
	parent?: string;
	revision?: string;
	tombstone?: boolean;
	payload: Record<string, unknown>;
	provenance: Record<string, unknown>;
}

interface PendingEntry {
	guildId: Snowflake;
	channelId: Snowflake;
	messageId?: Snowflake;
	authorId?: Snowflake | null;
	observation: PushedObservation;
	markContainer?: Snowflake;
	markSent?: { guildId: Snowflake; authorId: Snowflake; channelId: Snowflake; messageId: Snowflake };
	clearSent?: { channelId: Snowflake; messageId: Snowflake };
}

export interface ObservationPushResult {
	pushed: number;
	refused: number;
	lastSeq: number;
	retryableError?: string;
}

const PUSH_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS bot_observation_push_state (
	endpoint TEXT PRIMARY KEY,
	last_seq INTEGER NOT NULL DEFAULT 0,
	updated_at_ms INTEGER NOT NULL
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS bot_observation_push_containers (
	endpoint TEXT NOT NULL,
	channel_id INTEGER NOT NULL,
	PRIMARY KEY (endpoint, channel_id)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS bot_observation_push_sent (
	endpoint TEXT NOT NULL,
	guild_id INTEGER NOT NULL,
	author_id INTEGER NOT NULL,
	channel_id INTEGER NOT NULL,
	message_id INTEGER NOT NULL,
	PRIMARY KEY (endpoint, channel_id, message_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_obs_push_sent_author ON bot_observation_push_sent(endpoint, guild_id, author_id);
`;

const CHANNEL_TYPE_NAMES: Record<number, string> = {
	0: "text",
	2: "voice",
	4: "category",
	5: "announcement",
	10: "announcement_thread",
	11: "public_thread",
	12: "private_thread",
	13: "stage",
	15: "forum",
	16: "media",
};

interface ChannelRow {
	channel_id: bigint;
	guild_id: bigint | null;
	channel_type: bigint;
	parent_id: bigint | null;
	name: string | null;
	topic: string | null;
	position: bigint | null;
	nsfw: bigint;
	owner_id: bigint | null;
	starter_author_id: bigint | null;
	archived: bigint | null;
	locked: bigint | null;
	create_ms: bigint | null;
	last_msg_id: bigint | null;
}

export class ObservationPusher {
	private readonly fetchImpl: typeof fetch;
	private readonly media: DiscordMediaResolver | null;
	private timer: ReturnType<typeof setInterval> | null = null;
	private inflight: Promise<ObservationPushResult> | null = null;

	constructor(
		readonly control: ControlStore,
		readonly config: ObservationPushConfig,
		opts: { fetchImpl?: typeof fetch; rest?: DiscordRestClient; onError?: (err: unknown, context: string) => void } = {},
	) {
		this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
		this.media = opts.rest ? new DiscordMediaResolver({ rest: opts.rest, readonly: true }) : null;
		this.onError = opts.onError ?? ((err, ctx) => console.error(`[${ctx}]`, err));
		this.control.core.db.exec(PUSH_SCHEMA_SQL);
	}

	private readonly onError: (err: unknown, context: string) => void;
	private get db() { return this.control.core.db; }

	lastSeq(): number {
		const row = this.db.query<{ last_seq: bigint }, [string]>(
			"SELECT last_seq FROM bot_observation_push_state WHERE endpoint = ?",
		).get(this.config.endpoint);
		return row ? Number(row.last_seq) : 0;
	}

	start(): void {
		if (this.timer) return;
		const tick = () => {
			void this.flushAll().catch((err) => this.onError(err, "observation-push"));
		};
		tick();
		this.timer = setInterval(tick, this.config.pollIntervalMs);
	}

	stop(): void {
		if (this.timer) {
			clearInterval(this.timer);
			this.timer = null;
		}
	}

	async flushAll(): Promise<ObservationPushResult> {
		let totalPushed = 0;
		let totalRefused = 0;
		let seq = this.lastSeq();
		for (let round = 0; round < 50; round++) {
			const prev = seq;
			const res = await this.flushOnce();
			totalPushed += res.pushed;
			totalRefused += res.refused;
			seq = res.lastSeq;
			if (res.retryableError) return { pushed: totalPushed, refused: totalRefused, lastSeq: seq, retryableError: res.retryableError };
			if (seq === prev) break;
		}
		return { pushed: totalPushed, refused: totalRefused, lastSeq: seq };
	}

	async flushOnce(): Promise<ObservationPushResult> {
		if (this.inflight) return this.inflight;
		this.inflight = this.doFlushOnce().finally(() => { this.inflight = null; });
		return this.inflight;
	}

	private isBotAuthor(authorId: Snowflake | null): boolean {
		if (!authorId) return false;
		const row = this.db.query<{ bot: bigint }, [bigint]>("SELECT bot FROM users WHERE user_id = ?").get(parseSnowflake(authorId));
		return row ? Number(row.bot) === 1 : false;
	}

	private authorAllowed(ctrl: GuildControl, confirmedChannelId: Snowflake, authorId: Snowflake | null, webhookId: bigint | null): boolean {
		if (!ctrl.policy.includeBotMessages && (webhookId !== null || this.isBotAuthor(authorId))) return false;
		return this.control.hasAuthorConsent(ctrl, confirmedChannelId, authorId);
	}

	private loadChannel(channelId: bigint): ChannelRow | null {
		return this.db.query<ChannelRow, [bigint]>(
			"SELECT channel_id, guild_id, channel_type, parent_id, name, topic, position, nsfw, owner_id, starter_author_id, archived, locked, create_ms, last_msg_id FROM channels WHERE channel_id = ?",
		).get(channelId) ?? null;
	}

	private containerAncestry(ch: ChannelRow): { kind: "channel" | "thread"; confirmedParentId: Snowflake; parentId: Snowflake | null; categoryId: Snowflake | null } {
		const cid = ch.channel_id.toString();
		if (isThreadType(Number(ch.channel_type))) {
			const parentId = ch.parent_id ? ch.parent_id.toString() : null;
			const parentCh = ch.parent_id ? this.loadChannel(ch.parent_id) : null;
			const categoryId = parentCh?.parent_id ? parentCh.parent_id.toString() : null;
			return { kind: "thread", confirmedParentId: parentId ?? cid, parentId, categoryId };
		}
		const categoryId = ch.parent_id ? ch.parent_id.toString() : null;
		return { kind: "channel", confirmedParentId: cid, parentId: null, categoryId };
	}

	private containerEmitted(channelId: bigint): boolean {
		return Boolean(this.db.query("SELECT 1 FROM bot_observation_push_containers WHERE endpoint = ? AND channel_id = ?").get(this.config.endpoint, channelId));
	}

	private buildContainerObservation(ctrl: GuildControl, ch: ChannelRow, observedAt: string): PushedObservation {
		const cid = ch.channel_id.toString();
		const anc = this.containerAncestry(ch);
		const chType = Number(ch.channel_type);
		const occurredAt = ch.create_ms ? new Date(Number(ch.create_ms)).toISOString() : snowflakeToIso(ch.channel_id);
		if (anc.kind === "thread") {
			const showTitle = ctrl.policy.memberMode === "all"
				|| (ch.owner_id !== null
					&& this.authorAllowed(ctrl, anc.confirmedParentId, ch.owner_id.toString(), null)
					&& (ch.starter_author_id === null || this.authorAllowed(ctrl, anc.confirmedParentId, ch.starter_author_id.toString(), null)));
			return {
				provider: "discord",
				nativeId: `discord:topology:${cid}`,
				nativeKind: "thread",
				action: "reconciled",
				occurredAt,
				observedAt,
				object: `discord:thread:${cid}`,
				container: `discord:thread:${cid}`,
				...(anc.parentId ? { parent: `discord:channel:${anc.parentId}` } : {}),
				revision: `discord:thread:${cid}:${observedAt}`,
				payload: {
					id: cid,
					name: showTitle ? (ch.name ?? cid) : "[redacted]",
					parent_id: anc.parentId,
					category_id: anc.categoryId,
					type: CHANNEL_TYPE_NAMES[chType] ?? String(chType),
					archived: Boolean(ch.archived),
					locked: Boolean(ch.locked),
					owner_id: showTitle && ch.owner_id ? ch.owner_id.toString() : null,
					created_at: occurredAt,
				},
				provenance: { transport: "gateway", guildId: ctrl.guildId },
			};
		}
		return {
			provider: "discord",
			nativeId: `discord:topology:${cid}`,
			nativeKind: "channel",
			action: "reconciled",
			occurredAt,
			observedAt,
			object: `discord:channel:${cid}`,
			container: `discord:channel:${cid}`,
			...(anc.categoryId ? { parent: `discord:category:${anc.categoryId}` } : { parent: `discord:guild:${ctrl.guildId}` }),
			revision: `discord:channel:${cid}:${observedAt}`,
			payload: {
				id: cid,
				name: ch.name ?? cid,
				category_id: anc.categoryId,
				topic: ch.topic ?? null,
				nsfw: Number(ch.nsfw) === 1,
				position: ch.position !== null ? Number(ch.position) : 0,
				type: chType,
				last_message_id: ch.last_msg_id ? ch.last_msg_id.toString() : null,
			},
			provenance: { transport: "gateway", guildId: ctrl.guildId },
		};
	}

	private buildMessageObservation(
		ctrl: GuildControl,
		ch: ChannelRow,
		channelId: bigint,
		messageId: bigint,
		isEdit: boolean,
		observedAt: string,
	): PendingEntry | null {
		const anc = this.containerAncestry(ch);
		if (!ctrl.channels.has(anc.confirmedParentId)) return null;
		const row = this.db.query<{
			author_id: bigint | null; webhook_id: bigint | null; message_type: bigint; flags: bigint;
			sent_ms: bigint; edited_ms: bigint | null; state: bigint; pinned: bigint; mention_everyone: bigint;
			reply_to_channel: bigint | null; reply_to_msg: bigint | null;
			forward_origin_guild: bigint | null; forward_origin_channel: bigint | null; forward_origin_msg: bigint | null;
			body_zstd: Uint8Array | null;
		}, [bigint, bigint]>(
			`SELECT author_id, webhook_id, message_type, flags, sent_ms, edited_ms, state, pinned, mention_everyone,
			        reply_to_channel, reply_to_msg, forward_origin_guild, forward_origin_channel, forward_origin_msg, body_zstd
			 FROM messages WHERE channel_id = ? AND message_id = ?`,
		).get(channelId, messageId);
		if (!row || Number(row.state) !== MessageState.LIVE) return null;

		const authorId = row.author_id ? row.author_id.toString() : null;
		if (!this.authorAllowed(ctrl, anc.confirmedParentId, authorId, row.webhook_id)) return null;

		const body = decompressBody<StoredMessageBody>(row.body_zstd);
		const cid = channelId.toString();
		const mid = messageId.toString();
		const createdAt = new Date(Number(row.sent_ms)).toISOString();
		const editedAt = row.edited_ms !== null ? new Date(Number(row.edited_ms)).toISOString() : null;
		const occurredAt = isEdit && editedAt ? editedAt : createdAt;

		const userRow = row.author_id
			? this.db.query<{ username: string | null; global_name: string | null; bot: bigint }, [bigint]>(
				"SELECT username, global_name, bot FROM users WHERE user_id = ?",
			).get(row.author_id)
			: null;
		const nickRow = row.author_id
			? this.db.query<{ nick: string | null }, [bigint, bigint]>(
				"SELECT nick FROM guild_nicks WHERE guild_id = ? AND user_id = ?",
			).get(parseSnowflake(ctrl.guildId), row.author_id)
			: null;
		const displayName = nickRow?.nick ?? userRow?.global_name ?? userRow?.username ?? authorId ?? "unknown";

		const attachments = this.db.query<{
			attachment_id: bigint; filename: string; content_type: string | null; size: bigint | null;
			width: bigint | null; height: bigint | null; description: string | null;
			url_clean: string | null; proxy_url_clean: string | null; duration_secs: number | null; waveform: string | null;
		}, [bigint, bigint]>(
			`SELECT attachment_id, filename, content_type, size, width, height, description, url_clean, proxy_url_clean, duration_secs, waveform
			 FROM attachments WHERE channel_id = ? AND message_id = ? ORDER BY attachment_id ASC`,
		).all(channelId, messageId).map((a) => ({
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
		}));

		const mentionRows = this.db.query<{ target_kind: bigint; target_id: bigint }, [bigint, bigint]>(
			"SELECT target_kind, target_id FROM mentions WHERE channel_id = ? AND message_id = ?",
		).all(channelId, messageId);
		const mentions: Array<Record<string, unknown>> = [];
		const mentionRoles: string[] = [];
		for (const mr of mentionRows) {
			const kind = Number(mr.target_kind);
			const tid = mr.target_id.toString();
			if (kind === MentionKind.USER) {
				if (this.authorAllowed(ctrl, anc.confirmedParentId, tid, null)) {
					const mu = this.db.query<{ username: string | null; global_name: string | null }, [bigint]>(
						"SELECT username, global_name FROM users WHERE user_id = ?",
					).get(mr.target_id);
					mentions.push({ id: tid, ...(mu?.username ? { username: mu.username } : {}), ...(mu?.global_name ? { global_name: mu.global_name } : {}) });
				}
			} else if (kind === MentionKind.ROLE) {
				mentionRoles.push(tid);
			}
		}

		const forwardRows = this.db.query<{
			snap_idx: bigint; origin_guild_id: bigint | null; origin_channel_id: bigint | null;
			origin_message_id: bigint | null; origin_author_id: bigint | null; state: bigint; body_zstd: Uint8Array | null;
		}, [bigint, bigint]>(
			"SELECT snap_idx, origin_guild_id, origin_channel_id, origin_message_id, origin_author_id, state, body_zstd FROM forward_snapshots WHERE channel_id = ? AND message_id = ? ORDER BY snap_idx ASC",
		).all(channelId, messageId);
		const snapshots: Array<Record<string, unknown>> = [];
		for (const f of forwardRows) {
			if (Number(f.state) !== 0) continue;
			const oAuthor = f.origin_author_id ? f.origin_author_id.toString() : null;
			const oCh = f.origin_channel_id ? this.loadChannel(f.origin_channel_id) : null;
			const oScope = oCh ? this.containerAncestry(oCh).confirmedParentId : anc.confirmedParentId;
			if (oAuthor && !this.authorAllowed(ctrl, oScope, oAuthor, null)) continue;
			const fb = decompressBody<StoredForwardBody>(f.body_zstd);
			if (!fb) continue;
			snapshots.push({
				message: {
					...(f.origin_message_id ? { id: f.origin_message_id.toString() } : {}),
					...(f.origin_channel_id ? { channel_id: f.origin_channel_id.toString() } : {}),
					content: fb.content ?? "",
					attachments: fb.attachments ?? [],
					embeds: fb.embeds ?? [],
					flags: fb.flags ?? 0,
					timestamp: fb.sent_at_ms ? new Date(fb.sent_at_ms).toISOString() : createdAt,
					edited_timestamp: fb.edited_at_ms ? new Date(fb.edited_at_ms).toISOString() : null,
				},
			});
		}

		const reactionMeta = this.db.query<{ emoji_key: string; mode: bigint; count: bigint }, [bigint, bigint]>(
			"SELECT emoji_key, mode, count FROM reactions_meta WHERE channel_id = ? AND message_id = ?",
		).all(channelId, messageId);
		const reactions: Array<Record<string, unknown>> = [];
		for (const rx of reactionMeta) {
			if (Number(rx.mode) === 0) {
				if (ctrl.policy.memberMode === "all") reactions.push({ emoji: { name: rx.emoji_key }, count: Number(rx.count) });
			} else {
				const users = this.db.query<{ user_id: bigint }, [bigint, bigint, string]>(
					"SELECT user_id FROM reaction_users WHERE channel_id = ? AND message_id = ? AND emoji_key = ?",
				).all(channelId, messageId, rx.emoji_key).filter((u) => this.authorAllowed(ctrl, anc.confirmedParentId, u.user_id.toString(), null));
				if (users.length) reactions.push({ emoji: { name: rx.emoji_key }, count: users.length });
			}
		}

		const messageReference = row.reply_to_msg && row.reply_to_channel
			? { type: 0, guild_id: ctrl.guildId, channel_id: row.reply_to_channel.toString(), message_id: row.reply_to_msg.toString() }
			: row.forward_origin_msg && row.forward_origin_channel
				? { type: 1, guild_id: row.forward_origin_guild?.toString() ?? ctrl.guildId, channel_id: row.forward_origin_channel.toString(), message_id: row.forward_origin_msg.toString() }
				: null;

		const container = `discord:${anc.kind}:${cid}`;
		const object = `discord:message:${cid}:${mid}`;
		const obs: PushedObservation = {
			provider: "discord",
			nativeId: object,
			nativeKind: "message",
			action: isEdit ? "updated" : "created",
			occurredAt,
			observedAt,
			object,
			container,
			revision: occurredAt,
			payload: {
				id: mid,
				channel_id: cid,
				content: body?.content ?? "",
				created_at: createdAt,
				edited_at: editedAt,
				author: authorId ? {
					id: authorId,
					username: userRow?.username ?? displayName,
					name: userRow?.username ?? displayName,
					global_name: userRow?.global_name ?? displayName,
					display_name: displayName,
					bot: Number(userRow?.bot ?? 0) === 1,
				} : null,
				attachments,
				embeds: body?.embeds ?? [],
				message_snapshots: snapshots,
				type: Number(row.message_type),
				flags: Number(row.flags),
				mentions,
				mention_roles: mentionRoles,
				mention_everyone: Number(row.mention_everyone) === 1,
				reactions,
				pinned: Number(row.pinned) === 1,
				message_reference: messageReference,
			},
			provenance: {
				transport: "gateway",
				guildId: ctrl.guildId,
				representation: { completeness: "rich" },
			},
		};
		return {
			guildId: ctrl.guildId,
			channelId: cid,
			messageId: mid,
			authorId,
			observation: obs,
			...(authorId ? { markSent: { guildId: ctrl.guildId, authorId, channelId: cid, messageId: mid } } : {}),
		};
	}

	private buildDeleteEntry(guildId: Snowflake, ch: ChannelRow | null, channelId: bigint, messageId: bigint, observedAt: string): PendingEntry {
		const cid = channelId.toString();
		const mid = messageId.toString();
		const anc = ch ? this.containerAncestry(ch) : { kind: "channel" as const, confirmedParentId: cid, parentId: null, categoryId: null };
		const object = `discord:message:${cid}:${mid}`;
		const container = `discord:${anc.kind}:${cid}`;
		return {
			guildId,
			channelId: cid,
			messageId: mid,
			clearSent: { channelId: cid, messageId: mid },
			observation: {
				provider: "discord",
				nativeId: object,
				nativeKind: "message",
				action: "deleted",
				occurredAt: observedAt,
				observedAt,
				object,
				container,
				tombstone: true,
				payload: {
					...(anc.categoryId ? { category_id: anc.categoryId } : {}),
					...(anc.parentId ? { parent_id: anc.parentId } : {}),
				},
				provenance: { transport: "gateway", guildId },
			},
		};
	}

	private async doFlushOnce(): Promise<ObservationPushResult> {
		const startSeq = this.lastSeq();
		const rows = this.db.query<{
			seq: bigint; observed_ms: bigint; kind: string; guild_id: bigint | null; channel_id: bigint | null; message_id: bigint | null; author_id: bigint | null; detail_json: string | null;
		}, [number, number]>(
			`SELECT seq, observed_ms, kind, guild_id, channel_id, message_id, author_id, detail_json
			 FROM change_log
			 WHERE seq > ? AND kind IN ('channel_upsert','message_upsert','message_edit','message_delete','reaction_delta','pin_delta','author_withdraw','server_paused','server_left')
			 ORDER BY seq ASC LIMIT ?`,
		).all(startSeq, Math.min(Math.max(this.config.batchSize, 1), 100));

		if (!rows.length) return { pushed: 0, refused: 0, lastSeq: startSeq };

		const maxSeq = Number(rows.at(-1)!.seq);
		const entries: PendingEntry[] = [];
		const queuedContainers = new Set<string>();

		const ensureContainer = (ctrl: GuildControl, ch: ChannelRow, observedAt: string) => {
			const cid = ch.channel_id.toString();
			const anc = this.containerAncestry(ch);
			if (anc.kind === "thread" && ch.parent_id) {
				const parentCh = this.loadChannel(ch.parent_id);
				if (parentCh) ensureContainer(ctrl, parentCh, observedAt);
			}
			if (queuedContainers.has(cid) || this.containerEmitted(ch.channel_id)) return;
			queuedContainers.add(cid);
			entries.push({
				guildId: ctrl.guildId,
				channelId: cid,
				markContainer: cid,
				observation: this.buildContainerObservation(ctrl, ch, observedAt),
			});
		};

		for (const r of rows) {
			const gid = r.guild_id ? r.guild_id.toString() : null;
			if (!gid) continue;
			const observedAt = new Date(Number(r.observed_ms)).toISOString();

			// Handle author withdrawal / server pause / leave by tombstoning previously pushed messages
			if (r.kind === "author_withdraw" || r.kind === "server_paused" || r.kind === "server_left") {
				const sentRows = r.kind === "author_withdraw" && r.author_id !== null
					? this.db.query<{ channel_id: bigint; message_id: bigint }, [string, bigint, bigint]>(
						"SELECT channel_id, message_id FROM bot_observation_push_sent WHERE endpoint = ? AND guild_id = ? AND author_id = ?",
					).all(this.config.endpoint, r.guild_id!, r.author_id)
					: this.db.query<{ channel_id: bigint; message_id: bigint }, [string, bigint]>(
						"SELECT channel_id, message_id FROM bot_observation_push_sent WHERE endpoint = ? AND guild_id = ?",
					).all(this.config.endpoint, r.guild_id!);
				for (const s of sentRows) {
					entries.push(this.buildDeleteEntry(gid, this.loadChannel(s.channel_id), s.channel_id, s.message_id, observedAt));
				}
				continue;
			}

			const ctrl = this.control.guildControl(gid);
			if (!ctrl || !isGuildActive(ctrl)) continue;
			if (!r.channel_id) continue;
			const ch = this.loadChannel(r.channel_id);
			if (!ch) continue;
			const anc = this.containerAncestry(ch);
			if (!ctrl.channels.has(anc.confirmedParentId)) continue;

			if (r.kind === "channel_upsert") {
				const cid = ch.channel_id.toString();
				if (anc.kind === "thread" && ch.parent_id) {
					const parentCh = this.loadChannel(ch.parent_id);
					if (parentCh) ensureContainer(ctrl, parentCh, observedAt);
				}
				queuedContainers.add(cid);
				entries.push({
					guildId: gid,
					channelId: cid,
					markContainer: cid,
					observation: this.buildContainerObservation(ctrl, ch, observedAt),
				});
			} else if ((r.kind === "message_upsert" || r.kind === "message_edit") && r.message_id) {
				const built = this.buildMessageObservation(ctrl, ch, r.channel_id, r.message_id, r.kind === "message_edit", observedAt);
				if (!built) continue;
				ensureContainer(ctrl, ch, observedAt);
				entries.push(built);
			} else if (r.kind === "message_delete" && r.message_id) {
				entries.push(this.buildDeleteEntry(gid, ch, r.channel_id, r.message_id, observedAt));
			} else if (r.kind === "reaction_delta" && r.message_id) {
				const msgRow = this.db.query<{ author_id: bigint | null; webhook_id: bigint | null; state: bigint }, [bigint, bigint]>(
					"SELECT author_id, webhook_id, state FROM messages WHERE channel_id = ? AND message_id = ?",
				).get(r.channel_id, r.message_id);
				if (!msgRow || Number(msgRow.state) !== MessageState.LIVE) continue;
				if (!this.authorAllowed(ctrl, anc.confirmedParentId, msgRow.author_id?.toString() ?? null, msgRow.webhook_id)) continue;
				const rxMeta = this.db.query<{ emoji_key: string; mode: bigint; count: bigint }, [bigint, bigint]>(
					"SELECT emoji_key, mode, count FROM reactions_meta WHERE channel_id = ? AND message_id = ?",
				).all(r.channel_id, r.message_id);
				const reactions: Array<{ emoji: string; count: number }> = [];
				for (const rx of rxMeta) {
					if (Number(rx.mode) === 0) {
						if (ctrl.policy.memberMode === "all") reactions.push({ emoji: rx.emoji_key, count: Number(rx.count) });
					} else {
						const count = this.db.query<{ user_id: bigint }, [bigint, bigint, string]>(
							"SELECT user_id FROM reaction_users WHERE channel_id = ? AND message_id = ? AND emoji_key = ?",
						).all(r.channel_id, r.message_id, rx.emoji_key).filter((u) => this.authorAllowed(ctrl, anc.confirmedParentId, u.user_id.toString(), null)).length;
						if (count > 0) reactions.push({ emoji: rx.emoji_key, count });
					}
				}
				ensureContainer(ctrl, ch, observedAt);
				const cid = r.channel_id.toString();
				const mid = r.message_id.toString();
				let rxDetail: { op?: string; emoji?: string } = {};
				if (r.detail_json) {
					try { rxDetail = JSON.parse(r.detail_json) as { op?: string; emoji?: string }; } catch {}
				}
				const rxAction = rxDetail.op === "add" ? "added" : rxDetail.op === "remove" ? "removed" : "updated";
				const rxEmoji = rxDetail.emoji ?? reactions[0]?.emoji ?? "";
				entries.push({
					guildId: gid,
					channelId: cid,
					messageId: mid,
					observation: {
						provider: "discord",
						nativeId: `discord:reaction:${cid}:${mid}:${r.seq}`,
						nativeKind: "reaction",
						action: rxAction,
						occurredAt: observedAt,
						observedAt,
						object: `discord:reaction:${cid}:${mid}:${r.seq}`,
						target: `discord:message:${cid}:${mid}`,
						container: `discord:${anc.kind}:${cid}`,
						payload: {
							messageId: mid,
							emoji: rxEmoji,
							reactions,
						},
						provenance: { transport: "gateway", guildId: gid },
					},
				});
			} else if (r.kind === "pin_delta") {
				ensureContainer(ctrl, ch, observedAt);
				const cid = r.channel_id.toString();
				const container = `discord:${anc.kind}:${cid}`;
				const pinnedRows = this.db.query<{ message_id: bigint; author_id: bigint | null; webhook_id: bigint | null; pinned_at_ms: bigint | null }, [bigint]>(
					"SELECT message_id, author_id, webhook_id, pinned_at_ms FROM messages WHERE channel_id = ? AND pinned = 1 AND state = 0 ORDER BY message_id DESC LIMIT 50",
				).all(r.channel_id).filter((p) => this.authorAllowed(ctrl, anc.confirmedParentId, p.author_id?.toString() ?? null, p.webhook_id));
				const lastPinMs = pinnedRows.reduce<number | null>((acc, p) => (p.pinned_at_ms !== null && (acc === null || Number(p.pinned_at_ms) > acc) ? Number(p.pinned_at_ms) : acc), null);
				entries.push({
					guildId: gid,
					channelId: cid,
					observation: {
						provider: "discord",
						nativeId: `discord:pins:${cid}`,
						nativeKind: "pin-state",
						action: "pins-reconciled",
						occurredAt: observedAt,
						observedAt,
						object: container,
						container,
						revision: `discord:pin-state:${cid}:${r.seq}`,
						payload: {
							coverage: { state: "complete", exact: true },
							lastPinAt: lastPinMs !== null ? new Date(lastPinMs).toISOString() : null,
							pins: pinnedRows.map((p) => p.message_id.toString()),
						},
						provenance: { transport: "gateway", guildId: gid },
					},
				});
			}
		}

		// Refresh Discord CDN attachment URLs in one batch before pushing to runtime so pushed media never 404s
		if (this.media && entries.length > 0) {
			const cdnUrls: string[] = [];
			const fallbacks = new Map<string, { channelId: Snowflake; messageId: Snowflake }>();
			const collectFromAtts = (atts: unknown, chId: Snowflake, msgId?: Snowflake) => {
				if (!Array.isArray(atts)) return;
				for (const raw of atts) {
					if (!raw || typeof raw !== "object") continue;
					const att = raw as Record<string, unknown>;
					for (const key of ["url", "proxy_url"] as const) {
						const val = att[key];
						if (typeof val === "string" && isDiscordCdnUrl(val)) {
							cdnUrls.push(val);
							if (msgId) fallbacks.set(stripDiscordCdnQuery(val), { channelId: chId, messageId: msgId });
						}
					}
				}
			};
			for (const e of entries) {
				if (e.observation.nativeKind !== "message") continue;
				const p = e.observation.payload;
				collectFromAtts(p.attachments, e.channelId, e.messageId);
				if (Array.isArray(p.message_snapshots)) {
					for (const s of p.message_snapshots as Array<{ message?: Record<string, unknown> }>) {
						collectFromAtts(s?.message?.attachments, e.channelId, e.messageId);
					}
				}
			}
			if (cdnUrls.length > 0) {
				const refreshed = await this.media.refreshUrls(cdnUrls, fallbacks).catch(() => new Map<string, string>());
				const rewriteAtts = (atts: unknown) => {
					if (!Array.isArray(atts)) return;
					for (const raw of atts) {
						if (!raw || typeof raw !== "object") continue;
						const att = raw as Record<string, unknown>;
						for (const key of ["url", "proxy_url"] as const) {
							const val = att[key];
							if (typeof val === "string") {
								const fresh = refreshed.get(val) ?? refreshed.get(stripDiscordCdnQuery(val));
								if (fresh) att[key] = fresh;
							}
						}
					}
				};
				for (const e of entries) {
					if (e.observation.nativeKind !== "message") continue;
					const p = e.observation.payload;
					rewriteAtts(p.attachments);
					if (Array.isArray(p.message_snapshots)) {
						for (const s of p.message_snapshots as Array<{ message?: Record<string, unknown> }>) {
							rewriteAtts(s?.message?.attachments,);
						}
					}
				}
			}
		}

		let totalPushed = 0;
		let totalRefused = 0;
		const acceptedEntries: PendingEntry[] = [];

		// Deliver in <= 100-entry chunks without ever poisoning valid entries on a partial 403 refusal
		const chunkCap = Math.min(Math.max(this.config.batchSize, 1), 100);
		for (let offset = 0; offset < entries.length; offset += chunkCap) {
			let pending = entries.slice(offset, offset + chunkCap);
			while (pending.length) {
				let res: Response;
				try {
					res = await this.fetchImpl(this.config.endpoint, {
						method: "POST",
						headers: {
							"content-type": "application/json",
							...(this.config.token ? { authorization: `Bearer ${this.config.token}` } : {}),
						},
						body: JSON.stringify({ observations: pending.map((e) => e.observation) }),
					});
				} catch (err) {
					return { pushed: totalPushed, refused: totalRefused, lastSeq: startSeq, retryableError: err instanceof Error ? err.message : String(err) };
				}

				if (res.ok) {
					totalPushed += pending.length;
					acceptedEntries.push(...pending);
					break;
				}

				if (res.status === 403) {
					const body = (await res.json().catch(() => ({}))) as {
						error?: string;
						refused?: Array<{ index?: number; object?: string }>;
					};
					const refusedIdx = new Set<number>(
						Array.isArray(body.refused)
							? body.refused.map((r) => r.index).filter((i): i is number => typeof i === "number" && i >= 0 && i < pending.length)
							: [],
					);
					if (refusedIdx.size === 0) {
						// Whole chunk refused without per-entry indices: isolate visibly and avoid infinite loop
						for (const e of pending) {
							this.control.recordSyncRefusal(e.guildId, e.channelId, "observation_push", body.error ?? "HTTP 403 refused");
							totalRefused++;
						}
						break;
					}
					const remaining: PendingEntry[] = [];
					for (let i = 0; i < pending.length; i++) {
						const e = pending[i]!;
						if (refusedIdx.has(i)) {
							this.control.recordSyncRefusal(e.guildId, e.channelId, "observation_push", body.error ?? "out of downstream scope");
							totalRefused++;
						} else {
							remaining.push(e);
						}
					}
					// Note: downstream ingest already retained accepted entries on partial 403, or we retry remaining cleanly when none accepted.
					const bodyAccepted = typeof (body as { accepted?: unknown }).accepted === "number" ? Number((body as { accepted: number }).accepted) : 0;
					if (bodyAccepted >= remaining.length && remaining.length > 0) {
						totalPushed += remaining.length;
						acceptedEntries.push(...remaining);
						break;
					}
					pending = remaining;
					continue;
				}

				// 429 / 5xx -> retryable; do NOT advance cursor so zero events are dropped
				return { pushed: totalPushed, refused: totalRefused, lastSeq: startSeq, retryableError: `HTTP ${res.status}` };
			}
		}

		// Commit cursor + container/sent tracking atomically
		const nowMs = BigInt(Date.now());
		this.db.transaction(() => {
			for (const e of acceptedEntries) {
				if (e.markContainer) {
					this.db.query("INSERT OR IGNORE INTO bot_observation_push_containers (endpoint, channel_id) VALUES (?, ?)").run(this.config.endpoint, parseSnowflake(e.markContainer));
				}
				if (e.markSent) {
					this.db.query("INSERT OR REPLACE INTO bot_observation_push_sent (endpoint, guild_id, author_id, channel_id, message_id) VALUES (?, ?, ?, ?, ?)").run(
						this.config.endpoint,
						parseSnowflake(e.markSent.guildId),
						parseSnowflake(e.markSent.authorId),
						parseSnowflake(e.markSent.channelId),
						parseSnowflake(e.markSent.messageId),
					);
				}
				if (e.clearSent) {
					this.db.query("DELETE FROM bot_observation_push_sent WHERE endpoint = ? AND channel_id = ? AND message_id = ?").run(
						this.config.endpoint,
						parseSnowflake(e.clearSent.channelId),
						parseSnowflake(e.clearSent.messageId),
					);
				}
			}
			this.db.query(
				"INSERT INTO bot_observation_push_state (endpoint, last_seq, updated_at_ms) VALUES (?, ?, ?) ON CONFLICT(endpoint) DO UPDATE SET last_seq = excluded.last_seq, updated_at_ms = excluded.updated_at_ms",
			).run(this.config.endpoint, BigInt(maxSeq), nowMs);
		}).immediate();

		return { pushed: totalPushed, refused: totalRefused, lastSeq: maxSeq };
	}
}
