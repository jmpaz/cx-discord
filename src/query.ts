import {
	couldUserSeeThen,
	evaluateMemberChannelAccess,
	reconstructGuildPermissions,
	type ReconstructedGuildPermissions,
} from "./permissions.ts";
import { buildMatchSnippet, parseDiscordSearchQuery, type HasMediaKind, type SearchSortMode } from "./search-query.ts";
import {
	ChannelType,
	containerNoun,
	discordJumpUrl,
	formatAttachmentRef,
	formatContainerRef,
	formatForwardSnapshotRef,
	formatGuildRef,
	formatMessageRef,
	formatUserRef,
	isDmType,
	isForumType,
	isThreadType,
	MessageFlags,
	MessageType,
	msToMaxSnowflake,
	msToMinSnowflake,
	snowflakeToIso,
	snowflakeToMs,
} from "./snowflake.ts";
import {
	decompressBody,
	DiscordStore,
	MentionKind,
	MessageState,
	type StoredForwardBody,
	type StoredInlineQuote,
	type StoredMessageBody,
} from "./store.ts";
import { canonicalUrl } from "./url.ts";
import { parseEmojiKey, type ComponentWire, type EmbedWire, type EmojiKey, type PollWire, type ServerConsentSettings, type StickerWire } from "./wire.ts";

const OWNER_FULL_BRAND = Symbol("discord-shape.owner-full-manifest");
const DELETED_HISTORY_BRAND = Symbol("discord-shape.deleted-history-grant");

/** Unforgeable capability token authorizing owner-full reads; constructed only by a declarative manifest loader. */
export type OwnerFullGrant = Readonly<{
	kind: "owner_full";
	manifestSource: string;
	[OWNER_FULL_BRAND]: true;
}>;

/** Unforgeable capability token authorizing manager/owner inspection of retained deleted-message history in strict mode while preserving strict channel & author gates. */
export type DeletedHistoryGrant = Readonly<{
	kind: "deleted_history";
	reason: string;
	[DELETED_HISTORY_BRAND]: true;
}>;

export type ReadPolicy = Readonly<{ kind: "strict" }> | OwnerFullGrant;

export function createManifestOwnerGrant(manifestSource: string): OwnerFullGrant {
	if (typeof manifestSource !== "string" || !manifestSource.trim()) {
		throw new Error("manifestSource must be a non-empty string");
	}
	return Object.freeze({
		kind: "owner_full" as const,
		manifestSource: manifestSource.trim(),
		[OWNER_FULL_BRAND]: true as const,
	});
}

export function createDeletedHistoryGrant(reason: string): DeletedHistoryGrant {
	if (typeof reason !== "string" || !reason.trim()) {
		throw new Error("reason must be a non-empty string");
	}
	return Object.freeze({
		kind: "deleted_history" as const,
		reason: reason.trim(),
		[DELETED_HISTORY_BRAND]: true as const,
	});
}

export function isVerifiedOwnerFullGrant(policy: unknown): policy is OwnerFullGrant {
	return Boolean(
		policy
		&& typeof policy === "object"
		&& (policy as Record<PropertyKey, unknown>).kind === "owner_full"
		&& (policy as Record<PropertyKey, unknown>)[OWNER_FULL_BRAND] === true
		&& typeof (policy as Record<PropertyKey, unknown>).manifestSource === "string"
		&& (policy as Record<PropertyKey, unknown>).manifestSource !== "",
	);
}

export function isVerifiedDeletedHistoryGrant(grant: unknown): grant is DeletedHistoryGrant {
	return Boolean(
		grant
		&& typeof grant === "object"
		&& (grant as Record<PropertyKey, unknown>).kind === "deleted_history"
		&& (grant as Record<PropertyKey, unknown>)[DELETED_HISTORY_BRAND] === true
		&& typeof (grant as Record<PropertyKey, unknown>).reason === "string"
		&& (grant as Record<PropertyKey, unknown>).reason !== "",
	);
}

/**
 * Required fail-closed authority context for every read query.
 * Omitting identity, policy, guild scope, or permission flags refuses access rather than revealing data.
 */
export type ReadContext = Readonly<{
	principalUserId: bigint;
	policy: ReadPolicy;
	allowedGuilds: ReadonlySet<bigint>;
	allowDms: boolean;
	enforcePermissions: boolean;
	excludedAccounts: ReadonlySet<bigint>;
	allowedChannels?: ReadonlySet<bigint>;
	atMs?: number;
	includeWithheldStubs?: boolean;
	includeDeletedStubs?: boolean;
	/** Reveals preserved deleted-message bodies & edit/delete history when owner-full or backed by a verified DeletedHistoryGrant. */
	includeDeletedHistory?: boolean;
	deletedHistoryGrant?: DeletedHistoryGrant;
	mineGuilds?: ReadonlySet<bigint>;
}>;

type ReadOptions = {
	principalUserId: bigint;
	allowedGuilds: ReadonlySet<bigint>;
	allowDms?: boolean;
	allowedChannels?: ReadonlySet<bigint>;
	excludedAccounts?: ReadonlySet<bigint>;
	atMs?: number;
	includeWithheldStubs?: boolean;
	includeDeletedStubs?: boolean;
	includeDeletedHistory?: boolean;
	mineGuilds?: ReadonlySet<bigint>;
};

function readScope(opts: ReadOptions) {
	return {
		principalUserId: opts.principalUserId,
		allowedGuilds: opts.allowedGuilds,
		allowDms: opts.allowDms ?? false,
		excludedAccounts: opts.excludedAccounts ?? new Set<bigint>(),
		...(opts.allowedChannels ? { allowedChannels: opts.allowedChannels } : {}),
		...(opts.atMs !== undefined ? { atMs: opts.atMs } : {}),
		...(opts.includeWithheldStubs !== undefined ? { includeWithheldStubs: opts.includeWithheldStubs } : {}),
		...(opts.includeDeletedStubs !== undefined ? { includeDeletedStubs: opts.includeDeletedStubs } : {}),
		...(opts.includeDeletedHistory !== undefined ? { includeDeletedHistory: opts.includeDeletedHistory } : {}),
		...(opts.mineGuilds ? { mineGuilds: opts.mineGuilds } : {}),
	};
}

export function createStrictReadContext(opts: ReadOptions & { deletedHistoryGrant?: DeletedHistoryGrant }): ReadContext {
	return Object.freeze({
		...readScope(opts),
		policy: Object.freeze({ kind: "strict" as const }),
		enforcePermissions: true,
		...(opts.deletedHistoryGrant !== undefined ? { deletedHistoryGrant: opts.deletedHistoryGrant } : {}),
	});
}

export function createManifestOwnerReadContext(opts: ReadOptions & { grant: OwnerFullGrant; enforcePermissions?: boolean }): ReadContext {
	if (!isVerifiedOwnerFullGrant(opts.grant)) {
		throw new Error("Invalid OwnerFullGrant: must be constructed via createManifestOwnerGrant");
	}
	return Object.freeze({
		...readScope(opts),
		policy: opts.grant,
		enforcePermissions: opts.enforcePermissions ?? true,
	});
}

export type CoverageSummary = {
	witnesses: string[];
	complete: boolean;
	reachesStart: boolean;
	reachesHead: boolean;
	gaps: string[];
};

export type PlaceSummary = {
	ref: string;
	channelId: bigint;
	guildId: bigint | null;
	guildRef: string | null;
	guildName: string | null;
	channelType: number;
	noun: string;
	name: string | null;
	topic: string | null;
	parentId: bigint | null;
	parentRef: string | null;
	parentName: string | null;
	parentType: number | null;
	archived: boolean | null;
	createdAt: string;
	messageCount: number;
	threadCount: number;
	firstMessageId: bigint | null;
	firstMessageAt: string | null;
	lastMessageId: bigint | null;
	lastMessageAt: string | null;
	recipients: Array<{ userId: bigint; ref: string; name: string | null }>;
	coverage: CoverageSummary;
};

export type HydratedAttachment = {
	ref: string;
	attachmentId: bigint;
	filename: string;
	contentType?: string;
	size?: number;
	width?: number;
	height?: number;
	description?: string;
	visualDescription?: string;
	transcript?: string;
	retained?: boolean;
	mediaState?: string;
	url?: string;
	proxyUrl?: string;
	durationSecs?: number;
	waveform?: string;
	voice?: boolean;
};

export type HydratedReaction = {
	emoji: EmojiKey;
	emojiKey: string;
	mode: "exact" | "count_only";
	count: number;
	burstCount: number;
	me: boolean;
	countExact: boolean;
	reactors?: Array<{ userId: bigint; ref: string; name: string | null; burst: boolean }>;
};

export type HydratedForwardSnapshot = {
	ref: string;
	index: number;
	originGuildId: bigint | null;
	originChannelId: bigint | null;
	originMessageId: bigint | null;
	originRef: string | null;
	originAuthorId: bigint | null;
	originAuthorName: string | null;
	redacted: boolean;
	redactedReason?: string;
	sentAt?: string;
	content?: string;
	attachments: Array<{ filename: string; contentType?: string; size?: number; description?: string; url?: string; voice?: boolean }>;
	embeds: EmbedWire[];
	stickers: StickerWire[];
	components: ComponentWire[];
};

export type HydratedReplyQuote = {
	ref: string;
	channelId: bigint;
	messageId: bigint;
	authorId?: bigint;
	authorRef?: string;
	authorName?: string;
	sentAt?: string;
	excerpt?: string;
	redacted?: boolean;
	redactedReason?: string;
};

export type HydratedEditRevision = {
	revSeq: number;
	editedAt: string | null;
	observedAt: string;
	content: string;
};

export type HydratedLink = {
	urlKey: string;
	field: string;
	subfield: string;
	passage: string | null;
	otherHolderCount: number;
};

export type HydratedMessage = {
	ref: string;
	jumpUrl: string;
	channelId: bigint;
	messageId: bigint;
	guildId: bigint | null;
	authorId: bigint | null;
	authorRef: string | null;
	authorName: string | null;
	fromMe: boolean;
	messageType: number;
	flags: number;
	sentAtMs: number;
	sentAt: string;
	editedAt: string | null;
	deletedAt?: string | null;
	state: "live" | "deleted" | "withdrawn" | "unchecked_stub";
	pinned: boolean;
	mentionEveryone: boolean;
	content: string;
	wordCount: number;
	redacted: boolean;
	redactedReason?: string;
	authorPlaceholder?: string;
	replyTo?: HydratedReplyQuote;
	forwarded: HydratedForwardSnapshot[];
	attachments: HydratedAttachment[];
	embeds: EmbedWire[];
	stickers: StickerWire[];
	poll?: PollWire;
	components: ComponentWire[];
	mentions: Array<{ kind: "user" | "role" | "channel"; id: bigint; ref?: string; name: string | null }>;
	reactions: HydratedReaction[];
	edits?: HydratedEditRevision[];
	links?: HydratedLink[];
	witnesses: string[];
};

export type OpenAroundResult = {
	place: PlaceSummary;
	message: HydratedMessage;
	before: HydratedMessage[];
	after: HydratedMessage[];
	repliesTotal: number;
	replies: HydratedMessage[];
	links: HydratedLink[];
	incomingCitations: Array<{ sourceChannelId: bigint; sourceMessageId: bigint; ref: string }>;
	coverage: CoverageSummary;
};

export type ContainerPage = {
	place: PlaceSummary;
	starter?: HydratedMessage | null;
	messages: HydratedMessage[];
	total: number;
	hasMore: boolean;
	nextCursorId: bigint | null;
	coverage: CoverageSummary;
};

export type TimelinePage = {
	messages: HydratedMessage[];
	hasMore: boolean;
	nextCursorId: bigint | null;
};

export type PersonMessagesPage = {
	userId: bigint;
	userRef: string;
	name: string | null;
	excluded: boolean;
	messages: HydratedMessage[];
	total: number;
	hasMore: boolean;
};

export type LinkHolder = {
	ref: string;
	channelId: bigint;
	messageId: bigint;
	guildId: bigint | null;
	authorId: bigint | null;
	authorName: string | null;
	containerRef: string;
	containerName: string | null;
	sentAt: string;
	field: string;
	subfield: string;
	passage: string | null;
};

export type LinkHoldersResult = {
	urlKey: string;
	holders: LinkHolder[];
	total: number;
};

export type ChangeEntry = {
	seq: bigint;
	observedAtMs: number;
	observedAt: string;
	kind: string;
	guildId: bigint | null;
	channelId: bigint | null;
	messageId: bigint | null;
	authorId: bigint | null;
	detail: Record<string, unknown> | null;
};

export type ChangesPage = {
	entries: ChangeEntry[];
	nextSeq: bigint;
	hasMore: boolean;
};

export type SearchHit = {
	message: HydratedMessage;
	matchedIn: "message" | "forward";
	containerName: string | null;
	containerRef: string;
	score?: number;
	snippet?: string;
};

export type SearchResult = {
	query: string;
	hits: SearchHit[];
	hasMore: boolean;
	totalHits?: number;
	offset?: number;
	sort?: SearchSortMode;
};

export type SearchOptions = {
	guildId?: bigint | null;
	channelId?: bigint;
	channelIds?: ReadonlySet<bigint>;
	excludeChannelIds?: ReadonlySet<bigint>;
	authorId?: bigint;
	authorIds?: ReadonlySet<bigint>;
	excludeAuthorIds?: ReadonlySet<bigint>;
	mentionUserIds?: ReadonlySet<bigint>;
	excludeMentionUserIds?: ReadonlySet<bigint>;
	mentionEveryone?: boolean | null;
	has?: readonly HasMediaKind[];
	excludeHas?: readonly HasMediaKind[];
	pinned?: boolean | null;
	afterMs?: number;
	beforeMs?: number;
	afterId?: bigint;
	beforeId?: bigint;
	includeForwards?: boolean;
	sort?: SearchSortMode;
	offset?: number;
	limit?: number;
};

type RawMessageRow = {
	channel_id: bigint;
	message_id: bigint;
	guild_id: bigint | null;
	author_id: bigint | null;
	webhook_id: bigint | null;
	message_type: bigint;
	flags: bigint;
	sent_ms: bigint;
	edited_ms: bigint | null;
	deleted_ms?: bigint | null;
	state: bigint;
	pinned: bigint;
	mention_everyone: bigint;
	reply_to_channel: bigint | null;
	reply_to_msg: bigint | null;
	forward_origin_guild: bigint | null;
	forward_origin_channel: bigint | null;
	forward_origin_msg: bigint | null;
	word_count: bigint;
	attachment_count: bigint;
	url_count: bigint;
	reaction_count: bigint;
	current_rev: bigint;
	redacted_placeholder: string | null;
	body_zstd: Uint8Array | null;
};

type RawChannelRow = {
	channel_id: bigint;
	guild_id: bigint | null;
	channel_type: bigint;
	parent_id: bigint | null;
	name: string | null;
	topic: string | null;
	owner_id: bigint | null;
	starter_message_id: bigint | null;
	starter_author_id: bigint | null;
	archived: bigint | null;
	create_ms: bigint | null;
	msg_count: bigint;
	deleted_count: bigint;
	thread_count: bigint;
	first_msg_id: bigint | null;
	last_msg_id: bigint | null;
};

const MENTION_USER_RE = /<@!?([0-9]{1,20})>/g;

export class ReadGate {
	readonly isValid: boolean;
	readonly isStrict: boolean;
	private guildConsentState = new Map<bigint, { state: string; settings: ServerConsentSettings }>();
	private guildPermState = new Map<bigint, ReconstructedGuildPermissions | null>();
	private confirmedChannels = new Map<bigint, Set<bigint>>();
	private guildGrantsLoaded = new Set<bigint>();
	private guildGrantLookups = new Map<bigint, number>();
	private consentGrants = new Map<string, Set<bigint>>(); // `${guildId}:${userId}` -> channelIds
	private consentWithheld = new Map<bigint, Set<bigint>>(); // guildId -> userIds
	private channelParents = new Map<bigint, { guildId: bigint | null; channelType: number; parentId: bigint | null; deleted: boolean }>();
	private channelVisibleCache = new Map<bigint, boolean>();

	constructor(private readonly store: DiscordStore, readonly ctx: ReadContext) {
		const raw = ctx as Partial<ReadContext> | null | undefined;
		const policy = raw?.policy;
		const strictPolicy = Boolean(policy && typeof policy === "object" && policy.kind === "strict");
		const verifiedOwner = isVerifiedOwnerFullGrant(policy);
		this.isStrict = strictPolicy;
		this.isValid = Boolean(
			raw
			&& typeof raw === "object"
			&& typeof raw.principalUserId === "bigint"
			&& raw.allowedGuilds instanceof Set
			&& raw.excludedAccounts instanceof Set
			&& typeof raw.allowDms === "boolean"
			&& typeof raw.enforcePermissions === "boolean"
			&& ((strictPolicy && raw.enforcePermissions === true) || verifiedOwner),
		);
	}

	isExcludedAccount(userId: bigint | null): boolean {
		return userId !== null && Boolean(this.ctx?.excludedAccounts instanceof Set && this.ctx.excludedAccounts.has(userId));
	}

	guildMeta(guildId: bigint): { state: string; settings: ServerConsentSettings } {
		let cached = this.guildConsentState.get(guildId);
		if (!cached) {
			const row = this.store.db.query<{ consent_state: string; settings_json: string | null }, [bigint]>(
				"SELECT consent_state, settings_json FROM guilds WHERE guild_id = ?",
			).get(guildId);
			let settings: ServerConsentSettings = {};
			if (row?.settings_json) {
				try { settings = JSON.parse(row.settings_json) as ServerConsentSettings; } catch {}
			}
			cached = { state: row?.consent_state ?? "pending", settings };
			this.guildConsentState.set(guildId, cached);
		}
		return cached;
	}

	private confirmedChannelOf(channelId: bigint): { guildId: bigint | null; confirmedId: bigint; parentId: bigint | null; channelType: number; deleted: boolean } {
		let info = this.channelParents.get(channelId);
		if (!info) {
			const row = this.store.db.query<{ guild_id: bigint | null; channel_type: bigint; parent_id: bigint | null; deleted: bigint }, [bigint]>(
				"SELECT guild_id, channel_type, parent_id, deleted FROM channels WHERE channel_id = ?",
			).get(channelId);
			info = row
				? { guildId: row.guild_id, channelType: Number(row.channel_type), parentId: row.parent_id, deleted: Number(row.deleted) === 1 }
				: { guildId: null, channelType: 0, parentId: null, deleted: false };
			this.channelParents.set(channelId, info);
		}
		const confirmedId = isThreadType(info.channelType) && info.parentId !== null ? info.parentId : channelId;
		return { guildId: info.guildId, confirmedId, parentId: info.parentId, channelType: info.channelType, deleted: info.deleted };
	}

	canReadChannel(channelId: bigint, guildIdHint?: bigint | null): boolean {
		if (!this.isValid) return false;
		const cached = this.channelVisibleCache.get(channelId);
		if (cached !== undefined) return cached;

		const info = this.confirmedChannelOf(channelId);
		if (info.deleted) return this.cacheCh(channelId, false);
		const guildId = info.guildId ?? guildIdHint ?? null;

		if (guildId === null || isDmType(info.channelType)) {
			if (this.ctx.allowDms !== true) return this.cacheCh(channelId, false);
			if (this.ctx.allowedChannels && !this.ctx.allowedChannels.has(channelId)) return this.cacheCh(channelId, false);
			if (this.ctx.enforcePermissions) {
				const v = couldUserSeeThen(this.store, channelId, this.ctx.principalUserId, this.ctx.atMs ?? Date.now(), {
					dmSelfUserId: this.ctx.principalUserId,
				});
				if (v.verdict !== "visible") return this.cacheCh(channelId, false);
			}
			return this.cacheCh(channelId, true);
		}

		if (!this.ctx.allowedGuilds.has(guildId)) return this.cacheCh(channelId, false);
		if (
			this.ctx.allowedChannels
			&& !this.ctx.allowedChannels.has(channelId)
			&& (info.channelType === ChannelType.PRIVATE_THREAD || !this.ctx.allowedChannels.has(info.confirmedId))
		) {
			return this.cacheCh(channelId, false);
		}

		if (this.isStrict) {
			const meta = this.guildMeta(guildId);
			if (meta.state !== "active" && meta.state !== "inherent") return this.cacheCh(channelId, false);
			if (meta.state === "active" && meta.settings.membership_mode !== "open") {
				let confirmed = this.confirmedChannels.get(guildId);
				if (!confirmed) {
					confirmed = new Set(
						this.store.db.query<{ channel_id: bigint }, [bigint]>(
							"SELECT channel_id FROM guild_confirmed_channels WHERE guild_id = ?",
						).all(guildId).map((r) => r.channel_id),
					);
					this.confirmedChannels.set(guildId, confirmed);
				}
				if (!confirmed.has(info.confirmedId)) return this.cacheCh(channelId, false);
			}
		}

		if (this.ctx.enforcePermissions) {
			if (!this.guildPermState.has(guildId)) {
				this.guildPermState.set(guildId, reconstructGuildPermissions(this.store, guildId, this.ctx.atMs ?? Date.now()));
			}
			const permState = this.guildPermState.get(guildId);
			if (!permState) return this.cacheCh(channelId, false);
			const v = evaluateMemberChannelAccess(this.store, permState, this.ctx.principalUserId, channelId, info.channelType, info.parentId);
			if (v.verdict !== "visible") return this.cacheCh(channelId, false);
		}

		return this.cacheCh(channelId, true);
	}

	private cacheCh(channelId: bigint, value: boolean): boolean {
		this.channelVisibleCache.set(channelId, value);
		return value;
	}

	private isWithheld(guildId: bigint, authorId: bigint): boolean {
		let withheld = this.consentWithheld.get(guildId);
		if (!withheld) {
			withheld = new Set(
				this.store.db.query<{ user_id: bigint }, [bigint]>(
					"SELECT user_id FROM consent_withheld WHERE guild_id = ?",
				).all(guildId).map((r) => r.user_id),
			);
			this.consentWithheld.set(guildId, withheld);
		}
		return withheld.has(authorId);
	}

	private readonly guildMemberCache = new Map<string, boolean>();

	isGuildMember(guildId: bigint, userId: bigint): boolean {
		const key = `${guildId}:${userId}`;
		const cached = this.guildMemberCache.get(key);
		if (cached !== undefined) return cached;
		const epochRow = this.store.db.query<{ present: bigint }, [bigint, bigint]>(
			`SELECT emr.present FROM epoch_member_roles emr
			 JOIN permission_epochs pe ON pe.epoch_id = emr.epoch_id
			 WHERE pe.guild_id = ? AND emr.user_id = ?
			 ORDER BY pe.effective_at_ms DESC, pe.epoch_id DESC LIMIT 1`,
		).get(guildId, userId);
		let member: boolean;
		if (epochRow !== null) {
			member = Number(epochRow.present) === 1;
		} else {
			const ownerRow = this.store.db.query<{ owner_id: bigint | null }, [bigint]>(
				"SELECT owner_id FROM guilds WHERE guild_id = ?",
			).get(guildId);
			member = ownerRow?.owner_id === userId
				|| this.store.db.query("SELECT 1 FROM consent_grants WHERE guild_id = ? AND user_id = ? LIMIT 1").get(guildId, userId) !== null
				|| this.isWithheld(guildId, userId)
				|| this.store.db.query("SELECT 1 FROM guild_nicks WHERE guild_id = ? AND user_id = ? LIMIT 1").get(guildId, userId) !== null;
		}
		this.guildMemberCache.set(key, member);
		return member;
	}

	outsideForwardAuthorBlocked(carrierGuild: bigint | null, carrierChannel: bigint, originAuthor: bigint | null): boolean {
		if (originAuthor === null) return false;
		if (this.isExcludedAccount(originAuthor)) return true;
		if (carrierGuild === null) return false;
		if (this.isWithheld(carrierGuild, originAuthor)) return true;
		if (!this.isGuildMember(carrierGuild, originAuthor)) return false;
		if (!this.isStrict) return false;
		const meta = this.guildMeta(carrierGuild);
		if (meta.state === "inherent" || meta.settings.membership_mode === "open" || meta.settings.membership_mode === "opt_out") {
			return false;
		}
		return !this.authorSharesIn(carrierGuild, carrierChannel, originAuthor);
	}

	private loadGuildGrants(guildId: bigint): void {
		if (this.guildGrantsLoaded.has(guildId)) return;
		this.guildGrantsLoaded.add(guildId);
		for (const r of this.store.db.query<{ user_id: bigint; channel_id: bigint }, [bigint]>(
			"SELECT user_id, channel_id FROM consent_grants WHERE guild_id = ?",
		).all(guildId)) {
			const gk = `${guildId}:${r.user_id}`;
			let set = this.consentGrants.get(gk);
			if (!set) this.consentGrants.set(gk, set = new Set());
			set.add(r.channel_id);
		}
	}

	primeGrants(guildId: bigint, stats: readonly ChannelAuthorStatRow[]): void {
		if (!this.isStrict || this.guildGrantsLoaded.has(guildId) || stats.length < 2) return;
		const meta = this.guildMeta(guildId);
		if (meta.state === "inherent" || meta.settings.membership_mode === "open" || meta.settings.membership_mode === "opt_out") return;
		const prior = this.guildGrantLookups.get(guildId) ?? 0;
		const maxBatched = 4000;
		const seen = new Set<bigint>();
		const requested: bigint[] = [];
		for (const stat of stats) {
			const author = stat.author_key;
			if (author === -1n || Number(stat.webhook_flag) === 1 || author === this.ctx.principalUserId) continue;
			if (seen.has(author) || this.consentGrants.has(`${guildId}:${author}`)) continue;
			seen.add(author);
			requested.push(author);
			if (prior + requested.length > maxBatched) {
				this.loadGuildGrants(guildId);
				return;
			}
		}
		if (requested.length === 0) return;
		const total = prior + requested.length;
		if (total > 400) {
			const sparseRoster = this.store.db.query<{ hit: bigint }, [bigint, number]>(
				"SELECT 1 AS hit FROM consent_grants WHERE guild_id = ? LIMIT 1 OFFSET ?",
			).get(guildId, 2 * total);
			if (!sparseRoster) {
				this.loadGuildGrants(guildId);
				return;
			}
		}
		this.guildGrantLookups.set(guildId, total);
		for (const author of requested) this.consentGrants.set(`${guildId}:${author}`, new Set());
		for (let i = 0; i < requested.length; i += 400) {
			const chunk = requested.slice(i, i + 400);
			const marks = chunk.map(() => "?").join(",");
			for (const row of this.store.db.query<{ user_id: bigint; channel_id: bigint }, bigint[]>(
				`SELECT user_id, channel_id FROM consent_grants WHERE guild_id = ? AND user_id IN (${marks})`,
			).all(guildId, ...chunk)) {
				this.consentGrants.get(`${guildId}:${row.user_id}`)!.add(row.channel_id);
			}
		}
	}

	authorSharesIn(guildId: bigint | null, channelId: bigint, authorId: bigint | null, webhookId: bigint | null = null): boolean {
		if (!this.isValid) return false;
		if (authorId === null) return false;
		if (this.isExcludedAccount(authorId)) return false;
		if (!this.isStrict || guildId === null) return true;
		const meta = this.guildMeta(guildId);
		const isOpen = meta.state === "inherent" || meta.settings.membership_mode === "open";
		const isOptOut = meta.settings.membership_mode === "opt_out";
		if (isOpen || isOptOut) {
			if (!isOpen && webhookId !== null) return false;
			return !this.isWithheld(guildId, authorId);
		}
		if (webhookId !== null) return false;
		if (authorId === this.ctx.principalUserId) return true;

		if (this.isWithheld(guildId, authorId)) return false;

		const gk = `${guildId}:${authorId}`;
		let grants = this.consentGrants.get(gk);
		if (!grants && !this.guildGrantsLoaded.has(guildId)) {
			const lookups = (this.guildGrantLookups.get(guildId) ?? 0) + 1;
			if (lookups > 400) {
				this.loadGuildGrants(guildId);
				grants = this.consentGrants.get(gk);
			} else {
				this.guildGrantLookups.set(guildId, lookups);
				grants = new Set(
					this.store.db.query<{ channel_id: bigint }, [bigint, bigint]>(
						"SELECT channel_id FROM consent_grants WHERE guild_id = ? AND user_id = ?",
					).all(guildId, authorId).map((r) => r.channel_id),
				);
				this.consentGrants.set(gk, grants);
			}
		}
		if (!grants) return false;
		const { confirmedId } = this.confirmedChannelOf(channelId);
		return grants.has(confirmedId) || grants.has(channelId);
	}

	shouldShowDeletedStub(guildId: bigint | null): boolean {
		if (this.ctx.includeDeletedStubs !== undefined) return this.ctx.includeDeletedStubs;
		if (guildId !== null && this.guildMeta(guildId).settings.deleted_messages === "retain_marked") return true;
		return false;
	}

	canRequestDeletedHistory(): boolean {
		if (this.ctx.includeDeletedHistory !== true) return false;
		if (!this.isStrict) return true;
		return isVerifiedDeletedHistoryGrant(this.ctx.deletedHistoryGrant);
	}

	canViewDeletedHistory(row: Pick<RawMessageRow, "channel_id" | "guild_id" | "author_id" | "webhook_id" | "body_zstd">): boolean {
		if (!this.canRequestDeletedHistory()) return false;
		if (this.isExcludedAccount(row.author_id) || row.body_zstd === null) return false;
		if (this.isStrict && !this.authorSharesIn(row.guild_id, row.channel_id, row.author_id, row.webhook_id)) return false;
		return true;
	}

	/** Decides whether a message row should be: "full" (served verbatim), "stub" (redacted placeholder), or "omit". */
	messageDisposition(row: Pick<RawMessageRow, "channel_id" | "guild_id" | "author_id" | "webhook_id" | "state" | "body_zstd"> & Partial<Pick<RawMessageRow, "message_type" | "reply_to_channel">>): "full" | "stub" | "omit" {
		if (!this.isValid) return "omit";
		if (!this.canReadChannel(row.channel_id, row.guild_id)) return "omit";
		if (this.isExcludedAccount(row.author_id)) return "omit";
		if (
			row.message_type !== undefined
			&& Number(row.message_type) === MessageType.THREAD_CREATED
			&& row.reply_to_channel !== null
			&& row.reply_to_channel !== undefined
			&& !this.ctx.allowedChannels
		) {
			const th = this.store.db.query<{ channel_type: bigint }, [bigint]>(
				"SELECT channel_type FROM channels WHERE channel_id = ?",
			).get(row.reply_to_channel);
			if (th && Number(th.channel_type) === ChannelType.PRIVATE_THREAD && !this.canReadChannel(row.reply_to_channel, row.guild_id)) {
				return "omit";
			}
		}
		const st = Number(row.state);
		if (st === MessageState.DELETED) {
			if (this.canViewDeletedHistory(row)) return "full";
			return this.shouldShowDeletedStub(row.guild_id) ? "stub" : "omit";
		}
		if (st === MessageState.WITHDRAWN || st === MessageState.UNCHECKED_STUB) {
			const defaultStubs = this.isStrict;
			return (this.ctx.includeWithheldStubs ?? defaultStubs) ? "stub" : "omit";
		}
		if (!this.authorSharesIn(row.guild_id, row.channel_id, row.author_id, row.webhook_id)) {
			return (this.ctx.includeWithheldStubs ?? true) ? "stub" : "omit";
		}
		return "full";
	}

	canShowThreadTitle(ch: Pick<RawChannelRow, "guild_id" | "channel_id" | "channel_type" | "owner_id" | "starter_author_id">): boolean {
		if (!this.isValid) return false;
		if (!isThreadType(Number(ch.channel_type))) return true;
		if (this.isExcludedAccount(ch.owner_id) || this.isExcludedAccount(ch.starter_author_id)) return false;
		if (!this.isStrict || ch.guild_id === null) return true;
		if (ch.owner_id !== null && !this.authorSharesIn(ch.guild_id, ch.channel_id, ch.owner_id)) return false;
		if (ch.starter_author_id !== null && !this.authorSharesIn(ch.guild_id, ch.channel_id, ch.starter_author_id)) return false;
		return true;
	}

	sanitizeMentionsInText(text: string, guildId: bigint | null, channelId: bigint): string {
		if (!this.isValid) return "[redacted]";
		if (!text.includes("<@")) return text;
		const hasExcluded = Boolean(this.ctx.excludedAccounts.size);
		const strict = this.isStrict && guildId !== null;
		if (!hasExcluded && !strict) return text;
		const settings = guildId !== null ? this.guildMeta(guildId).settings : {};
		if (!hasExcluded && strict && settings.names === "shown") return text;

		return text.replace(MENTION_USER_RE, (whole, rawId: string) => {
			const uid = BigInt(rawId);
			if (this.isExcludedAccount(uid)) return "@[redacted]";
			if (strict && !this.authorSharesIn(guildId, channelId, uid)) return "@[redacted]";
			return whole;
		});
	}
}

function summarizeCoverage(store: DiscordStore, channelId: bigint, minId?: bigint | null, maxId?: bigint | null): CoverageSummary {
	const spans = store.db.query<{
		name: string;
		low_msg_id: bigint;
		high_msg_id: bigint;
		reaches_start: bigint;
		reaches_head: bigint;
		complete: bigint;
		reason: string | null;
	}, [bigint]>(`
		SELECT w.name, cs.low_msg_id, cs.high_msg_id, cs.reaches_start, cs.reaches_head, cs.complete, cs.reason
		FROM coverage_spans cs
		JOIN witnesses w ON w.witness_id = cs.witness_id
		WHERE cs.channel_id = ?
		ORDER BY cs.low_msg_id ASC, cs.high_msg_id DESC
	`).all(channelId);

	const msgWitnesses = store.db.query<{ name: string }, [bigint]>(`
		SELECT w.name
		FROM channel_witnesses cw
		JOIN witnesses w ON w.witness_id = cw.witness_id
		WHERE cw.channel_id = ?
	`).all(channelId).map((r) => r.name);

	const witnesses = [...new Set([...spans.map((s) => s.name), ...msgWitnesses])];
	if (spans.length === 0) {
		return {
			witnesses,
			complete: false,
			reachesStart: false,
			reachesHead: false,
			gaps: witnesses.length ? ["no explicit coverage span recorded; partial history possible"] : ["no witness recorded for this container"],
		};
	}

	const reachesStart = spans.some((s) => Number(s.reaches_start) === 1 && Number(s.complete) === 1);
	const reachesHead = spans.some((s) => Number(s.reaches_head) === 1 && Number(s.complete) === 1);
	const gaps: string[] = [];

	// Merge contiguous complete intervals to detect interior holes
	const completeSpans = spans.filter((s) => Number(s.complete) === 1);
	const partialReasons = [...new Set(spans.filter((s) => Number(s.complete) === 0).map((s) => s.reason).filter((r): r is string => Boolean(r)))];
	for (const r of partialReasons) gaps.push(`incomplete witness span (${r})`);

	if (completeSpans.length === 0) {
		gaps.push("no complete coverage span recorded");
	} else {
		let curHigh = completeSpans[0]!.high_msg_id;
		let interiorGaps = 0;
		for (let i = 1; i < completeSpans.length; i++) {
			const s = completeSpans[i]!;
			if (s.low_msg_id > curHigh + 1n) interiorGaps++;
			if (s.high_msg_id > curHigh) curHigh = s.high_msg_id;
		}
		if (interiorGaps > 0) gaps.push(`${interiorGaps} uncaptured history gap${interiorGaps === 1 ? "" : "s"} between witness spans`);
		if (!reachesStart) gaps.push("earlier messages before the oldest observed span may be missing");
		if (!reachesHead) gaps.push("newer messages after the latest observed span may be missing");
		if (minId != null && completeSpans[0]!.low_msg_id > minId) gaps.push("messages exist earlier than recorded complete coverage");
		if (maxId != null && curHigh < maxId) gaps.push("messages exist newer than recorded complete coverage");
	}

	return {
		witnesses,
		complete: gaps.length === 0 && reachesStart && reachesHead,
		reachesStart,
		reachesHead,
		gaps,
	};
}

function userDisplayName(
	store: DiscordStore,
	userId: bigint | null,
	guildId: bigint | null,
	ctx: ReadContext,
	userCache: Map<bigint, { username: string | null; global_name: string | null } | null>,
	nickCache: Map<string, string | null>,
): string | null {
	if (userId === null) return null;
	if (ctx.principalUserId != null && userId === ctx.principalUserId) return "you";
	if (guildId !== null) {
		const nk = `${guildId}:${userId}`;
		if (!nickCache.has(nk)) {
			const r = store.db.query<{ nick: string | null }, [bigint, bigint]>(
				"SELECT nick FROM guild_nicks WHERE guild_id = ? AND user_id = ?",
			).get(guildId, userId);
			nickCache.set(nk, r?.nick ?? null);
		}
		const nick = nickCache.get(nk);
		if (nick) return nick;
	}
	if (!userCache.has(userId)) {
		const u = store.db.query<{ username: string | null; global_name: string | null }, [bigint]>(
			"SELECT username, global_name FROM users WHERE user_id = ?",
		).get(userId);
		userCache.set(userId, u ?? null);
	}
	const u = userCache.get(userId);
	return u?.global_name ?? u?.username ?? null;
}

type ChannelAuthorStatRow = {
	channel_id: bigint;
	author_key: bigint;
	webhook_flag: bigint;
	live_count: bigint;
	first_msg_id: bigint | null;
	last_msg_id: bigint | null;
};

function sanitizeEmbedList(embeds: readonly EmbedWire[] | undefined, rw: (s: string | undefined) => string | undefined): EmbedWire[] {
	return (embeds ?? []).map((e) => ({
		...e,
		...(e.title !== undefined ? { title: rw(e.title) } : {}),
		...(e.description !== undefined ? { description: rw(e.description) } : {}),
		...(e.author ? { author: { ...e.author, name: rw(e.author.name) ?? e.author.name } } : {}),
		...(e.fields ? { fields: e.fields.map((f) => ({ ...f, name: rw(f.name) ?? "", value: rw(f.value) ?? "" })) } : {}),
		...(e.footer ? { footer: { ...e.footer, text: rw(e.footer.text) ?? "" } } : {}),
	}));
}

function sanitizeComponentList(components: readonly ComponentWire[] | undefined, rw: (s: string | undefined) => string | undefined): ComponentWire[] {
	return (components ?? []).map((c) => ({
		...c,
		...(c.text !== undefined ? { text: rw(c.text) } : {}),
		...(c.label !== undefined ? { label: rw(c.label) } : {}),
		...(c.placeholder !== undefined ? { placeholder: rw(c.placeholder) } : {}),
		...(c.options ? { options: c.options.map((o) => rw(o) ?? "") } : {}),
		...(c.media ? { media: c.media.map((m) => ({ ...m, ...(m.description !== undefined ? { description: rw(m.description) } : {}) })) } : {}),
	}));
}

function computeStatsBounds(
	gate: ReadGate,
	ch: Pick<RawChannelRow, "channel_id" | "guild_id">,
	stats: readonly ChannelAuthorStatRow[],
	strictActiveShared: boolean,
): { messageCount: number; firstMessageId: bigint | null; lastMessageId: bigint | null } {
	if (strictActiveShared && ch.guild_id !== null) gate.primeGrants(ch.guild_id, stats);
	let visCount = 0;
	let visFirst: bigint | null = null;
	let visLast: bigint | null = null;
	for (const s of stats) {
		const authorId = s.author_key === -1n ? null : s.author_key;
		const webhookId = Number(s.webhook_flag) === 1 ? 1n : null;
		const visible = strictActiveShared
			? gate.authorSharesIn(ch.guild_id, ch.channel_id, authorId, webhookId)
			: !gate.isExcludedAccount(authorId);
		if (!visible) continue;
		visCount += Number(s.live_count);
		if (s.first_msg_id !== null && (visFirst === null || s.first_msg_id < visFirst)) visFirst = s.first_msg_id;
		if (s.last_msg_id !== null && (visLast === null || s.last_msg_id > visLast)) visLast = s.last_msg_id;
	}
	return { messageCount: visCount, firstMessageId: visFirst, lastMessageId: visLast };
}

function queryBoundaryIdsForExcluded(
	store: DiscordStore,
	channelId: bigint,
	excludedIds: readonly bigint[],
	includeDeletedStubs: boolean,
): { firstMessageId: bigint | null; lastMessageId: bigint | null } {
	const marks = excludedIds.map(() => "?").join(",");
	const stateFilter = includeDeletedStubs ? "state IN (0, 1)" : "state = 0";
	const first = store.db.query<{ message_id: bigint }, bigint[]>(
		`SELECT message_id FROM messages WHERE channel_id = ? AND ${stateFilter} AND (author_id IS NULL OR author_id NOT IN (${marks})) ORDER BY message_id ASC LIMIT 1`,
	).get(channelId, ...excludedIds)?.message_id ?? null;
	const last = store.db.query<{ message_id: bigint }, bigint[]>(
		`SELECT message_id FROM messages WHERE channel_id = ? AND ${stateFilter} AND (author_id IS NULL OR author_id NOT IN (${marks})) ORDER BY message_id DESC LIMIT 1`,
	).get(channelId, ...excludedIds)?.message_id ?? null;
	return { firstMessageId: first, lastMessageId: last };
}

function loadChannelAuthorStats(store: DiscordStore, channelIds: readonly bigint[]): Map<bigint, ChannelAuthorStatRow[]> | null {
	if (channelIds.length === 0) return new Map();
	try {
		const out = new Map<bigint, ChannelAuthorStatRow[]>();
		for (let i = 0; i < channelIds.length; i += 400) {
			const chunk = channelIds.slice(i, i + 400);
			const marks = chunk.map(() => "?").join(",");
			for (const r of store.db.query<ChannelAuthorStatRow, bigint[]>(
				`SELECT channel_id, author_key, webhook_flag, live_count, first_msg_id, last_msg_id FROM channel_author_stats WHERE channel_id IN (${marks})`,
			).all(...chunk)) {
				let list = out.get(r.channel_id);
				if (!list) out.set(r.channel_id, list = []);
				list.push(r);
			}
		}
		return out;
	} catch {
		return null;
	}
}

export function buildPlaceSummary(
	store: DiscordStore,
	gate: ReadGate,
	ch: RawChannelRow,
	userCache = new Map<bigint, { username: string | null; global_name: string | null } | null>(),
	nickCache = new Map<string, string | null>(),
	excludedCountOverride?: number,
): PlaceSummary {
	const channelType = Number(ch.channel_type);
	const parent = ch.parent_id !== null
		? store.db.query<{ channel_type: bigint; name: string | null }, [bigint]>(
			"SELECT channel_type, name FROM channels WHERE channel_id = ?",
		).get(ch.parent_id)
		: null;
	const guild = ch.guild_id !== null
		? store.db.query<{ name: string }, [bigint]>("SELECT name FROM guilds WHERE guild_id = ?").get(ch.guild_id)
		: null;
	const parentType = parent ? Number(parent.channel_type) : null;

	const rawRecipients = isDmType(channelType)
		? store.db.query<{ user_id: bigint }, [bigint]>("SELECT user_id FROM dm_recipients WHERE channel_id = ?").all(ch.channel_id)
		: [];
	const recipients = rawRecipients
		.filter((r) => !gate.isExcludedAccount(r.user_id))
		.map((r) => ({
			userId: r.user_id,
			ref: formatUserRef(r.user_id),
			name: userDisplayName(store, r.user_id, null, gate.ctx, userCache, nickCache),
		}));

	let messageCount: number;
	let firstMessageId = ch.first_msg_id;
	let lastMessageId = ch.last_msg_id;
	const strictActiveShared = gate.isStrict && ch.guild_id !== null;
	if (strictActiveShared) {
		const statsMap = loadChannelAuthorStats(store, [ch.channel_id]);
		const chStats = statsMap?.get(ch.channel_id);
		if (statsMap !== null && (chStats !== undefined || Number(ch.msg_count) === 0 || Number(ch.msg_count) <= Number(ch.deleted_count))) {
			const b = computeStatsBounds(gate, ch, chStats ?? [], true);
			messageCount = b.messageCount;
			firstMessageId = b.firstMessageId;
			lastMessageId = b.lastMessageId;
		} else {
			const liveRows = store.db.query<{ message_id: bigint; author_id: bigint | null; webhook_id: bigint | null }, [bigint]>(
				"SELECT message_id, author_id, webhook_id FROM messages WHERE channel_id = ? AND state = 0 ORDER BY message_id ASC",
			).all(ch.channel_id);
			let visCount = 0;
			let visFirst: bigint | null = null;
			let visLast: bigint | null = null;
			for (const r of liveRows) {
				if (gate.authorSharesIn(ch.guild_id, ch.channel_id, r.author_id, r.webhook_id)) {
					visCount++;
					if (visFirst === null) visFirst = r.message_id;
					visLast = r.message_id;
				}
			}
			messageCount = visCount;
			firstMessageId = visFirst;
			lastMessageId = visLast;
		}
	} else if (gate.ctx.excludedAccounts?.size && !gate.ctx.includeDeletedStubs) {
		const statsMap = loadChannelAuthorStats(store, [ch.channel_id]);
		const chStats = statsMap?.get(ch.channel_id);
		if (statsMap !== null && (chStats !== undefined || Number(ch.msg_count) === 0 || Number(ch.msg_count) <= Number(ch.deleted_count))) {
			const b = computeStatsBounds(gate, ch, chStats ?? [], false);
			messageCount = b.messageCount;
			firstMessageId = b.firstMessageId;
			lastMessageId = b.lastMessageId;
		} else {
			const ids = [...gate.ctx.excludedAccounts];
			let excludedMsgs = excludedCountOverride ?? 0;
			if (excludedCountOverride === undefined) {
				const marks = ids.map(() => "?").join(",");
				const r = store.db.query<{ n: bigint }, bigint[]>(
					`SELECT COUNT(*) AS n FROM messages WHERE channel_id = ? AND state != 1 AND author_id IN (${marks})`,
				).get(ch.channel_id, ...ids);
				excludedMsgs = Number(r?.n ?? 0n);
			}
			messageCount = Math.max(0, Number(ch.msg_count) - excludedMsgs - Number(ch.deleted_count ?? 0n));
			const bounds = queryBoundaryIdsForExcluded(store, ch.channel_id, ids, false);
			firstMessageId = bounds.firstMessageId;
			lastMessageId = bounds.lastMessageId;
		}
	} else {
		let excludedMsgs = excludedCountOverride ?? 0;
		if (excludedCountOverride === undefined && gate.ctx.excludedAccounts?.size) {
			const ids = [...gate.ctx.excludedAccounts];
			const marks = ids.map(() => "?").join(",");
			const stateFilter = gate.ctx.includeDeletedStubs ? "" : " AND state != 1";
			const r = store.db.query<{ n: bigint }, bigint[]>(
				`SELECT COUNT(*) AS n FROM messages WHERE channel_id = ?${stateFilter} AND author_id IN (${marks})`,
			).get(ch.channel_id, ...ids);
			excludedMsgs = Number(r?.n ?? 0n);
		}
		let hiddenMsgs = excludedMsgs;
		if (!gate.ctx.includeDeletedStubs) {
			hiddenMsgs += Number(ch.deleted_count ?? 0n);
		}
		messageCount = Math.max(0, Number(ch.msg_count) - hiddenMsgs);
		if (gate.ctx.excludedAccounts?.size) {
			const bounds = queryBoundaryIdsForExcluded(store, ch.channel_id, [...gate.ctx.excludedAccounts], Boolean(gate.ctx.includeDeletedStubs));
			firstMessageId = bounds.firstMessageId;
			lastMessageId = bounds.lastMessageId;
		}
	}

	const titleAllowed = gate.canShowThreadTitle(ch);
	const displayName = titleAllowed
		? (ch.name ?? (channelType === ChannelType.DM ? recipients.find((r) => r.userId !== gate.ctx.principalUserId)?.name ?? null : null))
		: "[redacted]";

	return {
		ref: formatContainerRef(ch.channel_id, channelType),
		channelId: ch.channel_id,
		guildId: ch.guild_id,
		guildRef: ch.guild_id !== null ? formatGuildRef(ch.guild_id) : null,
		guildName: guild?.name ?? null,
		channelType,
		noun: containerNoun(channelType, parentType),
		name: displayName,
		topic: ch.topic,
		parentId: ch.parent_id,
		parentRef: ch.parent_id !== null && parentType !== null ? formatContainerRef(ch.parent_id, parentType) : null,
		parentName: parent?.name ?? null,
		parentType,
		archived: ch.archived !== null ? Number(ch.archived) === 1 : null,
		createdAt: new Date(ch.create_ms !== null ? Number(ch.create_ms) : snowflakeToMs(ch.channel_id)).toISOString(),
		messageCount,
		threadCount: Number(ch.thread_count),
		firstMessageId,
		firstMessageAt: firstMessageId !== null ? snowflakeToIso(firstMessageId) : null,
		lastMessageId,
		lastMessageAt: lastMessageId !== null ? snowflakeToIso(lastMessageId) : null,
		recipients,
		coverage: summarizeCoverage(store, ch.channel_id, firstMessageId, lastMessageId),
	};
}

function quoteExcerpt(text: string | undefined, hasAtt: boolean, hasEmbed: boolean, hasFwd: boolean): string | undefined {
	const clean = (text ?? "").replace(/\s+/g, " ").trim();
	if (clean) return clean.length > 140 ? `“${clean.slice(0, 139).trimEnd()}…”` : `“${clean}”`;
	if (hasAtt) return "(attachment)";
	if (hasFwd) return "(forwarded message)";
	if (hasEmbed) return "(embed)";
	return undefined;
}

function groupIdsByChannel(rows: ReadonlyArray<{ channel_id: bigint; message_id: bigint }>): Map<bigint, bigint[]> {
	const out = new Map<bigint, bigint[]>();
	for (const r of rows) {
		let list = out.get(r.channel_id);
		if (!list) out.set(r.channel_id, list = []);
		list.push(r.message_id);
	}
	return out;
}

function queryByChannelMessage<T>(
	store: DiscordStore,
	grouped: ReadonlyMap<bigint, readonly bigint[]>,
	sqlForMarks: (marks: string) => string,
): T[] {
	const out: T[] = [];
	for (const [chId, ids] of grouped) {
		if (ids.length === 0) continue;
		for (let i = 0; i < ids.length; i += 400) {
			const chunk = ids.slice(i, i + 400);
			const marks = chunk.map(() => "?").join(",");
			out.push(...store.db.query<T, bigint[]>(sqlForMarks(marks)).all(chId, ...chunk));
		}
	}
	return out;
}

/** Batch-hydrates a list of message rows with O(log N) clustered (channel_id, message_id) B-tree lookups. */
export function hydrateMessages(
	store: DiscordStore,
	gate: ReadGate,
	rows: readonly RawMessageRow[],
	options: { includeEdits?: boolean; includeLinks?: boolean } = {},
): HydratedMessage[] {
	if (rows.length === 0) return [];
	const userCache = new Map<bigint, { username: string | null; global_name: string | null } | null>();
	const nickCache = new Map<string, string | null>();

	// Filter & classify each row through the unbypassable ReadGate
	const kept: Array<{ row: RawMessageRow; disp: "full" | "stub" }> = [];
	for (const row of rows) {
		const disp = gate.messageDisposition(row);
		if (disp !== "omit") kept.push({ row, disp });
	}
	if (kept.length === 0) return [];

	const fullRows = kept.filter((k) => k.disp === "full").map((k) => k.row);
	const allByChannel = groupIdsByChannel(kept.map((k) => k.row));
	const fullByChannel = groupIdsByChannel(fullRows);
	const attByChannel = groupIdsByChannel(fullRows.filter((r) => Number(r.attachment_count) > 0));
	const fwdByChannel = groupIdsByChannel(fullRows.filter((r) => r.forward_origin_msg !== null || (Number(r.flags) & MessageFlags.HAS_SNAPSHOT) !== 0));
	const reactByChannel = groupIdsByChannel(fullRows.filter((r) => Number(r.reaction_count) > 0));
	const urlByChannel = options.includeLinks ? groupIdsByChannel(fullRows.filter((r) => Number(r.url_count) > 0)) : new Map<bigint, bigint[]>();
	const editByChannel = options.includeEdits ? groupIdsByChannel(fullRows.filter((r) => Number(r.current_rev) > 0)) : new Map<bigint, bigint[]>();

	// Batch load attachments (only for messages with attachment_count > 0, using PK(channel_id, message_id))
	const attByMsg = new Map<bigint, HydratedAttachment[]>();
	if (attByChannel.size > 0) {
		const attRows = queryByChannelMessage<{
			channel_id: bigint; message_id: bigint; attachment_id: bigint; filename: string;
			content_type: string | null; size: bigint | null; width: bigint | null; height: bigint | null;
			description: string | null; url_clean: string | null; proxy_url_clean: string | null;
			duration_secs: number | null; waveform: string | null; voice: bigint;
		}>(store, attByChannel, (marks) => `
			SELECT channel_id, message_id, attachment_id, filename, content_type, size, width, height,
				description, url_clean, proxy_url_clean, duration_secs, waveform, voice
			FROM attachments
			WHERE channel_id = ? AND message_id IN (${marks})
			ORDER BY attachment_id ASC
		`);
		const msgGuildForAtt = new Map(kept.map((k) => [k.row.message_id, k.row.guild_id]));
		for (const a of attRows) {
			let list = attByMsg.get(a.message_id);
			if (!list) attByMsg.set(a.message_id, list = []);
			const rawAlt = a.description?.trim() || undefined;
			const alt = rawAlt ? gate.sanitizeMentionsInText(rawAlt, msgGuildForAtt.get(a.message_id) ?? null, a.channel_id) : undefined;
			list.push({
				ref: formatAttachmentRef(a.channel_id, a.message_id, a.attachment_id),
				attachmentId: a.attachment_id,
				filename: a.filename,
				...(a.content_type ? { contentType: a.content_type } : {}),
				...(a.size !== null ? { size: Number(a.size) } : {}),
				...(a.width !== null ? { width: Number(a.width) } : {}),
				...(a.height !== null ? { height: Number(a.height) } : {}),
				...(alt ? { description: alt } : {}),
				...(a.url_clean ? { url: a.url_clean } : {}),
				...(a.proxy_url_clean ? { proxyUrl: a.proxy_url_clean } : {}),
				...(a.duration_secs !== null ? { durationSecs: a.duration_secs } : {}),
				...(a.waveform ? { waveform: a.waveform } : {}),
				...(Number(a.voice) === 1 ? { voice: true } : {}),
			});
		}
	}

	// Batch load forward snapshots (only for messages carrying forwards, using idx_fs_msg(channel_id, message_id))
	const fwdByMsg = new Map<bigint, HydratedForwardSnapshot[]>();
	if (fwdByChannel.size > 0) {
		const fwdRows = queryByChannelMessage<{
			channel_id: bigint; message_id: bigint; snap_idx: bigint;
			origin_guild_id: bigint | null; origin_channel_id: bigint | null; origin_message_id: bigint | null;
			origin_author_id: bigint | null; state: bigint; body_zstd: Uint8Array | null;
		}>(store, fwdByChannel, (marks) => `SELECT * FROM forward_snapshots WHERE channel_id = ? AND message_id IN (${marks}) ORDER BY snap_idx ASC`);
		const msgGuildForFwd = new Map(kept.map((k) => [k.row.message_id, k.row.guild_id]));
		for (const f of fwdRows) {
			let list = fwdByMsg.get(f.message_id);
			if (!list) fwdByMsg.set(f.message_id, list = []);
			const st = Number(f.state);
			const carrierGuild = msgGuildForFwd.get(f.message_id) ?? null;
			const isOutsideForward =
				f.origin_guild_id !== null
				&& carrierGuild !== null
				&& f.origin_guild_id !== carrierGuild;
			const originAuthorExcluded = gate.isExcludedAccount(f.origin_author_id);
			const sameGuildOriginHidden =
				!isOutsideForward
				&& f.origin_channel_id !== null
				&& (f.origin_guild_id === null || f.origin_guild_id === carrierGuild)
				&& !gate.canReadChannel(f.origin_channel_id, f.origin_guild_id);
			const strictUnknownOrigin =
				!isOutsideForward
				&& gate.isStrict
				&& carrierGuild !== null
				&& (gate.guildMeta(carrierGuild).state === "active" || gate.guildMeta(carrierGuild).state === "inherent")
				&& f.origin_author_id === null
				&& (f.origin_guild_id === null || f.origin_guild_id === carrierGuild);
			const originUnshared = isOutsideForward
				? gate.outsideForwardAuthorBlocked(carrierGuild, f.channel_id, f.origin_author_id)
				: (
					f.origin_author_id !== null
					&& !gate.authorSharesIn(f.origin_guild_id ?? carrierGuild, f.origin_channel_id ?? f.channel_id, f.origin_author_id)
				);
			const redacted =
				st !== MessageState.LIVE
				|| originAuthorExcluded
				|| strictUnknownOrigin
				|| originUnshared
				|| f.body_zstd === null;
			const body = !redacted ? decompressBody<StoredForwardBody>(f.body_zstd) : null;
			const reason = originAuthorExcluded
				? "account_excluded"
				: st === MessageState.UNCHECKED_STUB
					? "budget_unchecked"
					: "consent_withheld";
			const sanitizeGuild = isOutsideForward || sameGuildOriginHidden ? carrierGuild : f.origin_guild_id;
			const sanitizeChannel = isOutsideForward || sameGuildOriginHidden ? f.channel_id : (f.origin_channel_id ?? f.channel_id);
			const fwdRw = (s: string | undefined) => (s === undefined ? undefined : gate.sanitizeMentionsInText(s, sanitizeGuild, sanitizeChannel));
			list.push({
				ref: formatForwardSnapshotRef(f.channel_id, f.message_id, Number(f.snap_idx)),
				index: Number(f.snap_idx),
				originGuildId: f.origin_guild_id,
				originChannelId: sameGuildOriginHidden ? null : f.origin_channel_id,
				originMessageId: sameGuildOriginHidden ? null : f.origin_message_id,
				originRef: !sameGuildOriginHidden && f.origin_channel_id !== null && f.origin_message_id !== null && gate.canReadChannel(f.origin_channel_id, f.origin_guild_id)
					? formatMessageRef(f.origin_channel_id, f.origin_message_id)
					: null,
				originAuthorId: redacted ? null : f.origin_author_id,
				originAuthorName: redacted ? null : (userDisplayName(store, f.origin_author_id, f.origin_guild_id ?? carrierGuild, gate.ctx, userCache, nickCache) ?? body?.origin_author?.global_name ?? body?.origin_author?.username ?? null),
				redacted,
				...(redacted ? { redactedReason: reason } : {}),
				...(body?.sent_at_ms !== undefined ? { sentAt: new Date(body.sent_at_ms).toISOString() } : {}),
				...(body?.content !== undefined ? { content: fwdRw(body.content) } : {}),
				attachments: (body?.attachments ?? []).map((a) => ({
					filename: a.filename,
					...(a.content_type ? { contentType: a.content_type } : {}),
					...(a.size !== undefined ? { size: a.size } : {}),
					...(a.description ? { description: fwdRw(a.description) } : {}),
					...(a.url ? { url: a.url } : {}),
					...(a.voice ? { voice: true } : {}),
				})),
				embeds: sanitizeEmbedList(body?.embeds, fwdRw),
				stickers: body?.stickers ?? [],
				components: sanitizeComponentList(body?.components, fwdRw),
			});
		}
	}

	// Batch load mentions using idx_mentions_msg(channel_id, message_id)
	const mentionsByMsg = new Map<bigint, HydratedMessage["mentions"]>();
	if (fullByChannel.size > 0) {
		const mRows = queryByChannelMessage<{ target_kind: bigint; target_id: bigint; channel_id: bigint; message_id: bigint }>(
			store, fullByChannel, (marks) => `SELECT target_kind, target_id, channel_id, message_id FROM mentions WHERE channel_id = ? AND message_id IN (${marks})`,
		);
		const msgGuild = new Map(kept.map((k) => [k.row.message_id, k.row.guild_id]));
		for (const m of mRows) {
			const kindNum = Number(m.target_kind);
			const gId = msgGuild.get(m.message_id) ?? null;
			if (kindNum === MentionKind.USER) {
				if (gate.isExcludedAccount(m.target_id)) continue;
				if (gate.isStrict && gId !== null && !gate.authorSharesIn(gId, m.channel_id, m.target_id)) {
					if (gate.guildMeta(gId).settings.names !== "shown") continue;
				}
				let list = mentionsByMsg.get(m.message_id);
				if (!list) mentionsByMsg.set(m.message_id, list = []);
				list.push({
					kind: "user",
					id: m.target_id,
					ref: formatUserRef(m.target_id),
					name: userDisplayName(store, m.target_id, gId, gate.ctx, userCache, nickCache),
				});
			} else if (kindNum === MentionKind.CHANNEL) {
				if (!gate.canReadChannel(m.target_id, gId)) continue;
				const ch = store.db.query<{ channel_type: bigint; name: string | null }, [bigint]>(
					"SELECT channel_type, name FROM channels WHERE channel_id = ?",
				).get(m.target_id);
				let list = mentionsByMsg.get(m.message_id);
				if (!list) mentionsByMsg.set(m.message_id, list = []);
				list.push({
					kind: "channel",
					id: m.target_id,
					ref: formatContainerRef(m.target_id, ch ? Number(ch.channel_type) : 0),
					name: ch?.name ?? null,
				});
			} else {
				const role = gId !== null
					? store.db.query<{ name: string }, [bigint, bigint]>(
						"SELECT er.name FROM epoch_roles er JOIN permission_epochs pe ON pe.epoch_id = er.epoch_id WHERE pe.guild_id = ? AND er.role_id = ? ORDER BY pe.effective_at_ms DESC LIMIT 1",
					).get(gId, m.target_id)
					: null;
				let list = mentionsByMsg.get(m.message_id);
				if (!list) mentionsByMsg.set(m.message_id, list = []);
				list.push({ kind: "role", id: m.target_id, name: role?.name ?? null });
			}
		}
	}

	// Batch load reactions (only for messages with reaction_count > 0, using PK(channel_id, message_id))
	const reactByMsg = new Map<bigint, HydratedReaction[]>();
	if (reactByChannel.size > 0) {
		const metaRows = queryByChannelMessage<{
			channel_id: bigint; message_id: bigint; emoji_key: string; mode: bigint; count: bigint; burst_count: bigint; me: bigint;
		}>(store, reactByChannel, (marks) => `SELECT * FROM reactions_meta WHERE channel_id = ? AND message_id IN (${marks})`);
		const exactByChannel = groupIdsByChannel(metaRows.filter((rm) => Number(rm.mode) === 1));
		const userRows = exactByChannel.size > 0
			? queryByChannelMessage<{ message_id: bigint; emoji_key: string; user_id: bigint; burst: bigint }>(
				store, exactByChannel, (marks) => `SELECT message_id, emoji_key, user_id, burst FROM reaction_users WHERE channel_id = ? AND message_id IN (${marks})`,
			)
			: [];

		const usersByKey = new Map<string, Array<{ userId: bigint; burst: boolean }>>();
		for (const r of userRows) {
			if (gate.isExcludedAccount(r.user_id)) continue;
			const k = `${r.message_id}\0${r.emoji_key}`;
			let list = usersByKey.get(k);
			if (!list) usersByKey.set(k, list = []);
			list.push({ userId: r.user_id, burst: Number(r.burst) === 1 });
		}
		const msgGuild = new Map(kept.map((k) => [k.row.message_id, k.row.guild_id]));
		const hasExcluded = Boolean(gate.ctx.excludedAccounts?.size);

		for (const rm of metaRows) {
			const exact = Number(rm.mode) === 1;
			const gId = msgGuild.get(rm.message_id) ?? null;
			if (exact) {
				const reactorsRaw = usersByKey.get(`${rm.message_id}\0${rm.emoji_key}`) ?? [];
				const visibleReactors = reactorsRaw.filter(
					(u) => !gate.isExcludedAccount(u.userId) && (gId === null || !gate.isStrict || gate.authorSharesIn(gId, rm.channel_id, u.userId)),
				);
				if (visibleReactors.length === 0) continue;
				let list = reactByMsg.get(rm.message_id);
				if (!list) reactByMsg.set(rm.message_id, list = []);
				list.push({
					emoji: parseEmojiKey(rm.emoji_key),
					emojiKey: rm.emoji_key,
					mode: "exact",
					count: visibleReactors.length,
					burstCount: visibleReactors.filter((u) => u.burst).length,
					me: gate.ctx.principalUserId != null && visibleReactors.some((u) => u.userId === gate.ctx.principalUserId),
					countExact: true,
					reactors: visibleReactors.map((u) => ({
						userId: u.userId,
						ref: formatUserRef(u.userId),
						name: userDisplayName(store, u.userId, gId, gate.ctx, userCache, nickCache),
						burst: u.burst,
					})),
				});
			} else {
				let list = reactByMsg.get(rm.message_id);
				if (!list) reactByMsg.set(rm.message_id, list = []);
				list.push({
					emoji: parseEmojiKey(rm.emoji_key),
					emojiKey: rm.emoji_key,
					mode: "count_only",
					count: Number(rm.count),
					burstCount: Number(rm.burst_count),
					me: Number(rm.me) === 1,
					countExact: !hasExcluded,
				});
			}
		}
	}

	// Batch load reply targets (using PK(channel_id, message_id) where reply_to_channel is known) + inline quotes ONLY for unresolved replies
	const replyTargets = new Map<bigint, RawMessageRow>();
	const replyPairsByCh = new Map<bigint, Set<bigint>>();
	for (const r of fullRows) {
		if (r.reply_to_msg !== null && r.reply_to_channel !== null) {
			let set = replyPairsByCh.get(r.reply_to_channel);
			if (!set) replyPairsByCh.set(r.reply_to_channel, set = new Set());
			set.add(r.reply_to_msg);
		}
	}
	if (replyPairsByCh.size > 0) {
		const groupedTargets = new Map<bigint, bigint[]>([...replyPairsByCh.entries()].map(([c, s]) => [c, [...s]]));
		for (const r of queryByChannelMessage<RawMessageRow>(store, groupedTargets, (marks) => `SELECT * FROM messages WHERE channel_id = ? AND message_id IN (${marks})`)) {
			replyTargets.set(r.message_id, r);
		}
	}
	const inlineQuotes = new Map<bigint, { target_author_id: bigint | null; target_guild_id: bigint | null; target_channel_id: bigint; target_message_id: bigint; body_zstd: Uint8Array | null }>();
	const unresolvedReplies = groupIdsByChannel(fullRows.filter((r) => r.reply_to_msg !== null && !replyTargets.has(r.reply_to_msg)));
	if (unresolvedReplies.size > 0) {
		for (const iq of queryByChannelMessage<{
			message_id: bigint; target_channel_id: bigint; target_message_id: bigint; target_guild_id: bigint | null; target_author_id: bigint | null; body_zstd: Uint8Array | null;
		}>(store, unresolvedReplies, (marks) => `SELECT message_id, target_channel_id, target_message_id, target_guild_id, target_author_id, body_zstd FROM inline_quotes WHERE channel_id = ? AND message_id IN (${marks})`)) {
			inlineQuotes.set(iq.message_id, iq);
		}
	}

	// Batch load witnesses using PK(channel_id, message_id, witness_id)
	const witByMsg = new Map<bigint, string[]>();
	if (allByChannel.size > 0) {
		for (const r of queryByChannelMessage<{ message_id: bigint; name: string }>(store, allByChannel, (marks) => `
			SELECT mw.message_id, w.name FROM message_witnesses mw
			JOIN witnesses w ON w.witness_id = mw.witness_id
			WHERE mw.channel_id = ? AND mw.message_id IN (${marks})
		`)) {
			let list = witByMsg.get(r.message_id);
			if (!list) witByMsg.set(r.message_id, list = []);
			list.push(r.name);
		}
	}

	// Optional edit revision history (only for messages with current_rev > 0, using PK(channel_id, message_id, rev_seq))
	const editsByMsg = new Map<bigint, HydratedEditRevision[]>();
	if (editByChannel.size > 0) {
		const msgMetaForEdits = new Map(kept.map((k) => [k.row.message_id, { guildId: k.row.guild_id, channelId: k.row.channel_id }]));
		for (const rev of queryByChannelMessage<{ message_id: bigint; rev_seq: bigint; edited_ms: bigint | null; observed_ms: bigint; body_zstd: Uint8Array | null }>(
			store, editByChannel, (marks) => `SELECT message_id, rev_seq, edited_ms, observed_ms, body_zstd FROM message_revisions WHERE channel_id = ? AND message_id IN (${marks}) ORDER BY message_id, edited_ms, rev_seq`,
		)) {
			const b = decompressBody<StoredMessageBody>(rev.body_zstd);
			if (!b) continue;
			const meta = msgMetaForEdits.get(rev.message_id);
			let list = editsByMsg.get(rev.message_id);
			if (!list) editsByMsg.set(rev.message_id, list = []);
			list.push({
				revSeq: Number(rev.rev_seq),
				editedAt: rev.edited_ms !== null ? new Date(Number(rev.edited_ms)).toISOString() : null,
				observedAt: new Date(Number(rev.observed_ms)).toISOString(),
				content: gate.sanitizeMentionsInText(b.content, meta?.guildId ?? null, meta?.channelId ?? 0n),
			});
		}
	}

	// Optional links (only for messages with url_count > 0, using idx_urls_msg(channel_id, message_id))
	const linksByMsg = new Map<bigint, HydratedLink[]>();
	if (urlByChannel.size > 0) {
		const urlRows = queryByChannelMessage<{ url_key: string; message_id: bigint; field: string; subfield: string; passage: string | null }>(
			store, urlByChannel, (marks) => `SELECT url_key, message_id, field, subfield, passage FROM urls WHERE channel_id = ? AND message_id IN (${marks})`,
		);
		const distinctKeys = [...new Set(urlRows.map((u) => u.url_key))];
		const countsByKey = new Map<string, number>();
		for (const key of distinctKeys) {
			countsByKey.set(key, countVisibleLinkHolders(store, gate, key));
		}
		for (const u of urlRows) {
			let list = linksByMsg.get(u.message_id);
			if (!list) linksByMsg.set(u.message_id, list = []);
			list.push({
				urlKey: u.url_key,
				field: u.field,
				subfield: u.subfield,
				passage: u.passage,
				otherHolderCount: Math.max(0, (countsByKey.get(u.url_key) ?? 1) - 1),
			});
		}
	}

	return kept.map(({ row, disp }): HydratedMessage => {
		const ref = formatMessageRef(row.channel_id, row.message_id);
		const jumpUrl = discordJumpUrl(row.guild_id, row.channel_id, row.message_id);
		const stNum = Number(row.state);
		const state = stNum === MessageState.DELETED ? "deleted" : stNum === MessageState.WITHDRAWN ? "withdrawn" : stNum === MessageState.UNCHECKED_STUB ? "unchecked_stub" : "live";
		const sentAtMs = Number(row.sent_ms);
		const sentAt = new Date(sentAtMs).toISOString();
		const fromMe = gate.ctx.principalUserId != null && row.author_id === gate.ctx.principalUserId;

		if (disp === "stub") {
			const settings = row.guild_id !== null ? gate.guildMeta(row.guild_id).settings : {};
			const showName = settings.names === "shown" && !gate.isExcludedAccount(row.author_id);
			const authorName = showName ? userDisplayName(store, row.author_id, row.guild_id, gate.ctx, userCache, nickCache) : null;
			return {
				ref,
				jumpUrl,
				channelId: row.channel_id,
				messageId: row.message_id,
				guildId: row.guild_id,
				authorId: showName ? row.author_id : null,
				authorRef: showName && row.author_id !== null ? formatUserRef(row.author_id) : null,
				authorName,
				fromMe: false,
				messageType: Number(row.message_type),
				flags: 0,
				sentAtMs,
				sentAt,
				editedAt: null,
				...(state === "deleted" ? { deletedAt: row.deleted_ms != null ? new Date(Number(row.deleted_ms)).toISOString() : null } : {}),
				state,
				pinned: false,
				mentionEveryone: false,
				content: state === "deleted" ? "[deleted]" : "[redacted]",
				wordCount: settings.size === "hidden" ? 0 : Number(row.word_count),
				redacted: true,
				redactedReason: state === "deleted" ? "deleted" : state === "unchecked_stub" ? "budget_unchecked" : "consent_withheld",
				...(row.redacted_placeholder ? { authorPlaceholder: row.redacted_placeholder } : {}),
				forwarded: [],
				attachments: [],
				embeds: [],
				stickers: [],
				components: [],
				mentions: [],
				reactions: [],
				witnesses: witByMsg.get(row.message_id) ?? [],
			};
		}

		const body = decompressBody<StoredMessageBody>(row.body_zstd) ?? { content: "" };
		const sanitizedContent = gate.sanitizeMentionsInText(body.content, row.guild_id, row.channel_id);
		const authorName = userDisplayName(store, row.author_id, row.guild_id, gate.ctx, userCache, nickCache);

		let replyTo: HydratedReplyQuote | undefined;
		if (row.reply_to_msg !== null && row.reply_to_channel !== null) {
			const targetRef = formatMessageRef(row.reply_to_channel, row.reply_to_msg);
			const target = replyTargets.get(row.reply_to_msg);
			if (target) {
				const tDisp = gate.messageDisposition(target);
				if (tDisp === "full") {
					const tBody = decompressBody<StoredMessageBody>(target.body_zstd);
					const tText = tBody ? gate.sanitizeMentionsInText(tBody.content, target.guild_id, target.channel_id) : "";
					replyTo = {
						ref: targetRef,
						channelId: target.channel_id,
						messageId: target.message_id,
						...(target.author_id !== null ? { authorId: target.author_id, authorRef: formatUserRef(target.author_id) } : {}),
						authorName: userDisplayName(store, target.author_id, target.guild_id, gate.ctx, userCache, nickCache) ?? undefined,
						sentAt: new Date(Number(target.sent_ms)).toISOString(),
						excerpt: quoteExcerpt(tText, false, Boolean(tBody?.embeds?.length), target.forward_origin_msg !== null),
					};
				} else {
					const excluded = gate.isExcludedAccount(target.author_id);
					replyTo = {
						ref: targetRef,
						channelId: target.channel_id,
						messageId: target.message_id,
						redacted: true,
						redactedReason: excluded ? "account_excluded" : Number(target.state) === MessageState.DELETED ? "deleted" : "consent_withheld",
					};
				}
			} else {
				const iq = inlineQuotes.get(row.message_id);
				if (
					iq
					&& iq.body_zstd
					&& !gate.isExcludedAccount(iq.target_author_id)
					&& gate.canReadChannel(iq.target_channel_id, iq.target_guild_id)
					&& gate.authorSharesIn(iq.target_guild_id, iq.target_channel_id, iq.target_author_id)
				) {
					const parsed = decompressBody<StoredInlineQuote>(iq.body_zstd);
					replyTo = {
						ref: targetRef,
						channelId: iq.target_channel_id,
						messageId: iq.target_message_id,
						...(iq.target_author_id !== null ? { authorId: iq.target_author_id, authorRef: formatUserRef(iq.target_author_id) } : {}),
						authorName: userDisplayName(store, iq.target_author_id, iq.target_guild_id, gate.ctx, userCache, nickCache) ?? parsed?.author?.global_name ?? parsed?.author?.username ?? undefined,
						...(parsed?.sent_at_ms !== undefined ? { sentAt: new Date(parsed.sent_at_ms).toISOString() } : {}),
						excerpt: parsed?.content ? quoteExcerpt(gate.sanitizeMentionsInText(parsed.content, iq.target_guild_id, iq.target_channel_id), false, false, false) : undefined,
					};
				} else {
					replyTo = {
						ref: targetRef,
						channelId: row.reply_to_channel,
						messageId: row.reply_to_msg,
						redacted: iq ? true : undefined,
						redactedReason: iq && gate.isExcludedAccount(iq.target_author_id) ? "account_excluded" : undefined,
					};
				}
			}
		}

		const rw = (s: string | undefined) => (s === undefined ? undefined : gate.sanitizeMentionsInText(s, row.guild_id, row.channel_id));
		const sanitizedEmbeds: EmbedWire[] = sanitizeEmbedList(body.embeds, rw);
		const sanitizedComponents: ComponentWire[] = sanitizeComponentList(body.components, rw);
		const sanitizedPoll: PollWire | undefined = body.poll
			? {
				...body.poll,
				question: rw(body.poll.question) ?? body.poll.question,
				options: body.poll.options.map((o) => ({ ...o, text: rw(o.text) ?? o.text })),
			}
			: undefined;

		return {
			ref,
			jumpUrl,
			channelId: row.channel_id,
			messageId: row.message_id,
			guildId: row.guild_id,
			authorId: row.author_id,
			authorRef: row.author_id !== null ? formatUserRef(row.author_id) : null,
			authorName,
			fromMe,
			messageType: Number(row.message_type),
			flags: Number(row.flags),
			sentAtMs,
			sentAt,
			editedAt: row.edited_ms !== null ? new Date(Number(row.edited_ms)).toISOString() : null,
			...(state === "deleted" ? { deletedAt: row.deleted_ms != null ? new Date(Number(row.deleted_ms)).toISOString() : null } : {}),
			state,
			pinned: Number(row.pinned) === 1,
			mentionEveryone: Number(row.mention_everyone) === 1,
			content: sanitizedContent,
			wordCount: Number(row.word_count),
			redacted: false,
			...(replyTo ? { replyTo } : {}),
			forwarded: fwdByMsg.get(row.message_id) ?? [],
			attachments: attByMsg.get(row.message_id) ?? [],
			embeds: sanitizedEmbeds,
			stickers: body.stickers ?? [],
			...(sanitizedPoll ? { poll: sanitizedPoll } : {}),
			components: sanitizedComponents,
			mentions: mentionsByMsg.get(row.message_id) ?? [],
			reactions: reactByMsg.get(row.message_id) ?? [],
			...(options.includeEdits ? { edits: editsByMsg.get(row.message_id) ?? [] } : {}),
			...(options.includeLinks ? { links: linksByMsg.get(row.message_id) ?? [] } : {}),
			witnesses: witByMsg.get(row.message_id) ?? [],
		};
	});
}

function countVisibleLinkHolders(store: DiscordStore, gate: ReadGate, urlKey: string): number {
	const rows = store.db.query<{ channel_id: bigint; message_id: bigint; guild_id: bigint | null; author_id: bigint | null }, [string]>(
		"SELECT DISTINCT channel_id, message_id, guild_id, author_id FROM urls WHERE url_key = ?",
	).all(urlKey);
	let count = 0;
	for (const r of rows) {
		if (!gate.canReadChannel(r.channel_id, r.guild_id)) continue;
		if (gate.isExcludedAccount(r.author_id)) continue;
		if (!gate.authorSharesIn(r.guild_id, r.channel_id, r.author_id)) continue;
		count++;
	}
	return count;
}

/** 1. List visible containers ordered by last_msg_id (snowflake). O(limit) via idx_channels_last / idx_channels_guild when bounded. */
export function listPlaces(
	store: DiscordStore,
	ctx: ReadContext,
	opts: { guildId?: bigint | null; channelIds?: readonly bigint[]; includeCategories?: boolean; order?: "newest" | "oldest"; limit?: number; offset?: number } = {},
): PlaceSummary[] {
	const gate = new ReadGate(store, ctx);
	if (!gate.isValid) return [];
	const oldest = opts.order === "oldest";
	const orderClause = oldest ? "(last_msg_id IS NULL), last_msg_id ASC, channel_id ASC" : "last_msg_id DESC, channel_id ASC";
	const where: string[] = ["deleted = 0"];
	const params: bigint[] = [];
	if (!opts.includeCategories) where.push("channel_type != 4");
	if (opts.guildId !== undefined) {
		if (opts.guildId === null) where.push("guild_id IS NULL");
		else { where.push("guild_id = ?"); params.push(opts.guildId); }
	}
	const offset = Math.max(0, opts.offset ?? 0);
	const stopAt = opts.limit !== undefined ? offset + opts.limit : Number.POSITIVE_INFINITY;
	const selectCols =
		"channel_id, guild_id, channel_type, parent_id, name, topic, owner_id, starter_message_id, starter_author_id, archived, create_ms, msg_count, deleted_count, thread_count, first_msg_id, last_msg_id";

	const needsVisibleOrder = gate.isStrict || Boolean(ctx.excludedAccounts?.size);
	const precomputedBounds = new Map<bigint, { messageCount: number; firstMessageId: bigint | null; lastMessageId: bigint | null }>();

	const computeBatchVisibleBounds = (batch: readonly RawChannelRow[]) => {
		if (batch.length === 0) return;
		const statsMap = !gate.ctx.includeDeletedStubs ? loadChannelAuthorStats(store, batch.map((c) => c.channel_id)) : null;
		if (gate.isStrict && statsMap !== null) {
			const byGuild = new Map<bigint, ChannelAuthorStatRow[]>();
			for (const ch of batch) {
				if (ch.guild_id === null) continue;
				const chStats = statsMap.get(ch.channel_id);
				if (!chStats?.length) continue;
				let list = byGuild.get(ch.guild_id);
				if (!list) byGuild.set(ch.guild_id, list = []);
				list.push(...chStats);
			}
			for (const [gid, guildStats] of byGuild) gate.primeGrants(gid, guildStats);
		}
		const excludedIds = ctx.excludedAccounts?.size ? [...ctx.excludedAccounts] : [];
		for (const ch of batch) {
			const strictGuild = gate.isStrict && ch.guild_id !== null;
			if (strictGuild) {
				const chStats = statsMap?.get(ch.channel_id);
				if (statsMap !== null && (chStats !== undefined || Number(ch.msg_count) === 0 || Number(ch.msg_count) <= Number(ch.deleted_count))) {
					precomputedBounds.set(ch.channel_id, computeStatsBounds(gate, ch, chStats ?? [], true));
				} else {
					const liveRows = store.db.query<{ message_id: bigint; author_id: bigint | null; webhook_id: bigint | null }, [bigint]>(
						"SELECT message_id, author_id, webhook_id FROM messages WHERE channel_id = ? AND state = 0 ORDER BY message_id ASC",
					).all(ch.channel_id);
					let visCount = 0;
					let visFirst: bigint | null = null;
					let visLast: bigint | null = null;
					for (const r of liveRows) {
						if (gate.authorSharesIn(ch.guild_id, ch.channel_id, r.author_id, r.webhook_id)) {
							visCount++;
							if (visFirst === null) visFirst = r.message_id;
							visLast = r.message_id;
						}
					}
					precomputedBounds.set(ch.channel_id, { messageCount: visCount, firstMessageId: visFirst, lastMessageId: visLast });
				}
			} else if (excludedIds.length > 0 && !gate.ctx.includeDeletedStubs && statsMap !== null) {
				const chStats = statsMap.get(ch.channel_id);
				if (chStats !== undefined || Number(ch.msg_count) === 0 || Number(ch.msg_count) <= Number(ch.deleted_count)) {
					precomputedBounds.set(ch.channel_id, computeStatsBounds(gate, ch, chStats ?? [], false));
				} else {
					const marks = excludedIds.map(() => "?").join(",");
					const exCnt = Number(store.db.query<{ n: bigint }, bigint[]>(
						`SELECT COUNT(*) AS n FROM messages WHERE channel_id = ? AND state != 1 AND author_id IN (${marks})`,
					).get(ch.channel_id, ...excludedIds)?.n ?? 0n);
					const bounds = queryBoundaryIdsForExcluded(store, ch.channel_id, excludedIds, false);
					precomputedBounds.set(ch.channel_id, {
						messageCount: Math.max(0, Number(ch.msg_count) - exCnt - Number(ch.deleted_count ?? 0n)),
						firstMessageId: bounds.firstMessageId,
						lastMessageId: bounds.lastMessageId,
					});
				}
			} else if (excludedIds.length > 0) {
				const marks = excludedIds.map(() => "?").join(",");
				const stateFilter = gate.ctx.includeDeletedStubs ? "" : " AND state != 1";
				const exCnt = Number(store.db.query<{ n: bigint }, bigint[]>(
					`SELECT COUNT(*) AS n FROM messages WHERE channel_id = ?${stateFilter} AND author_id IN (${marks})`,
				).get(ch.channel_id, ...excludedIds)?.n ?? 0n);
				const hidden = exCnt + (gate.ctx.includeDeletedStubs ? 0 : Number(ch.deleted_count ?? 0n));
				const bounds = queryBoundaryIdsForExcluded(store, ch.channel_id, excludedIds, Boolean(gate.ctx.includeDeletedStubs));
				precomputedBounds.set(ch.channel_id, {
					messageCount: Math.max(0, Number(ch.msg_count) - hidden),
					firstMessageId: bounds.firstMessageId,
					lastMessageId: bounds.lastMessageId,
				});
			} else {
				const hidden = gate.ctx.includeDeletedStubs ? 0 : Number(ch.deleted_count ?? 0n);
				precomputedBounds.set(ch.channel_id, {
					messageCount: Math.max(0, Number(ch.msg_count) - hidden),
					firstMessageId: ch.first_msg_id,
					lastMessageId: ch.last_msg_id,
				});
			}
		}
	};

	const compareChannelsByLast = (a: RawChannelRow, b: RawChannelRow, al: bigint | null, bl: bigint | null): number => {
		if (al !== bl) {
			if (al === null) return 1;
			if (bl === null) return -1;
			return oldest ? (al < bl ? -1 : 1) : (al > bl ? -1 : 1);
		}
		return a.channel_id < b.channel_id ? -1 : a.channel_id > b.channel_id ? 1 : 0;
	};

	const visibleRaw: RawChannelRow[] = [];
	if (opts.channelIds !== undefined) {
		const uniqIds = [...new Set(opts.channelIds)];
		if (uniqIds.length === 0) return [];
		const fetched: RawChannelRow[] = [];
		for (let i = 0; i < uniqIds.length; i += 400) {
			const chunk = uniqIds.slice(i, i + 400);
			const marks = chunk.map(() => "?").join(",");
			fetched.push(...store.db.query<RawChannelRow, bigint[]>(
				`SELECT ${selectCols} FROM channels WHERE ${where.join(" AND ")} AND channel_id IN (${marks})`,
			).all(...params, ...chunk));
		}
		const readable = fetched.filter((ch) => gate.canReadChannel(ch.channel_id, ch.guild_id));
		if (needsVisibleOrder) {
			computeBatchVisibleBounds(readable);
			readable.sort((a, b) => compareChannelsByLast(
				a,
				b,
				precomputedBounds.get(a.channel_id)?.lastMessageId ?? null,
				precomputedBounds.get(b.channel_id)?.lastMessageId ?? null,
			));
		} else {
			readable.sort((a, b) => compareChannelsByLast(a, b, a.last_msg_id, b.last_msg_id));
		}
		for (const ch of readable) {
			visibleRaw.push(ch);
			if (visibleRaw.length >= stopAt) break;
		}
	} else if (needsVisibleOrder) {
		// Monotonicity invariant for newest order without deleted stubs: visibleLastMsgId <= raw channels.last_msg_id,
		// so scanning in raw last_msg_id DESC order can stop as soon as >= stopAt channels strictly beat batchTail.last_msg_id!
		const canEarlyStop = !oldest && opts.limit !== undefined && !gate.ctx.includeDeletedStubs;
		const batchSize = canEarlyStop ? Math.max(128, Math.min(2000, (offset + (opts.limit ?? 200)) * 2)) : 2000;
		let dbOffset = 0;
		const stmt = store.db.prepare<RawChannelRow, bigint[]>(
			`SELECT ${selectCols} FROM channels WHERE ${where.join(" AND ")} ORDER BY last_msg_id DESC, channel_id ASC LIMIT ? OFFSET ?`,
		);
		while (true) {
			const batch = stmt.all(...params, BigInt(batchSize), BigInt(dbOffset));
			if (batch.length === 0) break;
			const readableBatch = batch.filter((ch) => gate.canReadChannel(ch.channel_id, ch.guild_id));
			if (readableBatch.length > 0) {
				computeBatchVisibleBounds(readableBatch);
				visibleRaw.push(...readableBatch);
			}
			if (batch.length < batchSize) break;
			dbOffset += batch.length;
			if (canEarlyStop) {
				const tailRawLast = batch[batch.length - 1]!.last_msg_id;
				let guaranteed = 0;
				if (tailRawLast === null) {
					guaranteed = visibleRaw.length;
				} else {
					for (const ch of visibleRaw) {
						const vLast = precomputedBounds.get(ch.channel_id)?.lastMessageId ?? null;
						if (vLast !== null && vLast > tailRawLast) guaranteed++;
					}
				}
				if (guaranteed >= stopAt) break;
			}
		}
		visibleRaw.sort((a, b) => compareChannelsByLast(
			a,
			b,
			precomputedBounds.get(a.channel_id)?.lastMessageId ?? null,
			precomputedBounds.get(b.channel_id)?.lastMessageId ?? null,
		));
	} else if (opts.limit !== undefined && !oldest) {
		const batchSize = Math.max(128, Math.min(2000, (offset + opts.limit) * 2));
		let dbOffset = 0;
		const stmt = store.db.prepare<RawChannelRow, bigint[]>(
			`SELECT ${selectCols} FROM channels WHERE ${where.join(" AND ")} ORDER BY ${orderClause} LIMIT ? OFFSET ?`,
		);
		while (visibleRaw.length < stopAt) {
			const batch = stmt.all(...params, BigInt(batchSize), BigInt(dbOffset));
			if (batch.length === 0) break;
			for (const ch of batch) {
				if (gate.canReadChannel(ch.channel_id, ch.guild_id)) {
					visibleRaw.push(ch);
					if (visibleRaw.length >= stopAt) break;
				}
			}
			if (batch.length < batchSize) break;
			dbOffset += batch.length;
		}
	} else {
		const rows = store.db.query<RawChannelRow, bigint[]>(
			`SELECT ${selectCols} FROM channels WHERE ${where.join(" AND ")} ORDER BY ${orderClause}`,
		).all(...params);
		for (const ch of rows) {
			if (!gate.canReadChannel(ch.channel_id, ch.guild_id)) continue;
			visibleRaw.push(ch);
			if (visibleRaw.length >= stopAt) break;
		}
	}

	const pageRows = opts.limit !== undefined ? visibleRaw.slice(offset, offset + opts.limit) : visibleRaw.slice(offset);
	if (pageRows.length === 0) return [];

	const pageChIds = pageRows.map((c) => c.channel_id);
	const parentIds = [...new Set(pageRows.map((c) => c.parent_id).filter((id): id is bigint => id !== null))];
	const dmIds = pageRows.filter((c) => isDmType(Number(c.channel_type))).map((c) => c.channel_id);

	const queryChunks = <T>(ids: readonly bigint[], sqlForMarks: (marks: string) => string): T[] => {
		const out: T[] = [];
		for (let i = 0; i < ids.length; i += 400) {
			const chunk = ids.slice(i, i + 400);
			out.push(...store.db.query<T, bigint[]>(sqlForMarks(chunk.map(() => "?").join(","))).all(...chunk));
		}
		return out;
	};

	// Unconditional chunked metadata loading (eliminates any page-size threshold cliff at limit=2000+)
	const guildNames = new Map<bigint, string>();
	for (const g of store.db.query<{ guild_id: bigint; name: string }, []>("SELECT guild_id, name FROM guilds").all()) {
		guildNames.set(g.guild_id, g.name);
	}
	const chMeta = new Map<bigint, { channelType: number; name: string | null }>();
	const parentRows = parentIds.length > 0
		? queryChunks<{ channel_id: bigint; channel_type: bigint; name: string | null }>(
			parentIds,
			(marks) => `SELECT channel_id, channel_type, name FROM channels WHERE channel_id IN (${marks})`,
		)
		: [];
	for (const c of parentRows) {
		chMeta.set(c.channel_id, { channelType: Number(c.channel_type), name: c.name });
	}
	const witnessNames = new Map<bigint, string>();
	for (const w of store.db.query<{ witness_id: bigint; name: string }, []>("SELECT witness_id, name FROM witnesses").all()) {
		witnessNames.set(w.witness_id, w.name);
	}
	const cwByCh = new Map<bigint, string[]>();
	const cwRows = queryChunks<{ channel_id: bigint; witness_id: bigint }>(
		pageChIds,
		(marks) => `SELECT channel_id, witness_id FROM channel_witnesses WHERE channel_id IN (${marks})`,
	);
	for (const cw of cwRows) {
		const name = witnessNames.get(cw.witness_id);
		if (!name) continue;
		let list = cwByCh.get(cw.channel_id);
		if (!list) cwByCh.set(cw.channel_id, list = []);
		list.push(name);
	}
	const spansByCh = new Map<bigint, Array<{ witnessName: string; low_msg_id: bigint; high_msg_id: bigint; reaches_start: bigint; reaches_head: bigint; complete: bigint; reason: string | null }>>();
	const spanRows = queryChunks<{
		channel_id: bigint; witness_id: bigint; low_msg_id: bigint; high_msg_id: bigint;
		reaches_start: bigint; reaches_head: bigint; complete: bigint; reason: string | null;
	}>(
		pageChIds,
		(marks) => `SELECT channel_id, witness_id, low_msg_id, high_msg_id, reaches_start, reaches_head, complete, reason FROM coverage_spans WHERE channel_id IN (${marks}) ORDER BY channel_id, low_msg_id ASC, high_msg_id DESC`,
	);
	for (const s of spanRows) {
		let list = spansByCh.get(s.channel_id);
		if (!list) spansByCh.set(s.channel_id, list = []);
		list.push({ ...s, witnessName: witnessNames.get(s.witness_id) ?? String(s.witness_id) });
	}
	const dmRecipByCh = new Map<bigint, bigint[]>();
	const dmRows = dmIds.length > 0
		? queryChunks<{ channel_id: bigint; user_id: bigint }>(
			dmIds,
			(marks) => `SELECT channel_id, user_id FROM dm_recipients WHERE channel_id IN (${marks})`,
		)
		: [];
	for (const r of dmRows) {
		let list = dmRecipByCh.get(r.channel_id);
		if (!list) dmRecipByCh.set(r.channel_id, list = []);
		list.push(r.user_id);
	}

	// Reuse precomputed visible bounds when needsVisibleOrder already calculated them; otherwise compute directly from channel counts
	const userCache = new Map<bigint, { username: string | null; global_name: string | null } | null>();
	const nickCache = new Map<string, string | null>();
	const visible: PlaceSummary[] = [];
	for (const ch of pageRows) {
		const channelType = Number(ch.channel_type);
		const parent = ch.parent_id !== null ? chMeta.get(ch.parent_id) ?? null : null;
		const parentType = parent ? parent.channelType : null;
		const recipients = isDmType(channelType)
			? (dmRecipByCh.get(ch.channel_id) ?? [])
				.filter((uid) => !gate.isExcludedAccount(uid))
				.map((uid) => ({ userId: uid, ref: formatUserRef(uid), name: userDisplayName(store, uid, null, gate.ctx, userCache, nickCache) }))
			: [];
		const pre = precomputedBounds.get(ch.channel_id);
		const hiddenDefault = gate.ctx.includeDeletedStubs ? 0 : Number(ch.deleted_count ?? 0n);
		const messageCount = pre ? pre.messageCount : Math.max(0, Number(ch.msg_count) - hiddenDefault);
		const firstMessageId = pre ? pre.firstMessageId : ch.first_msg_id;
		const lastMessageId = pre ? pre.lastMessageId : ch.last_msg_id;
		const titleAllowed = gate.canShowThreadTitle(ch);
		const displayName = titleAllowed
			? (ch.name ?? (channelType === ChannelType.DM ? recipients.find((r) => r.userId !== gate.ctx.principalUserId)?.name ?? null : null))
			: "[redacted]";

		const spans = spansByCh.get(ch.channel_id) ?? [];
		const chWits = cwByCh.get(ch.channel_id) ?? [];
		const witnesses = [...new Set([...spans.map((s) => s.witnessName), ...chWits])];
		let coverage: CoverageSummary;
		if (spans.length === 0) {
			coverage = {
				witnesses,
				complete: false,
				reachesStart: false,
				reachesHead: false,
				gaps: witnesses.length ? ["no explicit coverage span recorded; partial history possible"] : ["no witness recorded for this container"],
			};
		} else {
			const reachesStart = spans.some((s) => Number(s.reaches_start) === 1 && Number(s.complete) === 1);
			const reachesHead = spans.some((s) => Number(s.reaches_head) === 1 && Number(s.complete) === 1);
			const gaps: string[] = [];
			const completeSpans = spans.filter((s) => Number(s.complete) === 1);
			for (const r of [...new Set(spans.filter((s) => Number(s.complete) === 0).map((s) => s.reason).filter((x): x is string => Boolean(x)))]) {
				gaps.push(`incomplete witness span (${r})`);
			}
			if (completeSpans.length === 0) gaps.push("no complete coverage span recorded");
			else {
				let curHigh = completeSpans[0]!.high_msg_id;
				let interiorGaps = 0;
				for (let i = 1; i < completeSpans.length; i++) {
					const s = completeSpans[i]!;
					if (s.low_msg_id > curHigh + 1n) interiorGaps++;
					if (s.high_msg_id > curHigh) curHigh = s.high_msg_id;
				}
				if (interiorGaps > 0) gaps.push(`${interiorGaps} uncaptured history gap${interiorGaps === 1 ? "" : "s"} between witness spans`);
				if (!reachesStart) gaps.push("earlier messages before the oldest observed span may be missing");
				if (!reachesHead) gaps.push("newer messages after the latest observed span may be missing");
				if (firstMessageId != null && completeSpans[0]!.low_msg_id > firstMessageId) gaps.push("messages exist earlier than recorded complete coverage");
				if (lastMessageId != null && curHigh < lastMessageId) gaps.push("messages exist newer than recorded complete coverage");
			}
			coverage = { witnesses, complete: gaps.length === 0 && reachesStart && reachesHead, reachesStart, reachesHead, gaps };
		}

		visible.push({
			ref: formatContainerRef(ch.channel_id, channelType),
			channelId: ch.channel_id,
			guildId: ch.guild_id,
			guildRef: ch.guild_id !== null ? formatGuildRef(ch.guild_id) : null,
			guildName: ch.guild_id !== null ? guildNames.get(ch.guild_id) ?? null : null,
			channelType,
			noun: containerNoun(channelType, parentType),
			name: displayName,
			topic: ch.topic,
			parentId: ch.parent_id,
			parentRef: ch.parent_id !== null && parentType !== null ? formatContainerRef(ch.parent_id, parentType) : null,
			parentName: parent?.name ?? null,
			parentType,
			archived: ch.archived !== null ? Number(ch.archived) === 1 : null,
			createdAt: new Date(ch.create_ms !== null ? Number(ch.create_ms) : snowflakeToMs(ch.channel_id)).toISOString(),
			messageCount,
			threadCount: Number(ch.thread_count),
			firstMessageId,
			firstMessageAt: firstMessageId !== null ? snowflakeToIso(firstMessageId) : null,
			lastMessageId,
			lastMessageAt: lastMessageId !== null ? snowflakeToIso(lastMessageId) : null,
			recipients,
			coverage,
		});
	}
	return visible;
}

/** 2. Read a whole thread, channel, or DM window in O(log N + K) clustered snowflake order. */
export function readContainer(
	store: DiscordStore,
	ctx: ReadContext,
	channelId: bigint,
	opts: { order?: "oldest" | "newest"; afterId?: bigint; beforeId?: bigint; afterMs?: number; beforeMs?: number; limit?: number; includeEdits?: boolean; includeLinks?: boolean } = {},
): ContainerPage | null {
	const gate = new ReadGate(store, ctx);
	const ch = store.db.query<RawChannelRow, [bigint]>(
		"SELECT channel_id, guild_id, channel_type, parent_id, name, topic, owner_id, starter_message_id, starter_author_id, archived, create_ms, msg_count, deleted_count, thread_count, first_msg_id, last_msg_id FROM channels WHERE channel_id = ?",
	).get(channelId);
	if (!ch || !gate.canReadChannel(channelId, ch.guild_id)) return null;

	const place = buildPlaceSummary(store, gate, ch);
	const limit = Math.max(1, opts.limit ?? 200);
	const order = opts.order ?? "oldest";
	const dir = order === "newest" ? "DESC" : "ASC";

	const lowBound = opts.afterId !== undefined
		? opts.afterId + 1n
		: opts.afterMs !== undefined
			? msToMinSnowflake(opts.afterMs)
			: null;
	const highBound = opts.beforeId !== undefined
		? opts.beforeId - 1n
		: opts.beforeMs !== undefined
			? msToMaxSnowflake(opts.beforeMs)
			: null;

	const where: string[] = ["channel_id = ?"];
	const params: bigint[] = [channelId];
	if (lowBound !== null) { where.push("message_id >= ?"); params.push(lowBound); }
	if (highBound !== null) { where.push("message_id <= ?"); params.push(highBound); }
	const includeDeletedRows = gate.shouldShowDeletedStub(ch.guild_id) || gate.canRequestDeletedHistory();
	if (!includeDeletedRows) where.push("state != 1");
	if (ctx.excludedAccounts?.size) {
		const ids = [...ctx.excludedAccounts];
		where.push(`(author_id IS NULL OR author_id NOT IN (${ids.map(() => "?").join(",")}))`);
		params.push(...ids);
	}

	// Keyset-cursor loop fills across omitted rows in both directions; fast path runs once (limit + 1 rows) when none omitted
	const eligibleRows: RawMessageRow[] = [];
	let cursor: bigint | null = null;
	let fetchSize = limit + 1;
	while (eligibleRows.length <= limit) {
		const chunkWhere = [...where];
		const chunkParams = [...params];
		if (cursor !== null) {
			chunkWhere.push(dir === "DESC" ? "message_id < ?" : "message_id > ?");
			chunkParams.push(cursor);
		}
		const batch = store.db.query<RawMessageRow, bigint[]>(
			`SELECT * FROM messages WHERE ${chunkWhere.join(" AND ")} ORDER BY message_id ${dir} LIMIT ?`,
		).all(...chunkParams, BigInt(fetchSize));
		if (batch.length === 0) break;
		cursor = batch[batch.length - 1]!.message_id;
		for (const row of batch) {
			if (gate.messageDisposition(row) !== "omit") {
				eligibleRows.push(row);
				if (eligibleRows.length > limit) break;
			}
		}
		if (batch.length < fetchSize) break;
		fetchSize = Math.min(2000, Math.max(limit + 1, fetchSize * 2));
	}

	const hasMore = eligibleRows.length > limit;
	const pageRows = hasMore ? eligibleRows.slice(0, limit) : eligibleRows;
	const messages = hydrateMessages(store, gate, pageRows, { includeEdits: opts.includeEdits, includeLinks: opts.includeLinks });

	let starter: HydratedMessage | null | undefined;
	if (isThreadType(Number(ch.channel_type)) && ch.parent_id !== null) {
		const post = place.parentType !== null && isForumType(place.parentType);
		const source = post ? ch.channel_id : ch.parent_id;
		const opener = ch.starter_message_id ?? (post ? ch.channel_id : null);
		if (opener !== null && gate.canReadChannel(source, ch.guild_id)) {
			const row = store.db.query<RawMessageRow, [bigint, bigint]>(
				"SELECT * FROM messages WHERE channel_id = ? AND message_id = ?",
			).get(source, opener);
			if (row && gate.messageDisposition(row) === "full") starter = hydrateMessages(store, gate, [row])[0];
		}
	}

	const minId = messages.length ? (order === "oldest" ? messages[0]!.messageId : messages.at(-1)!.messageId) : null;
	const maxId = messages.length ? (order === "oldest" ? messages.at(-1)!.messageId : messages[0]!.messageId) : null;
	const nextCursorId = hasMore && messages.length ? messages.at(-1)!.messageId : null;

	return {
		place,
		...(starter !== undefined ? { starter } : {}),
		messages,
		total: place.messageCount,
		hasMore,
		nextCursorId,
		coverage: summarizeCoverage(store, channelId, minId, maxId),
	};
}

/** 2b. Merge eligible messages across multiple containers in strict chronological snowflake order before applying limit. */
export function readTimeline(
	store: DiscordStore,
	ctx: ReadContext,
	opts: {
		channelIds: readonly bigint[];
		guildId?: bigint;
		order?: "oldest" | "newest";
		afterId?: bigint;
		beforeId?: bigint;
		afterMs?: number;
		beforeMs?: number;
		limit?: number;
		includeEdits?: boolean;
		includeLinks?: boolean;
	},
): TimelinePage {
	const gate = new ReadGate(store, ctx);
	if (!gate.isValid) return { messages: [], hasMore: false, nextCursorId: null };
	const uniqIds = [...new Set(opts.channelIds)];
	if (uniqIds.length === 0) return { messages: [], hasMore: false, nextCursorId: null };

	const readableChannels: Array<{ channelId: bigint; guildId: bigint | null }> = [];
	for (let i = 0; i < uniqIds.length; i += 400) {
		const chunk = uniqIds.slice(i, i + 400);
		const marks = chunk.map(() => "?").join(",");
		const rows = store.db.query<{ channel_id: bigint; guild_id: bigint | null }, bigint[]>(
			`SELECT channel_id, guild_id FROM channels WHERE deleted = 0 AND channel_id IN (${marks})`,
		).all(...chunk);
		for (const r of rows) {
			if (opts.guildId !== undefined && r.guild_id !== opts.guildId) continue;
			if (!gate.canReadChannel(r.channel_id, r.guild_id)) continue;
			readableChannels.push({ channelId: r.channel_id, guildId: r.guild_id });
		}
	}
	if (readableChannels.length === 0) return { messages: [], hasMore: false, nextCursorId: null };

	const limit = Math.max(1, opts.limit ?? 200);
	const order = opts.order ?? "oldest";
	const dir = order === "newest" ? "DESC" : "ASC";
	const lowBound = opts.afterId !== undefined ? opts.afterId + 1n : opts.afterMs !== undefined ? msToMinSnowflake(opts.afterMs) : null;
	const highBound = opts.beforeId !== undefined ? opts.beforeId - 1n : opts.beforeMs !== undefined ? msToMaxSnowflake(opts.beforeMs) : null;
	const excludedIds = ctx.excludedAccounts?.size ? [...ctx.excludedAccounts] : [];
	const excludedClause = excludedIds.length > 0 ? ` AND (author_id IS NULL OR author_id NOT IN (${excludedIds.map(() => "?").join(",")}))` : "";

	type Stream = {
		channelId: bigint;
		includeDeleted: boolean;
		cursor: bigint | null;
		fetchSize: number;
		exhausted: boolean;
		buf: RawMessageRow[];
		idx: number;
	};
	const streams: Stream[] = readableChannels.map((c) => ({
		channelId: c.channelId,
		includeDeleted: gate.shouldShowDeletedStub(c.guildId) || gate.canRequestDeletedHistory(),
		cursor: null,
		fetchSize: readableChannels.length === 1 ? limit + 1 : Math.min(limit + 1, 64),
		exhausted: false,
		buf: [],
		idx: 0,
	}));

	const refill = (s: Stream): RawMessageRow | null => {
		while (s.idx >= s.buf.length) {
			if (s.exhausted) return null;
			const where: string[] = ["channel_id = ?"];
			const params: bigint[] = [s.channelId];
			if (lowBound !== null) { where.push("message_id >= ?"); params.push(lowBound); }
			if (highBound !== null) { where.push("message_id <= ?"); params.push(highBound); }
			if (s.cursor !== null) {
				where.push(dir === "DESC" ? "message_id < ?" : "message_id > ?");
				params.push(s.cursor);
			}
			if (!s.includeDeleted) where.push("state != 1");
			const batch = store.db.query<RawMessageRow, bigint[]>(
				`SELECT * FROM messages WHERE ${where.join(" AND ")}${excludedClause} ORDER BY message_id ${dir} LIMIT ?`,
			).all(...params, ...excludedIds, BigInt(s.fetchSize));
			if (batch.length === 0) {
				s.exhausted = true;
				return null;
			}
			s.cursor = batch[batch.length - 1]!.message_id;
			if (batch.length < s.fetchSize) s.exhausted = true;
			s.fetchSize = Math.min(1000, Math.max(s.fetchSize * 2, 64));
			s.buf = batch.filter((r) => gate.messageDisposition(r) !== "omit");
			s.idx = 0;
		}
		return s.buf[s.idx]!;
	};

	const eligible: RawMessageRow[] = [];
	while (eligible.length <= limit) {
		let bestIdx = -1;
		let bestRow: RawMessageRow | null = null;
		for (let i = 0; i < streams.length; i++) {
			const head = refill(streams[i]!);
			if (!head) continue;
			if (
				bestRow === null
				|| (order === "newest" ? head.message_id > bestRow.message_id : head.message_id < bestRow.message_id)
				|| (head.message_id === bestRow.message_id && head.channel_id < bestRow.channel_id)
			) {
				bestRow = head;
				bestIdx = i;
			}
		}
		if (bestIdx === -1 || bestRow === null) break;
		eligible.push(bestRow);
		streams[bestIdx]!.idx++;
	}

	const hasMore = eligible.length > limit;
	const pageRows = hasMore ? eligible.slice(0, limit) : eligible;
	const messages = hydrateMessages(store, gate, pageRows, { includeEdits: opts.includeEdits, includeLinks: opts.includeLinks });
	return {
		messages,
		hasMore,
		nextCursorId: hasMore && messages.length ? messages.at(-1)!.messageId : null,
	};
}

/** 3a. Hydrate a single target message for wire feed projection without neighbor, reply, citation, or summary scans. */
export function readWireTarget(
	store: DiscordStore,
	ctx: ReadContext,
	channelId: bigint,
	messageId: bigint,
): { message: HydratedMessage } | null {
	const gate = new ReadGate(store, ctx);
	const row = store.db.query<RawMessageRow, [bigint, bigint]>(
		"SELECT m.* FROM messages m JOIN channels c ON c.channel_id = m.channel_id WHERE m.channel_id = ? AND m.message_id = ?",
	).get(channelId, messageId);
	if (!row || gate.messageDisposition(row) === "omit") return null;
	const message = hydrateMessages(store, gate, [row], { includeEdits: true, includeLinks: true })[0];
	return message ? { message } : null;
}

/** 3. Open around a message: target + visible neighbours + replies + links + citations + coverage in O(log N). */
export function openAround(
	store: DiscordStore,
	ctx: ReadContext,
	channelId: bigint,
	messageId: bigint,
	opts: { before?: number; after?: number; maxReplies?: number; includeEdits?: boolean } = {},
): OpenAroundResult | null {
	const gate = new ReadGate(store, ctx);
	const targetRow = store.db.query<RawMessageRow, [bigint, bigint]>(
		"SELECT * FROM messages WHERE channel_id = ? AND message_id = ?",
	).get(channelId, messageId);
	if (!targetRow) return null;
	if (gate.messageDisposition(targetRow) === "omit") return null;

	const ch = store.db.query<RawChannelRow, [bigint]>(
		"SELECT channel_id, guild_id, channel_type, parent_id, name, topic, owner_id, starter_message_id, starter_author_id, archived, create_ms, msg_count, deleted_count, thread_count, first_msg_id, last_msg_id FROM channels WHERE channel_id = ?",
	).get(channelId);
	if (!ch) return null;
	const place = buildPlaceSummary(store, gate, ch);

	const beforeCount = opts.before ?? 2;
	const afterCount = opts.after ?? 2;
	const maxReplies = opts.maxReplies ?? 3;

	const excludedClause = ctx.excludedAccounts?.size
		? ` AND (author_id IS NULL OR author_id NOT IN (${[...ctx.excludedAccounts].map(() => "?").join(",")}))`
		: "";
	const excludedParams = ctx.excludedAccounts?.size ? [...ctx.excludedAccounts] : [];
	const includeDeletedRows = gate.shouldShowDeletedStub(ch.guild_id) || gate.canRequestDeletedHistory();
	const deletedClause = includeDeletedRows ? "" : " AND state != 1";

	const fetchNeighbors = (direction: "before" | "after", targetCount: number): RawMessageRow[] => {
		if (targetCount <= 0) return [];
		const op = direction === "before" ? "<" : ">";
		const orderDir = direction === "before" ? "DESC" : "ASC";
		const out: RawMessageRow[] = [];
		let cursor = messageId;
		let fetchSize = targetCount + 2;
		while (out.length < targetCount) {
			const batch = store.db.query<RawMessageRow, bigint[]>(
				`SELECT * FROM messages WHERE channel_id = ? AND message_id ${op} ?${deletedClause}${excludedClause} ORDER BY message_id ${orderDir} LIMIT ?`,
			).all(channelId, cursor, ...excludedParams, BigInt(fetchSize));
			if (batch.length === 0) break;
			cursor = batch[batch.length - 1]!.message_id;
			for (const r of batch) {
				if (gate.messageDisposition(r) !== "omit") {
					out.push(r);
					if (out.length >= targetCount) break;
				}
			}
			if (batch.length < fetchSize) break;
			fetchSize = Math.min(1000, fetchSize * 2);
		}
		return out;
	};
	const beforeRaw = fetchNeighbors("before", beforeCount);
	const afterRaw = fetchNeighbors("after", afterCount);

	const allRepliesRaw = store.db.query<RawMessageRow, bigint[]>(
		`SELECT * FROM messages WHERE reply_to_msg = ?${deletedClause}${excludedClause} ORDER BY message_id DESC`,
	).all(messageId, ...excludedParams);
	const visibleRepliesRaw = allRepliesRaw.filter((r) => gate.messageDisposition(r) === "full");

	// Hydrate target (with edits + links), neighbours, and replies
	const targetHydrated = hydrateMessages(store, gate, [targetRow], { includeEdits: opts.includeEdits ?? true, includeLinks: true })[0];
	if (!targetHydrated) return null;

	const before = hydrateMessages(store, gate, beforeRaw, { includeEdits: opts.includeEdits }).reverse();
	const after = hydrateMessages(store, gate, afterRaw, { includeEdits: opts.includeEdits });
	const replies = hydrateMessages(store, gate, visibleRepliesRaw.slice(0, maxReplies));

	const incomingCitations = store.db.query<{ source_channel_id: bigint; source_message_id: bigint; source_guild_id: bigint | null; source_author_id: bigint | null }, [bigint, bigint]>(
		"SELECT source_channel_id, source_message_id, source_guild_id, source_author_id FROM citations WHERE target_channel_id = ? AND target_message_id = ? ORDER BY source_message_id DESC LIMIT 20",
	).all(channelId, messageId)
		.filter((c) => gate.canReadChannel(c.source_channel_id, c.source_guild_id) && !gate.isExcludedAccount(c.source_author_id) && gate.authorSharesIn(c.source_guild_id, c.source_channel_id, c.source_author_id))
		.map((c) => ({ sourceChannelId: c.source_channel_id, sourceMessageId: c.source_message_id, ref: formatMessageRef(c.source_channel_id, c.source_message_id) }));

	return {
		place,
		message: targetHydrated,
		before,
		after,
		repliesTotal: visibleRepliesRaw.length,
		replies,
		links: targetHydrated.links ?? [],
		incomingCitations,
		coverage: summarizeCoverage(store, channelId, before[0]?.messageId ?? messageId, after.at(-1)?.messageId ?? messageId),
	};
}

/** 4. Everything by a person in O(log N + K) via idx_msg_author(author_id, message_id). */
export function byPerson(
	store: DiscordStore,
	ctx: ReadContext,
	userId: bigint,
	opts: { guildId?: bigint | null; channelId?: bigint; afterMs?: number; beforeMs?: number; order?: "newest" | "oldest"; limit?: number; offset?: number } = {},
): PersonMessagesPage {
	const gate = new ReadGate(store, ctx);
	const userRef = formatUserRef(userId);
	if (!gate.isValid || gate.isExcludedAccount(userId)) {
		return { userId, userRef, name: null, excluded: gate.isExcludedAccount(userId), messages: [], total: 0, hasMore: false };
	}

	const dir = opts.order === "oldest" ? "ASC" : "DESC";
	const where: string[] = ["author_id = ?", "state = 0"];
	const params: bigint[] = [userId];
	if (opts.guildId !== undefined) {
		if (opts.guildId === null) where.push("guild_id IS NULL");
		else { where.push("guild_id = ?"); params.push(opts.guildId); }
	}
	if (opts.channelId !== undefined) { where.push("channel_id = ?"); params.push(opts.channelId); }
	if (opts.afterMs !== undefined) { where.push("message_id >= ?"); params.push(msToMinSnowflake(opts.afterMs)); }
	if (opts.beforeMs !== undefined) { where.push("message_id <= ?"); params.push(msToMaxSnowflake(opts.beforeMs)); }

	const limit = opts.limit ?? 100;
	const offset = Math.max(0, opts.offset ?? 0);
	// Use O(1) PK-only channel_author_stats lookup when scoped to a single channel without time bounds; otherwise use idx_msg_author covering index
	let total = 0;
	let pageRows: RawMessageRow[] = [];
	const allowedChs: bigint[] = [];
	let countedViaStats = false;
	if (opts.channelId !== undefined && opts.afterMs === undefined && opts.beforeMs === undefined) {
		try {
			const statRows = store.db.query<{ channel_id: bigint; guild_id: bigint | null; webhook_flag: bigint; live_count: bigint }, [bigint, bigint]>(
				"SELECT channel_id, guild_id, webhook_flag, live_count FROM channel_author_stats WHERE channel_id = ? AND author_key = ?",
			).all(opts.channelId, userId);
			if (statRows.length > 0 || !store.db.query("SELECT 1 FROM messages WHERE channel_id = ? AND author_id = ? AND state = 0 LIMIT 1").get(opts.channelId, userId)) {
				const seenCh = new Set<bigint>();
				for (const grp of statRows) {
					if (opts.guildId !== undefined && grp.guild_id !== opts.guildId) continue;
					const webhookId = Number(grp.webhook_flag) === 1 ? 1n : null;
					if (gate.canReadChannel(grp.channel_id, grp.guild_id) && gate.authorSharesIn(grp.guild_id, grp.channel_id, userId, webhookId)) {
						total += Number(grp.live_count);
						if (!seenCh.has(grp.channel_id)) {
							seenCh.add(grp.channel_id);
							allowedChs.push(grp.channel_id);
						}
					}
				}
				countedViaStats = true;
			}
		} catch {
			countedViaStats = false;
		}
	}
	if (!countedViaStats) {
		for (const grp of store.db.query<{ channel_id: bigint; guild_id: bigint | null; n: bigint }, bigint[]>(
			`SELECT channel_id, guild_id, COUNT(*) AS n FROM messages WHERE ${where.join(" AND ")} GROUP BY channel_id, guild_id`,
		).all(...params)) {
			if (gate.canReadChannel(grp.channel_id, grp.guild_id) && gate.authorSharesIn(grp.guild_id, grp.channel_id, userId)) {
				total += Number(grp.n);
				allowedChs.push(grp.channel_id);
			}
		}
	}
	if (allowedChs.length > 0 && offset < total) {
		const allowedSet = new Set(allowedChs);
		let skipped = 0;
		let cursor: bigint | null = null;
		const batchLimit = Math.max(200, Math.min(1000, limit * 2));
		while (pageRows.length < limit) {
			const chunkWhere = [...where];
			const chunkParams = [...params];
			if (cursor !== null) {
				chunkWhere.push(dir === "DESC" ? "message_id < ?" : "message_id > ?");
				chunkParams.push(cursor);
			}
			const batch = store.db.query<RawMessageRow, bigint[]>(
				`SELECT * FROM messages WHERE ${chunkWhere.join(" AND ")} ORDER BY message_id ${dir} LIMIT ?`,
			).all(...chunkParams, BigInt(batchLimit));
			if (batch.length === 0) break;
			cursor = batch[batch.length - 1]!.message_id;
			for (const r of batch) {
				if (!allowedSet.has(r.channel_id)) continue;
				if (gate.messageDisposition(r) !== "full") continue;
				if (skipped < offset) { skipped++; continue; }
				pageRows.push(r);
				if (pageRows.length >= limit) break;
			}
			if (batch.length < batchLimit) break;
		}
	}
	const messages = hydrateMessages(store, gate, pageRows);
	const user = store.db.query<{ global_name: string | null; username: string | null }, [bigint]>(
		"SELECT global_name, username FROM users WHERE user_id = ?",
	).get(userId);

	return {
		userId,
		userRef,
		name: ctx.principalUserId != null && userId === ctx.principalUserId ? "you" : (user?.global_name ?? user?.username ?? null),
		excluded: false,
		messages,
		total,
		hasMore: offset + pageRows.length < total,
	};
}

/** 5. What holds this link in O(log N + K) via PRIMARY KEY(url_key, message_id, channel_id, ...). */
export function whatHoldsLink(
	store: DiscordStore,
	ctx: ReadContext,
	rawUrl: string,
	opts: { limit?: number } = {},
): LinkHoldersResult {
	const canon = canonicalUrl(rawUrl);
	const urlKey = canon ? canon.key : rawUrl.trim();
	const gate = new ReadGate(store, ctx);
	if (!gate.isValid) return { urlKey, holders: [], total: 0 };
	const limit = opts.limit ?? 100;

	const rows = store.db.query<{
		channel_id: bigint; message_id: bigint; field: string; subfield: string;
		guild_id: bigint | null; author_id: bigint | null; passage: string | null;
	}, [string]>(`
		SELECT channel_id, message_id, field, subfield, guild_id, author_id, passage
		FROM urls WHERE url_key = ?
		ORDER BY message_id DESC
	`).all(urlKey);

	const userCache = new Map<bigint, { username: string | null; global_name: string | null } | null>();
	const nickCache = new Map<string, string | null>();
	const chCache = new Map<bigint, { channel_type: bigint; name: string | null; guild_id: bigint | null; owner_id: bigint | null; starter_author_id: bigint | null } | null>();

	const holders: LinkHolder[] = [];
	let total = 0;
	for (const r of rows) {
		if (!gate.canReadChannel(r.channel_id, r.guild_id)) continue;
		if (gate.isExcludedAccount(r.author_id)) continue;
		if (!gate.authorSharesIn(r.guild_id, r.channel_id, r.author_id)) continue;
		total++;
		if (holders.length < limit) {
			if (!chCache.has(r.channel_id)) {
				chCache.set(r.channel_id, store.db.query<{ channel_type: bigint; name: string | null; guild_id: bigint | null; owner_id: bigint | null; starter_author_id: bigint | null }, [bigint]>(
					"SELECT channel_type, name, guild_id, owner_id, starter_author_id FROM channels WHERE channel_id = ?",
				).get(r.channel_id) ?? null);
			}
			const ch = chCache.get(r.channel_id);
			const chType = ch ? Number(ch.channel_type) : 0;
			const chName = ch && gate.canShowThreadTitle({ ...ch, channel_id: r.channel_id }) ? ch.name : ch ? "[redacted]" : null;
			holders.push({
				ref: formatMessageRef(r.channel_id, r.message_id),
				channelId: r.channel_id,
				messageId: r.message_id,
				guildId: r.guild_id,
				authorId: r.author_id,
				authorName: userDisplayName(store, r.author_id, r.guild_id, ctx, userCache, nickCache),
				containerRef: formatContainerRef(r.channel_id, chType),
				containerName: chName,
				sentAt: snowflakeToIso(r.message_id),
				field: r.field,
				subfield: r.subfield,
				passage: r.passage ? gate.sanitizeMentionsInText(r.passage, r.guild_id, r.channel_id) : null,
			});
		}
	}
	return { urlKey, holders, total };
}

/** 6. What changed since a monotonic seq or UTC timestamp. */
export function whatChangedSince(
	store: DiscordStore,
	ctx: ReadContext,
	since: { seq?: bigint; sinceMs?: number },
	opts: { guildId?: bigint; channelId?: bigint; kinds?: readonly string[]; limit?: number } = {},
): ChangesPage {
	const gate = new ReadGate(store, ctx);
	if (!gate.isValid) return { entries: [], nextSeq: since.seq ?? 0n, hasMore: false };
	const limit = Math.max(1, opts.limit ?? 500);
	const baseWhere: string[] = [];
	const baseParams: Array<bigint | string> = [];
	if (since.sinceMs !== undefined) { baseWhere.push("observed_ms >= ?"); baseParams.push(BigInt(Math.trunc(since.sinceMs))); }
	if (opts.guildId !== undefined) { baseWhere.push("guild_id = ?"); baseParams.push(opts.guildId); }
	if (opts.channelId !== undefined) { baseWhere.push("channel_id = ?"); baseParams.push(opts.channelId); }
	if (opts.kinds?.length) {
		baseWhere.push(`kind IN (${opts.kinds.map(() => "?").join(",")})`);
		baseParams.push(...opts.kinds);
	}

	type RawChangeRow = {
		seq: bigint; observed_ms: bigint; kind: string; guild_id: bigint | null;
		channel_id: bigint | null; message_id: bigint | null; author_id: bigint | null; detail_json: string | null;
	};

	const entries: ChangeEntry[] = [];
	let nextSeq = since.seq ?? 0n;
	let cursor = since.seq ?? 0n;
	let hasMore = false;
	const chunkSize = Math.max(256, Math.min(2000, limit * 4));
	const maxScan = Math.max(50_000, limit * 50);
	let scanned = 0;

	outer: while (scanned < maxScan) {
		const chunkWhere = ["seq > ?", ...baseWhere];
		const chunkParams: Array<bigint | string> = [cursor, ...baseParams, BigInt(chunkSize)];
		const raw = store.db.query<RawChangeRow, Array<bigint | string>>(
			`SELECT * FROM change_log WHERE ${chunkWhere.join(" AND ")} ORDER BY seq ASC LIMIT ?`,
		).all(...chunkParams);
		if (raw.length === 0) break;

		for (const r of raw) {
			scanned++;
			cursor = r.seq;

			if (r.guild_id !== null && !gate.ctx.allowedGuilds.has(r.guild_id)) { nextSeq = r.seq; continue; }
			if (r.guild_id === null && r.channel_id !== null && !gate.ctx.allowDms) { nextSeq = r.seq; continue; }

			// Per-channel events (including message_delete / message_withdrawn) MUST pass channel visibility
			if (r.channel_id !== null) {
				if (!gate.canReadChannel(r.channel_id, r.guild_id)) { nextSeq = r.seq; continue; }
				if (gate.isExcludedAccount(r.author_id)) { nextSeq = r.seq; continue; }
				const isMsgLifecycle = r.kind === "message_delete" || r.kind === "message_withdrawn";
				if (!isMsgLifecycle && r.guild_id !== null && r.author_id !== null && !gate.authorSharesIn(r.guild_id, r.channel_id, r.author_id)) {
					nextSeq = r.seq;
					continue;
				}
				if (entries.length >= limit) {
					hasMore = true;
					break outer;
				}
				const redactAuthorId =
					isMsgLifecycle
					&& gate.isStrict
					&& r.guild_id !== null
					&& r.author_id !== null
					&& !gate.authorSharesIn(r.guild_id, r.channel_id, r.author_id)
					&& gate.guildMeta(r.guild_id).settings.names !== "shown";
				entries.push({
					seq: r.seq,
					observedAtMs: Number(r.observed_ms),
					observedAt: new Date(Number(r.observed_ms)).toISOString(),
					kind: r.kind,
					guildId: r.guild_id,
					channelId: r.channel_id,
					messageId: r.message_id,
					authorId: redactAuthorId ? null : r.author_id,
					detail: r.detail_json ? JSON.parse(r.detail_json) as Record<string, unknown> : null,
				});
				nextSeq = r.seq;
				continue;
			}

			// Guild-level events (channel_id === null)
			if (gate.isExcludedAccount(r.author_id)) { nextSeq = r.seq; continue; }
			if (r.guild_id !== null && gate.isStrict) {
				const gState = gate.guildMeta(r.guild_id).state;
				const isTerminalGuildNotice = r.kind === "server_paused" || r.kind === "server_left" || r.kind === "author_withdraw";
				if (gState === "pending") { nextSeq = r.seq; continue; }
				if (!isTerminalGuildNotice && gState !== "active" && gState !== "inherent") { nextSeq = r.seq; continue; }
			}
			if (entries.length >= limit) {
				hasMore = true;
				break outer;
			}
			entries.push({
				seq: r.seq,
				observedAtMs: Number(r.observed_ms),
				observedAt: new Date(Number(r.observed_ms)).toISOString(),
				kind: r.kind,
				guildId: r.guild_id,
				channelId: r.channel_id,
				messageId: r.message_id,
				authorId: r.author_id,
				detail: r.detail_json ? JSON.parse(r.detail_json) as Record<string, unknown> : null,
			});
			nextSeq = r.seq;
		}
		if (raw.length < chunkSize) break;
		if (scanned >= maxScan) hasMore = true;
	}
	return { entries, nextSeq, hasMore };
}

const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|avif|bmp|tiff?|heic)$/i;
const VIDEO_EXT_RE = /\.(?:mp4|mov|webm|m4v|mkv)$/i;
const AUDIO_EXT_RE = /\.(?:mp3|m4a|ogg|opus|wav|flac|aac)$/i;

/**
 * 7. Full Discord-parity search: operators (from:, in:, mentions:, has:*, before:/after:/during:, pinned:,
 *    "exact phrase", -exclude, OR, prefix*), pure filter search, FTS5 bm25 relevance + newest/oldest sort,
 *    offset pagination, snippets, and strict zero-leak visibility filtering.
 */
export function search(
	store: DiscordStore,
	ctx: ReadContext,
	query: string,
	opts: SearchOptions = {},
): SearchResult {
	const parsed = parseDiscordSearchQuery(query);
	const hasStructuredFilters = Boolean(
		opts.channelId !== undefined
		|| (opts.channelIds && opts.channelIds.size > 0)
		|| opts.authorId !== undefined
		|| (opts.authorIds && opts.authorIds.size > 0)
		|| (opts.mentionUserIds && opts.mentionUserIds.size > 0)
		|| (opts.mentionEveryone !== undefined && opts.mentionEveryone !== null)
		|| (opts.has && opts.has.length > 0)
		|| (opts.excludeHas && opts.excludeHas.length > 0)
		|| (opts.pinned !== undefined && opts.pinned !== null)
		|| opts.afterMs !== undefined
		|| opts.beforeMs !== undefined
		|| opts.afterId !== undefined
		|| opts.beforeId !== undefined
		|| parsed.has.length > 0
		|| parsed.excludeHas.length > 0
		|| parsed.pinned !== null
		|| parsed.beforeMs !== null
		|| parsed.afterMs !== null
		|| parsed.beforeId !== null
		|| parsed.afterId !== null,
	);
	if (!parsed.ftsQuery && !hasStructuredFilters) {
		return { query, hits: [], hasMore: false, totalHits: 0, offset: opts.offset ?? 0, sort: opts.sort ?? "newest" };
	}

	const gate = new ReadGate(store, ctx);
	if (!gate.isValid) return { query, hits: [], hasMore: false, totalHits: 0, offset: opts.offset ?? 0 };
	if (opts.authorId !== undefined && gate.isExcludedAccount(opts.authorId)) {
		return { query, hits: [], hasMore: false, totalHits: 0, offset: opts.offset ?? 0 };
	}

	const limit = Math.max(1, opts.limit ?? 50);
	const offset = Math.max(0, Math.trunc(opts.offset ?? 0));
	const needCount = offset + limit + 1;
	const sort: SearchSortMode = opts.sort ?? (parsed.ftsQuery ? "relevance" : "newest");

	const mergedHas = [...new Set([...(opts.has ?? []), ...parsed.has])];
	const mergedExcludeHas = [...new Set([...(opts.excludeHas ?? []), ...parsed.excludeHas])];
	const pinnedFilter = opts.pinned !== undefined && opts.pinned !== null ? opts.pinned : parsed.pinned;

	let effectiveAfterMs = opts.afterMs;
	if (parsed.afterMs !== null) effectiveAfterMs = effectiveAfterMs === undefined ? parsed.afterMs : Math.max(effectiveAfterMs, parsed.afterMs);
	let effectiveBeforeMs = opts.beforeMs;
	if (parsed.beforeMs !== null) effectiveBeforeMs = effectiveBeforeMs === undefined ? parsed.beforeMs : Math.min(effectiveBeforeMs, parsed.beforeMs);

	let lowId: bigint | null = effectiveAfterMs !== undefined ? msToMinSnowflake(effectiveAfterMs) : null;
	if (opts.afterId !== undefined) lowId = lowId === null ? opts.afterId : (opts.afterId > lowId ? opts.afterId : lowId);
	if (parsed.afterId !== null) lowId = lowId === null ? parsed.afterId : (parsed.afterId > lowId ? parsed.afterId : lowId);

	let highId: bigint | null = effectiveBeforeMs !== undefined ? msToMaxSnowflake(effectiveBeforeMs) : null;
	if (opts.beforeId !== undefined) highId = highId === null ? opts.beforeId : (opts.beforeId < highId ? opts.beforeId : highId);
	if (parsed.beforeId !== null) highId = highId === null ? parsed.beforeId : (parsed.beforeId < highId ? parsed.beforeId : highId);

	if (lowId !== null && highId !== null && lowId > highId) {
		return { query, hits: [], hasMore: false, totalHits: 0, offset, sort };
	}

	const bodyCache = new Map<bigint, StoredMessageBody | null>();
	const getBody = (r: RawMessageRow): StoredMessageBody | null => {
		if (bodyCache.has(r.message_id)) return bodyCache.get(r.message_id) ?? null;
		const b = r.body_zstd ? decompressBody<StoredMessageBody>(r.body_zstd) : null;
		bodyCache.set(r.message_id, b);
		return b;
	};

	const attMetaCache = new Map<bigint, Array<{ filename: string; content_type: string | null; voice: bigint }>>();
	const getAttMeta = (r: RawMessageRow) => {
		if (attMetaCache.has(r.message_id)) return attMetaCache.get(r.message_id)!;
		const rows = Number(r.attachment_count) > 0
			? store.db.query<{ filename: string; content_type: string | null; voice: bigint }, [bigint, bigint]>(
				"SELECT filename, content_type, voice FROM attachments WHERE channel_id = ? AND message_id = ?",
			).all(r.channel_id, r.message_id)
			: [];
		attMetaCache.set(r.message_id, rows);
		return rows;
	};

	const rowHasKind = (r: RawMessageRow, kind: HasMediaKind): boolean => {
		switch (kind) {
			case "file":
			case "attachment":
				return Number(r.attachment_count) > 0;
			case "link":
				return Number(r.url_count) > 0;
			case "image": {
				const atts = getAttMeta(r);
				if (atts.some((a) => (a.content_type?.toLowerCase().startsWith("image/")) || IMAGE_EXT_RE.test(a.filename))) return true;
				const b = getBody(r);
				return Boolean(b?.embeds?.some((e) => Boolean(e.image_url || e.thumbnail_url)));
			}
			case "video": {
				const atts = getAttMeta(r);
				if (atts.some((a) => (a.content_type?.toLowerCase().startsWith("video/")) || VIDEO_EXT_RE.test(a.filename))) return true;
				const b = getBody(r);
				return Boolean(b?.embeds?.some((e) => Boolean(e.video_url)));
			}
			case "audio":
			case "sound": {
				const atts = getAttMeta(r);
				return atts.some((a) => Number(a.voice) === 1 || Boolean(a.content_type?.toLowerCase().startsWith("audio/")) || AUDIO_EXT_RE.test(a.filename));
			}
			case "embed": {
				const b = getBody(r);
				return Boolean(b?.embeds && b.embeds.length > 0);
			}
			case "poll": {
				const b = getBody(r);
				return Boolean(b?.poll);
			}
			case "sticker": {
				const b = getBody(r);
				return Boolean(b?.stickers && b.stickers.length > 0);
			}
			case "forward": {
				const cnt = store.db.query<{ n: bigint }, [bigint, bigint]>(
					"SELECT COUNT(*) AS n FROM forward_snapshots WHERE channel_id = ? AND message_id = ? AND state = 0",
				).get(r.channel_id, r.message_id);
				return Boolean(cnt && cnt.n > 0n);
			}
		}
	};

	const passesMentions = (r: RawMessageRow): boolean => {
		if (opts.mentionEveryone === true && Number(r.mention_everyone) !== 1) return false;
		if (opts.mentionEveryone === false && Number(r.mention_everyone) === 1) return false;
		if (opts.mentionUserIds && opts.mentionUserIds.size > 0) {
			const rows = store.db.query<{ target_id: bigint }, [bigint, bigint]>(
				"SELECT target_id FROM mentions WHERE channel_id = ? AND message_id = ? AND target_kind = 0",
			).all(r.channel_id, r.message_id);
			let matched = false;
			for (const m of rows) {
				if (!opts.mentionUserIds.has(m.target_id)) continue;
				if (gate.isExcludedAccount(m.target_id)) continue;
				if (gate.isStrict && r.guild_id !== null && !gate.authorSharesIn(r.guild_id, r.channel_id, m.target_id)) continue;
				matched = true;
				break;
			}
			if (!matched) return false;
		}
		if (opts.excludeMentionUserIds && opts.excludeMentionUserIds.size > 0) {
			const rows = store.db.query<{ target_id: bigint }, [bigint, bigint]>(
				"SELECT target_id FROM mentions WHERE channel_id = ? AND message_id = ? AND target_kind = 0",
			).all(r.channel_id, r.message_id);
			for (const m of rows) {
				if (opts.excludeMentionUserIds.has(m.target_id)) return false;
			}
		}
		return true;
	};

	const passesFilters = (r: RawMessageRow): boolean => {
		if (opts.guildId !== undefined && r.guild_id !== opts.guildId) return false;
		if (opts.channelId !== undefined && r.channel_id !== opts.channelId) return false;
		if (opts.channelIds && opts.channelIds.size > 0 && !opts.channelIds.has(r.channel_id)) return false;
		if (opts.excludeChannelIds && opts.excludeChannelIds.has(r.channel_id)) return false;
		if (opts.authorId !== undefined && r.author_id !== opts.authorId) return false;
		if (opts.authorIds && opts.authorIds.size > 0 && (r.author_id === null || !opts.authorIds.has(r.author_id))) return false;
		if (opts.excludeAuthorIds && r.author_id !== null && opts.excludeAuthorIds.has(r.author_id)) return false;
		if (pinnedFilter !== null && (Number(r.pinned) === 1) !== pinnedFilter) return false;
		if (lowId !== null && r.message_id < lowId) return false;
		if (highId !== null && r.message_id > highId) return false;
		if (gate.messageDisposition(r) !== "full") return false;
		for (const k of mergedHas) {
			if (!rowHasKind(r, k)) return false;
		}
		for (const k of mergedExcludeHas) {
			if (rowHasKind(r, k)) return false;
		}
		if (!passesMentions(r)) return false;
		return true;
	};

	const matchedFiltered: Array<{ row: RawMessageRow; matchedIn: "message" | "forward"; rank: number }> = [];
	const seenMsg = new Set<bigint>();
	const MAX_SCAN = 20_000;
	let truncated = false;

	if (!parsed.ftsQuery) {
		const clauses: string[] = ["state = 0"];
		const params: (bigint | number)[] = [];
		if (opts.guildId !== undefined && opts.guildId !== null) { clauses.push("guild_id = ?"); params.push(opts.guildId); }
		if (opts.channelId !== undefined) { clauses.push("channel_id = ?"); params.push(opts.channelId); }
		if (opts.authorId !== undefined) { clauses.push("author_id = ?"); params.push(opts.authorId); }
		if (pinnedFilter === true) clauses.push("pinned = 1");
		else if (pinnedFilter === false) clauses.push("pinned = 0");
		if (mergedHas.includes("file") || mergedHas.includes("attachment")) clauses.push("attachment_count > 0");
		if (mergedHas.includes("link")) clauses.push("url_count > 0");
		if (lowId !== null) { clauses.push("message_id >= ?"); params.push(lowId); }
		if (highId !== null) { clauses.push("message_id <= ?"); params.push(highId); }

		const orderDir = sort === "oldest" ? "ASC" : "DESC";
		const chunkSize = Math.max(needCount * 3, 250);
		let cursorId: bigint | null = null;
		let scanned = 0;

		while (matchedFiltered.length < needCount && scanned < MAX_SCAN) {
			const pageClauses = [...clauses];
			const pageParams = [...params];
			if (cursorId !== null) {
				pageClauses.push(sort === "oldest" ? "message_id > ?" : "message_id < ?");
				pageParams.push(cursorId);
			}
			pageParams.push(BigInt(chunkSize));
			const rows = store.db.query<RawMessageRow, (bigint | number)[]>(
				`SELECT * FROM messages WHERE ${pageClauses.join(" AND ")} ORDER BY message_id ${orderDir} LIMIT ?`,
			).all(...pageParams);
			if (rows.length === 0) break;
			scanned += rows.length;
			cursorId = rows[rows.length - 1]!.message_id;
			for (const row of rows) {
				if (seenMsg.has(row.message_id)) continue;
				seenMsg.add(row.message_id);
				if (passesFilters(row)) matchedFiltered.push({ row, matchedIn: "message", rank: 0 });
			}
			if (rows.length < chunkSize) break;
		}
		if (scanned >= MAX_SCAN && matchedFiltered.length < needCount) truncated = true;
	} else {
		const rawFtsQuery = parsed.ftsQuery;
		const literalFallback = parsed.ftsLiteralFallback ?? rawFtsQuery;

		const runFtsRanked = (table: "msg_fts" | "fwd_fts", q: string, cap: number): Array<{ rowid: bigint; rank: number }> => {
			const sql = `SELECT rowid, bm25(${table}) AS rank FROM ${table} WHERE ${table} MATCH ? ORDER BY rank ASC, rowid DESC LIMIT ?`;
			try {
				return store.db.query<{ rowid: bigint; rank: number }, [string, bigint]>(sql).all(q, BigInt(cap));
			} catch {
				if (q === literalFallback) return [];
				try {
					return store.db.query<{ rowid: bigint; rank: number }, [string, bigint]>(sql).all(literalFallback, BigInt(cap));
				} catch {
					return [];
				}
			}
		};

		const runFtsChunk = (table: "msg_fts" | "fwd_fts", q: string, cursor: bigint | null, chunkLimit: number, asc: boolean): Array<{ rowid: bigint; rank: number }> => {
			const cmp = asc ? ">" : "<";
			const dir = asc ? "ASC" : "DESC";
			const sql = cursor === null
				? `SELECT rowid, bm25(${table}) AS rank FROM ${table} WHERE ${table} MATCH ? ORDER BY rowid ${dir} LIMIT ?`
				: `SELECT rowid, bm25(${table}) AS rank FROM ${table} WHERE ${table} MATCH ? AND rowid ${cmp} ? ORDER BY rowid ${dir} LIMIT ?`;
			try {
				return cursor === null
					? store.db.query<{ rowid: bigint; rank: number }, [string, bigint]>(sql).all(q, BigInt(chunkLimit))
					: store.db.query<{ rowid: bigint; rank: number }, [string, bigint, bigint]>(sql).all(q, cursor, BigInt(chunkLimit));
			} catch {
				if (q === literalFallback) return [];
				try {
					return cursor === null
						? store.db.query<{ rowid: bigint; rank: number }, [string, bigint]>(sql).all(literalFallback, BigInt(chunkLimit))
						: store.db.query<{ rowid: bigint; rank: number }, [string, bigint, bigint]>(sql).all(literalFallback, cursor, BigInt(chunkLimit));
				} catch {
					return [];
				}
			}
		};

		const loadAndFilterMsgHits = (hits: Array<{ rowid: bigint; rank: number }>) => {
			const rankMap = new Map(hits.map((h) => [h.rowid, h.rank]));
			const ids = hits.map((h) => h.rowid);
			for (let i = 0; i < ids.length; i += 400) {
				const chunk = ids.slice(i, i + 400);
				const marks = chunk.map(() => "?").join(",");
				const rows = store.db.query<RawMessageRow, bigint[]>(
					`SELECT * FROM messages WHERE message_id IN (${marks})`,
				).all(...chunk);
				for (const row of rows) {
					if (seenMsg.has(row.message_id)) continue;
					seenMsg.add(row.message_id);
					if (passesFilters(row)) {
						matchedFiltered.push({ row, matchedIn: "message", rank: rankMap.get(row.message_id) ?? 0 });
					}
				}
			}
		};

		const loadAndFilterFwdHits = (hits: Array<{ rowid: bigint; rank: number }>): number => {
			let added = 0;
			const rankMap = new Map(hits.map((h) => [h.rowid, h.rank]));
			const ids = hits.map((h) => h.rowid);
			const snaps: Array<{ snap_id: bigint; channel_id: bigint; message_id: bigint; origin_guild_id: bigint | null; origin_channel_id: bigint | null; origin_author_id: bigint | null }> = [];
			for (let i = 0; i < ids.length; i += 400) {
				const chunk = ids.slice(i, i + 400);
				const marks = chunk.map(() => "?").join(",");
				snaps.push(...store.db.query<{ snap_id: bigint; channel_id: bigint; message_id: bigint; origin_guild_id: bigint | null; origin_channel_id: bigint | null; origin_author_id: bigint | null }, bigint[]>(
					`SELECT snap_id, channel_id, message_id, origin_guild_id, origin_channel_id, origin_author_id FROM forward_snapshots WHERE snap_id IN (${marks}) AND state = 0`,
				).all(...chunk));
			}
			for (const s of snaps) {
				if (seenMsg.has(s.message_id)) continue;
				if (gate.isExcludedAccount(s.origin_author_id)) continue;
				const row = store.db.query<RawMessageRow, [bigint, bigint]>("SELECT * FROM messages WHERE channel_id = ? AND message_id = ?").get(s.channel_id, s.message_id);
				if (!row) continue;
				const isOutsideForward =
					s.origin_guild_id !== null
					&& row.guild_id !== null
					&& s.origin_guild_id !== row.guild_id;
				if (isOutsideForward) {
					if (gate.outsideForwardAuthorBlocked(row.guild_id, s.channel_id, s.origin_author_id)) continue;
				} else {
					const gState = row.guild_id !== null ? gate.guildMeta(row.guild_id).state : null;
					if (gate.isStrict && (gState === "active" || gState === "inherent") && s.origin_author_id === null && (s.origin_guild_id === null || s.origin_guild_id === row.guild_id)) continue;
					if (s.origin_author_id !== null && !gate.authorSharesIn(s.origin_guild_id ?? row.guild_id, s.origin_channel_id ?? s.channel_id, s.origin_author_id)) continue;
				}
				if (!passesFilters(row)) continue;
				seenMsg.add(s.message_id);
				matchedFiltered.push({ row, matchedIn: "forward", rank: (rankMap.get(s.snap_id) ?? 0) + 0.15 });
				added++;
			}
			return added;
		};

		if (sort === "relevance") {
			const rankCap = Math.min(Math.max(needCount * 16, 1_500), MAX_SCAN);
			const msgRanked = runFtsRanked("msg_fts", rawFtsQuery, rankCap);
			loadAndFilterMsgHits(msgRanked);
			if (msgRanked.length >= rankCap) truncated = true;

			if (opts.includeForwards !== false) {
				const fwdRanked = runFtsRanked("fwd_fts", rawFtsQuery, Math.min(rankCap, 5_000));
				loadAndFilterFwdHits(fwdRanked);
				if (fwdRanked.length >= Math.min(rankCap, 5_000)) truncated = true;
			}
		} else {
			const asc = sort === "oldest";
			let msgCursor: bigint | null = asc
				? (lowId !== null && lowId > 0n ? lowId - 1n : null)
				: (highId !== null ? highId + 1n : null);
			let scannedMsgs = 0;
			const chunkSize = Math.max(needCount * 4, 250);
			while (matchedFiltered.length < needCount && scannedMsgs < MAX_SCAN) {
				const msgHits = runFtsChunk("msg_fts", rawFtsQuery, msgCursor, chunkSize, asc);
				if (msgHits.length === 0) break;
				scannedMsgs += msgHits.length;
				msgCursor = msgHits[msgHits.length - 1]!.rowid;
				loadAndFilterMsgHits(msgHits);
				if (!asc && lowId !== null && msgCursor < lowId) break;
				if (asc && highId !== null && msgCursor > highId) break;
				if (msgHits.length < chunkSize) break;
			}
			if (scannedMsgs >= MAX_SCAN && matchedFiltered.length < needCount) truncated = true;

			if (opts.includeForwards !== false) {
				let fwdCursor: bigint | null = null;
				let scannedFwds = 0;
				const fwdChunkSize = Math.max(needCount * 3, 150);
				let fwdVisibleCount = 0;
				while (fwdVisibleCount < needCount && scannedFwds < MAX_SCAN) {
					const fwdHits = runFtsChunk("fwd_fts", rawFtsQuery, fwdCursor, fwdChunkSize, asc);
					if (fwdHits.length === 0) break;
					scannedFwds += fwdHits.length;
					fwdCursor = fwdHits[fwdHits.length - 1]!.rowid;
					fwdVisibleCount += loadAndFilterFwdHits(fwdHits);
					if (fwdHits.length < fwdChunkSize) break;
				}
				if (scannedFwds >= MAX_SCAN && fwdVisibleCount < needCount) truncated = true;
			}
		}
	}

	if (sort === "relevance") {
		const scoreTerms = [...parsed.phrases, ...parsed.textTerms]
			.map((t) => t.replace(/\*$/, "").trim().toLowerCase())
			.filter(Boolean);
		const relevanceScore = (item: { row: RawMessageRow; matchedIn: "message" | "forward"; rank: number }): number => {
			// Guard against SQLite FTS5's negative IDF when a term appears in >50% of documents
			let score = Math.max(0, -item.rank);
			if (scoreTerms.length > 0) {
				const body = getBody(item.row);
				const text = (body?.content ?? "").toLowerCase();
				const docLen = Math.max(1, Number(item.row.word_count));
				for (const term of scoreTerms) {
					let hitsInDoc = 0;
					let pos = 0;
					while ((pos = text.indexOf(term, pos)) !== -1) {
						hitsInDoc++;
						pos += term.length;
					}
					if (hitsInDoc > 0) {
						// BM25-style saturating TF normalized by document length
						score += ((hitsInDoc * 2.2) / (hitsInDoc + 1.2 * (0.25 + 0.75 * (docLen / 20)))) * (term.includes(" ") ? 1.5 : 1.0);
					}
				}
			}
			if (item.matchedIn === "forward") score *= 0.92;
			return score;
		};
		const scored = new Map(matchedFiltered.map((m) => [m.row.message_id, relevanceScore(m)]));
		for (const item of matchedFiltered) item.rank = -(scored.get(item.row.message_id) ?? 0);
		matchedFiltered.sort((a, b) => {
			const diff = a.rank - b.rank;
			if (Math.abs(diff) > 1e-6) return diff;
			return b.row.message_id > a.row.message_id ? 1 : b.row.message_id < a.row.message_id ? -1 : 0;
		});
	} else if (sort === "oldest") {
		matchedFiltered.sort((a, b) => (a.row.message_id < b.row.message_id ? -1 : a.row.message_id > b.row.message_id ? 1 : 0));
	} else {
		matchedFiltered.sort((a, b) => (b.row.message_id > a.row.message_id ? 1 : b.row.message_id < a.row.message_id ? -1 : 0));
	}

	const totalHits = matchedFiltered.length;
	const hasMore = totalHits > offset + limit || truncated;
	const page = matchedFiltered.slice(offset, offset + limit);
	const hydrated = hydrateMessages(store, gate, page.map((p) => p.row));
	const byId = new Map(hydrated.map((m) => [m.messageId, m]));
	const chCache = new Map<bigint, { channel_type: bigint; name: string | null; guild_id: bigint | null; owner_id: bigint | null; starter_author_id: bigint | null } | null>();
	const highlightTerms = [...parsed.phrases, ...parsed.textTerms];

	const hits: SearchHit[] = [];
	for (const item of page) {
		const msg = byId.get(item.row.message_id);
		if (!msg) continue;
		if (!chCache.has(msg.channelId)) {
			chCache.set(msg.channelId, store.db.query<{ channel_type: bigint; name: string | null; guild_id: bigint | null; owner_id: bigint | null; starter_author_id: bigint | null }, [bigint]>(
				"SELECT channel_type, name, guild_id, owner_id, starter_author_id FROM channels WHERE channel_id = ?",
			).get(msg.channelId) ?? null);
		}
		const ch = chCache.get(msg.channelId);
		const chType = ch ? Number(ch.channel_type) : 0;
		const chName = ch && gate.canShowThreadTitle({ ...ch, channel_id: msg.channelId }) ? ch.name : ch ? "[redacted]" : null;
		const snippetSource = item.matchedIn === "forward"
			? (msg.forwarded.find((f) => !f.redacted && f.content)?.content ?? msg.content)
			: (msg.content || msg.embeds.map((e) => [e.title, e.description].filter(Boolean).join(" ")).join(" ") || msg.attachments.map((a) => a.filename).join(" "));
		hits.push({
			message: msg,
			matchedIn: item.matchedIn,
			containerName: chName,
			containerRef: formatContainerRef(msg.channelId, chType),
			...(sort === "relevance" ? { score: Number((-item.rank).toFixed(4)) } : {}),
			...(snippetSource ? { snippet: buildMatchSnippet(snippetSource, highlightTerms) } : {}),
		});
	}

	return { query, hits, hasMore, totalHits, offset, sort };
}

/** 8. List pinned messages in a container in O(pins) via partial index idx_msg_pinned. */
export function listPins(store: DiscordStore, ctx: ReadContext, channelId: bigint): HydratedMessage[] {
	const gate = new ReadGate(store, ctx);
	if (!gate.canReadChannel(channelId)) return [];
	const rows = store.db.query<RawMessageRow, [bigint]>(
		"SELECT * FROM messages WHERE channel_id = ? AND pinned = 1 AND state = 0 ORDER BY message_id DESC",
	).all(channelId);
	return hydrateMessages(store, gate, rows);
}
