import {
	createDeletedHistoryGrant, hydrateMessages, openAround, readContainer, ReadGate, readTimeline, readWireTarget,
	search as coreSearch, type CoverageSummary, type HydratedMessage,
} from "../query.ts";
import { parseDiscordSearchQuery, type HasMediaKind, type SearchSortMode } from "../search-query.ts";
import { ChannelType, formatContainerRef, isThreadType, MessageType, parseDiscordRef, parseSnowflake, type Snowflake } from "../snowflake.ts";
import { Perm } from "../permissions.ts";
import { liveChannelPermissions } from "../bot/consent.ts";
import { WIRE_SCHEMA, type WireBatch, type WireEvent } from "../wire.ts";
import { allGuildSettings, ControlStore, guildDeletePolicy, isGuildActive, SHARE, WITHHOLD, type DeletedMessageHistory, type GuildControl } from "../bot/control-store.ts";
import type { BotConsentController } from "../bot/consent.ts";
import type { DiscordChannel, DiscordMessage, DiscordRestClient } from "../bot/discord-rest.ts";
import { discordChannelToWire, discordMessageToWire } from "../bot/discord-wire.ts";
import { hmacPlaceholder, ReadAccessGate, type CallerScope, type LiveGuildSnapshot, type ProjectedAttachment, type ProjectedMessage } from "./gate.ts";
import { formatChannelCountLabel, messageBody } from "./documents.ts";
import { DiscordMediaResolver, isImageContentType, type FetchedMediaBytes, type ImageDescriber } from "./media.ts";
import { parseRangeSpec } from "./range-spec.ts";
import { ReferenceResolver, type ResolvedReference } from "./resolve.ts";

export { hmacPlaceholder, type CallerScope, type ProjectedMessage };

export interface ProjectedChannel {
	id: Snowflake; ref: string; guild_id: Snowflake; type: number; kind?: string;
	name: string; place?: string;
	topic: string | null; rendered_topic?: string | null; topic_references?: ResolvedReference[];
	parent_id: Snowflake | null; parent_name?: string | null;
	category_id?: Snowflake | null; category_name?: string | null;
	archived: boolean; locked: boolean;
	message_count: number; stored_message_count?: number;
	message_count_complete?: boolean; coverage_reason?: string | null;
	total_message_count?: number | null; thread_count?: number;
	owner_id?: Snowflake | null; owner_display?: string | null;
	available_tags?: Array<{ id: Snowflake; name: string }>; applied_tags?: Array<{ id: Snowflake; name: string }>;
	last_message_id: Snowflake | null;
}

export interface ProjectedServer {
	id: Snowflake; name: string; policy: string; state: string; channels_confirmed: number;
	sharing: boolean; settings: Record<string, string>; last_change_seq: number;
}

export class ApiError extends Error {
	constructor(readonly status: number, readonly code: string, message: string) {
		super(message);
		this.name = "ApiError";
	}
}

function renderProjectedLine(label: string, m: ProjectedMessage): string {
	if (m.deleted) return `${label}: [deleted] (\`${m.ref}\`)`;
	if (m.redacted) {
		const who = m.author?.display ?? m.author?.placeholder ?? "member";
		return `${label}: ${who} [not shared${m.word_count !== undefined ? `, ${m.word_count} words` : ""}]`;
	}
	const who = m.author?.display ?? m.author?.username ?? m.author?.id ?? "unknown";
	const ts = m.timestamp.slice(0, 16).replace("T", " ") + "Z";
	const badges = [m.pinned ? "[pinned]" : "", m.edited_timestamp ? "(edited)" : ""].filter(Boolean).join(" ");
	const head = `${label}: **${who}** [${ts}]${badges ? ` ${badges}` : ""} (\`${m.ref}\`):`;
	return [head, ...messageBody(m)].join(" ");
}

function renderProjectedReading(message: ProjectedMessage, before: ProjectedMessage[], after: ProjectedMessage[], replies: ProjectedMessage[], coverage: CoverageSummary, channel?: ProjectedChannel, guildName?: string) {
	const neighbors = new Set([...before, ...after].map(m => m.id));
	const header: string[] = [];
	if (channel) {
		const where = [guildName, channel.place ?? `#${channel.name}`].filter(Boolean).join(" / ");
		header.push(`# ${where} (\`${channel.ref}\`)`);
		if (channel.rendered_topic?.trim()) header.push(`_Topic: ${channel.rendered_topic.trim()}_`);
		header.push(`_History: ${formatChannelCountLabel({ messageCount: channel.message_count, complete: channel.message_count_complete, totalMessageCount: channel.total_message_count })}_`);
	}
	const lines = [
		...header,
		...before.map((m) => renderProjectedLine("before", m)),
		renderProjectedLine("message", message),
		...after.map((m) => renderProjectedLine("after", m)),
		...replies.filter(m => !neighbors.has(m.id)).map((m) => renderProjectedLine("reply", m)),
	];
	return { lines, coverage: coverage.gaps.length ? coverage.gaps : coverage.complete ? ["complete"] : [] };
}

export class PrivacyReader {
	readonly gate: ReadAccessGate;
	readonly media: DiscordMediaResolver;
	private readonly readonlyMode: boolean;

	constructor(
		readonly control: ControlStore,
		readonly rest: DiscordRestClient,
		readonly consent?: BotConsentController,
		opts: { readonly?: boolean; publicUrl?: string | null; cacheDir?: string | null; describer?: ImageDescriber; guildAccessCacheTtlMs?: number } = {},
	) {
		this.gate = new ReadAccessGate(control, rest, { readonly: opts.readonly, guildAccessCacheTtlMs: opts.guildAccessCacheTtlMs });
		this.readonlyMode = Boolean(opts.readonly);
		this.media = new DiscordMediaResolver({
			rest,
			db: control.core.db,
			store: control.core,
			publicUrl: opts.publicUrl ?? null,
			cacheDir: opts.cacheDir !== undefined ? opts.cacheDir : DiscordMediaResolver.defaultCacheDirForDb(control.core.dbPath),
			readonly: this.readonlyMode,
			describer: opts.describer,
		});
	}

	private recordReadAccess(ctrl: GuildControl, snap: LiveGuildSnapshot, callerId: Snowflake, channel: DiscordChannel): void {
		if (this.readonlyMode) return;
		this.gate.syncVerifiedAccessToCore(ctrl, snap, callerId, channel);
	}

	private recordReader(callerId: Snowflake, guildId: Snowflake): void {
		if (this.readonlyMode) return;
		this.control.noteReader(callerId, guildId);
	}

	private get core() { return this.control.core; }

	private assertGuildScope(caller: CallerScope, guildId: Snowflake): void {
		if (caller.guildId && caller.guildId !== guildId) throw new ApiError(403, "forbidden", "Key is scoped to another server");
	}

	private async confirmDelivery(caller: CallerScope, snap: LiveGuildSnapshot, extraSnaps: LiveGuildSnapshot[] = []): Promise<void> {
		const seen = new Set<string>();
		for (const s of [snap, ...extraSnaps]) {
			if (seen.has(s.guild.id)) continue;
			seen.add(s.guild.id);
			if (!(await this.gate.stillReadable(s, caller.userId))) {
				throw new ApiError(403, "forbidden", "Access changed during this read");
			}
		}
	}

	private async admitAndIngestLiveMessages(ctrl: GuildControl, channel: DiscordChannel, confirmedParentId: Snowflake, liveMsgs: DiscordMessage[]): Promise<void> {
		if (!liveMsgs.length) return;
		this.media.rememberSignedUrls(liveMsgs);
		const nowMs = Date.now();
		const cid = parseSnowflake(channel.id);
		const parentId = isThreadType(channel.type) ? (channel.parent_id ?? null) : null;
		const hydratedMsgs = this.consent ? await this.consent.hydrateSameGuildForwardAuthors(ctrl.guildId, liveMsgs) : liveMsgs;
		const chEvent = this.consent ? this.consent.admitChannel(ctrl.guildId, channel, nowMs) : discordChannelToWire({ ...channel, guild_id: ctrl.guildId }, nowMs);
		const events: WireEvent[] = chEvent ? [chEvent] : [];
		for (const msg of hydratedMsgs) {
			const existing = this.core.db.query<{ state: bigint; edited_ms: bigint | null }, [bigint, bigint]>(
				"SELECT state, edited_ms FROM messages WHERE channel_id = ? AND message_id = ?",
			).get(cid, parseSnowflake(msg.id));
			if (existing) {
				if (Number(existing.state) !== 0) continue;
				const incomingEdited = msg.edited_timestamp ? BigInt(Date.parse(msg.edited_timestamp)) : null;
				if (existing.edited_ms !== null && (incomingEdited === null || incomingEdited < existing.edited_ms)) continue;
			}
			const withGuild: DiscordMessage = { ...msg, guild_id: msg.guild_id ?? ctrl.guildId };
			if (this.consent) {
				const admitted = this.consent.admitMessage(ctrl.guildId, withGuild, parentId, nowMs);
				if (admitted) events.push(admitted.wire);
			} else if (this.gate.authorCanBeServed(ctrl, confirmedParentId, withGuild.author?.id ?? null, Boolean(withGuild.author?.bot || withGuild.webhook_id))) {
				events.push(discordMessageToWire(withGuild, ctrl.guildId, nowMs));
			}
		}
		if (events.length) {
			this.control.appendWireEvents({ id: `bot:live-read:${ctrl.guildId}`, kind: "bot_rest", mode: "live" }, events);
		}
	}

	/** Fail-closed channel lookup: requires live Discord channel metadata (never synthesizes overwrite-free rows from SQLite). */
	private async resolveLiveChannel(caller: CallerScope, channelId: Snowflake): Promise<{ guildId: Snowflake; channel: DiscordChannel }> {
		let live: DiscordChannel;
		try { live = await this.rest.channel(channelId); }
		catch { throw caller.guildId ? new ApiError(403, "forbidden", "Channel is not accessible with this key") : new ApiError(404, "not_found", "Channel not found"); }
		if (live.id !== channelId || !live.guild_id) throw new ApiError(404, "not_found", "Channel not found");
		return { guildId: live.guild_id, channel: live };
	}

	private async requireGuildAccess(caller: CallerScope, guildId: Snowflake) {
		this.assertGuildScope(caller, guildId);
		const ctrl = this.control.guildControl(guildId);
		if (!ctrl || !isGuildActive(ctrl)) throw new ApiError(404, "not_found", "Server is not active");
		const snap = await this.gate.loadGuildAccess(guildId, caller.userId);
		if (!snap) throw new ApiError(403, "forbidden", "You are not a member of this server");
		return { ctrl, snap };
	}

	private async requireChannelAccess(caller: CallerScope, channelId: Snowflake) {
		const { guildId, channel } = await this.resolveLiveChannel(caller, channelId);
		const { ctrl, snap } = await this.requireGuildAccess(caller, guildId);
		const check = await this.gate.canCallerReadChannel(ctrl, snap, caller.userId, channel);
		if (!check.allowed) throw new ApiError(403, "forbidden", "Channel is not accessible");
		this.recordReadAccess(ctrl, snap, caller.userId, channel);
		this.recordReader(caller.userId, guildId);
		return { guildId, channel, ctrl, snap, confirmedParentId: check.confirmedParentId };
	}

	private channelMeta(channelId: Snowflake) {
		return this.core.db.query<{ owner_id: bigint | null; starter_author_id: bigint | null; thread_count: bigint }, [bigint]>(
			"SELECT owner_id, starter_author_id, thread_count FROM channels WHERE channel_id = ?",
		).get(parseSnowflake(channelId));
	}

	private channelCoverage(channelId: Snowflake): { complete: boolean; reason: string | null } {
		const row = this.core.db.query<{ reaches_start: bigint; complete: bigint; reason: string | null }, [bigint]>(
			"SELECT reaches_start, complete, reason FROM coverage_spans WHERE channel_id = ? ORDER BY observed_ms DESC LIMIT 1",
		).get(parseSnowflake(channelId));
		if (!row) return { complete: true, reason: null };
		const reachesStart = Number(row.reaches_start) === 1;
		return { complete: reachesStart, reason: row.reason ?? (reachesStart ? null : "partial_history") };
	}

	private channelName(ctrl: GuildControl, ch: DiscordChannel, confirmedId: Snowflake): string {
		const name = ch.name ?? ch.id;
		if (!isThreadType(ch.type)) return name;
		const meta = this.channelMeta(ch.id);
		const owner = ch.owner_id ?? meta?.owner_id?.toString() ?? null;
		const starter = meta?.starter_author_id?.toString() ?? null;
		return this.gate.canShowThreadTitle(ctrl, confirmedId, owner, starter) ? name : "[redacted]";
	}

	private async projectChannel(
		ctrl: GuildControl,
		snap: LiveGuildSnapshot,
		ch: DiscordChannel,
		confirmedId: Snowflake,
		resolver: ReferenceResolver,
		topic = ch.topic ?? null,
		canReadHistory = true,
	): Promise<ProjectedChannel> {
		const stats = canReadHistory ? this.visibleChannelStats(ctrl, ch.id, confirmedId) : { count: 0, lastMsgId: null };
		const cov = canReadHistory ? this.channelCoverage(ch.id) : { complete: false, reason: "no_history_permission" };
		const placeInfo = resolver.channelPlace(ctrl, snap, ch, confirmedId);
		const meta = canReadHistory ? this.channelMeta(ch.id) : null;
		const sanitizedTopic = topic ? this.gate.rewriteMentions(topic, ctrl, ch.id, confirmedId) : null;
		const resolvedTopic = sanitizedTopic
			? await resolver.resolveText(sanitizedTopic, { ctrl, snap, channelId: ch.id, confirmedId })
			: null;

		const totalFromDiscord = canReadHistory ? (ch.total_message_sent ?? ch.message_count ?? null) : null;
		const countComplete = canReadHistory && cov.complete && (totalFromDiscord === null || stats.count >= totalFromDiscord);

		let ownerId: Snowflake | null = null;
		let ownerDisplay: string | null = null;
		if (isThreadType(ch.type)) {
			const rawOwner = ch.owner_id ?? meta?.owner_id?.toString() ?? null;
			const starter = meta?.starter_author_id?.toString() ?? null;
			if (rawOwner && this.gate.canShowThreadTitle(ctrl, confirmedId, rawOwner, starter)) {
				ownerId = rawOwner;
				const u = await resolver.resolveUserDisplay(ctrl, snap, rawOwner);
				ownerDisplay = u.display ?? u.username ?? rawOwner;
			}
		}

		const availableTags = ch.available_tags?.map((t) => ({ id: t.id, name: t.name }));
		const parentCh = ch.parent_id ? snap.channels.get(ch.parent_id) : undefined;
		const tagMap = new Map((parentCh?.available_tags ?? ch.available_tags ?? []).map((t) => [t.id, t.name]));
		const appliedTags = ch.applied_tags?.length
			? ch.applied_tags.map((id) => ({ id, name: tagMap.get(id) ?? id }))
			: undefined;

		return {
			id: ch.id,
			ref: formatContainerRef(parseSnowflake(ch.id), ch.type),
			guild_id: ctrl.guildId,
			type: ch.type,
			kind: placeInfo.kind,
			name: placeInfo.name,
			place: placeInfo.place,
			topic: sanitizedTopic,
			...(resolvedTopic ? { rendered_topic: resolvedTopic.rendered, ...(resolvedTopic.references.length ? { topic_references: resolvedTopic.references } : {}) } : { rendered_topic: null }),
			parent_id: ch.parent_id ?? null,
			...(placeInfo.parent_name ? { parent_name: placeInfo.parent_name } : {}),
			...(placeInfo.category_id ? { category_id: placeInfo.category_id, category_name: placeInfo.category_name } : {}),
			archived: Boolean(ch.thread_metadata?.archived),
			locked: Boolean(ch.thread_metadata?.locked),
			message_count: stats.count,
			stored_message_count: stats.count,
			message_count_complete: countComplete,
			...(cov.reason && !countComplete ? { coverage_reason: cov.reason } : {}),
			...(totalFromDiscord !== null ? { total_message_count: totalFromDiscord } : {}),
			...(meta && Number(meta.thread_count) > 0 ? { thread_count: Number(meta.thread_count) } : {}),
			...(ownerId ? { owner_id: ownerId, owner_display: ownerDisplay } : {}),
			...(availableTags?.length ? { available_tags: availableTags } : {}),
			...(appliedTags?.length ? { applied_tags: appliedTags } : {}),
			last_message_id: stats.lastMsgId,
		};
	}

	private starterFields(ctrl: GuildControl, ch: DiscordChannel) {
		if (!isThreadType(ch.type) || !ch.parent_id) return {};
		const row = this.core.db.query<{ message_id: bigint; author_id: bigint; webhook_id: bigint | null }, [bigint, bigint, bigint]>(`
			SELECT m.message_id, m.author_id, m.webhook_id FROM channels c
			JOIN messages m ON m.channel_id = c.parent_id AND m.message_id = c.starter_message_id AND m.guild_id = c.guild_id
			WHERE c.channel_id = ? AND c.guild_id = ? AND c.parent_id = ? AND m.state = 0 AND m.author_id IS NOT NULL
		`).get(parseSnowflake(ch.id), parseSnowflake(ctrl.guildId), parseSnowflake(ch.parent_id));
		if (!row) return {};
		const author = row.author_id.toString();
		if (!this.gate.authorCanBeServed(ctrl, ch.parent_id, author, row.webhook_id !== null || this.gate.isBotAuthor(author))) return {};
		return { starter_message_id: row.message_id.toString(), starter_author_id: author };
	}

	/** Computes channel count & last_message_id in O(authors) from core PK-only channel_author_stats (zero unconsented activity leak). */
	private visibleChannelStats(ctrl: GuildControl, channelId: Snowflake, confirmedId: Snowflake): { count: number; lastMsgId: Snowflake | null } {
		const cid = parseSnowflake(channelId);
		const rows = this.core.db.query<{ author_key: bigint; webhook_flag: bigint; live_count: bigint; last_msg_id: bigint | null }, [bigint]>(
			"SELECT author_key, webhook_flag, live_count, last_msg_id FROM channel_author_stats WHERE channel_id = ?",
		).all(cid);
		let count = 0;
		let last: bigint | null = null;
		for (const r of rows) {
			const aid = r.author_key === -1n ? null : r.author_key.toString();
			const isBot = Number(r.webhook_flag) === 1 || this.gate.isBotAuthor(aid);
			if (!this.gate.authorCanBeServed(ctrl, confirmedId, aid, isBot)) continue;
			count += Number(r.live_count);
			if (r.last_msg_id !== null && (last === null || r.last_msg_id > last)) last = r.last_msg_id;
		}
		return { count, lastMsgId: last?.toString() ?? null };
	}

	private callerSharingStatus(ctrl: GuildControl, userId: Snowflake): boolean {
		if (ctrl.policy.memberMode === "all") return true;
		if (ctrl.policy.memberMode === "opt-out") return this.control.choiceOf(ctrl.guildId, userId) !== WITHHOLD;
		return this.control.choiceOf(ctrl.guildId, userId) === SHARE;
	}

	async listServers(caller: CallerScope): Promise<ProjectedServer[]> {
		const controls = this.control.allGuildControls().filter((ctrl) =>
			(!caller.guildId || ctrl.guildId === caller.guildId) && isGuildActive(ctrl),
		);
		const loaded = await Promise.all(controls.map(async (ctrl) => {
			const snap = await this.gate.loadGuildAccess(ctrl.guildId, caller.userId);
			if (!snap) return null;
			return {
				id: ctrl.guildId, name: snap.guild.name, policy: ctrl.policy.mode, state: ctrl.state,
				channels_confirmed: ctrl.channels.size,
				sharing: this.callerSharingStatus(ctrl, caller.userId),
				settings: allGuildSettings(ctrl), last_change_seq: this.control.lastChangeSeq(ctrl.guildId),
			} satisfies ProjectedServer;
		}));
		return loaded.filter((s): s is ProjectedServer => s !== null);
	}

	async listRefusals(caller: CallerScope) {
		const out = [];
		for (const ctrl of this.control.allGuildControls()) {
			if (caller.guildId && ctrl.guildId !== caller.guildId) continue;
			const snap = await this.gate.loadGuildAccess(ctrl.guildId, caller.userId);
			if (!snap?.isManager) continue;
			out.push(...this.control.activeSyncRefusals(ctrl.guildId));
		}
		return out;
	}

	private storedThreadsMap(guildId: Snowflake, parentSet: ReadonlySet<Snowflake>): Map<Snowflake, DiscordChannel> {
		const stored = this.core.db.query<{
			channel_id: bigint; channel_type: number; parent_id: bigint | null; name: string | null;
			owner_id: bigint | null; archived: number; locked: number;
		}, [bigint]>(
			`SELECT channel_id, channel_type, parent_id, name, owner_id, archived, locked
			 FROM channels
			 WHERE guild_id = ? AND channel_type IN (10, 11, 12) AND deleted = 0`,
		).all(parseSnowflake(guildId));
		const byId = new Map<Snowflake, DiscordChannel>();
		for (const r of stored) {
			const parentId = r.parent_id !== null ? r.parent_id.toString() : undefined;
			if (!parentId || !parentSet.has(parentId)) continue;
			const id = r.channel_id.toString();
			byId.set(id, {
				id,
				guild_id: guildId,
				type: r.channel_type,
				parent_id: parentId,
				name: r.name ?? undefined,
				owner_id: r.owner_id !== null ? r.owner_id.toString() : undefined,
				thread_metadata: { archived: r.archived === 1, locked: r.locked === 1 },
			});
		}
		return byId;
	}

	private storedAndActiveThreads(guildId: Snowflake, parentSet: ReadonlySet<Snowflake>): Promise<DiscordChannel[]> {
		const byId = this.storedThreadsMap(guildId, parentSet);
		return this.rest.activeThreads(guildId).catch(() => ({ threads: [] as DiscordChannel[] })).then((res) => {
			for (const th of res.threads) {
				if (th.parent_id && parentSet.has(th.parent_id)) byId.set(th.id, th);
			}
			return [...byId.values()];
		});
	}

	private async threads(guildId: Snowflake, parentIds: Snowflake[]) {
		const active = this.rest.activeThreads(guildId).catch(() => ({ threads: [] as DiscordChannel[] }));
		const archived: DiscordChannel[] = [];
		for (const id of parentIds) {
			const [pub, priv] = await Promise.all([
				this.rest.archivedPublicThreads(id).catch(() => ({ threads: [] as DiscordChannel[] })),
				this.rest.archivedPrivateThreads(id).catch(() => ({ threads: [] as DiscordChannel[] })),
			]);
			archived.push(...pub.threads, ...priv.threads);
		}
		return [...(await active).threads, ...archived];
	}

	async listChannels(caller: CallerScope, guildId: Snowflake): Promise<{ server: ProjectedServer; channels: ProjectedChannel[] }> {
		const { ctrl, snap } = await this.requireGuildAccess(caller, guildId);
		this.recordReader(caller.userId, guildId);
		const resolver = new ReferenceResolver(this.gate, caller, ctrl, snap);

		const channels: ProjectedChannel[] = [];
		for (const ch of snap.channels.values()) {
			const view = await this.gate.canCallerViewChannel(ctrl, snap, caller.userId, ch);
			if (!view.canView) continue;
			channels.push(await this.projectChannel(ctrl, snap, ch, view.confirmedParentId, resolver, ch.topic ?? null, view.canReadHistory));
		}

		const parentSet = new Set<Snowflake>(channels.map((ch) => ch.id));
		const allThreads = await this.storedAndActiveThreads(guildId, parentSet);
		const seen = new Set<Snowflake>();
		const projectedThreads: ProjectedChannel[] = [];
		for (const th of allThreads) {
			if (seen.has(th.id)) continue;
			seen.add(th.id);
			const view = await this.gate.canCallerViewChannel(ctrl, snap, caller.userId, th);
			if (!view.canView) continue;
			projectedThreads.push(await this.projectChannel(ctrl, snap, th, view.confirmedParentId, resolver, null, view.canReadHistory));
		}
		projectedThreads.sort((a, b) => {
			const la = a.last_message_id ? parseSnowflake(a.last_message_id) : 0n;
			const lb = b.last_message_id ? parseSnowflake(b.last_message_id) : 0n;
			if (la !== lb) return lb > la ? 1 : -1;
			return parseSnowflake(b.id) > parseSnowflake(a.id) ? 1 : -1;
		});
		channels.push(...projectedThreads);
		await this.confirmDelivery(caller, snap, resolver.loadedSnapshots());
		return {
			server: { id: ctrl.guildId, name: snap.guild.name, policy: ctrl.policy.mode, state: ctrl.state, channels_confirmed: ctrl.channels.size, sharing: this.callerSharingStatus(ctrl, caller.userId), settings: allGuildSettings(ctrl), last_change_seq: this.control.lastChangeSeq(ctrl.guildId) },
			channels,
		};
	}

	async listThreads(caller: CallerScope, channelId: Snowflake): Promise<ProjectedChannel[]> {
		const { guildId, channel } = await this.resolveLiveChannel(caller, channelId);
		const { ctrl, snap } = await this.requireGuildAccess(caller, guildId);
		const parentView = await this.gate.canCallerViewChannel(ctrl, snap, caller.userId, channel);
		if (!parentView.canView) throw new ApiError(403, "forbidden", "Channel is not accessible");
		this.recordReader(caller.userId, guildId);
		const resolver = new ReferenceResolver(this.gate, caller, ctrl, snap);
		const threads = await this.storedAndActiveThreads(guildId, new Set([channelId]));
		const seen = new Set<Snowflake>(), out: ProjectedChannel[] = [];
		for (const th of threads) {
			if (th.parent_id !== channelId || !isThreadType(th.type)) continue;
			if (seen.has(th.id)) continue;
			seen.add(th.id);
			const view = await this.gate.canCallerViewChannel(ctrl, snap, caller.userId, th);
			if (!view.canView) continue;
			out.push(await this.projectChannel(ctrl, snap, th, parentView.confirmedParentId, resolver, null, view.canReadHistory));
		}
		out.sort((a, b) => {
			const la = a.last_message_id ? parseSnowflake(a.last_message_id) : 0n;
			const lb = b.last_message_id ? parseSnowflake(b.last_message_id) : 0n;
			if (la !== lb) return lb > la ? 1 : -1;
			return parseSnowflake(b.id) > parseSnowflake(a.id) ? 1 : -1;
		});
		await this.confirmDelivery(caller, snap, resolver.loadedSnapshots());
		return out;
	}

	async readMessages(caller: CallerScope, channelId: Snowflake, opts: { before?: Snowflake; after?: Snowflake; around?: Snowflake; limit?: number; order?: "newest" | "oldest"; includeEdits?: boolean } = {}) {
		const { channel, ctrl, snap, confirmedParentId } = await this.requireChannelAccess(caller, channelId);
		const resolver = new ReferenceResolver(this.gate, caller, ctrl, snap);
		const ctx = this.gate.readContextFor(ctrl, snap, caller.userId, new Set([parseSnowflake(channelId)]));
		const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);

		// Zero-delay 1:1 live read-through for open/personal servers when live head is not yet stored
		if (ctrl.policy.liveReadThrough && !this.readonlyMode) {
			const liveMsgs = await this.rest.channelMessages(channelId, { limit: Math.min(limit, 100), before: opts.before, after: opts.after, around: opts.around }).catch(() => [] as DiscordMessage[]);
			await this.admitAndIngestLiveMessages(ctrl, channel, confirmedParentId, liveMsgs);
		}

		let hydrated: HydratedMessage[] = [], hasMore = false;
		let coverage = { witnesses: [] as string[], complete: false, gaps: [] as string[] };
		if (opts.around) {
			const before = Math.floor((limit - 1) / 2);
			const after = limit - 1 - before;
			const res = openAround(this.core, ctx, parseSnowflake(channelId), parseSnowflake(opts.around), {
				before: before + 1, after: after + 1, maxReplies: 0, includeEdits: opts.includeEdits === true,
			});
			if (res) {
				hasMore = res.before.length > before || res.after.length > after;
				hydrated = [...res.before.slice(Math.max(0, res.before.length - before)), res.message, ...res.after.slice(0, after)];
				coverage = { witnesses: res.coverage.witnesses, complete: res.coverage.complete, gaps: res.coverage.gaps };
			}
		} else {
			const queryOrder: "oldest" | "newest" = opts.order ?? (opts.after ? "oldest" : "newest");
			const page = readContainer(this.core, ctx, parseSnowflake(channelId), { order: queryOrder, beforeId: opts.before ? parseSnowflake(opts.before) : undefined, afterId: opts.after ? parseSnowflake(opts.after) : undefined, limit, includeEdits: opts.includeEdits });
			if (page) {
				// Preserve chronological default when order is omitted, honor explicit newest/oldest when requested.
				hydrated = opts.order ? page.messages : (opts.after ? page.messages : [...page.messages].reverse());
				hasMore = page.hasMore;
				coverage = { witnesses: page.coverage.witnesses, complete: page.coverage.complete, gaps: page.coverage.gaps };
			}
		}

		const projected = await Promise.all(hydrated.filter((m) => m.state !== "withdrawn").map((m) => this.gate.projectMessage(m, ctrl, snap, caller.userId, confirmedParentId, resolver)));
		const filtered = projected.filter((m) => !(m.message_type === MessageType.THREAD_CREATED && m.redacted) && (guildDeletePolicy(ctrl) === "mark" || !m.deleted));

		await this.media.hydrateProjectedMessages(filtered);
		const info = await this.projectChannel(ctrl, snap, channel, confirmedParentId, resolver);
		await this.confirmDelivery(caller, snap, resolver.loadedSnapshots());
		return {
			channel: info,
			guildName: snap.guild.name, messages: filtered, hasMore, coverage,
		};
	}

	async openMessage(caller: CallerScope, channelId: Snowflake, messageId: Snowflake, opts: { includeEdits?: boolean } = {}) {
		const { channel, ctrl, snap, confirmedParentId } = await this.requireChannelAccess(caller, channelId);
		const resolver = new ReferenceResolver(this.gate, caller, ctrl, snap);
		const ctx = this.gate.readContextFor(ctrl, snap, caller.userId, new Set([parseSnowflake(channelId)]));
		let res = openAround(this.core, ctx, parseSnowflake(channelId), parseSnowflake(messageId), { before: 2, after: 2, maxReplies: 5, includeEdits: opts.includeEdits });
		if (!res && ctrl.policy.liveReadThrough && !this.readonlyMode) {
			const raw = await this.rest.channelMessage(channelId, messageId).catch(() => null);
			if (raw) {
				await this.admitAndIngestLiveMessages(ctrl, channel, confirmedParentId, [raw]);
				res = openAround(this.core, ctx, parseSnowflake(channelId), parseSnowflake(messageId), { before: 2, after: 2, maxReplies: 5, includeEdits: opts.includeEdits });
			}
		}
		if (!res || res.message.state === "withdrawn") throw new ApiError(404, "not_found", "Message not found");
		const [channelInfo, message, beforeRaw, afterRaw, repliesRaw] = await Promise.all([
			this.projectChannel(ctrl, snap, channel, confirmedParentId, resolver),
			this.gate.projectMessage(res.message, ctrl, snap, caller.userId, confirmedParentId, resolver),
			Promise.all(res.before.filter((m) => m.state !== "withdrawn").map((m) => this.gate.projectMessage(m, ctrl, snap, caller.userId, confirmedParentId, resolver))),
			Promise.all(res.after.filter((m) => m.state !== "withdrawn").map((m) => this.gate.projectMessage(m, ctrl, snap, caller.userId, confirmedParentId, resolver))),
			Promise.all(res.replies.filter((m) => m.state !== "withdrawn").map((m) => this.gate.projectMessage(m, ctrl, snap, caller.userId, confirmedParentId, resolver))),
		]);
		if (message.message_type === MessageType.THREAD_CREATED && message.redacted) throw new ApiError(404, "not_found", "Message not found");
		const keepVisible = (m: ProjectedMessage) => !(m.message_type === MessageType.THREAD_CREATED && m.redacted);
		const before = beforeRaw.filter(keepVisible), after = afterRaw.filter(keepVisible), replies = repliesRaw.filter(keepVisible);
		await this.media.hydrateProjectedMessages([message, ...before, ...after, ...replies]);
		await this.confirmDelivery(caller, snap, resolver.loadedSnapshots());
		return {
			channel: channelInfo,
			guildName: snap.guild.name,
			message, before, after, replies,
			reading: renderProjectedReading(message, before, after, replies, res.coverage, channelInfo, snap.guild.name),
		};
	}

	async openAttachment(
		caller: CallerScope,
		channelId: Snowflake,
		messageId: Snowflake,
		attachmentId: Snowflake,
		opts: { rangeHeader?: string | null; fetchBytes?: boolean; refresh?: boolean; skipIfLargerThanBytes?: number } = {},
	): Promise<{
		attachment: ProjectedAttachment;
		message: ProjectedMessage;
		channel: ProjectedChannel;
		guildName: string;
		media: FetchedMediaBytes | null;
		tooLargeBytes?: number;
	}> {
		const opened = await this.openMessage(caller, channelId, messageId);
		if (opened.message.redacted || opened.message.deleted) {
			throw new ApiError(404, "not_found", "Attachment is not available");
		}
		const att = opened.message.attachments.find((a) => a.id === attachmentId);
		if (!att) throw new ApiError(404, "not_found", "Attachment not found on message");
		if (!att.url) throw new ApiError(404, "not_found", "Attachment has no retrievable URL");

		const skipLimit = opts.skipIfLargerThanBytes;
		const isImage = isImageContentType(att.content_type, att.filename);
		if (opts.fetchBytes !== false && skipLimit !== undefined && !isImage && att.size !== undefined && att.size > skipLimit) {
			return {
				attachment: att,
				message: opened.message,
				channel: opened.channel,
				guildName: opened.guildName,
				media: null,
				tooLargeBytes: att.size,
			};
		}

		let media: FetchedMediaBytes | null = null;
		let tooLargeBytes: number | undefined;
		if (opts.fetchBytes !== false) {
			const beforeSeq = this.control.consentSequence(opened.message.guild_id);
			try {
				media = await this.media.fetchAttachmentBytes({
					channelId,
					messageId,
					attachmentId,
					filename: att.filename,
					contentType: att.content_type,
					rawUrl: att.url,
					rangeHeader: opts.rangeHeader,
					maxBytes: skipLimit !== undefined && !isImage ? skipLimit : undefined,
					refresh: opts.refresh,
					canCache: () => this.core.hasLiveAttachment(channelId, messageId, attachmentId),
				});
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				if (skipLimit !== undefined && !isImage && msg.includes("exceeds maximum size")) {
					const m = /\((\d+)\s*>\s*\d+\s*bytes\)/.exec(msg);
					tooLargeBytes = m ? Number(m[1]) : (att.size ?? skipLimit + 1);
					return {
						attachment: att,
						message: opened.message,
						channel: opened.channel,
						guildName: opened.guildName,
						media: null,
						tooLargeBytes,
					};
				}
				throw new ApiError(502, "media_fetch_failed", msg);
			}
			// Re-verify live access & attachment survival right before delivering binary media bytes
			try {
				if (!this.core.hasLiveAttachment(channelId, messageId, attachmentId)) {
					throw new ApiError(404, "not_found", "Attachment is no longer available");
				}
				const { snap } = await this.requireGuildAccess(caller, opened.message.guild_id);
				if (snap.consentSequence !== beforeSeq) {
					throw new ApiError(403, "forbidden", "Server consent changed during media delivery");
				}
				await this.confirmDelivery(caller, snap);
			} catch (err) {
				if (!this.core.hasLiveAttachment(channelId, messageId, attachmentId)) {
					this.media.purgeCachedAttachment(channelId, messageId, attachmentId);
				}
				throw err;
			}

			if (this.media.describer && !this.readonlyMode && !opts.rangeHeader && isImageContentType(media.contentType, att.filename)) {
				try {
					const ensured = await this.media.ensureAttachmentReading({
						store: this.core,
						channelId,
						messageId,
						attachmentId,
						bytes: media.bytes,
						contentType: media.contentType,
						filename: att.filename,
					});
					att.visual_description = ensured?.description;
					att.visual_layout = ensured?.layout ?? undefined;
				} catch {
					// Clear any pre-hydrated stale description so replaced bytes never display an older image's reading
					att.visual_description = undefined;
					att.visual_layout = undefined;
				}
			}
		}
		return { attachment: att, message: opened.message, channel: opened.channel, guildName: opened.guildName, media };
	}

	async openEmbedMedia(
		caller: CallerScope,
		channelId: Snowflake,
		messageId: Snowflake,
		embedIndex: number,
		slot: "image" | "thumbnail" | "video",
	): Promise<{
		ref: string;
		sourceUrl: string;
		message: ProjectedMessage;
		channel: ProjectedChannel;
		guildName: string;
		media: FetchedMediaBytes;
	}> {
		const opened = await this.openMessage(caller, channelId, messageId);
		if (opened.message.redacted || opened.message.deleted) {
			throw new ApiError(404, "not_found", "Embed media is not available");
		}
		const emb = opened.message.embeds[embedIndex];
		const sourceUrl = slot === "image" ? emb?.image_url : slot === "thumbnail" ? emb?.thumbnail_url : emb?.video_url;
		if (!emb || !sourceUrl) throw new ApiError(404, "not_found", "Embed media not found on message");
		let media: FetchedMediaBytes;
		try {
			media = await this.media.fetchLinkedMediaBytes({
				url: sourceUrl,
				channelId,
				messageId,
				preferImage: slot !== "video",
			});
		} catch (err) {
			throw new ApiError(502, "media_fetch_failed", err instanceof Error ? err.message : String(err));
		}
		const { snap } = await this.requireGuildAccess(caller, opened.message.guild_id);
		await this.confirmDelivery(caller, snap);
		return {
			ref: `discord:embed-media:${channelId}:${messageId}:${embedIndex}:${slot}`,
			sourceUrl,
			message: opened.message,
			channel: opened.channel,
			guildName: opened.guildName,
			media,
		};
	}

	async openLinkMedia(
		caller: CallerScope,
		channelId: Snowflake,
		messageId: Snowflake,
		urlIndex: number,
	): Promise<{
		ref: string;
		sourceUrl: string;
		message: ProjectedMessage;
		channel: ProjectedChannel;
		guildName: string;
		media: FetchedMediaBytes;
	}> {
		const opened = await this.openMessage(caller, channelId, messageId);
		if (opened.message.redacted || opened.message.deleted) {
			throw new ApiError(404, "not_found", "Linked media is not available");
		}
		const link = opened.message.link_media?.[urlIndex];
		if (!link) throw new ApiError(404, "not_found", "Linked URL not found on message");
		let media: FetchedMediaBytes;
		try {
			media = await this.media.fetchLinkedMediaBytes({
				url: link.url,
				channelId,
				messageId,
				preferImage: true,
			});
		} catch (err) {
			throw new ApiError(502, "media_fetch_failed", err instanceof Error ? err.message : String(err));
		}
		const { snap } = await this.requireGuildAccess(caller, opened.message.guild_id);
		await this.confirmDelivery(caller, snap);
		return {
			ref: link.ref,
			sourceUrl: link.url,
			message: opened.message,
			channel: opened.channel,
			guildName: opened.guildName,
			media,
		};
	}

	/**
	 * First-class connection graph for a Discord message or channel ("connections are the content"):
	 * replies, forwards (origin + forwarded_by), jump-URL citations (cites + cited_by), spawned threads,
	 * and canonical URL siblings — every connected item checked live against caller permissions.
	 */
	async readConnections(caller: CallerScope, ref: string, opts: { limit?: number } = {}) {
		const parsed = parseDiscordRef(ref.trim());
		if (!parsed || (parsed.kind !== "message" && parsed.kind !== "container")) {
			throw new ApiError(400, "invalid_param", `connections requires a Discord message, channel, or thread ref: ${ref}`);
		}
		const limit = Math.min(Math.max(opts.limit ?? 25, 1), 100);

		const loadVisibleSummary = async (channelId: Snowflake, messageId: Snowflake) => {
			try {
				const opened = await this.openMessage(caller, channelId, messageId);
				if (opened.message.redacted || opened.message.deleted) return null;
				return {
					ref: opened.message.ref,
					channel_ref: opened.channel.ref,
					guild_id: opened.message.guild_id,
					guild_name: opened.guildName,
					place: opened.channel.place ?? `#${opened.channel.name}`,
					timestamp: opened.message.timestamp,
					author_display: opened.message.author?.display ?? opened.message.author?.username ?? null,
					excerpt: (opened.message.rendered_content ?? opened.message.content).slice(0, 240),
				};
			} catch {
				return null;
			}
		};

		if (parsed.kind === "message") {
			const chId = parsed.channelId.toString();
			const msgId = parsed.messageId.toString();
			const opened = await this.openMessage(caller, chId, msgId);
			if (opened.message.redacted || opened.message.deleted) {
				throw new ApiError(404, "not_found", "Message not found");
			}

			// Replies to this message
			const replyRows = this.core.db.query<{ channel_id: bigint; message_id: bigint }, [bigint, number]>(
				"SELECT channel_id, message_id FROM messages WHERE reply_to_msg = ? AND state = 0 ORDER BY message_id ASC LIMIT ?",
			).all(parsed.messageId, limit * 2);
			const replies: Array<NonNullable<Awaited<ReturnType<typeof loadVisibleSummary>>>> = [];
			for (const r of replyRows) {
				const s = await loadVisibleSummary(r.channel_id.toString(), r.message_id.toString());
				if (s) replies.push(s);
				if (replies.length >= limit) break;
			}

			// Messages that forwarded this message
			const fwdByRows = this.core.db.query<{ channel_id: bigint; message_id: bigint }, [bigint, number]>(
				"SELECT DISTINCT channel_id, message_id FROM forward_snapshots WHERE origin_message_id = ? AND state = 0 ORDER BY message_id DESC LIMIT ?",
			).all(parsed.messageId, limit * 2);
			const forwardedBy: Array<NonNullable<Awaited<ReturnType<typeof loadVisibleSummary>>>> = [];
			for (const r of fwdByRows) {
				try {
					const carrier = await this.openMessage(caller, r.channel_id.toString(), r.message_id.toString());
					if (carrier.message.redacted || carrier.message.deleted || !carrier.message.forwards.some((f) => !f.redacted)) continue;
					forwardedBy.push({
						ref: carrier.message.ref,
						channel_ref: carrier.channel.ref,
						guild_id: carrier.message.guild_id,
						guild_name: carrier.guildName,
						place: carrier.channel.place ?? `#${carrier.channel.name}`,
						timestamp: carrier.message.timestamp,
						author_display: carrier.message.author?.display ?? carrier.message.author?.username ?? null,
						excerpt: (carrier.message.rendered_content ?? carrier.message.content).slice(0, 240),
					});
				} catch {}
				if (forwardedBy.length >= limit) break;
			}

			// Messages citing this message via Discord jump URL
			const citedRows = this.core.db.query<{ source_channel_id: bigint; source_message_id: bigint }, [bigint, bigint, number]>(
				"SELECT source_channel_id, source_message_id FROM citations WHERE target_channel_id = ? AND target_message_id = ? ORDER BY source_message_id DESC LIMIT ?",
			).all(parsed.channelId, parsed.messageId, limit * 2);
			const citedBy: Array<NonNullable<Awaited<ReturnType<typeof loadVisibleSummary>>>> = [];
			for (const r of citedRows) {
				const s = await loadVisibleSummary(r.source_channel_id.toString(), r.source_message_id.toString());
				if (s) citedBy.push(s);
				if (citedBy.length >= limit) break;
			}

			// Threads spawned from this starter message
			const threadRows = this.core.db.query<{ channel_id: bigint }, [bigint]>(
				"SELECT channel_id FROM channels WHERE starter_message_id = ?",
			).all(parsed.messageId);
			const spawnedThreads: ProjectedChannel[] = [];
			for (const t of threadRows) {
				try {
					const thRes = await this.readMessages(caller, t.channel_id.toString(), { limit: 1 });
					spawnedThreads.push(thRes.channel);
				} catch {}
			}

			// Sibling Discord messages sharing any canonical URL with this message
			const heldUrls = this.core.db.query<{ url_key: string }, [bigint, bigint]>(
				"SELECT DISTINCT url_key FROM urls WHERE channel_id = ? AND message_id = ?",
			).all(parsed.channelId, parsed.messageId);
			const urlSiblings: Array<{ url: string; holders: Array<NonNullable<Awaited<ReturnType<typeof loadVisibleSummary>>>> }> = [];
			for (const u of heldUrls) {
				const sibRows = this.core.db.query<{ channel_id: bigint; message_id: bigint }, [string, bigint, number]>(
					"SELECT DISTINCT channel_id, message_id FROM urls WHERE url_key = ? AND message_id != ? ORDER BY message_id DESC LIMIT ?",
				).all(u.url_key, parsed.messageId, 20);
				const holders: Array<NonNullable<Awaited<ReturnType<typeof loadVisibleSummary>>>> = [];
				for (const sr of sibRows) {
					const s = await loadVisibleSummary(sr.channel_id.toString(), sr.message_id.toString());
					if (s) holders.push(s);
					if (holders.length >= 10) break;
				}
				if (holders.length > 0) urlSiblings.push({ url: u.url_key, holders });
			}

			let inReplyTo = opened.message.reply_to && !opened.message.reply_to.redacted ? opened.message.reply_to : null;
			if (inReplyTo && !inReplyTo.rendered_excerpt && !inReplyTo.excerpt) {
				const summary = await loadVisibleSummary(inReplyTo.channel_id, inReplyTo.message_id);
				if (summary) {
					inReplyTo = {
						...inReplyTo,
						author_display: inReplyTo.author_display ?? summary.author_display ?? undefined,
						...(summary.excerpt ? { excerpt: summary.excerpt } : {}),
					};
				}
			}

			return {
				kind: "message" as const,
				ref: opened.message.ref,
				channel: opened.channel,
				guild_name: opened.guildName,
				in_reply_to: inReplyTo,
				replies,
				forwarded_from: opened.message.forwards.filter((f) => !f.redacted),
				forwarded_by: forwardedBy,
				cites: (opened.message.references ?? []).filter((r) => r.accessible),
				cited_by: citedBy,
				spawned_threads: spawnedThreads,
				url_siblings: urlSiblings,
			};
		}

		// Channel / thread connections
		const chId = parsed.channelId.toString();
		const { channel, ctrl, snap, confirmedParentId } = await this.requireChannelAccess(caller, chId);
		const resolver = new ReferenceResolver(this.gate, caller, ctrl, snap);
		const info = await this.projectChannel(ctrl, snap, channel, confirmedParentId, resolver);
		const threads = !isThreadType(channel.type) ? await this.listThreads(caller, chId) : [];

		const citedRows = this.core.db.query<{ source_channel_id: bigint; source_message_id: bigint }, [bigint, number]>(
			"SELECT DISTINCT source_channel_id, source_message_id FROM citations WHERE target_channel_id = ? ORDER BY source_message_id DESC LIMIT ?",
		).all(parsed.channelId, limit * 2);
		const citedBy: Array<NonNullable<Awaited<ReturnType<typeof loadVisibleSummary>>>> = [];
		for (const r of citedRows) {
			const s = await loadVisibleSummary(r.source_channel_id.toString(), r.source_message_id.toString());
			if (s) citedBy.push(s);
			if (citedBy.length >= limit) break;
		}
		await this.confirmDelivery(caller, snap, resolver.loadedSnapshots());
		return {
			kind: "channel" as const,
			ref: info.ref,
			channel: info,
			guild_name: snap.guild.name,
			topic_references: (info.topic_references ?? []).filter((r) => r.accessible),
			threads,
			cited_by: citedBy,
		};
	}

	async openRef(
		caller: CallerScope,
		ref: string,
		opts: { before?: Snowflake; after?: Snowflake; around?: Snowflake; limit?: number; includeEdits?: boolean; fetchBytes?: boolean; skipIfLargerThanBytes?: number } = {},
	) {
		const parsed = parseDiscordRef(ref.trim());
		if (!parsed) throw new ApiError(400, "invalid_param", `Unrecognized Discord ref or URL: ${ref}`);
		if (parsed.kind === "attachment") {
			return {
				kind: "attachment" as const,
				data: await this.openAttachment(caller, parsed.channelId.toString(), parsed.messageId.toString(), parsed.attachmentId.toString(), {
					fetchBytes: opts.fetchBytes,
					skipIfLargerThanBytes: opts.skipIfLargerThanBytes,
				}),
			};
		}
		if (parsed.kind === "embed-media") {
			return {
				kind: "media" as const,
				data: await this.openEmbedMedia(caller, parsed.channelId.toString(), parsed.messageId.toString(), parsed.embedIndex, parsed.slot),
			};
		}
		if (parsed.kind === "link-media") {
			return {
				kind: "media" as const,
				data: await this.openLinkMedia(caller, parsed.channelId.toString(), parsed.messageId.toString(), parsed.urlIndex),
			};
		}
		if (parsed.kind === "message") {
			return { kind: "message" as const, data: await this.openMessage(caller, parsed.channelId.toString(), parsed.messageId.toString(), { includeEdits: opts.includeEdits }) };
		}
		if (parsed.kind === "container") {
			return { kind: "channel" as const, data: await this.readMessages(caller, parsed.channelId.toString(), opts) };
		}
		if (parsed.kind === "guild") {
			return { kind: "guild" as const, data: await this.listChannels(caller, parsed.guildId.toString()) };
		}
		throw new ApiError(400, "invalid_param", `Ref kind "${parsed.kind}" cannot be opened directly; open its channel, message, or attachment ref`);
	}

	async readDeletedHistory(caller: CallerScope, channelId: Snowflake, limit = 100): Promise<{ channel_id: Snowflake; guild_id: Snowflake; delete_policy: string; deleted: DeletedMessageHistory[] }> {
		const { guildId, ctrl, snap, confirmedParentId } = await this.requireChannelAccess(caller, channelId);
		if (!snap.isManager) throw new ApiError(403, "forbidden", "Only a server manager can inspect private deleted history");
		const policy = guildDeletePolicy(ctrl);
		if (policy === "erase") {
			await this.confirmDelivery(caller, snap);
			return { channel_id: channelId, guild_id: guildId, delete_policy: "erase", deleted: [] };
		}
		const cid = parseSnowflake(channelId);
		const cap = Math.min(Math.max(limit, 1), 200);
		const ctx = this.gate.readContextFor(ctrl, snap, caller.userId, new Set([cid]), {
			deletedHistoryGrant: createDeletedHistoryGrant("manager_channel_archive"),
		});
		const coreGate = new ReadGate(this.core, ctx);
		type RawRow = Parameters<typeof hydrateMessages>[2][number];
		const rawRows = coreGate.canReadChannel(cid, parseSnowflake(guildId))
			? this.core.db.query<RawRow, [bigint, number]>(
				"SELECT * FROM messages WHERE channel_id = ? AND state = 1 AND body_zstd IS NOT NULL ORDER BY message_id DESC LIMIT ?",
			).all(cid, cap * 2)
			: [];
		const hydrated = hydrateMessages(this.core, coreGate, rawRows, { includeEdits: true });
		const deleted: DeletedMessageHistory[] = [];
		for (const m of hydrated) {
			if (m.state !== "deleted" || m.redacted) continue;
			const aid = m.authorId ? m.authorId.toString() : null;
			if (!this.gate.authorCanBeServed(ctrl, confirmedParentId, aid)) continue;
			deleted.push({
				guildId,
				channelId,
				messageId: m.messageId.toString(),
				authorId: aid,
				sentAt: m.sentAt,
				deletedAt: m.deletedAt ?? m.sentAt,
				content: this.gate.rewriteMentions(m.content, ctrl, channelId, confirmedParentId),
				edits: (m.edits ?? []).map((e) => ({
					rev_seq: e.revSeq,
					edited_at: e.editedAt,
					content: this.gate.rewriteMentions(e.content, ctrl, channelId, confirmedParentId),
				})),
			});
			if (deleted.length >= cap) break;
		}
		await this.confirmDelivery(caller, snap);
		return { channel_id: channelId, guild_id: guildId, delete_policy: policy, deleted };
	}

	private resolveVisibleChannelsBySpec(
		specs: readonly string[],
		chCache: Map<Snowflake, { allowed: boolean; confirmedParentId: Snowflake; name: string | null; place: string | null }>,
	): Set<bigint> {
		const out = new Set<bigint>();
		for (const raw of specs) {
			const trimmed = raw.trim();
			const mentionMatch = /^<#([0-9]{1,20})>$/.exec(trimmed);
			const idCandidate = mentionMatch?.[1] ?? (/^[0-9]{15,20}$/.test(trimmed) ? trimmed : null);
			if (idCandidate) {
				if (chCache.get(idCandidate)?.allowed) out.add(parseSnowflake(idCandidate));
				continue;
			}
			const needle = trimmed.replace(/^#/, "").toLowerCase();
			for (const [cid, info] of chCache.entries()) {
				if (!info.allowed) continue;
				const chName = (info.name ?? "").replace(/^#/, "").toLowerCase();
				const placeName = (info.place ?? "").toLowerCase();
				if (chName === needle || placeName === needle || placeName.endsWith(`/${needle}`) || placeName.endsWith(`#${needle}`) || placeName.endsWith(`> ${needle}`)) {
					out.add(parseSnowflake(cid));
				}
			}
		}
		return out;
	}

	private resolveVisibleUsersBySpec(
		specs: readonly string[],
		ctrl: GuildControl,
		visibleConfirmedIds: ReadonlySet<Snowflake>,
	): { userIds: Set<bigint>; everyone: boolean } {
		const userIds = new Set<bigint>();
		let everyone = false;
		const gid = parseSnowflake(ctrl.guildId);
		const canSeeUser = (uid: Snowflake): boolean => {
			for (const confId of visibleConfirmedIds) {
				if (this.gate.authorCanBeServed(ctrl, confId, uid)) return true;
			}
			return false;
		};
		for (const raw of specs) {
			const trimmed = raw.trim();
			const lower = trimmed.replace(/^@/, "").toLowerCase();
			if (lower === "everyone" || lower === "here") {
				everyone = true;
				continue;
			}
			const mentionMatch = /^<@!?([0-9]{1,20})>$/.exec(trimmed);
			const idCandidate = mentionMatch?.[1] ?? (/^[0-9]{15,20}$/.test(trimmed) ? trimmed : null);
			if (idCandidate) {
				if (canSeeUser(idCandidate)) userIds.add(parseSnowflake(idCandidate));
				continue;
			}
			const matchedUsers = this.core.db.query<{ user_id: bigint }, [string, string, bigint, string]>(`
				SELECT user_id FROM users WHERE LOWER(username) = ? OR LOWER(global_name) = ?
				UNION
				SELECT user_id FROM guild_nicks WHERE guild_id = ? AND LOWER(nick) = ?
			`).all(lower, lower, gid, lower);
			for (const u of matchedUsers) {
				if (canSeeUser(u.user_id.toString())) userIds.add(u.user_id);
			}
		}
		return { userIds, everyone };
	}

	async searchGuild(
		caller: CallerScope,
		guildId: Snowflake,
		opts: {
			query?: string;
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
			lightweight?: boolean;
		},
	) {
		const { ctrl, snap } = await this.requireGuildAccess(caller, guildId);
		this.recordReader(caller.userId, guildId);
		const resolver = new ReferenceResolver(this.gate, caller, ctrl, snap);
		const rawQuery = (opts.query ?? "").trim();
		const parsed = parseDiscordSearchQuery(rawQuery);

		// Determine readable confirmed channels live before invoking coreSearch (so enforcePermissions: true matches live state)
		const allowedChBig = new Set<bigint>();
		const visibleConfirmedIds = new Set<Snowflake>();
		const chCache = new Map<Snowflake, { allowed: boolean; confirmedParentId: Snowflake; name: string | null; place: string | null }>();
		for (const ch of snap.channels.values()) {
			const check = await this.gate.canCallerReadChannel(ctrl, snap, caller.userId, ch);
			const placeInfo = check.allowed ? resolver.channelPlace(ctrl, snap, ch, check.confirmedParentId) : null;
			chCache.set(ch.id, { allowed: check.allowed, confirmedParentId: check.confirmedParentId, name: placeInfo?.name ?? ch.name ?? ch.id, place: placeInfo?.place ?? null });
			if (check.allowed) {
				allowedChBig.add(parseSnowflake(ch.id));
				visibleConfirmedIds.add(check.confirmedParentId);
				this.recordReadAccess(ctrl, snap, caller.userId, ch);
			}
		}
		const parents = [...snap.channels.keys()].filter(id => chCache.get(id)?.allowed);
		const parentSet = new Set<Snowflake>(parents);
		const allThreads = opts.lightweight
			? [...this.storedThreadsMap(guildId, parentSet).values()]
			: await this.storedAndActiveThreads(guildId, parentSet);
		const candidateThreads = new Map<Snowflake, DiscordChannel>();
		for (const th of allThreads) {
			if (chCache.has(th.id)) continue;
			const parentId = th.parent_id;
			if (!parentId || !ctrl.channels.has(parentId)) continue;
			const overwriteSource = snap.channels.get(parentId);
			if (!overwriteSource || overwriteSource.guild_id !== ctrl.guildId || !Array.isArray(overwriteSource.permission_overwrites)) continue;
			const perms = liveChannelPermissions(ctrl.guildId, snap.basePerms, caller.userId, snap.memberRoleIds, overwriteSource.permission_overwrites);
			if ((perms & Perm.VIEW_CHANNEL) === 0n || (perms & Perm.READ_MESSAGE_HISTORY) === 0n) continue;
			if (th.type === ChannelType.PRIVATE_THREAD && (perms & (Perm.ADMINISTRATOR | Perm.MANAGE_THREADS)) === 0n) {
				if (!(await this.gate.isThreadMemberCached(th.id, caller.userId))) continue;
			}
			const placeInfo = resolver.channelPlace(ctrl, snap, th, parentId);
			const name = placeInfo?.name ?? this.channelName(ctrl, th, parentId);
			chCache.set(th.id, { allowed: true, confirmedParentId: parentId, name, place: placeInfo?.place ?? null });
			candidateThreads.set(th.id, th);
			allowedChBig.add(parseSnowflake(th.id));
			visibleConfirmedIds.add(parentId);
		}

		// Resolve Discord operators strictly inside caller-visible scope (zero hidden-channel or withheld-user leaks)
		const inSpecs = [...parsed.inChannels, ...(opts.inChannels ?? []), ...(opts.channelId ? [opts.channelId] : [])];
		let channelIds: Set<bigint> | undefined;
		if (inSpecs.length > 0) {
			channelIds = this.resolveVisibleChannelsBySpec(inSpecs, chCache);
			if (channelIds.size === 0) {
				await this.confirmDelivery(caller, snap, resolver.loadedSnapshots());
				return { query: rawQuery, hits: [], hasMore: false, total_hits: 0, offset: opts.offset ?? 0, sort: opts.sort ?? (parsed.ftsQuery ? "relevance" : "newest") };
			}
		}
		const excludeChannelIds = parsed.excludeInChannels.length > 0
			? this.resolveVisibleChannelsBySpec(parsed.excludeInChannels, chCache)
			: undefined;

		const fromSpecs = [...parsed.from, ...(opts.from ?? []), ...(opts.authorId ? [opts.authorId] : [])];
		let authorIds: Set<bigint> | undefined;
		if (fromSpecs.length > 0) {
			authorIds = this.resolveVisibleUsersBySpec(fromSpecs, ctrl, visibleConfirmedIds).userIds;
			if (authorIds.size === 0) {
				await this.confirmDelivery(caller, snap, resolver.loadedSnapshots());
				return { query: rawQuery, hits: [], hasMore: false, total_hits: 0, offset: opts.offset ?? 0, sort: opts.sort ?? (parsed.ftsQuery ? "relevance" : "newest") };
			}
		}
		const excludeAuthorIds = parsed.excludeFrom.length > 0
			? this.resolveVisibleUsersBySpec(parsed.excludeFrom, ctrl, visibleConfirmedIds).userIds
			: undefined;

		const mentionSpecs = [...parsed.mentions, ...(opts.mentions ?? [])];
		let mentionUserIds: Set<bigint> | undefined;
		let mentionEveryone: boolean | null = null;
		if (mentionSpecs.length > 0) {
			const m = this.resolveVisibleUsersBySpec(mentionSpecs, ctrl, visibleConfirmedIds);
			if (m.everyone) mentionEveryone = true;
			if (m.userIds.size > 0) mentionUserIds = m.userIds;
			if (!m.everyone && m.userIds.size === 0) {
				await this.confirmDelivery(caller, snap, resolver.loadedSnapshots());
				return { query: rawQuery, hits: [], hasMore: false, total_hits: 0, offset: opts.offset ?? 0, sort: opts.sort ?? (parsed.ftsQuery ? "relevance" : "newest") };
			}
		}
		const excludeMentions = parsed.excludeMentions.length > 0
			? this.resolveVisibleUsersBySpec(parsed.excludeMentions, ctrl, visibleConfirmedIds)
			: null;
		if (excludeMentions?.everyone) mentionEveryone = false;

		const limit = Math.min(Math.max(opts.limit ?? 25, 1), 100);
		const offset = Math.max(0, Math.trunc(opts.offset ?? 0));
		const res = coreSearch(this.core, this.gate.readContextFor(ctrl, snap, caller.userId, allowedChBig), rawQuery, {
			guildId: parseSnowflake(guildId),
			channelIds,
			excludeChannelIds,
			authorIds,
			excludeAuthorIds,
			mentionUserIds,
			excludeMentionUserIds: excludeMentions?.userIds.size ? excludeMentions.userIds : undefined,
			mentionEveryone,
			has: opts.has,
			pinned: opts.pinned,
			afterMs: opts.afterMs,
			beforeMs: opts.beforeMs,
			sort: opts.sort,
			offset,
			limit: limit * 2,
		});
		const visibleHits: Array<{
			guild_id: Snowflake;
			guild_name: string;
			message: ProjectedMessage;
			channel_name: string | null;
			place?: string | null;
			matched_in: "message" | "forward";
			score?: number;
			snippet?: string;
		}> = [];
		const verifiedThreads = new Map<Snowflake, boolean>();
		for (const hit of res.hits) {
			const cid = hit.message.channelId.toString();
			const chInfo = chCache.get(cid);
			if (!chInfo?.allowed) continue;
			const candThread = candidateThreads.get(cid);
			if (candThread) {
				let ok = verifiedThreads.get(cid);
				if (ok === undefined) {
					const check = await this.gate.canCallerReadChannel(ctrl, snap, caller.userId, candThread);
					ok = check.allowed;
					verifiedThreads.set(cid, ok);
					if (ok) this.recordReadAccess(ctrl, snap, caller.userId, candThread);
				}
				if (!ok) continue;
			}
			let proj: ProjectedMessage;
			let safeSnippet = hit.snippet ? this.gate.rewriteMentions(hit.snippet, ctrl, cid, chInfo.confirmedParentId) : undefined;
			if (opts.lightweight && hit.matchedIn !== "forward") {
				const m = hit.message;
				if (m.state === "deleted" || m.redacted) continue;
				const authorId = m.authorId ? m.authorId.toString() : null;
				const isBot = this.gate.isBotAuthor(authorId);
				if (!this.gate.authorCanBeServed(ctrl, chInfo.confirmedParentId, authorId, isBot)) continue;
				const authorInfo = authorId ? this.gate.userName(authorId, ctrl.guildId) : {};
				const cleanContent = this.gate.rewriteMentions(m.content, ctrl, cid, chInfo.confirmedParentId);
				proj = {
					id: m.messageId.toString(),
					ref: m.ref,
					jump_url: m.jumpUrl,
					channel_id: cid,
					...(chInfo.name ? { channel_name: chInfo.name } : {}),
					...(chInfo.place ? { place: chInfo.place } : {}),
					guild_id: ctrl.guildId,
					message_type: m.messageType,
					timestamp: m.sentAt,
					edited_timestamp: m.editedAt,
					author: authorId ? { id: authorId, ...authorInfo, display: authorInfo.display ?? m.authorName ?? authorId, ...(isBot ? { bot: true } : {}) } : null,
					content: cleanContent,
					rendered_content: cleanContent,
					redacted: false,
					pinned: m.pinned,
					forwards: [],
					attachments: m.attachments.map((a) => ({
						id: a.attachmentId.toString(),
						filename: a.filename,
						...(a.contentType ? { content_type: a.contentType } : {}),
						...(a.size !== undefined ? { size: a.size } : {}),
						...(a.description ? { description: this.gate.rewriteMentions(a.description, ctrl, cid, chInfo.confirmedParentId) } : {}),
						...(a.voice ? { voice: true } : {}),
					})),
					embeds: this.gate.sanitizeEmbeds(m.embeds, ctrl, cid, chInfo.confirmedParentId),
					reactions: [],
				};
			} else {
				proj = await this.gate.projectMessage(hit.message, ctrl, snap, caller.userId, chInfo.confirmedParentId, resolver);
				if (proj.redacted) continue;
				if (hit.matchedIn === "forward") {
					const visibleFwds = proj.forwards.filter((f) => !f.redacted);
					if (!visibleFwds.length) continue;
					const terms = [...parsed.phrases, ...parsed.textTerms].map((t) => t.toLowerCase()).filter(Boolean);
					const matchedFwd = terms.length
						? visibleFwds.find((f) => {
							const txt = `${f.rendered_content ?? f.content ?? ""}`.toLowerCase();
							return terms.some((t) => txt.includes(t));
						})
						: visibleFwds[0];
					if (!matchedFwd) continue;
					const src = (matchedFwd.rendered_content ?? matchedFwd.content ?? "").trim();
					safeSnippet = src ? (src.length > 200 ? `${src.slice(0, 199)}…` : src) : undefined;
				}
			}
			visibleHits.push({
				guild_id: guildId,
				guild_name: snap.guild.name,
				message: proj,
				channel_name: chInfo.name,
				place: chInfo.place,
				matched_in: hit.matchedIn,
				...(hit.score !== undefined ? { score: hit.score } : {}),
				...(safeSnippet ? { snippet: safeSnippet } : {}),
			});
			if (visibleHits.length >= limit) break;
		}
		if (!opts.lightweight) {
			await this.media.hydrateProjectedMessages(visibleHits.map((h) => h.message));
		}
		await this.confirmDelivery(caller, snap, resolver.loadedSnapshots());
		return {
			query: rawQuery,
			hits: visibleHits,
			hasMore: res.hasMore || visibleHits.length > limit,
			total_hits: res.totalHits ?? visibleHits.length,
			offset,
			sort: res.sort ?? opts.sort ?? "newest",
		};
	}

	async searchAll(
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
			lightweight?: boolean;
		},
	) {
		if (opts.guildId) return this.searchGuild(caller, opts.guildId, opts);
		const activeControls = this.control.allGuildControls().filter((ctrl) =>
			(!caller.guildId || ctrl.guildId === caller.guildId) && isGuildActive(ctrl),
		);
		const limit = Math.min(Math.max(opts.limit ?? 25, 1), 100);
		const offset = Math.max(0, Math.trunc(opts.offset ?? 0));
		const parsed = parseDiscordSearchQuery((opts.query ?? "").trim());
		const sort: SearchSortMode = opts.sort ?? (parsed.ftsQuery ? "relevance" : "newest");

		type SearchHitRow = Awaited<ReturnType<PrivacyReader["searchGuild"]>>["hits"][number];
		const perGuild = await Promise.all(activeControls.map((ctrl) =>
			this.searchGuild(caller, ctrl.guildId, {
				...opts,
				offset: 0,
				limit: Math.min(offset + limit + 1, 100),
				sort,
			}).catch(() => null),
		));
		const combined: SearchHitRow[] = [];
		let totalHits = 0;
		let anyMore = false;
		for (const res of perGuild) {
			if (!res) continue;
			combined.push(...res.hits);
			totalHits += res.total_hits ?? res.hits.length;
			if (res.hasMore) anyMore = true;
		}

		if (sort === "relevance") {
			combined.sort((a, b) => {
				const diff = (b.score ?? 0) - (a.score ?? 0);
				if (Math.abs(diff) > 1e-6) return diff;
				return parseSnowflake(b.message.id) > parseSnowflake(a.message.id) ? 1 : -1;
			});
		} else if (sort === "oldest") {
			combined.sort((a, b) => (parseSnowflake(a.message.id) < parseSnowflake(b.message.id) ? -1 : 1));
		} else {
			combined.sort((a, b) => (parseSnowflake(b.message.id) > parseSnowflake(a.message.id) ? 1 : -1));
		}

		const page = combined.slice(offset, offset + limit);
		return {
			query: (opts.query ?? "").trim(),
			hits: page,
			hasMore: anyMore || combined.length > offset + limit,
			total_hits: totalHits,
			offset,
			sort,
		};
	}

	/**
	 * Lightweight cross-source search lane: enforces full live channel/thread permissions,
	 * author consent, redaction, and mention rewriting without per-hit ReferenceResolver REST
	 * waterfalls, activeThreads REST fetches, or attachment URL hydration.
	 */
	async searchLane(
		caller: CallerScope,
		opts: {
			query?: string;
			guildId?: Snowflake;
			afterMs?: number;
			beforeMs?: number;
			sort?: SearchSortMode;
			limit?: number;
		},
	): Promise<{
		hits: Array<{
			ref: string;
			messageId: Snowflake;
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
		}>;
		hasMore: boolean;
		totalHits: number;
	}> {
		const rawQuery = (opts.query ?? "").trim();
		const limit = Math.min(Math.max(opts.limit ?? 25, 1), 100);
		const parsed = parseDiscordSearchQuery(rawQuery);
		const sort: SearchSortMode = opts.sort ?? (parsed.ftsQuery ? "relevance" : "newest");
		const targetControls = opts.guildId
			? [this.control.guildControl(opts.guildId)].filter((c): c is GuildControl => Boolean(c && isGuildActive(c)))
			: this.control.allGuildControls().filter((ctrl) => (!caller.guildId || ctrl.guildId === caller.guildId) && isGuildActive(ctrl));

		const perGuild = await Promise.all(targetControls.map(async (ctrl) => {
			try {
				if (caller.guildId && caller.guildId !== ctrl.guildId) return null;
				const snap = await this.gate.loadGuildAccess(ctrl.guildId, caller.userId);
				if (!snap) return null;
				this.recordReader(caller.userId, ctrl.guildId);
				const resolver = new ReferenceResolver(this.gate, caller, ctrl, snap);

				const allowedChBig = new Set<bigint>();
				const visibleConfirmedIds = new Set<Snowflake>();
				const chCache = new Map<Snowflake, { allowed: boolean; confirmedParentId: Snowflake; name: string | null; place: string | null; type: number }>();
				for (const ch of snap.channels.values()) {
					const check = await this.gate.canCallerReadChannel(ctrl, snap, caller.userId, ch);
					const placeInfo = check.allowed ? resolver.channelPlace(ctrl, snap, ch, check.confirmedParentId) : null;
					chCache.set(ch.id, { allowed: check.allowed, confirmedParentId: check.confirmedParentId, name: placeInfo?.name ?? ch.name ?? ch.id, place: placeInfo?.place ?? null, type: ch.type });
					if (check.allowed) {
						allowedChBig.add(parseSnowflake(ch.id));
						visibleConfirmedIds.add(check.confirmedParentId);
					}
				}
				const parentSet = new Set<Snowflake>([...snap.channels.keys()].filter((id) => chCache.get(id)?.allowed));
				const candidateThreads = new Map<Snowflake, DiscordChannel>();
				for (const th of this.storedThreadsMap(ctrl.guildId, parentSet).values()) {
					if (chCache.has(th.id)) continue;
					const parentId = th.parent_id;
					if (!parentId || !ctrl.channels.has(parentId)) continue;
					const overwriteSource = snap.channels.get(parentId);
					if (!overwriteSource || overwriteSource.guild_id !== ctrl.guildId || !Array.isArray(overwriteSource.permission_overwrites)) continue;
					const perms = liveChannelPermissions(ctrl.guildId, snap.basePerms, caller.userId, snap.memberRoleIds, overwriteSource.permission_overwrites);
					if ((perms & Perm.VIEW_CHANNEL) === 0n || (perms & Perm.READ_MESSAGE_HISTORY) === 0n) continue;
					if (th.type === ChannelType.PRIVATE_THREAD && (perms & (Perm.ADMINISTRATOR | Perm.MANAGE_THREADS)) === 0n) {
						if (!(await this.gate.isThreadMemberCached(th.id, caller.userId))) continue;
					}
					const placeInfo = resolver.channelPlace(ctrl, snap, th, parentId);
					const name = placeInfo?.name ?? this.channelName(ctrl, th, parentId);
					chCache.set(th.id, { allowed: true, confirmedParentId: parentId, name, place: placeInfo?.place ?? null, type: th.type });
					candidateThreads.set(th.id, th);
					allowedChBig.add(parseSnowflake(th.id));
					visibleConfirmedIds.add(parentId);
				}

				const inSpecs = [...parsed.inChannels];
				let channelIds: Set<bigint> | undefined;
				if (inSpecs.length > 0) {
					channelIds = this.resolveVisibleChannelsBySpec(inSpecs, chCache);
					if (channelIds.size === 0) {
						await this.confirmDelivery(caller, snap);
						return { hits: [], hasMore: false, totalHits: 0 };
					}
				}
				const excludeChannelIds = parsed.excludeInChannels.length > 0
					? this.resolveVisibleChannelsBySpec(parsed.excludeInChannels, chCache)
					: undefined;
				const fromSpecs = [...parsed.from];
				let authorIds: Set<bigint> | undefined;
				if (fromSpecs.length > 0) {
					authorIds = this.resolveVisibleUsersBySpec(fromSpecs, ctrl, visibleConfirmedIds).userIds;
					if (authorIds.size === 0) {
						await this.confirmDelivery(caller, snap);
						return { hits: [], hasMore: false, totalHits: 0 };
					}
				}
				const excludeAuthorIds = parsed.excludeFrom.length > 0
					? this.resolveVisibleUsersBySpec(parsed.excludeFrom, ctrl, visibleConfirmedIds).userIds
					: undefined;

				const res = coreSearch(this.core, this.gate.readContextFor(ctrl, snap, caller.userId, allowedChBig), rawQuery, {
					guildId: parseSnowflake(ctrl.guildId),
					channelIds,
					excludeChannelIds,
					authorIds,
					excludeAuthorIds,
					afterMs: opts.afterMs,
					beforeMs: opts.beforeMs,
					sort,
					offset: 0,
					limit: Math.min(limit * 2, 100),
				});

				const hits: Array<{
					ref: string;
					messageId: Snowflake;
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
				}> = [];
				const verifiedThreads = new Map<Snowflake, boolean>();
				for (const hit of res.hits) {
					const m = hit.message;
					if (m.state === "deleted" || m.redacted) continue;
					const cid = m.channelId.toString();
					const chInfo = chCache.get(cid);
					if (!chInfo?.allowed) continue;
					const candThread = candidateThreads.get(cid);
					if (candThread) {
						let ok = verifiedThreads.get(cid);
						if (ok === undefined) {
							ok = (await this.gate.canCallerReadChannel(ctrl, snap, caller.userId, candThread)).allowed;
							verifiedThreads.set(cid, ok);
						}
						if (!ok) continue;
					}
					const authorId = m.authorId ? m.authorId.toString() : null;
					if (!this.gate.authorCanBeServed(ctrl, chInfo.confirmedParentId, authorId)) continue;
					if (hit.matchedIn === "forward") {
						const hasVisibleForward = m.forwarded.some((f) => {
							if (f.redacted) return false;
							const oGuild = f.originGuildId?.toString() ?? null;
							const oCh = f.originChannelId?.toString() ?? null;
							const oAuth = f.originAuthorId?.toString() ?? null;
							if (oGuild === ctrl.guildId || oGuild === null) {
								const oInfo = oCh ? chCache.get(oCh) : undefined;
								return Boolean(oInfo?.allowed && this.gate.authorCanBeServed(ctrl, oInfo.confirmedParentId, oAuth));
							}
							return ctrl.policy.memberMode !== "opt-in" && allGuildSettings(ctrl).forwards === "outside";
						});
						if (!hasVisibleForward) continue;
					}
					const authorInfo = authorId ? this.gate.userName(authorId, ctrl.guildId) : {};
					const rawSnippet = hit.snippet ?? m.content;
					const cleanSnippet = this.gate.rewriteMentions(rawSnippet, ctrl, cid, chInfo.confirmedParentId);
					hits.push({
						ref: m.ref,
						messageId: m.messageId.toString(),
						containerRef: `discord:channel:${cid}`,
						guildId: ctrl.guildId,
						guildName: snap.guild.name,
						place: chInfo.place ?? (chInfo.name ? `#${chInfo.name}` : null),
						timestamp: m.sentAt,
						authorDisplay: authorInfo.display ?? authorInfo.username ?? m.authorName ?? null,
						snippet: cleanSnippet,
						score: hit.score ?? 0,
						matchedIn: hit.matchedIn,
						hasImages: m.attachments.some((a) => Boolean(a.contentType?.startsWith("image/")))
							|| m.embeds.some((e) => Boolean(e.image_url || e.thumbnail_url)),
						hasAttachments: m.attachments.length > 0,
					});
					if (hits.length >= limit) break;
				}
				await this.confirmDelivery(caller, snap);
				return { hits, hasMore: res.hasMore || hits.length > limit, totalHits: res.totalHits ?? hits.length };
			} catch {
				return null;
			}
		}));

		const combined: Array<{
			ref: string;
			messageId: Snowflake;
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
		}> = [];
		let totalHits = 0;
		let anyMore = false;
		for (const r of perGuild) {
			if (!r) continue;
			combined.push(...r.hits);
			totalHits += r.totalHits;
			if (r.hasMore) anyMore = true;
		}
		if (sort === "relevance") {
			combined.sort((a, b) => {
				const diff = b.score - a.score;
				if (Math.abs(diff) > 1e-6) return diff;
				return parseSnowflake(b.messageId) > parseSnowflake(a.messageId) ? 1 : -1;
			});
		} else if (sort === "oldest") {
			combined.sort((a, b) => (parseSnowflake(a.messageId) < parseSnowflake(b.messageId) ? -1 : 1));
		} else {
			combined.sort((a, b) => (parseSnowflake(b.messageId) > parseSnowflake(a.messageId) ? 1 : -1));
		}
		const page = combined.slice(0, limit);
		return { hits: page, hasMore: anyMore || combined.length > limit, totalHits };
	}

	private async resolveContainersTimeline(
		caller: CallerScope,
		guildId: Snowflake,
		containerIds: readonly Snowflake[],
		opts: { afterMs?: number; beforeMs?: number },
		limit: number,
	): Promise<{ messages: ProjectedMessage[]; hasMore: boolean; channelsTouched: Snowflake[] }> {
		const liveCtrl = this.control.guildControl(guildId);
		if (!liveCtrl || !isGuildActive(liveCtrl)) return { messages: [], hasMore: false, channelsTouched: [] };
		const liveSnap = await this.gate.loadGuildAccess(guildId, caller.userId);
		if (!liveSnap) return { messages: [], hasMore: false, channelsTouched: [] };
		const resolver = new ReferenceResolver(this.gate, caller, liveCtrl, liveSnap);
		const confirmedByCh = new Map<bigint, Snowflake>();
		for (const cid of containerIds) {
			const chObj = liveSnap.channels.get(cid) ?? (await this.rest.channel(cid).catch(() => null));
			if (!chObj || chObj.id !== cid) continue;
			const check = await this.gate.canCallerReadChannel(liveCtrl, liveSnap, caller.userId, chObj);
			if (!check.allowed) continue;
			this.recordReadAccess(liveCtrl, liveSnap, caller.userId, chObj);
			confirmedByCh.set(parseSnowflake(cid), check.confirmedParentId);
		}
		if (!confirmedByCh.size) {
			await this.confirmDelivery(caller, liveSnap);
			return { messages: [], hasMore: false, channelsTouched: [] };
		}
		const ctx = this.gate.readContextFor(liveCtrl, liveSnap, caller.userId, new Set(confirmedByCh.keys()));
		const page = readTimeline(this.core, ctx, {
			channelIds: [...confirmedByCh.keys()],
			guildId: parseSnowflake(guildId),
			order: "oldest",
			afterMs: opts.afterMs,
			beforeMs: opts.beforeMs,
			limit,
		});
		const allowDeleted = guildDeletePolicy(liveCtrl) === "mark";
		const messages: ProjectedMessage[] = [];
		for (const m of page.messages) {
			if (m.state === "withdrawn") continue;
			const confId = confirmedByCh.get(m.channelId);
			if (!confId) continue;
			const proj = await this.gate.projectMessage(m, liveCtrl, liveSnap, caller.userId, confId, resolver);
			if (proj.message_type === MessageType.THREAD_CREATED && proj.redacted) continue;
			if (!allowDeleted && proj.deleted) continue;
			messages.push(proj);
		}
		await this.media.hydrateProjectedMessages(messages);
		await this.confirmDelivery(caller, liveSnap, resolver.loadedSnapshots());
		return { messages, hasMore: page.hasMore, channelsTouched: [...new Set(messages.map((m) => m.channel_id))] };
	}

	async resolveRange(caller: CallerScope, spec: string, opts: { channelId?: Snowflake; includeThreads?: boolean; afterMs?: number; beforeMs?: number; limit?: number } = {}) {
		const parsed = parseRangeSpec(spec, opts.channelId);
		const limit = Math.min(Math.max(opts.limit ?? 500, 1), 2000);

		if (parsed.kind === "guild") {
			this.assertGuildScope(caller, parsed.guildId);
			const { server, channels } = await this.listChannels(caller, parsed.guildId);
			const containerIds: Snowflake[] = [];
			const seenContainer = new Set<Snowflake>();
			for (const ch of channels) {
				if (!opts.includeThreads && isThreadType(ch.type)) continue;
				if (!seenContainer.has(ch.id)) { seenContainer.add(ch.id); containerIds.push(ch.id); }
				if (opts.includeThreads && !isThreadType(ch.type)) {
					for (const th of await this.listThreads(caller, ch.id).catch(() => [] as ProjectedChannel[])) {
						if (!seenContainer.has(th.id)) { seenContainer.add(th.id); containerIds.push(th.id); }
					}
				}
			}
			const resolved = await this.resolveContainersTimeline(caller, parsed.guildId, containerIds, opts, limit);
			return { spec, guildId: parsed.guildId, guildName: server.name, ...resolved };
		}

		const { guildId, channel, ctrl, snap, confirmedParentId } = await this.requireChannelAccess(caller, parsed.channelId);
		if (parsed.guildId && parsed.guildId !== guildId) throw new ApiError(403, "forbidden", "Channel belongs to another server");
		const ctx = this.gate.readContextFor(ctrl, snap, caller.userId, new Set([parseSnowflake(parsed.channelId)]));

		if (parsed.kind === "single_message") {
			const opened = await this.openMessage(caller, parsed.channelId, parsed.messageId);
			return { spec, guildId, guildName: snap.guild.name, channelsTouched: [parsed.channelId], messages: [opened.message], hasMore: false };
		}
		if (parsed.kind === "message_range") {
			const resolver = new ReferenceResolver(this.gate, caller, ctrl, snap);
			const low = parseSnowflake(parsed.startId), high = parseSnowflake(parsed.endId);
			const page = readContainer(this.core, ctx, parseSnowflake(parsed.channelId), { order: "oldest", afterId: low > 0n ? low - 1n : 0n, beforeId: high + 1n, limit });
			const allowDeleted = guildDeletePolicy(ctrl) === "mark";
			const rawMsgs = page ? await Promise.all(page.messages.filter((m) => m.state !== "withdrawn").map((m) => this.gate.projectMessage(m, ctrl, snap, caller.userId, confirmedParentId, resolver))) : [];
			const messages = allowDeleted ? rawMsgs : rawMsgs.filter((m) => !m.deleted);
			await this.media.hydrateProjectedMessages(messages);
			await this.confirmDelivery(caller, snap, resolver.loadedSnapshots());
			return { spec, guildId, guildName: snap.guild.name, channelsTouched: messages.length ? [parsed.channelId] : [], messages, hasMore: Boolean(page?.hasMore) };
		}

		const containerIds: Snowflake[] = [parsed.channelId];
		if (opts.includeThreads && !isThreadType(channel.type)) {
			for (const th of await this.listThreads(caller, parsed.channelId)) containerIds.push(th.id);
		}
		const resolved = await this.resolveContainersTimeline(caller, guildId, containerIds, opts, limit);
		return { spec, guildId, guildName: snap.guild.name, ...resolved };
	}

	async listChanges(caller: CallerScope, afterSeq: number, limit = 100) {
		const currentIds = (await this.listServers(caller)).map((s) => s.id);
		const curSet = new Set(currentIds);
		const formerIds = this.control.readGuildsOf(caller.userId)
			.filter((gid) => (!caller.guildId || gid === caller.guildId) && !curSet.has(gid));
		const changes = this.control.changesSince(currentIds, formerIds, afterSeq, Math.min(Math.max(limit, 1), 500));
		return { changes, next_seq: changes.length ? changes.at(-1)!.seq : afterSeq };
	}

	async readWire(caller: CallerScope, opts: { afterSeq?: number; limit?: number; guildId?: Snowflake }): Promise<{ batches: WireBatch[]; next_seq: number }> {
		if (caller.guildId && opts.guildId && opts.guildId !== caller.guildId) {
			throw new ApiError(403, "forbidden", "Key is scoped to another server");
		}
		const effectiveGuild = caller.guildId ?? opts.guildId;
		const currentServers = await this.listServers(caller);
		const curSet = new Set(currentServers.map((s) => s.id));
		const formerSet = new Set(this.control.readGuildsOf(caller.userId).filter((g) => (!caller.guildId || g === caller.guildId) && !curSet.has(g)));
		const curTargets = effectiveGuild ? (curSet.has(effectiveGuild) ? [effectiveGuild] : []) : [...curSet];
		const formerTargets = effectiveGuild ? (formerSet.has(effectiveGuild) ? [effectiveGuild] : []) : [...formerSet];
		if (!curTargets.length && !formerTargets.length) return { batches: [], next_seq: opts.afterSeq ?? 0 };
		for (const gid of curTargets) this.control.noteReader(caller.userId, gid);

		const limit = Math.min(Math.max(opts.limit ?? 200, 1), 1000);
		const whereClauses: string[] = [];
		const sqlParams: (bigint | number)[] = [opts.afterSeq ?? 0];
		if (curTargets.length) {
			whereClauses.push(`(guild_id IN (${curTargets.map(() => "?").join(",")}) AND kind IN ('author_withdraw','member_shared','server_activated','server_paused','server_left','server_settings','message_upsert','message_edit','message_delete','channel_delete','reaction_delta','pin_delta'))`);
			sqlParams.push(...curTargets.map((g) => parseSnowflake(g)));
		}
		if (formerTargets.length) {
			whereClauses.push(`(guild_id IN (${formerTargets.map(() => "?").join(",")}) AND kind IN ('author_withdraw','server_paused','server_left'))`);
			sqlParams.push(...formerTargets.map((g) => parseSnowflake(g)));
		}
		sqlParams.push(limit);
		const rows = this.core.db
			.query<{ seq: bigint; observed_ms: bigint; kind: string; guild_id: bigint | null; channel_id: bigint | null; message_id: bigint | null; author_id: bigint | null }, (bigint | number)[]>(
				`SELECT seq, observed_ms, kind, guild_id, channel_id, message_id, author_id FROM change_log
				 WHERE seq > ? AND (${whereClauses.join(" OR ")}) ORDER BY seq ASC LIMIT ?`,
			)
			.all(...sqlParams);

		let nextSeq = opts.afterSeq ?? 0;
		const events: WireEvent[] = [];
		const terminalKinds = new Set(["author_withdraw", "server_paused", "server_left"]);
		const snapCache = new Map<Snowflake, LiveGuildSnapshot | null>();
		const chCache = new Map<string, { allowed: boolean; confirmedParentId: Snowflake; ch: DiscordChannel | null }>();
		const emittedChannels = new Set<Snowflake>();
		const ensureChannelEmitted = (ctrl: GuildControl, snap: LiveGuildSnapshot, ch: DiscordChannel | null, confirmedParentId: Snowflake, obsMs: number) => {
			if (!ch || emittedChannels.has(ch.id)) return;
			if (isThreadType(ch.type) && ch.parent_id && !emittedChannels.has(ch.parent_id)) {
				const parentCh = snap.channels.get(ch.parent_id);
				if (parentCh) {
					emittedChannels.add(parentCh.id);
					events.push({
						kind: "channel_upsert", observed_at_ms: obsMs, id: parentCh.id, guild_id: ctrl.guildId, channel_type: parentCh.type,
						name: parentCh.name ?? null, topic: parentCh.topic ?? null, parent_id: parentCh.parent_id ?? null,
					});
				}
			}
			emittedChannels.add(ch.id);
			const meta = this.channelMeta(ch.id);
			const showTitle = !isThreadType(ch.type) || this.gate.canShowThreadTitle(ctrl, confirmedParentId, ch.owner_id ?? meta?.owner_id?.toString() ?? null, meta?.starter_author_id?.toString() ?? null);
			events.push({
				kind: "channel_upsert", observed_at_ms: obsMs, id: ch.id, guild_id: ctrl.guildId, channel_type: ch.type,
				name: showTitle ? (ch.name ?? null) : null, topic: ch.topic ?? null, parent_id: ch.parent_id ?? null,
				...(showTitle && ch.owner_id ? { owner_id: ch.owner_id } : {}),
				...this.starterFields(ctrl, ch),
				...(ch.thread_metadata ? { thread_metadata: { archived: Boolean(ch.thread_metadata.archived), locked: Boolean(ch.thread_metadata.locked) } } : {}),
			});
		};

		for (const r of rows) {
			nextSeq = Math.max(nextSeq, Number(r.seq));
			const gid = r.guild_id?.toString(), obsMs = Number(r.observed_ms);
			if (!gid) continue;
			const isCurrent = curSet.has(gid);

			if (r.kind === "author_withdraw" || r.kind === "member_shared" || r.kind === "server_activated" || r.kind === "server_paused" || r.kind === "server_left" || r.kind === "server_settings") {
				if (!isCurrent && !terminalKinds.has(r.kind)) continue;
				const action = r.kind === "author_withdraw" ? "member_withheld" : r.kind;
				events.push({ kind: "consent_change", observed_at_ms: obsMs, guild_id: gid, action, ...(r.author_id ? { user_id: r.author_id.toString() } : {}) });
				continue;
			}
			if (!isCurrent) continue;
			const ctrl = this.control.guildControl(gid);
			if (!ctrl || !isGuildActive(ctrl)) continue;
			if (!snapCache.has(gid)) snapCache.set(gid, await this.gate.loadGuildAccess(gid, caller.userId));
			const snap = snapCache.get(gid);
			if (!snap) continue;

			const cid = r.channel_id?.toString();
			if (!cid) continue;
			const k = `${gid}:${cid}`;
			if (!chCache.has(k)) {
				const ch = snap.channels.get(cid) ?? (await this.rest.channel(cid).catch(() => null));
				const check = ch ? await this.gate.canCallerReadChannel(ctrl, snap, caller.userId, ch) : { allowed: false, confirmedParentId: cid };
				if (check.allowed && ch) this.gate.syncVerifiedAccessToCore(ctrl, snap, caller.userId, ch);
				chCache.set(k, { ...check, ch });
			}
			const chCheck = chCache.get(k)!;
			if (!chCheck.allowed) continue;

			if (r.kind === "message_delete" && r.message_id) {
				events.push({ kind: "message_delete", observed_at_ms: obsMs, channel_id: cid, guild_id: gid, message_ids: [r.message_id.toString()] });
			} else if (r.kind === "channel_delete") {
				events.push({ kind: "channel_delete", observed_at_ms: obsMs, id: cid, guild_id: gid });
			} else if ((r.kind === "message_upsert" || r.kind === "message_edit") && r.message_id) {
				const allowedForMsg = new Set<bigint>([r.channel_id!]);
				const refRow = this.core.db.query<{ reply_to_channel: bigint | null; forward_origin_channel: bigint | null }, [bigint, bigint]>(
					"SELECT reply_to_channel, forward_origin_channel FROM messages WHERE channel_id = ? AND message_id = ?",
				).get(r.channel_id!, r.message_id);
				for (const linkedCh of [refRow?.reply_to_channel, refRow?.forward_origin_channel]) {
					if (!linkedCh || linkedCh === r.channel_id!) continue;
					const refCid = linkedCh.toString();
					const rk = `${gid}:${refCid}`;
					if (!chCache.has(rk)) {
						const rch = snap.channels.get(refCid) ?? (await this.rest.channel(refCid).catch(() => null));
						const rcheck = rch ? await this.gate.canCallerReadChannel(ctrl, snap, caller.userId, rch) : { allowed: false, confirmedParentId: refCid };
						if (rcheck.allowed && rch) this.gate.syncVerifiedAccessToCore(ctrl, snap, caller.userId, rch);
						chCache.set(rk, { ...rcheck, ch: rch });
					}
					if (chCache.get(rk)?.allowed) allowedForMsg.add(linkedCh);
				}
				const opened = readWireTarget(this.core, this.gate.readContextFor(ctrl, snap, caller.userId, allowedForMsg), r.channel_id!, r.message_id);
				if (!opened || opened.message.state === "withdrawn") continue;
				const proj = await this.gate.projectMessage(opened.message, ctrl, snap, caller.userId, chCheck.confirmedParentId);
				if (proj.redacted) continue;
				ensureChannelEmitted(ctrl, snap, chCheck.ch, chCheck.confirmedParentId, obsMs);
				const firstVisibleFwd = proj.forwards.find((f) => !f.redacted && f.origin_channel_id);
				const reference = proj.reply_to && !proj.reply_to.redacted
					? { kind: "reply" as const, guild_id: proj.guild_id, channel_id: proj.reply_to.channel_id, message_id: proj.reply_to.message_id }
					: firstVisibleFwd?.origin_channel_id
						? { kind: "forward" as const, guild_id: firstVisibleFwd.origin_guild_id ?? null, channel_id: firstVisibleFwd.origin_channel_id, ...(firstVisibleFwd.origin_message_id ? { message_id: firstVisibleFwd.origin_message_id } : {}) }
						: undefined;
				const wireReactions = proj.reactions.map((rx) => ({
					emoji: rx.emoji,
					count: rx.count,
					...(rx.mode === "exact" && rx.user_ids ? { user_ids: rx.user_ids } : {}),
				}));
				events.push({
					kind: "message_upsert", observed_at_ms: obsMs, id: proj.id, channel_id: proj.channel_id, guild_id: proj.guild_id,
					author_id: proj.author?.id ?? null,
					...(proj.author?.id ? { author: { id: proj.author.id, username: proj.author.username, global_name: proj.author.display, bot: proj.author.bot } } : {}),
					message_type: opened.message.messageType, flags: opened.message.flags, sent_at_ms: opened.message.sentAtMs,
					edited_at_ms: proj.edited_timestamp ? Date.parse(proj.edited_timestamp) : null, content: proj.content, pinned: proj.pinned,
					...(reference ? { reference } : {}),
					...(proj.attachments.length ? { attachments: proj.attachments } : {}),
					...(proj.embeds.length ? { embeds: proj.embeds } : {}),
					...(proj.poll ? { poll: proj.poll } : {}),
					...(wireReactions.length ? { reactions: wireReactions } : {}),
					...(proj.forwards.length ? {
						snapshots: proj.forwards.map((f) => {
							if (f.redacted) return { index: f.index, redacted: "consent_withheld" as const };
							const oUser = f.origin_author_id ? this.gate.userName(f.origin_author_id, proj.guild_id) : null;
							return {
								index: f.index,
								origin_guild_id: f.origin_guild_id,
								origin_channel_id: f.origin_channel_id,
								origin_message_id: f.origin_message_id,
								...(f.origin_author_id ? {
									origin_author_id: f.origin_author_id,
									origin_author: { id: f.origin_author_id, ...(oUser?.username ? { username: oUser.username } : {}), ...(oUser?.display ? { global_name: oUser.display } : {}) },
								} : {}),
								content: f.content,
							};
						}),
					} : {}),
				});
			} else if (r.kind === "pin_delta" && r.message_id) {
				const opened = readWireTarget(this.core, this.gate.readContextFor(ctrl, snap, caller.userId, new Set([r.channel_id!])), r.channel_id!, r.message_id);
				if (!opened || opened.message.state === "withdrawn") continue;
				const proj = await this.gate.projectMessage(opened.message, ctrl, snap, caller.userId, chCheck.confirmedParentId);
				if (proj.redacted) continue;
				ensureChannelEmitted(ctrl, snap, chCheck.ch, chCheck.confirmedParentId, obsMs);
				events.push({ kind: "pin_delta", observed_at_ms: obsMs, channel_id: cid, message_id: proj.id, pinned: proj.pinned });
			} else if (r.kind === "reaction_delta" && r.message_id) {
				const opened = readWireTarget(this.core, this.gate.readContextFor(ctrl, snap, caller.userId, new Set([r.channel_id!])), r.channel_id!, r.message_id);
				if (!opened || opened.message.state === "withdrawn") continue;
				const proj = await this.gate.projectMessage(opened.message, ctrl, snap, caller.userId, chCheck.confirmedParentId);
				if (proj.redacted) continue;
				ensureChannelEmitted(ctrl, snap, chCheck.ch, chCheck.confirmedParentId, obsMs);
				const allExact = proj.reactions.every((rx) => rx.mode === "exact" && Array.isArray(rx.user_ids));
				events.push({
					kind: "reaction_snapshot",
					observed_at_ms: obsMs,
					channel_id: cid,
					message_id: proj.id,
					mode: allExact ? "exact" : "count_only",
					reactions: proj.reactions.map((rx) => ({
						emoji: rx.emoji,
						count: rx.count,
						...(rx.mode === "exact" && rx.user_ids ? { user_ids: rx.user_ids } : {}),
					})),
				});
			}
		}

		for (const snap of snapCache.values()) {
			if (!snap) continue;
			await this.confirmDelivery(caller, snap);
		}
		const batches: WireBatch[] = events.length ? [{ schema: WIRE_SCHEMA, witness: { id: `bot:api:${caller.userId}`, kind: "connector", mode: "poll" }, events }] : [];
		return { batches, next_seq: nextSeq };
	}
}

export function msTimestampRange(after?: string, before?: string): { afterMs?: number; beforeMs?: number } {
	const out: { afterMs?: number; beforeMs?: number } = {};
	if (after) { const ms = Date.parse(after); if (!Number.isFinite(ms)) throw new ApiError(400, "invalid_param", `Invalid after timestamp: ${after}`); out.afterMs = ms; }
	if (before) { const ms = Date.parse(before); if (!Number.isFinite(ms)) throw new ApiError(400, "invalid_param", `Invalid before timestamp: ${before}`); out.beforeMs = ms; }
	return out;
}
