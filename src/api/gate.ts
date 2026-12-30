import { createHmac } from "node:crypto";
import { Perm } from "../permissions.ts";
import { createManifestOwnerReadContext, createStrictReadContext, openAround, type DeletedHistoryGrant, type HydratedMessage, type ReadContext } from "../query.ts";
import { ChannelType, formatAttachmentRef, formatContainerRef, formatMessageRef, isThreadType, MessageType, parseSnowflake, snowflakeToIso, type Snowflake } from "../snowflake.ts";
import { decompressBody, type StoredMessageBody } from "../store.ts";
import type { ComponentWire, EmbedWire, PollWire, StickerWire } from "../wire.ts";
import { isManagerPermissions, liveBasePermissions, liveChannelPermissions } from "../bot/consent.ts";
import { ControlStore, guildDeletePolicy, guildSetting, isGuildActive, type GuildControl } from "../bot/control-store.ts";
import type { DiscordChannel, DiscordGuild, DiscordMember, DiscordRestClient, DiscordRole } from "../bot/discord-rest.ts";
import { buildPermissionEpochEvent } from "../bot/discord-wire.ts";
import { ReferenceResolver, type ProjectedMentions, type ResolvedReference, type SystemEventInfo } from "./resolve.ts";

export interface CallerScope { userId: Snowflake; guildId: Snowflake | null }
export interface ProjectedAuthor { id?: Snowflake; username?: string; display?: string; placeholder?: string; bot?: boolean }
export interface ProjectedAttachment {
	id: Snowflake; ref?: string; filename: string; content_type?: string; size?: number;
	width?: number; height?: number;
	description?: string; visual_description?: string; visual_layout?: string; transcript?: string;
	url?: string; download_url?: string; voice?: boolean; duration_secs?: number;
}
export interface ProjectedEmbed extends EmbedWire {
	image_ref?: string;
	thumbnail_ref?: string;
	video_ref?: string;
}
export interface ProjectedLinkMedia {
	ref: string;
	url: string;
	direct_image: boolean;
	direct_video?: boolean;
	direct_audio?: boolean;
}
export interface ProjectedForward {
	index: number;
	origin_guild_id?: Snowflake | null; origin_guild_name?: string | null;
	origin_channel_id?: Snowflake | null; origin_channel_name?: string | null; origin_place?: string | null;
	origin_message_id?: Snowflake | null; origin_ref?: string | null; origin_timestamp?: string | null;
	origin_author_id?: Snowflake | null; origin_author_display?: string | null;
	content?: string; rendered_content?: string; references?: ResolvedReference[];
	attachments?: Array<{ filename: string; content_type?: string; size?: number; description?: string; url?: string; voice?: boolean }>;
	embeds?: EmbedWire[]; stickers?: StickerWire[]; components?: ComponentWire[];
	redacted: boolean; reason?: string;
}
export interface ProjectedReply {
	ref?: string; channel_id: Snowflake; channel_name?: string; place?: string;
	message_id: Snowflake; timestamp?: string; author_id?: Snowflake; author_display?: string;
	excerpt?: string; rendered_excerpt?: string; redacted?: boolean;
}
export interface ProjectedReaction {
	emoji: { id?: Snowflake | null; name: string }; count: number; mode: "exact" | "count_only";
	user_ids?: Snowflake[]; reactors?: Array<{ id: Snowflake; display: string }>;
}
export interface ProjectedMessage {
	id: Snowflake; ref: string; jump_url: string; channel_id: Snowflake; channel_name?: string; place?: string; guild_id: Snowflake;
	message_type?: number; timestamp: string; edited_timestamp: string | null; author: ProjectedAuthor | null;
	content: string; rendered_content?: string; references?: ResolvedReference[]; mentions?: ProjectedMentions;
	system_event?: SystemEventInfo;
	redacted: boolean; deleted?: boolean; word_count?: number; pinned: boolean;
	reply_to?: ProjectedReply; forwards: ProjectedForward[]; attachments: ProjectedAttachment[];
	embeds: ProjectedEmbed[]; link_media?: ProjectedLinkMedia[]; stickers?: StickerWire[]; components?: ComponentWire[]; poll?: PollWire;
	reactions: ProjectedReaction[];
	edits?: { rev_seq: number; edited_at: string | null; content: string; rendered_content?: string }[];
}

export interface LiveGuildSnapshot {
	guild: DiscordGuild;
	roles: DiscordRole[];
	channels: Map<Snowflake, DiscordChannel>;
	member: DiscordMember | null;
	memberRoleIds: Snowflake[];
	basePerms: bigint;
	isManager: boolean;
	consentSequence: bigint;
	readChannels: Map<Snowflake, DiscordChannel>;
	fetchedAt?: number;
}

const MENTION_USER_RE = /<@!?([0-9]{1,20})>/g;

export function hmacPlaceholder(salt: string, channelId: Snowflake, userId: Snowflake): string {
	return `member-${createHmac("sha256", salt).update(`${channelId}:${userId}`).digest("hex").slice(0, 8)}`;
}

/** Single read-side enforcement gate: live 53-bit permissions (src/permissions.ts), opt-in consent, forwards, thread titles, and mentions. */
export class ReadAccessGate {
	private readonly readonlyMode: boolean;
	private readonly guildAccessCacheTtlMs: number;
	private readonly guildAccessCache = new Map<string, { snap: LiveGuildSnapshot; fetchedAt: number }>();
	private readonly guildAccessInFlight = new Map<string, Promise<LiveGuildSnapshot | null>>();
	private readonly threadMemberCache = new Map<string, { allowed: boolean; fetchedAt: number }>();
	private readonly channelCache = new Map<string, { channel: DiscordChannel | null; fetchedAt: number }>();

	constructor(
		readonly control: ControlStore,
		readonly rest: DiscordRestClient,
		opts: { readonly?: boolean; guildAccessCacheTtlMs?: number } = {},
	) {
		this.readonlyMode = Boolean(opts.readonly);
		this.guildAccessCacheTtlMs = Math.max(0, opts.guildAccessCacheTtlMs ?? 0);
	}

	private get core() { return this.control.core; }

	private cloneSnapshot(snap: LiveGuildSnapshot): LiveGuildSnapshot {
		return { ...snap, readChannels: new Map() };
	}

	async loadGuildAccess(guildId: Snowflake, callerId: Snowflake): Promise<LiveGuildSnapshot | null> {
		const cacheKey = `${guildId}:${callerId}`;
		if (this.guildAccessCacheTtlMs > 0) {
			const cached = this.guildAccessCache.get(cacheKey);
			if (cached && Date.now() - cached.fetchedAt < this.guildAccessCacheTtlMs) {
				const ctrl = this.control.guildControl(guildId);
				if (ctrl && isGuildActive(ctrl) && this.control.consentSequence(guildId) === cached.snap.consentSequence) {
					return this.cloneSnapshot(cached.snap);
				}
				this.guildAccessCache.delete(cacheKey);
			}
			const pending = this.guildAccessInFlight.get(cacheKey);
			if (pending) {
				const snap = await pending;
				return snap ? this.cloneSnapshot(snap) : null;
			}
		}
		const fetchFresh = async (): Promise<LiveGuildSnapshot | null> => {
			try {
				const consentSequence = this.control.consentSequence(guildId);
				const [guild, roles, channels, member] = await Promise.all([
					this.rest.guild(guildId), this.rest.guildRoles(guildId), this.rest.guildChannels(guildId), this.rest.guildMember(guildId, callerId),
				]);
				const ctrl = this.control.guildControl(guildId);
				if (!ctrl || !isGuildActive(ctrl) || guild.id !== guildId || consentSequence !== this.control.consentSequence(guildId)) return null;
				if (member ? member.user?.id !== callerId || !Array.isArray(member.roles) : guild.owner_id !== callerId) return null;
				const knownRoles = new Set(roles.map((r) => r.id));
				if (!knownRoles.has(guildId) || member?.roles.some((id) => !knownRoles.has(id))) return null;
				const memberRoleIds = member?.roles ?? [];
				const basePerms = liveBasePermissions(guild, roles, callerId, memberRoleIds);
				const fetchedAt = Date.now();
				const snap: LiveGuildSnapshot = {
					guild, roles, consentSequence, readChannels: new Map(),
					channels: new Map(channels.map((c) => [c.id, c])),
					member, memberRoleIds, basePerms, isManager: isManagerPermissions(basePerms),
					fetchedAt,
				};
				if (this.guildAccessCacheTtlMs > 0) {
					this.guildAccessCache.set(cacheKey, { snap, fetchedAt });
				}
				return snap;
			} catch { return null; }
		};
		if (this.guildAccessCacheTtlMs <= 0) return fetchFresh();
		const promise = fetchFresh().finally(() => {
			if (this.guildAccessInFlight.get(cacheKey) === promise) this.guildAccessInFlight.delete(cacheKey);
		});
		this.guildAccessInFlight.set(cacheKey, promise);
		const snap = await promise;
		return snap ? this.cloneSnapshot(snap) : null;
	}

	async isThreadMemberCached(threadId: Snowflake, callerId: Snowflake): Promise<boolean> {
		if (this.guildAccessCacheTtlMs <= 0) return this.rest.isThreadMember(threadId, callerId);
		const key = `${threadId}:${callerId}`;
		const cached = this.threadMemberCache.get(key);
		if (cached && Date.now() - cached.fetchedAt < this.guildAccessCacheTtlMs) return cached.allowed;
		const allowed = await this.rest.isThreadMember(threadId, callerId);
		this.threadMemberCache.set(key, { allowed, fetchedAt: Date.now() });
		return allowed;
	}

	async fetchChannelCached(channelId: Snowflake): Promise<DiscordChannel | null> {
		if (this.guildAccessCacheTtlMs <= 0) return this.rest.channel(channelId).catch(() => null);
		const cached = this.channelCache.get(channelId);
		if (cached && Date.now() - cached.fetchedAt < this.guildAccessCacheTtlMs) return cached.channel;
		const channel = await this.rest.channel(channelId).catch(() => null);
		this.channelCache.set(channelId, { channel, fetchedAt: Date.now() });
		return channel;
	}

	/** Fail-closed live permission check separating VIEW_CHANNEL (name/sidebar/mention visibility) from READ_MESSAGE_HISTORY. */
	async canCallerViewChannel(
		ctrl: GuildControl,
		snap: LiveGuildSnapshot,
		callerId: Snowflake,
		channel: DiscordChannel,
	): Promise<{ canView: boolean; canReadHistory: boolean; confirmedParentId: Snowflake }> {
		const isThread = isThreadType(channel.type);
		const confirmedParentId = isThread && channel.parent_id ? channel.parent_id : channel.id;
		if (snap.guild.id !== ctrl.guildId || channel.guild_id !== ctrl.guildId || !ctrl.channels.has(confirmedParentId)) {
			return { canView: false, canReadHistory: false, confirmedParentId };
		}
		const overwriteSource = isThread ? (channel.parent_id ? snap.channels.get(channel.parent_id) : undefined) : snap.channels.get(channel.id);
		if (overwriteSource?.guild_id !== ctrl.guildId || !Array.isArray(overwriteSource.permission_overwrites)) {
			return { canView: false, canReadHistory: false, confirmedParentId };
		}
		const perms = liveChannelPermissions(ctrl.guildId, snap.basePerms, callerId, snap.memberRoleIds, overwriteSource.permission_overwrites);
		if ((perms & Perm.VIEW_CHANNEL) === 0n) return { canView: false, canReadHistory: false, confirmedParentId };
		if (channel.type === ChannelType.PRIVATE_THREAD && (perms & (Perm.ADMINISTRATOR | Perm.MANAGE_THREADS)) === 0n) {
			if (!(await this.isThreadMemberCached(channel.id, callerId))) {
				return { canView: false, canReadHistory: false, confirmedParentId };
			}
		}
		return { canView: true, canReadHistory: (perms & Perm.READ_MESSAGE_HISTORY) !== 0n, confirmedParentId };
	}

	/** Fail-closed live permission check for reading message history (requires both VIEW_CHANNEL and READ_MESSAGE_HISTORY). */
	async canCallerReadChannel(ctrl: GuildControl, snap: LiveGuildSnapshot, callerId: Snowflake, channel: DiscordChannel): Promise<{ allowed: boolean; confirmedParentId: Snowflake }> {
		const view = await this.canCallerViewChannel(ctrl, snap, callerId, channel);
		if (!view.canView || !view.canReadHistory) return { allowed: false, confirmedParentId: view.confirmedParentId };
		snap.readChannels.set(channel.id, channel);
		return { allowed: true, confirmedParentId: view.confirmedParentId };
	}

	/** Delivery-time recheck: verifies guild state, consent sequence, channel overwrites, and private-thread membership still hold. */
	async stillReadable(snap: LiveGuildSnapshot, callerId: Snowflake): Promise<boolean> {
		const guildId = snap.guild.id;
		if (this.guildAccessCacheTtlMs > 0 && snap.fetchedAt !== undefined && Date.now() - snap.fetchedAt < this.guildAccessCacheTtlMs) {
			const latest = this.control.guildControl(guildId);
			return Boolean(
				latest && isGuildActive(latest) && this.control.consentSequence(guildId) === snap.consentSequence
				&& [...snap.readChannels.values()].every((ch) => latest.channels.has(isThreadType(ch.type) ? ch.parent_id! : ch.id)),
			);
		}
		const fresh = await this.loadGuildAccess(guildId, callerId);
		const ctrl = this.control.guildControl(guildId);
		if (!fresh || !ctrl || fresh.consentSequence !== snap.consentSequence) return false;
		const previousList = [...snap.readChannels.values()];
		const threadFetch = new Map<Snowflake, DiscordChannel | null>();
		const threadIds = previousList.filter((ch) => isThreadType(ch.type)).map((ch) => ch.id);
		for (let i = 0; i < threadIds.length; i += 12) {
			const batch = threadIds.slice(i, i + 12);
			const fetched = await Promise.all(batch.map((id) => this.rest.channel(id).catch(() => null)));
			for (let j = 0; j < batch.length; j++) threadFetch.set(batch[j]!, fetched[j]!);
		}
		for (const previous of previousList) {
			const channel = isThreadType(previous.type)
				? (threadFetch.get(previous.id) ?? null)
				: fresh.channels.get(previous.id);
			if (!channel || channel.id !== previous.id || channel.type !== previous.type
				|| channel.parent_id !== previous.parent_id || channel.owner_id !== previous.owner_id
				|| !(await this.canCallerReadChannel(ctrl, fresh, callerId, channel)).allowed) return false;
		}
		const latest = this.control.guildControl(guildId);
		return Boolean(
			latest && isGuildActive(latest) && this.control.consentSequence(guildId) === snap.consentSequence
			&& [...fresh.readChannels.values()].every((ch) => latest.channels.has(isThreadType(ch.type) ? ch.parent_id! : ch.id)),
		);
	}

	readContextFor(ctrl: GuildControl, snap: LiveGuildSnapshot, callerId: Snowflake, allowedChannels?: Set<bigint>, opts?: { deletedHistoryGrant?: DeletedHistoryGrant }): ReadContext {
		const gid = parseSnowflake(ctrl.guildId), uid = parseSnowflake(callerId);
		const includeDeletedStubs = guildDeletePolicy(ctrl) === "mark";
		const deletedHistoryOpts = opts?.deletedHistoryGrant
			? { includeDeletedHistory: true, deletedHistoryGrant: opts.deletedHistoryGrant }
			: {};
		if (ctrl.policy.mode === "personal" && ctrl.policy.ownerGrant && snap.guild.owner_id === callerId) {
			return createManifestOwnerReadContext({
				grant: ctrl.policy.ownerGrant, principalUserId: uid, allowedGuilds: new Set([gid]),
				allowDms: false, enforcePermissions: true, allowedChannels, excludedAccounts: new Set(), mineGuilds: new Set([gid]),
				includeDeletedStubs, includeWithheldStubs: false,
				...(opts?.deletedHistoryGrant ? { includeDeletedHistory: true } : {}),
			});
		}
		return createStrictReadContext({
			principalUserId: uid, allowedGuilds: new Set([gid]), allowDms: false,
			allowedChannels, excludedAccounts: new Set(), includeWithheldStubs: false, includeDeletedStubs,
			...deletedHistoryOpts,
		});
	}

	/** Keeps core's permission_epochs aligned with the latest live-verified Discord evidence so enforcePermissions: true stays accurate. */
	syncVerifiedAccessToCore(ctrl: GuildControl, snap: LiveGuildSnapshot, callerId: Snowflake, channel: DiscordChannel): void {
		if (this.readonlyMode) return;
		const nowMs = Date.now();
		const confirmedChs = [...snap.channels.values()].filter((c) => ctrl.channels.has(c.id));
		const threadMembers = channel.type === ChannelType.PRIVATE_THREAD ? [{ thread_id: channel.id, user_id: callerId, present: true }] : undefined;
		this.control.appendWireEvents({ id: `bot:live-perm:${ctrl.guildId}`, kind: "bot_rest", mode: "live" }, [
			{
				kind: "guild_upsert",
				observed_at_ms: nowMs,
				id: snap.guild.id,
				name: snap.guild.name,
				owner_id: snap.guild.owner_id,
				icon: snap.guild.icon ?? null,
			},
			buildPermissionEpochEvent({
				guildId: ctrl.guildId,
				observedAtMs: nowMs,
				complete: false,
				roles: snap.roles,
				members: [{ user: { id: callerId }, roles: snap.memberRoleIds }],
				channels: confirmedChs,
				...(threadMembers ? { threadMembers } : {}),
			}),
		]);
	}

	isBotAuthor(authorId: Snowflake | null): boolean {
		if (!authorId) return false;
		const row = this.core.db.query<{ bot: bigint }, [bigint]>("SELECT bot FROM users WHERE user_id = ?").get(parseSnowflake(authorId));
		return row ? Number(row.bot) === 1 : false;
	}

	authorCanBeServed(ctrl: GuildControl, confirmedId: Snowflake, authorId: Snowflake | null, isBot?: boolean): boolean {
		if (!ctrl.policy.includeBotMessages && (isBot ?? this.isBotAuthor(authorId))) return false;
		return this.control.hasAuthorConsent(ctrl, confirmedId, authorId);
	}

	canShowThreadTitle(ctrl: GuildControl, confirmedParentId: Snowflake, ownerId: Snowflake | null, starterAuthorId: Snowflake | null): boolean {
		if (ctrl.policy.memberMode === "all") {
			if (ownerId && this.control.isMemberWithheld(ctrl.guildId, ownerId)) return false;
			if (starterAuthorId && this.control.isMemberWithheld(ctrl.guildId, starterAuthorId)) return false;
			return true;
		}
		if (!ownerId || !this.authorCanBeServed(ctrl, confirmedParentId, ownerId)) return false;
		if (starterAuthorId && !this.authorCanBeServed(ctrl, confirmedParentId, starterAuthorId)) return false;
		return true;
	}

	userName(userId: Snowflake, guildId: Snowflake): { username?: string; display?: string } {
		const uid = parseSnowflake(userId);
		const u = this.core.db.query<{ username: string | null; global_name: string | null }, [bigint]>("SELECT username, global_name FROM users WHERE user_id = ?").get(uid);
		const nick = this.core.db.query<{ nick: string | null }, [bigint, bigint]>("SELECT nick FROM guild_nicks WHERE guild_id = ? AND user_id = ?").get(parseSnowflake(guildId), uid);
		const display = nick?.nick ?? u?.global_name ?? u?.username ?? undefined;
		return { ...(u?.username ? { username: u.username } : {}), ...(display ? { display } : {}) };
	}

	rewriteMentions(text: string, ctrl: GuildControl, channelId: Snowflake, confirmedChannelId: Snowflake): string {
		if (!text.includes("<@")) return text;
		const namesSetting = guildSetting(ctrl, "names");
		return text.replace(MENTION_USER_RE, (whole, uid: string) => {
			if (this.authorCanBeServed(ctrl, confirmedChannelId, uid)) return whole;
			if (namesSetting === "shown") {
				if (ctrl.policy.memberMode === "opt-in") return "@[redacted]";
				const n = this.userName(uid, ctrl.guildId);
				return n.display ? `@${n.display}` : "@[redacted]";
			}
			return namesSetting === "hidden" ? "@[redacted]" : `@${hmacPlaceholder(ctrl.salt, channelId, uid)}`;
		});
	}

	sanitizeEmbeds(embeds: EmbedWire[], ctrl: GuildControl, chId: Snowflake, confId: Snowflake): EmbedWire[] {
		const rw = (s: string | undefined) => (s === undefined ? undefined : this.rewriteMentions(s, ctrl, chId, confId));
		return embeds.map((e) => ({
			...e, ...(e.title !== undefined ? { title: rw(e.title) } : {}), ...(e.description !== undefined ? { description: rw(e.description) } : {}),
			...(e.author ? { author: { ...e.author, name: rw(e.author.name) ?? "" } } : {}),
			...(e.fields ? { fields: e.fields.map((f) => ({ ...f, name: rw(f.name) ?? "", value: rw(f.value) ?? "" })) } : {}),
			...(e.footer ? { footer: { ...e.footer, text: rw(e.footer.text) ?? "" } } : {}),
		}));
	}

	sanitizePoll(poll: PollWire | undefined, ctrl: GuildControl, chId: Snowflake, confId: Snowflake): PollWire | undefined {
		if (!poll) return undefined;
		const stripVotes = ctrl.policy.memberMode !== "all";
		return {
			...poll,
			question: this.rewriteMentions(poll.question, ctrl, chId, confId),
			options: poll.options.map((o) => {
				const text = this.rewriteMentions(o.text, ctrl, chId, confId);
				if (!stripVotes) return { ...o, text };
				const { votes: _v, me_voted: _m, ...rest } = o;
				return { ...rest, text };
			}),
		};
	}

	private async referenceScopes(msg: HydratedMessage, ctrl: GuildControl, snap: LiveGuildSnapshot, callerId: Snowflake, confirmedId: Snowflake) {
		const scopes = new Map<bigint, Snowflake>([[msg.channelId, confirmedId]]);
		const originConsentScopes = new Map<bigint, Snowflake>([[msg.channelId, confirmedId]]);
		const originChannelBySnap = new Map<number, bigint>();
		const targets = new Set<bigint>();
		let createdThreadId: bigint | null = null;
		let createdThreadOwnerId: Snowflake | null = null;
		if (msg.replyTo) targets.add(msg.replyTo.channelId);
		if (msg.messageType === MessageType.THREAD_CREATED) {
			const refRow = this.core.db.query<{ reply_to_channel: bigint | null }, [bigint, bigint]>(
				"SELECT reply_to_channel FROM messages WHERE channel_id = ? AND message_id = ?",
			).get(msg.channelId, msg.messageId);
			if (refRow?.reply_to_channel) {
				createdThreadId = refRow.reply_to_channel;
				targets.add(refRow.reply_to_channel);
			}
		}
		if (msg.forwarded.length > 0) {
			const rawSnaps = this.core.db.query<{ snap_idx: bigint; origin_guild_id: bigint | null; origin_channel_id: bigint | null }, [bigint, bigint]>(
				"SELECT snap_idx, origin_guild_id, origin_channel_id FROM forward_snapshots WHERE channel_id = ? AND message_id = ?",
			).all(msg.channelId, msg.messageId);
			for (const rs of rawSnaps) {
				if (rs.origin_channel_id !== null && (rs.origin_guild_id === null || rs.origin_guild_id.toString() === ctrl.guildId)) {
					originChannelBySnap.set(Number(rs.snap_idx), rs.origin_channel_id);
					targets.add(rs.origin_channel_id);
				}
			}
		}
		for (const f of msg.forwarded) {
			if (f.originChannelId && (f.originGuildId === null || f.originGuildId.toString() === ctrl.guildId)) {
				originChannelBySnap.set(f.index, f.originChannelId);
				targets.add(f.originChannelId);
			}
		}
		for (const id of targets) {
			if (scopes.has(id)) continue;
			const cid = id.toString();
			const ch = snap.readChannels.get(cid) ?? snap.channels.get(cid) ?? (await this.fetchChannelCached(cid));
			if (ch?.id === cid) {
				originConsentScopes.set(id, ch.parent_id ?? ch.id);
				if (createdThreadId === id && ch.owner_id) createdThreadOwnerId = ch.owner_id;
				const check = await this.canCallerReadChannel(ctrl, snap, callerId, ch);
				if (!check.allowed) continue;
				this.syncVerifiedAccessToCore(ctrl, snap, callerId, ch);
				scopes.set(id, check.confirmedParentId);
			} else {
				const chRow = this.core.db.query<{ parent_id: bigint | null; owner_id: bigint | null }, [bigint]>(
					"SELECT parent_id, owner_id FROM channels WHERE channel_id = ?",
				).get(id);
				if (createdThreadId === id && chRow?.owner_id) createdThreadOwnerId = chRow.owner_id.toString();
				originConsentScopes.set(id, chRow?.parent_id ? chRow.parent_id.toString() : cid);
			}
		}
		return { scopes, originConsentScopes, originChannelBySnap, createdThreadId, createdThreadOwnerId };
	}

	async projectMessage(
		msg: HydratedMessage,
		ctrl: GuildControl,
		snap: LiveGuildSnapshot,
		callerId: Snowflake,
		confirmedId: Snowflake,
		resolver?: ReferenceResolver,
	): Promise<ProjectedMessage> {
		const channelId = msg.channelId.toString(), messageId = msg.messageId.toString(), authorId = msg.authorId ? msg.authorId.toString() : null;
		const isBot = this.isBotAuthor(authorId);
		const namesSetting = guildSetting(ctrl, "names"), sizeSetting = guildSetting(ctrl, "size"), replySetting = guildSetting(ctrl, "reply");
		const res = resolver ?? new ReferenceResolver(this, { userId: callerId, guildId: null }, ctrl, snap);
		const curCh = snap.readChannels.get(channelId) ?? snap.channels.get(channelId);
		const curPlace = curCh ? res.channelPlace(ctrl, snap, curCh, confirmedId) : null;

		if (msg.state === "deleted") {
			return {
				id: messageId, ref: msg.ref, jump_url: msg.jumpUrl, channel_id: channelId,
				...(curPlace ? { channel_name: curPlace.name, place: curPlace.place } : {}),
				guild_id: ctrl.guildId, message_type: msg.messageType, timestamp: msg.sentAt, edited_timestamp: null,
				author: null, content: "[deleted]", rendered_content: "[deleted]", references: [],
				mentions: { users: [], roles: [], channels: [], everyone: false },
				deleted: true, redacted: true, pinned: false, forwards: [], attachments: [], embeds: [], reactions: [],
			};
		}

		if (msg.redacted || !this.authorCanBeServed(ctrl, confirmedId, authorId, isBot)) {
			const author: ProjectedAuthor | null = authorId
				? namesSetting === "placeholder" ? { placeholder: hmacPlaceholder(ctrl.salt, channelId, authorId) }
				: namesSetting === "shown" ? { id: authorId, ...this.userName(authorId, ctrl.guildId) } : null : null;
			return {
				id: messageId, ref: msg.ref, jump_url: msg.jumpUrl, channel_id: channelId,
				...(curPlace ? { channel_name: curPlace.name, place: curPlace.place } : {}),
				guild_id: ctrl.guildId, message_type: msg.messageType, timestamp: msg.sentAt, edited_timestamp: null,
				author, content: "", rendered_content: "", references: [],
				mentions: { users: [], roles: [], channels: [], everyone: false },
				redacted: true, ...(sizeSetting === "words" ? { word_count: msg.wordCount } : {}),
				pinned: false, forwards: [], attachments: [], embeds: [], reactions: [],
			};
		}

		const { scopes, originConsentScopes, originChannelBySnap, createdThreadId, createdThreadOwnerId } = await this.referenceScopes(msg, ctrl, snap, callerId, confirmedId);
		// Mirror Discord: a THREAD_CREATED system message in the parent channel for a private/unreadable thread is invisible to non-members.
		if (msg.messageType === MessageType.THREAD_CREATED && createdThreadId !== null && !scopes.has(createdThreadId)) {
			return {
				id: messageId, ref: msg.ref, jump_url: msg.jumpUrl, channel_id: channelId,
				...(curPlace ? { channel_name: curPlace.name, place: curPlace.place } : {}),
				guild_id: ctrl.guildId, message_type: msg.messageType, timestamp: msg.sentAt, edited_timestamp: null,
				author: null, content: "", rendered_content: "", references: [],
				mentions: { users: [], roles: [], channels: [], everyone: false },
				redacted: true, pinned: false, forwards: [], attachments: [], embeds: [], reactions: [],
			};
		}
		let { replyTo, forwarded } = msg;
		if (scopes.size > 1 && (replyTo !== null || forwarded.length > 0)) {
			const ctx = this.readContextFor(ctrl, snap, callerId, new Set(scopes.keys()));
			const resolved = openAround(this.core, ctx, msg.channelId, msg.messageId, { before: 0, after: 0, maxReplies: 0 })?.message;
			if (resolved) { replyTo = resolved.replyTo; forwarded = resolved.forwarded; }
		}

		const forwards: ProjectedForward[] = [];
		for (const fwd of forwarded) {
			const oGuild = fwd.originGuildId?.toString() ?? null;
			const isSameGuild = oGuild === ctrl.guildId || oGuild === null;
			const rawOriginChId = fwd.originChannelId ?? originChannelBySnap.get(fwd.index) ?? null;
			const scope = rawOriginChId ? scopes.get(rawOriginChId) : undefined;
			const sameGuildHidden = isSameGuild && !scope;
			const oCh = sameGuildHidden ? null : (fwd.originChannelId?.toString() ?? null);
			const oMsg = sameGuildHidden ? null : (fwd.originMessageId?.toString() ?? null);
			const oAuth = fwd.originAuthorId?.toString() ?? null;
			let reason = fwd.redacted ? (fwd.redactedReason ?? "consent_withheld") : undefined;
			if (isSameGuild) {
				const consentScope = scope ?? (rawOriginChId ? originConsentScopes.get(rawOriginChId) : undefined) ?? confirmedId;
				if (!oAuth || !this.authorCanBeServed(ctrl, consentScope, oAuth)) reason = "origin_not_sharing";
			} else if (oAuth) {
				let knownMember = this.control.isKnownGuildMember(ctrl.guildId, oAuth);
				if (!knownMember && !this.control.isMemberWithheld(ctrl.guildId, oAuth)) {
					const liveMem = await this.rest.guildMember(ctrl.guildId, oAuth).catch(() => null);
					if (liveMem) knownMember = true;
				}
				if (!this.control.canServeOutsideForwardAuthor(ctrl, confirmedId, oAuth, knownMember)) {
					reason = "origin_not_sharing";
				}
			}
			if (reason) {
				forwards.push({ index: fwd.index, redacted: true, reason });
				continue;
			}
			const originChCheck = oCh ? await res.checkChannel(oGuild ?? ctrl.guildId, oCh) : { accessible: false as const };
			const originRef = oCh && oMsg
				? formatMessageRef(parseSnowflake(oCh), parseSnowflake(oMsg))
				: oCh && originChCheck.accessible && originChCheck.placeInfo
					? originChCheck.placeInfo.ref
					: oCh
						? formatContainerRef(parseSnowflake(oCh), ChannelType.GUILD_TEXT)
						: null;
			const originTs = fwd.sentAt ?? (oMsg ? snowflakeToIso(parseSnowflake(oMsg)) : null);
			const originAuthorInfo = oAuth && originChCheck.ctrl && originChCheck.snap
				? await res.resolveUserDisplay(originChCheck.ctrl, originChCheck.snap, oAuth)
				: oAuth
					? this.userName(oAuth, oGuild ?? ctrl.guildId)
					: {};
			const textChId = sameGuildHidden ? channelId : (oCh ?? channelId);
			const textConfirmedId = sameGuildHidden ? confirmedId : (scope ?? confirmedId);
			const sanitizedFwdContent = fwd.content !== undefined ? this.rewriteMentions(fwd.content, ctrl, textChId, textConfirmedId) : undefined;
			const resolvedFwd = sanitizedFwdContent !== undefined
				? await res.resolveText(sanitizedFwdContent, {
						ctrl: originChCheck.ctrl ?? ctrl,
						snap: originChCheck.snap ?? snap,
						channelId: textChId,
						confirmedId: originChCheck.confirmedParentId ?? textConfirmedId,
					})
				: null;
			const fwdEmbeds = fwd.embeds?.length ? this.sanitizeEmbeds(fwd.embeds, ctrl, textChId, textConfirmedId) : undefined;
			const fwdAttachments = fwd.attachments?.length
				? fwd.attachments.map((a) => ({
						filename: a.filename,
						...(a.contentType ? { content_type: a.contentType } : {}),
						...(a.size !== undefined ? { size: a.size } : {}),
						...(a.description ? { description: this.rewriteMentions(a.description, ctrl, textChId, textConfirmedId) } : {}),
						...(a.url ? { url: a.url } : {}),
						...(a.voice ? { voice: true } : {}),
					}))
				: undefined;
			forwards.push({
				index: fwd.index,
				origin_guild_id: oGuild,
				origin_guild_name: originChCheck.snap?.guild.name ?? (oGuild === ctrl.guildId ? snap.guild.name : null),
				origin_channel_id: oCh,
				origin_channel_name: originChCheck.accessible ? (originChCheck.placeInfo?.name ?? null) : null,
				origin_place: originChCheck.accessible ? (originChCheck.placeInfo?.place ?? null) : null,
				origin_message_id: oMsg,
				origin_ref: originRef,
				origin_timestamp: originTs,
				origin_author_id: oAuth,
				origin_author_display: originAuthorInfo.display ?? (fwd.originAuthorName && fwd.originAuthorName !== "you" ? fwd.originAuthorName : null) ?? fwd.originAuthorName ?? null,
				content: sanitizedFwdContent,
				...(resolvedFwd ? { rendered_content: resolvedFwd.rendered, ...(resolvedFwd.references.length ? { references: resolvedFwd.references } : {}) } : {}),
				...(fwdAttachments ? { attachments: fwdAttachments } : {}),
				...(fwdEmbeds ? { embeds: fwdEmbeds } : {}),
				...(fwd.stickers?.length ? { stickers: fwd.stickers } : {}),
				...(fwd.components?.length ? { components: fwd.components } : {}),
				redacted: false,
			});
		}

		let reply_to: ProjectedReply | undefined;
		const replyScope = replyTo ? scopes.get(replyTo.channelId) : undefined;
		if (replyTo && replyScope) {
			const rAuth = replyTo.authorId?.toString() ?? null;
			const rCid = replyTo.channelId.toString(), rMid = replyTo.messageId.toString();
			const rRef = formatMessageRef(replyTo.channelId, replyTo.messageId);
			const replyChCheck = await res.checkChannel(ctrl.guildId, rCid);
			const replyTs = replyTo.sentAt ?? snowflakeToIso(replyTo.messageId);
			if (!replyTo.redacted && rAuth && this.authorCanBeServed(ctrl, replyScope, rAuth)) {
				let excerpt = replyTo.excerpt ? this.rewriteMentions(replyTo.excerpt, ctrl, rCid, replyScope) : undefined;
				let renderedExcerpt: string | undefined;
				if (replySetting === "none") {
					excerpt = undefined;
				} else if (excerpt) {
					const resolvedEx = await res.resolveText(excerpt, { ctrl, snap, channelId: rCid, confirmedId: replyScope, resolveNestedLinks: false });
					renderedExcerpt = resolvedEx.rendered;
					if (replySetting === "part") {
						if (excerpt.length > 80) excerpt = `${excerpt.slice(0, 79)}…`;
						if (renderedExcerpt.length > 80) renderedExcerpt = `${renderedExcerpt.slice(0, 79)}…`;
					}
				}
				const rUser = await res.resolveUserDisplay(ctrl, snap, rAuth);
				reply_to = {
					ref: rRef,
					channel_id: rCid,
					...(replyChCheck.accessible && replyChCheck.placeInfo ? { channel_name: replyChCheck.placeInfo.name, place: replyChCheck.placeInfo.place } : {}),
					message_id: rMid,
					timestamp: replyTs,
					author_id: rAuth,
					author_display: rUser.display ?? (replyTo.authorName && replyTo.authorName !== "you" ? replyTo.authorName : undefined) ?? replyTo.authorName ?? rAuth,
					...(excerpt ? { excerpt } : {}),
					...(renderedExcerpt ? { rendered_excerpt: renderedExcerpt } : {}),
				};
			} else {
				reply_to = {
					ref: rRef,
					channel_id: rCid,
					...(replyChCheck.accessible && replyChCheck.placeInfo ? { channel_name: replyChCheck.placeInfo.name, place: replyChCheck.placeInfo.place } : {}),
					message_id: rMid,
					redacted: true,
				};
			}
		}

		let rawContent = msg.content;
		const hideCreatedThreadTitle = msg.messageType === MessageType.THREAD_CREATED
			&& !this.canShowThreadTitle(ctrl, confirmedId, createdThreadOwnerId ?? authorId, authorId);
		if (hideCreatedThreadTitle) rawContent = "";
		if (namesSetting === "placeholder" && rawContent.includes("@[redacted]")) {
			const row = this.core.db.query<{ body_zstd: Uint8Array | null }, [bigint, bigint]>("SELECT body_zstd FROM messages WHERE channel_id = ? AND message_id = ?").get(msg.channelId, msg.messageId);
			const rawBody = decompressBody<StoredMessageBody>(row?.body_zstd);
			if (rawBody) rawContent = rawBody.content;
		}

		const sanitizedContent = this.rewriteMentions(rawContent, ctrl, channelId, confirmedId);
		const resolvedText = await res.resolveText(sanitizedContent, { ctrl, snap, channelId, confirmedId });
		if (msg.mentionEveryone) resolvedText.mentions.everyone = true;

		const authorInfo = authorId ? await res.resolveUserDisplay(ctrl, snap, authorId) : {};
		const authorDisplay = authorInfo.display ?? msg.authorName ?? authorId ?? "unknown";

		const systemText = hideCreatedThreadTitle ? "" : resolvedText.rendered;
		const systemEvent = res.describeSystemMessage(
			msg.messageType,
			systemText,
			authorDisplay,
			reply_to && !reply_to.redacted ? { channel_id: reply_to.channel_id, message_id: reply_to.message_id } : undefined,
		);

		const reactions: ProjectedReaction[] = [];
		for (const r of msg.reactions) {
			if (r.mode === "count_only") {
				if (ctrl.policy.memberMode === "all") reactions.push({ emoji: r.emoji, count: r.count, mode: "count_only" });
				continue;
			}
			const vis = r.reactors?.filter((u) => this.authorCanBeServed(ctrl, confirmedId, u.userId.toString())) ?? [];
			if (!vis.length) continue;
			const reactors = await Promise.all(
				vis.map(async (u) => {
					const uid = u.userId.toString();
					const uInfo = await res.resolveUserDisplay(ctrl, snap, uid);
					return { id: uid, display: uInfo.display ?? u.name ?? uid };
				}),
			);
			reactions.push({
				emoji: r.emoji,
				count: vis.length,
				mode: "exact",
				user_ids: vis.map((u) => u.userId.toString()),
				reactors,
			});
		}

		const edits = msg.edits?.length
			? await Promise.all(
					msg.edits.map(async (e) => {
						const clean = this.rewriteMentions(e.content, ctrl, channelId, confirmedId);
						const r = await res.resolveText(clean, { ctrl, snap, channelId, confirmedId, resolveNestedLinks: false });
						return { rev_seq: e.revSeq, edited_at: e.editedAt, content: clean, rendered_content: r.rendered };
					}),
				)
			: undefined;

		return {
			id: messageId,
			ref: msg.ref,
			jump_url: msg.jumpUrl,
			channel_id: channelId,
			...(curPlace ? { channel_name: curPlace.name, place: curPlace.place } : {}),
			guild_id: ctrl.guildId,
			message_type: msg.messageType,
			timestamp: msg.sentAt,
			edited_timestamp: msg.editedAt,
			author: authorId ? { id: authorId, ...authorInfo, display: authorDisplay, ...(isBot ? { bot: true } : {}) } : null,
			content: sanitizedContent,
			rendered_content: resolvedText.rendered,
			references: resolvedText.references,
			mentions: resolvedText.mentions,
			...(systemEvent ? { system_event: systemEvent } : {}),
			redacted: false,
			pinned: msg.pinned,
			...(reply_to ? { reply_to } : {}),
			forwards,
			attachments: msg.attachments.map((a) => ({
				id: a.attachmentId.toString(),
				ref: formatAttachmentRef(msg.channelId, msg.messageId, a.attachmentId),
				filename: a.filename,
				...(a.contentType ? { content_type: a.contentType } : {}),
				...(a.size !== undefined ? { size: a.size } : {}),
				...(a.width !== undefined ? { width: a.width } : {}),
				...(a.height !== undefined ? { height: a.height } : {}),
				...(a.description ? { description: this.rewriteMentions(a.description, ctrl, channelId, confirmedId) } : {}),
				...(a.visualDescription ? { visual_description: a.visualDescription } : {}),
				...(a.transcript ? { transcript: a.transcript } : {}),
				...(a.url ? { url: a.url } : {}),
				...(a.voice ? { voice: true } : {}),
				...(a.durationSecs !== undefined ? { duration_secs: a.durationSecs } : {}),
			})),
			embeds: this.sanitizeEmbeds(msg.embeds, ctrl, channelId, confirmedId),
			...(msg.stickers?.length ? { stickers: msg.stickers } : {}),
			...(msg.components?.length ? { components: msg.components } : {}),
			...(msg.poll ? { poll: this.sanitizePoll(msg.poll, ctrl, channelId, confirmedId) } : {}),
			reactions,
			...(edits ? { edits } : {}),
		};
	}
}
