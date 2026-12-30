import {
	ChannelType,
	containerNoun,
	discordJumpUrl,
	formatContainerRef,
	formatMessageRef,
	formatUserRef,
	isThreadType,
	MessageType,
	parseSnowflake,
	snowflakeToIso,
	type Snowflake,
} from "../snowflake.ts";
import { decompressBody, MessageState, type StoredMessageBody } from "../store.ts";
import { guildSetting, isGuildActive, type GuildControl } from "../bot/control-store.ts";
import type { DiscordChannel, DiscordMember } from "../bot/discord-rest.ts";
import { hmacPlaceholder, type CallerScope, type LiveGuildSnapshot, type ReadAccessGate } from "./gate.ts";

export interface ResolvedUserReference {
	kind: "user";
	raw: string;
	id: Snowflake;
	ref: string;
	accessible: boolean;
	display?: string;
	username?: string;
	bot?: boolean;
}

export interface ResolvedRoleReference {
	kind: "role";
	raw: string;
	id: Snowflake;
	name: string;
	accessible: boolean;
}

export interface ResolvedBroadcastReference {
	kind: "everyone" | "here";
	raw: string;
	accessible: true;
}

export interface ResolvedChannelReference {
	kind: "channel" | "channel_link";
	raw: string;
	id: Snowflake;
	guild_id?: Snowflake | null;
	accessible: boolean;
	ref?: string;
	name?: string;
	channel_kind?: string;
	parent_id?: Snowflake | null;
	parent_name?: string | null;
	category_id?: Snowflake | null;
	category_name?: string | null;
	place?: string;
}

export interface ResolvedMessageLinkReference {
	kind: "message_link";
	raw: string;
	guild_id: Snowflake | null;
	channel_id: Snowflake;
	message_id: Snowflake;
	accessible: boolean;
	status: "ok" | "unfetched" | "deleted" | "not_shared" | "hidden";
	ref?: string;
	jump_url?: string;
	channel_name?: string;
	place?: string;
	author_id?: Snowflake | null;
	author_display?: string;
	timestamp?: string;
	excerpt?: string;
}

export interface ResolvedTimestampReference {
	kind: "timestamp";
	raw: string;
	unix: number;
	iso: string;
	style: string;
	rendered: string;
	accessible: true;
}

export interface ResolvedEmojiReference {
	kind: "emoji";
	raw: string;
	id: Snowflake;
	name: string;
	animated: boolean;
	accessible: true;
}

export interface ResolvedCommandReference {
	kind: "command";
	raw: string;
	id: Snowflake;
	name: string;
	accessible: true;
}

export type ResolvedReference =
	| ResolvedUserReference
	| ResolvedRoleReference
	| ResolvedBroadcastReference
	| ResolvedChannelReference
	| ResolvedMessageLinkReference
	| ResolvedTimestampReference
	| ResolvedEmojiReference
	| ResolvedCommandReference;

export interface ProjectedMentions {
	users: Array<{ id: Snowflake; ref: string; display?: string; username?: string; accessible: boolean }>;
	roles: Array<{ id: Snowflake; name: string }>;
	channels: Array<{ id: Snowflake; ref?: string; name?: string; place?: string; accessible: boolean }>;
	everyone: boolean;
}

export interface SystemEventInfo {
	kind: string;
	summary: string;
	target_ref?: string;
	target_name?: string;
}

export interface ChannelPlaceInfo {
	name: string;
	kind: string;
	ref: string;
	parent_id: Snowflake | null;
	parent_name: string | null;
	category_id: Snowflake | null;
	category_name: string | null;
	place: string;
}

interface CheckedChannel {
	accessible: boolean;
	viewable?: boolean;
	ctrl?: GuildControl;
	snap?: LiveGuildSnapshot;
	channel?: DiscordChannel;
	confirmedParentId?: Snowflake;
	placeInfo?: ChannelPlaceInfo;
}

const INLINE_TOKEN_RE =
	/https?:\/\/(?:(?:www|canary|ptb)\.)?discord(?:app)?\.com\/channels\/(@me|[0-9]{1,20})\/([0-9]{1,20})(?:\/([0-9]{1,20}))?(?:\?[^\s)>\]]*)?|<@!?([0-9]{1,20})>|<@&([0-9]{1,20})>|<#([0-9]{1,20})>|<t:(-?[0-9]{1,15})(?::([tTdDfFR]))?>|<(a?):([A-Za-z0-9_]{1,64}):([0-9]{1,20})>|<\/([a-z0-9 _-]{1,100}):([0-9]{1,20})>|(?<![A-Za-z0-9_@])@(everyone|here)\b/gi;

const MAX_EXCERPT_CHARS = 140;

export function formatDiscordTimestamp(unix: number, style: string): { iso: string; rendered: string } {
	const d = new Date(unix * 1000);
	if (!Number.isFinite(d.getTime())) return { iso: "", rendered: `<t:${unix}${style ? `:${style}` : ""}>` };
	const iso = d.toISOString();
	const date = iso.slice(0, 10);
	const hm = iso.slice(11, 16);
	const hms = iso.slice(11, 19);
	switch (style) {
		case "t":
			return { iso, rendered: `${hm} UTC` };
		case "T":
			return { iso, rendered: `${hms} UTC` };
		case "d":
		case "D":
			return { iso, rendered: date };
		case "F":
			return { iso, rendered: `${date} ${hms} UTC` };
		case "R":
		case "f":
		default:
			return { iso, rendered: `${date} ${hm} UTC` };
	}
}

function truncateExcerpt(text: string, maxChars = MAX_EXCERPT_CHARS): string {
	const collapsed = text.replace(/\s+/g, " ").trim();
	if (collapsed.length <= maxChars) return collapsed;
	return `${collapsed.slice(0, maxChars - 1).trimEnd()}…`;
}

export class ReferenceResolver {
	private readonly guildCache = new Map<Snowflake, { ctrl: GuildControl; snap: LiveGuildSnapshot } | null>();
	private readonly channelCache = new Map<string, CheckedChannel>();
	private readonly memberCache = new Map<string, DiscordMember | null>();

	constructor(
		readonly gate: ReadAccessGate,
		readonly caller: CallerScope,
		readonly primaryCtrl: GuildControl,
		readonly primarySnap: LiveGuildSnapshot,
	) {
		this.guildCache.set(primaryCtrl.guildId, { ctrl: primaryCtrl, snap: primarySnap });
	}

	private get core() {
		return this.gate.control.core;
	}

	channelPlace(ctrl: GuildControl, snap: LiveGuildSnapshot, ch: DiscordChannel, confirmedParentId: Snowflake): ChannelPlaceInfo {
		const isThread = isThreadType(ch.type);
		const parentCh = ch.parent_id ? snap.channels.get(ch.parent_id) ?? null : null;
		const kind = containerNoun(ch.type, parentCh?.type ?? null).replace(/ /g, "_");
		const ref = formatContainerRef(parseSnowflake(ch.id), ch.type);

		let name = ch.name ?? ch.id;
		if (isThread) {
			const meta = this.core.db
				.query<{ owner_id: bigint | null; starter_author_id: bigint | null }, [bigint]>(
					"SELECT owner_id, starter_author_id FROM channels WHERE channel_id = ?",
				)
				.get(parseSnowflake(ch.id));
			const owner = ch.owner_id ?? meta?.owner_id?.toString() ?? null;
			const starter = meta?.starter_author_id?.toString() ?? null;
			if (!this.gate.canShowThreadTitle(ctrl, confirmedParentId, owner, starter)) {
				name = "[redacted]";
			}
		}

		if (isThread) {
			const parentName = parentCh?.name ?? ch.parent_id ?? null;
			const catCh = parentCh?.parent_id ? snap.channels.get(parentCh.parent_id) ?? null : null;
			const categoryId = catCh?.type === ChannelType.GUILD_CATEGORY ? catCh.id : null;
			const categoryName = catCh?.type === ChannelType.GUILD_CATEGORY ? (catCh.name ?? null) : null;
			const place = parentName ? `#${parentName} > ${name}` : name;
			return {
				name,
				kind,
				ref,
				parent_id: ch.parent_id ?? null,
				parent_name: parentName,
				category_id: categoryId,
				category_name: categoryName,
				place,
			};
		}

		const categoryCh = parentCh && parentCh.type === ChannelType.GUILD_CATEGORY ? parentCh : null;
		const categoryId = categoryCh?.id ?? null;
		const categoryName = categoryCh?.name ?? null;
		const label = ch.type === ChannelType.GUILD_VOICE || ch.type === ChannelType.GUILD_STAGE_VOICE
			? name
			: ch.type === ChannelType.GUILD_CATEGORY
				? name
				: `#${name}`;
		const place = categoryName ? `${categoryName} / ${label}` : label;
		return {
			name,
			kind,
			ref,
			parent_id: ch.parent_id ?? null,
			parent_name: categoryName,
			category_id: categoryId,
			category_name: categoryName,
			place,
		};
	}

	loadedSnapshots(): LiveGuildSnapshot[] {
		const out: LiveGuildSnapshot[] = [];
		for (const entry of this.guildCache.values()) {
			if (entry) out.push(entry.snap);
		}
		return out;
	}

	private async loadGuild(guildId: Snowflake): Promise<{ ctrl: GuildControl; snap: LiveGuildSnapshot } | null> {
		if (this.guildCache.has(guildId)) return this.guildCache.get(guildId)!;
		if (this.caller.guildId && this.caller.guildId !== guildId) {
			this.guildCache.set(guildId, null);
			return null;
		}
		const ctrl = this.gate.control.guildControl(guildId);
		if (!ctrl || !isGuildActive(ctrl)) {
			this.guildCache.set(guildId, null);
			return null;
		}
		const snap = await this.gate.loadGuildAccess(guildId, this.caller.userId);
		const entry = snap ? { ctrl, snap } : null;
		this.guildCache.set(guildId, entry);
		return entry;
	}

	async checkChannel(guildId: Snowflake | null, channelId: Snowflake): Promise<CheckedChannel> {
		const targetGuildId = guildId ?? this.primaryCtrl.guildId;
		const key = `${targetGuildId}:${channelId}`;
		const cached = this.channelCache.get(key);
		if (cached) return cached;

		const loaded = await this.loadGuild(targetGuildId);
		if (!loaded) {
			const denied: CheckedChannel = { accessible: false, viewable: false };
			this.channelCache.set(key, denied);
			return denied;
		}
		const { ctrl, snap } = loaded;
		let ch = snap.readChannels.get(channelId) ?? snap.channels.get(channelId) ?? null;
		if (!ch) {
			const fetched = await this.gate.fetchChannelCached(channelId);
			if (fetched && fetched.id === channelId && fetched.guild_id === ctrl.guildId) ch = fetched;
		}
		if (!ch) {
			const denied: CheckedChannel = { accessible: false, viewable: false };
			this.channelCache.set(key, denied);
			return denied;
		}
		const view = await this.gate.canCallerViewChannel(ctrl, snap, this.caller.userId, ch);
		if (!view.canView) {
			const denied: CheckedChannel = { accessible: false, viewable: false };
			this.channelCache.set(key, denied);
			return denied;
		}
		if (view.canReadHistory) snap.readChannels.set(ch.id, ch);
		const placeInfo = this.channelPlace(ctrl, snap, ch, view.confirmedParentId);
		const res: CheckedChannel = {
			accessible: view.canReadHistory,
			viewable: true,
			ctrl,
			snap,
			channel: ch,
			confirmedParentId: view.confirmedParentId,
			placeInfo,
		};
		this.channelCache.set(key, res);
		return res;
	}

	async resolveUserDisplay(ctrl: GuildControl, snap: LiveGuildSnapshot, userId: Snowflake): Promise<{ username?: string; display?: string; bot?: boolean }> {
		const stored = this.gate.userName(userId, ctrl.guildId);
		const isBot = this.gate.isBotAuthor(userId);
		if (stored.display) return { ...stored, ...(isBot ? { bot: true } : {}) };

		if (snap.member?.user?.id === userId) {
			const display = snap.member.nick ?? snap.member.user.global_name ?? snap.member.user.username;
			return {
				...(snap.member.user.username ? { username: snap.member.user.username } : {}),
				...(display ? { display } : {}),
				...(snap.member.user.bot ? { bot: true } : {}),
			};
		}

		const mKey = `${ctrl.guildId}:${userId}`;
		let member = this.memberCache.get(mKey);
		if (member === undefined) {
			member = await this.gate.rest.guildMember(ctrl.guildId, userId).catch(() => null);
			this.memberCache.set(mKey, member);
		}
		if (member?.user) {
			const display = member.nick ?? member.user.global_name ?? member.user.username;
			return {
				...(member.user.username ? { username: member.user.username } : {}),
				...(display ? { display } : {}),
				...(member.user.bot ? { bot: true } : {}),
			};
		}
		return { ...stored, ...(isBot ? { bot: true } : {}) };
	}

	private async resolveMessageLink(
		raw: string,
		guildPart: string,
		channelId: Snowflake,
		messageId: Snowflake,
		resolveNestedLinks: boolean,
	): Promise<{ ref: ResolvedMessageLinkReference; rendered: string }> {
		const guildId = guildPart === "@me" ? null : guildPart;
		if (!guildId) {
			return {
				ref: { kind: "message_link", raw, guild_id: null, channel_id: channelId, message_id: messageId, accessible: false, status: "hidden" },
				rendered: raw,
			};
		}

		const chRes = await this.checkChannel(guildId, channelId);
		if (!chRes.accessible || !chRes.ctrl || !chRes.snap || !chRes.confirmedParentId || !chRes.placeInfo) {
			if (chRes.viewable && chRes.placeInfo) {
				return {
					ref: {
						kind: "message_link",
						raw,
						guild_id: guildId,
						channel_id: channelId,
						message_id: messageId,
						accessible: false,
						status: "hidden",
						channel_name: chRes.placeInfo.name,
						place: chRes.placeInfo.place,
					},
					rendered: `[${chRes.placeInfo.place}](${raw})`,
				};
			}
			return {
				ref: { kind: "message_link", raw, guild_id: guildId, channel_id: channelId, message_id: messageId, accessible: false, status: "hidden" },
				rendered: raw,
			};
		}

		const msgRef = formatMessageRef(parseSnowflake(channelId), parseSnowflake(messageId));
		const jumpUrl = discordJumpUrl(parseSnowflake(guildId), parseSnowflake(channelId), parseSnowflake(messageId));
		const fallbackTs = snowflakeToIso(parseSnowflake(messageId));
		const place = chRes.placeInfo.place;
		const chName = chRes.placeInfo.name;

		const row = this.core.db
			.query<{
				author_id: bigint | null;
				webhook_id: bigint | null;
				state: bigint;
				sent_ms: bigint;
				body_zstd: Uint8Array | null;
			}, [bigint, bigint]>(
				"SELECT author_id, webhook_id, state, sent_ms, body_zstd FROM messages WHERE channel_id = ? AND message_id = ?",
			)
			.get(parseSnowflake(channelId), parseSnowflake(messageId));

		if (!row) {
			const date = fallbackTs.slice(0, 10);
			return {
				ref: {
					kind: "message_link",
					raw,
					guild_id: guildId,
					channel_id: channelId,
					message_id: messageId,
					accessible: true,
					status: "unfetched",
					ref: msgRef,
					jump_url: jumpUrl,
					channel_name: chName,
					place,
					timestamp: fallbackTs,
				},
				rendered: `[${place} · ${date}](${msgRef})`,
			};
		}

		const state = Number(row.state);
		if (state === MessageState.DELETED) {
			return {
				ref: {
					kind: "message_link",
					raw,
					guild_id: guildId,
					channel_id: channelId,
					message_id: messageId,
					accessible: true,
					status: "deleted",
					ref: msgRef,
					jump_url: jumpUrl,
					channel_name: chName,
					place,
					timestamp: new Date(Number(row.sent_ms)).toISOString(),
				},
				rendered: `[${place} · deleted message](${msgRef})`,
			};
		}

		const authorId = row.author_id ? row.author_id.toString() : null;
		const isBot = row.webhook_id !== null || this.gate.isBotAuthor(authorId);
		if (state !== MessageState.LIVE || !this.gate.authorCanBeServed(chRes.ctrl, chRes.confirmedParentId, authorId, isBot)) {
			return {
				ref: {
					kind: "message_link",
					raw,
					guild_id: guildId,
					channel_id: channelId,
					message_id: messageId,
					accessible: true,
					status: "not_shared",
					ref: msgRef,
					jump_url: jumpUrl,
					channel_name: chName,
					place,
				},
				rendered: `[${place} · unavailable message](${msgRef})`,
			};
		}

		const authorInfo = authorId ? await this.resolveUserDisplay(chRes.ctrl, chRes.snap, authorId) : {};
		const authorDisplay = authorInfo.display ?? authorInfo.username ?? authorId ?? "unknown";
		const ts = new Date(Number(row.sent_ms)).toISOString();
		const body = decompressBody<StoredMessageBody>(row.body_zstd);
		let excerpt = "";
		if (body?.content?.trim()) {
			const cleanContent = this.gate.rewriteMentions(body.content, chRes.ctrl, channelId, chRes.confirmedParentId);
			if (resolveNestedLinks) {
				const sub = await this.resolveText(cleanContent, {
					ctrl: chRes.ctrl,
					snap: chRes.snap,
					channelId,
					confirmedId: chRes.confirmedParentId,
					resolveNestedLinks: false,
				});
				excerpt = truncateExcerpt(sub.rendered);
			} else {
				excerpt = truncateExcerpt(cleanContent);
			}
		} else if (body?.embeds?.[0]?.title) {
			excerpt = truncateExcerpt(this.gate.rewriteMentions(body.embeds[0].title, chRes.ctrl, channelId, chRes.confirmedParentId));
		}

		const date = ts.slice(0, 10);
		const label = excerpt ? `${place} · ${authorDisplay} · ${date}: "${excerpt}"` : `${place} · ${authorDisplay} · ${date}`;
		return {
			ref: {
				kind: "message_link",
				raw,
				guild_id: guildId,
				channel_id: channelId,
				message_id: messageId,
				accessible: true,
				status: "ok",
				ref: msgRef,
				jump_url: jumpUrl,
				channel_name: chName,
				place,
				author_id: authorId,
				author_display: authorDisplay,
				timestamp: ts,
				...(excerpt ? { excerpt } : {}),
			},
			rendered: `[${label}](${msgRef})`,
		};
	}

	async resolveText(
		text: string,
		opts: { ctrl?: GuildControl; snap?: LiveGuildSnapshot; channelId: Snowflake; confirmedId: Snowflake; resolveNestedLinks?: boolean },
	): Promise<{ rendered: string; references: ResolvedReference[]; mentions: ProjectedMentions }> {
		const ctrl = opts.ctrl ?? this.primaryCtrl;
		const snap = opts.snap ?? this.primarySnap;
		const resolveNestedLinks = opts.resolveNestedLinks ?? true;
		const mentions: ProjectedMentions = { users: [], roles: [], channels: [], everyone: false };
		const references: ResolvedReference[] = [];
		const seenUser = new Set<string>();
		const seenRole = new Set<string>();
		const seenCh = new Set<string>();

		if (!text) return { rendered: text, references, mentions };

		const matches = [...text.matchAll(INLINE_TOKEN_RE)];
		if (!matches.length) return { rendered: text, references, mentions };

		// Pre-warm referenced channels/threads in bounded parallel batches so messages with many links avoid sequential REST waterfalls.
		const toWarm: Array<{ gid: Snowflake; cid: Snowflake }> = [];
		const warmSeen = new Set<string>();
		for (const m of matches) {
			if (m[1] !== undefined && m[2] !== undefined && m[1] !== "@me") {
				const k = `${m[1]}:${m[2]}`;
				if (!warmSeen.has(k)) {
					warmSeen.add(k);
					toWarm.push({ gid: m[1], cid: m[2] });
				}
			} else if (m[6] !== undefined) {
				const k = `${ctrl.guildId}:${m[6]}`;
				if (!warmSeen.has(k)) {
					warmSeen.add(k);
					toWarm.push({ gid: ctrl.guildId, cid: m[6] });
				}
			}
		}
		for (let i = 0; i < toWarm.length; i += 12) {
			await Promise.all(toWarm.slice(i, i + 12).map(({ gid, cid }) => this.checkChannel(gid, cid)));
		}

		const parts: string[] = [];
		let cursor = 0;

		for (const m of matches) {
			const start = m.index ?? 0;
			const raw = m[0]!;
			if (start > cursor) parts.push(text.slice(cursor, start));
			cursor = start + raw.length;

			// 1. Discord message or channel URL
			if (m[1] !== undefined && m[2] !== undefined) {
				const guildPart = m[1];
				const cid = m[2];
				const mid = m[3];
				if (mid) {
					const res = await this.resolveMessageLink(raw, guildPart, cid, mid, resolveNestedLinks);
					references.push(res.ref);
					parts.push(res.rendered);
				} else {
					const gid = guildPart === "@me" ? null : guildPart;
					const chRes = gid ? await this.checkChannel(gid, cid) : { accessible: false as const, viewable: false as const };
					if (chRes.viewable && chRes.placeInfo) {
						references.push({
							kind: "channel_link",
							raw,
							id: cid,
							guild_id: gid,
							accessible: true,
							ref: chRes.placeInfo.ref,
							name: chRes.placeInfo.name,
							channel_kind: chRes.placeInfo.kind,
							parent_id: chRes.placeInfo.parent_id,
							parent_name: chRes.placeInfo.parent_name,
							category_id: chRes.placeInfo.category_id,
							category_name: chRes.placeInfo.category_name,
							place: chRes.placeInfo.place,
						});
						parts.push(`[${chRes.placeInfo.place}](${chRes.placeInfo.ref})`);
					} else {
						references.push({ kind: "channel_link", raw, id: cid, guild_id: gid, accessible: false });
						parts.push(raw);
					}
				}
				continue;
			}

			// 2. User mention <@id> or <@!id>
			if (m[4] !== undefined) {
				const uid = m[4];
				const uRef = formatUserRef(parseSnowflake(uid));
				if (this.gate.authorCanBeServed(ctrl, opts.confirmedId, uid)) {
					const info = await this.resolveUserDisplay(ctrl, snap, uid);
					const display = info.display ?? info.username ?? uid;
					references.push({
						kind: "user",
						raw,
						id: uid,
						ref: uRef,
						accessible: true,
						display,
						...(info.username ? { username: info.username } : {}),
						...(info.bot ? { bot: true } : {}),
					});
					if (!seenUser.has(uid)) {
						seenUser.add(uid);
						mentions.users.push({ id: uid, ref: uRef, display, ...(info.username ? { username: info.username } : {}), accessible: true });
					}
					parts.push(`@${display}`);
				} else {
					const namesSetting = guildSetting(ctrl, "names");
					let rendered = "@[redacted]";
					let shownDisplay: string | undefined;
					if (namesSetting === "shown" && ctrl.policy.memberMode !== "opt-in") {
						const info = this.gate.userName(uid, ctrl.guildId);
						if (info.display) {
							rendered = `@${info.display}`;
							shownDisplay = info.display;
						}
					} else if (namesSetting === "placeholder") {
						rendered = `@${hmacPlaceholder(ctrl.salt, opts.channelId, uid)}`;
					}
					references.push({
						kind: "user",
						raw,
						id: uid,
						ref: uRef,
						accessible: false,
						...(shownDisplay ? { display: shownDisplay } : {}),
					});
					if (!seenUser.has(uid)) {
						seenUser.add(uid);
						mentions.users.push({ id: uid, ref: uRef, ...(shownDisplay ? { display: shownDisplay } : {}), accessible: false });
					}
					parts.push(rendered);
				}
				continue;
			}

			// 3. Role mention <@&id>
			if (m[5] !== undefined) {
				const rid = m[5];
				const role = snap.roles.find((r) => r.id === rid);
				const name = role?.name ?? "unknown-role";
				references.push({ kind: "role", raw, id: rid, name, accessible: Boolean(role) });
				if (!seenRole.has(rid)) {
					seenRole.add(rid);
					mentions.roles.push({ id: rid, name });
				}
				parts.push(`@${name}`);
				continue;
			}

			// 4. Channel / thread mention <#id>
			if (m[6] !== undefined) {
				const cid = m[6];
				const chRes = await this.checkChannel(ctrl.guildId, cid);
				if (chRes.viewable && chRes.placeInfo) {
					references.push({
						kind: "channel",
						raw,
						id: cid,
						guild_id: ctrl.guildId,
						accessible: true,
						ref: chRes.placeInfo.ref,
						name: chRes.placeInfo.name,
						channel_kind: chRes.placeInfo.kind,
						parent_id: chRes.placeInfo.parent_id,
						parent_name: chRes.placeInfo.parent_name,
						category_id: chRes.placeInfo.category_id,
						category_name: chRes.placeInfo.category_name,
						place: chRes.placeInfo.place,
					});
					if (!seenCh.has(cid)) {
						seenCh.add(cid);
						mentions.channels.push({ id: cid, ref: chRes.placeInfo.ref, name: chRes.placeInfo.name, place: chRes.placeInfo.place, accessible: true });
					}
					parts.push(`[${chRes.placeInfo.place}](${chRes.placeInfo.ref})`);
				} else {
					references.push({ kind: "channel", raw, id: cid, guild_id: ctrl.guildId, accessible: false });
					if (!seenCh.has(cid)) {
						seenCh.add(cid);
						mentions.channels.push({ id: cid, accessible: false });
					}
					parts.push("#unknown-channel");
				}
				continue;
			}

			// 5. Discord timestamp <t:unix[:style]>
			if (m[7] !== undefined) {
				const unix = Number(m[7]);
				const style = m[8] ?? "f";
				const fmt = formatDiscordTimestamp(unix, style);
				references.push({ kind: "timestamp", raw, unix, iso: fmt.iso, style, rendered: fmt.rendered, accessible: true });
				parts.push(fmt.rendered);
				continue;
			}

			// 6. Custom / animated emoji <:name:id> or <a:name:id>
			if (m[10] !== undefined && m[11] !== undefined) {
				const animated = m[9] === "a";
				const name = m[10];
				const id = m[11];
				references.push({ kind: "emoji", raw, id, name, animated, accessible: true });
				parts.push(`:${name}:`);
				continue;
			}

			// 7. Slash command mention </name:id>
			if (m[12] !== undefined && m[13] !== undefined) {
				const name = m[12];
				const id = m[13];
				references.push({ kind: "command", raw, id, name, accessible: true });
				parts.push(`\`/${name}\``);
				continue;
			}

			// 8. @everyone / @here
			if (m[14] !== undefined) {
				const kind = m[14].toLowerCase() === "here" ? "here" : "everyone";
				mentions.everyone = true;
				references.push({ kind, raw, accessible: true });
				parts.push(raw);
				continue;
			}

			parts.push(raw);
		}

		if (cursor < text.length) parts.push(text.slice(cursor));
		return { rendered: parts.join(""), references, mentions };
	}

	describeSystemMessage(
		messageType: number,
		content: string,
		authorDisplay: string,
		replyRef?: { channel_id: Snowflake; message_id: Snowflake },
	): SystemEventInfo | undefined {
		switch (messageType) {
			case MessageType.DEFAULT:
			case MessageType.REPLY:
				return undefined;
			case MessageType.RECIPIENT_ADD:
				return { kind: "recipient_add", summary: `${authorDisplay} added someone to the group.` };
			case MessageType.RECIPIENT_REMOVE:
				return { kind: "recipient_remove", summary: `${authorDisplay} removed someone from the group.` };
			case MessageType.CALL:
				return { kind: "call", summary: `${authorDisplay} started a call.` };
			case MessageType.CHANNEL_NAME_CHANGE:
				return {
					kind: "channel_name_change",
					summary: content ? `${authorDisplay} changed the channel name to **${content}**.` : `${authorDisplay} changed the channel name.`,
					...(content ? { target_name: content } : {}),
				};
			case MessageType.CHANNEL_ICON_CHANGE:
				return { kind: "channel_icon_change", summary: `${authorDisplay} changed the channel icon.` };
			case MessageType.CHANNEL_PINNED_MESSAGE: {
				const ref = replyRef ? formatMessageRef(parseSnowflake(replyRef.channel_id), parseSnowflake(replyRef.message_id)) : undefined;
				return {
					kind: "channel_pinned_message",
					summary: ref ? `${authorDisplay} pinned a message (${ref}).` : `${authorDisplay} pinned a message to this channel.`,
					...(ref ? { target_ref: ref } : {}),
				};
			}
			case MessageType.USER_JOIN:
				return { kind: "user_join", summary: `${authorDisplay} joined the server.` };
			case MessageType.THREAD_CREATED:
				return {
					kind: "thread_created",
					summary: content ? `${authorDisplay} started a thread: **${content}**.` : `${authorDisplay} started a thread.`,
					...(content ? { target_name: content } : {}),
				};
			case MessageType.CHAT_INPUT_COMMAND:
				return { kind: "slash_command", summary: `${authorDisplay} used a slash command.` };
			case MessageType.THREAD_STARTER_MESSAGE: {
				const ref = replyRef ? formatMessageRef(parseSnowflake(replyRef.channel_id), parseSnowflake(replyRef.message_id)) : undefined;
				return {
					kind: "thread_starter_message",
					summary: ref ? `Thread starter message (${ref}).` : `Thread starter message.`,
					...(ref ? { target_ref: ref } : {}),
				};
			}
			default:
				return { kind: `system_${messageType}`, summary: `System message (type ${messageType}).` };
		}
	}
}
