import { applyChannelOverwritesPure, computeBasePermissionsPure, Perm } from "../permissions.ts";
import { ChannelType, isCategoryType, isThreadType, parseSnowflake, type Snowflake } from "../snowflake.ts";
import type { ChannelUpsertEvent, MessageUpsertEvent } from "../wire.ts";
import { ControlStore, guildSetting, isGuildActive, PENDING, SETTINGS_OPTIONS, SHARE, type GuildControl } from "./control-store.ts";
import type { BuildProvenance } from "./digest.ts";
import { DiscordHttpError, type DiscordChannel, type DiscordGuild, type DiscordMessage, type DiscordRestClient, type DiscordRole, type DiscordUser } from "./discord-rest.ts";
import { discordChannelToWire, discordMessageToWire } from "./discord-wire.ts";
import { guildAllowsChannel, policyForMode, type GuildManifest, type Manifest } from "./manifest.ts";
import {
	buildAboutPanel, buildActiveNotice, buildEphemeralMessage, buildKeyCreatedPanel, buildKeyPanel,
	buildManagePanel, buildMemberStatusPanel, buildPendingNotice, buildRemovalConfirmPanel, buildReviewPanel,
	channelsFingerprint, type ChannelLabel,
} from "./notice.ts";

const MESSAGE_CHANNEL_TYPES = new Set<number>([
	ChannelType.GUILD_TEXT, ChannelType.GUILD_VOICE, ChannelType.GUILD_ANNOUNCEMENT,
	ChannelType.GUILD_STAGE_VOICE, ChannelType.GUILD_FORUM, ChannelType.GUILD_MEDIA,
]);

export function hexToBytes(hex: string): Uint8Array {
	if (hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) throw new Error("Invalid hex string");
	const out = new Uint8Array(hex.length / 2);
	for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
	return out;
}

/** Verifies Ed25519 signature AND timestamp freshness (default ±300s) to block webhook replays. */
export async function verifyDiscordSignature(
	publicKeyHex: string, signatureHex: string | null, timestamp: string | null, rawBody: string,
	opts: { nowMs?: number; maxAgeSeconds?: number } = {},
): Promise<boolean> {
	if (!signatureHex || !timestamp || !publicKeyHex || !/^\d+$/.test(timestamp)) return false;
	const tsSec = Number(timestamp);
	if (!Number.isFinite(tsSec) || Math.abs((opts.nowMs ?? Date.now()) / 1000 - tsSec) > (opts.maxAgeSeconds ?? 300)) return false;
	try {
		const key = await crypto.subtle.importKey("raw", hexToBytes(publicKeyHex) as BufferSource, { name: "Ed25519" }, false, ["verify"]);
		return await crypto.subtle.verify("Ed25519", key, hexToBytes(signatureHex) as BufferSource, new TextEncoder().encode(timestamp + rawBody));
	} catch { return false; }
}

export function liveBasePermissions(guild: Pick<DiscordGuild, "id" | "owner_id">, roles: readonly DiscordRole[], userId: Snowflake, memberRoleIds: readonly Snowflake[]): bigint {
	return computeBasePermissionsPure({
		guildId: parseSnowflake(guild.id), ownerId: guild.owner_id ? parseSnowflake(guild.owner_id) : null,
		roles: new Map(roles.map((r) => [parseSnowflake(r.id), BigInt(r.permissions)])),
		userId: parseSnowflake(userId), memberRoleIds: memberRoleIds.map((id) => parseSnowflake(id)),
	});
}

export function liveChannelPermissions(guildId: Snowflake, basePermissions: bigint, userId: Snowflake, memberRoleIds: readonly Snowflake[], overwrites: DiscordChannel["permission_overwrites"]): bigint {
	return applyChannelOverwritesPure({
		guildId: parseSnowflake(guildId), basePermissions, userId: parseSnowflake(userId),
		memberRoleIds: memberRoleIds.map((id) => parseSnowflake(id)),
		overwrites: (overwrites ?? []).map((ow) => ({ targetId: parseSnowflake(ow.id), targetType: ow.type, allow: BigInt(ow.allow), deny: BigInt(ow.deny) })),
	});
}

/** Strictly Owner (Perm.ALL), ADMINISTRATOR, or MANAGE_GUILD (never MANAGE_CHANNELS). */
export const isManagerPermissions = (perms: bigint): boolean => (perms & (Perm.ADMINISTRATOR | Perm.MANAGE_GUILD)) !== 0n;

export function isExplicitBotGrant(channel: DiscordChannel, botUserId: Snowflake, botRoleIds: Set<Snowflake>, guildId: Snowflake): boolean {
	for (const ow of channel.permission_overwrites ?? []) {
		if ((BigInt(ow.allow) & Perm.VIEW_CHANNEL) === 0n) continue;
		if ((ow.type === 1 && ow.id === botUserId) || (ow.type === 0 && ow.id !== guildId && botRoleIds.has(ow.id))) return true;
	}
	return false;
}

export interface ConsentHooks {
	onGuildActivated?: (guild: GuildControl) => Promise<void> | void;
	onMemberShared?: (guild: GuildControl, userId: Snowflake, channels: Snowflake[]) => Promise<void> | void;
	onMemberWithdrawn?: (guildId: Snowflake, userId: Snowflake) => Promise<void> | void;
}

export class BotConsentController {
	private botUserId: Snowflake | null = null;
	private readonly guildManifests: Map<Snowflake, GuildManifest>;

	constructor(readonly manifest: Manifest, readonly control: ControlStore, readonly rest: DiscordRestClient, readonly provenance: BuildProvenance, readonly hooks: ConsentHooks = {}) {
		this.guildManifests = new Map(manifest.guilds.map((g) => [g.id, g]));
	}

	async ensureBotUserId(): Promise<Snowflake> { return (this.botUserId ??= (await this.rest.botUser()).id); }
	manifestForGuild(guildId: Snowflake): GuildManifest | undefined { return this.guildManifests.get(guildId); }
	isGuildPermitted(guildId: Snowflake): boolean { return this.guildManifests.has(guildId) || this.control.isGuildAllowed(guildId) || this.manifest.bot.defaultGuildPolicy !== null; }

	claimInteractionId(interactionId: string, nowMs = Date.now()): boolean {
		return this.control.claimInteractionId(interactionId, nowMs);
	}

	messageAdmission(
		guildId: Snowflake, channelId: Snowflake, parentId: Snowflake | null, authorId: Snowflake | null,
		isBotAuthor: boolean, targets?: DiscordMessage["mentions"],
	) {
		const ctrl = this.control.guildControl(guildId);
		if (!ctrl || !isGuildActive(ctrl)) return null;
		const confirmedId = parentId && ctrl.channels.has(parentId) ? parentId : channelId;
		if (!ctrl.channels.has(confirmedId) || (!ctrl.policy.includeBotMessages && isBotAuthor)) return null;
		if (!this.control.hasAuthorConsent(ctrl, confirmedId, authorId)) return null;
		const mentions = targets?.filter(user => this.control.hasAuthorConsent(ctrl, confirmedId, user.id));
		return { ctrl, confirmedId, mentions };
	}

	canPersistMessage(guildId: Snowflake, channelId: Snowflake, parentId: Snowflake | null, authorId: Snowflake | null, isBotAuthor: boolean): boolean {
		return this.messageAdmission(guildId, channelId, parentId, authorId, isBotAuthor) !== null;
	}

	/** ONE DOOR IN (channels/threads): nulls unconsented or unknown-owner thread titles before disk. */
	admitChannel(guildId: Snowflake, ch: DiscordChannel, observedAtMs = Date.now()): ChannelUpsertEvent | null {
		const ctrl = this.control.guildControl(guildId);
		if (!ctrl || !isGuildActive(ctrl) || (ch.guild_id && ch.guild_id !== guildId)) return null;
		const confirmedId = isThreadType(ch.type) && ch.parent_id ? ch.parent_id : ch.id;
		if (!ctrl.channels.has(confirmedId) && ch.type !== ChannelType.GUILD_CATEGORY) return null;
		const wire = discordChannelToWire({ ...ch, guild_id: guildId }, observedAtMs);
		if (ctrl.policy.memberMode !== "all") {
			delete wire.last_message_id;
			if (isThreadType(ch.type)) {
				if (!wire.owner_id || !this.control.hasAuthorConsent(ctrl, confirmedId, wire.owner_id) || (wire.starter_author_id && !this.control.hasAuthorConsent(ctrl, confirmedId, wire.starter_author_id))) wire.name = null;
			}
		}
		return wire;
	}

	async hydrateSameGuildForwardAuthors<T extends Pick<Partial<DiscordMessage>, "message_reference" | "message_snapshots">>(
		guildId: Snowflake,
		messages: readonly T[],
	): Promise<T[]> {
		const needsHydrate = messages.some((m) => {
			if (!m.message_snapshots?.length) return false;
			const ref = m.message_reference;
			if (!ref?.channel_id || !ref.message_id) return false;
			if (ref.guild_id && ref.guild_id !== guildId) return false;
			return m.message_snapshots.some((entry) => !entry.message.author?.id);
		});
		if (!needsHydrate) return messages as T[];

		const db = this.control.core.db;
		const resolved = new Map<string, DiscordUser | null>();
		const lookupOriginAuthor = async (originCh: Snowflake, originMsg: Snowflake): Promise<DiscordUser | null> => {
			const key = `${originCh}:${originMsg}`;
			if (resolved.has(key)) return resolved.get(key)!;
			const row = db.query<{ author_id: bigint | null; webhook_id: bigint | null }, [bigint, bigint]>(
				"SELECT author_id, webhook_id FROM messages WHERE channel_id = ? AND message_id = ? AND state = 0",
			).get(parseSnowflake(originCh), parseSnowflake(originMsg));
			if (row?.author_id) {
				const u = db.query<{ username: string | null; global_name: string | null; bot: bigint }, [bigint]>(
					"SELECT username, global_name, bot FROM users WHERE user_id = ?",
				).get(row.author_id);
				const author: DiscordUser = {
					id: row.author_id.toString(),
					...(u?.username ? { username: u.username } : {}),
					...(u?.global_name ? { global_name: u.global_name } : {}),
					...(row.webhook_id || Number(u?.bot ?? 0) === 1 ? { bot: true } : {}),
				};
				resolved.set(key, author);
				return author;
			}
			const live = await this.rest.channelMessage(originCh, originMsg).catch(() => null);
			const author: DiscordUser | null = live?.author?.id
				? { ...live.author, ...(live.webhook_id ? { bot: true } : {}) }
				: null;
			resolved.set(key, author);
			return author;
		};

		const out: T[] = [];
		for (const m of messages) {
			const ref = m.message_reference;
			if (!m.message_snapshots?.length || !ref?.channel_id || !ref.message_id || (ref.guild_id && ref.guild_id !== guildId) || !m.message_snapshots.some((e) => !e.message.author?.id)) {
				out.push(m);
				continue;
			}
			const author = await lookupOriginAuthor(ref.channel_id, ref.message_id);
			if (!author) {
				out.push(m);
				continue;
			}
			out.push({
				...m,
				message_snapshots: m.message_snapshots.map((entry) =>
					entry.message.author?.id ? entry : { ...entry, message: { ...entry.message, author } },
				),
			});
		}
		return out;
	}

	admitSnapshots(
		ctrl: GuildControl,
		confirmedId: Snowflake,
		snapshots: NonNullable<MessageUpsertEvent["snapshots"]>,
		rawSnapshots?: DiscordMessage["message_snapshots"],
		parentOf?: (channelId: Snowflake) => Snowflake | null,
	): { snapshots: NonNullable<MessageUpsertEvent["snapshots"]>; keptRaw: NonNullable<DiscordMessage["message_snapshots"]> } {
		const guildId = ctrl.guildId;
		const db = this.control.core.db;
		const keptRaw: NonNullable<DiscordMessage["message_snapshots"]> = [];
		const admitted = snapshots.map((snap, idx) => {
			const isOutside = snap.origin_guild_id !== null && snap.origin_guild_id !== undefined && snap.origin_guild_id !== guildId;
			let oAuth = snap.origin_author_id ?? null;
			let oIsBot = Boolean(snap.origin_author?.bot);
			if (!oAuth && snap.origin_message_id) {
				const row = snap.origin_channel_id
					? db.query<{ author_id: bigint | null; webhook_id: bigint | null }, [bigint, bigint]>(
						"SELECT author_id, webhook_id FROM messages WHERE channel_id = ? AND message_id = ? AND state = 0",
					).get(parseSnowflake(snap.origin_channel_id), parseSnowflake(snap.origin_message_id))
					: db.query<{ author_id: bigint | null; webhook_id: bigint | null }, [bigint]>(
						"SELECT author_id, webhook_id FROM messages WHERE message_id = ? AND state = 0 LIMIT 1",
					).get(parseSnowflake(snap.origin_message_id));
				if (row?.author_id) {
					oAuth = row.author_id.toString();
					oIsBot = Boolean(row.webhook_id) || Number(db.query<{ bot: bigint }, [bigint]>("SELECT bot FROM users WHERE user_id = ?").get(row.author_id)?.bot ?? 0) === 1;
				}
			}
			if (isOutside) {
				if (!this.control.canServeOutsideForwardAuthor(ctrl, confirmedId, oAuth)) {
					return { index: snap.index, redacted: "consent_withheld" as const };
				}
				if (rawSnapshots?.[idx]) keptRaw.push(rawSnapshots[idx]!);
				return oAuth ? { ...snap, origin_author_id: oAuth } : snap;
			}
			// Same-guild forward: author must be known (from snapshot, stored origin, or live fetch) and consenting in this server.
			if (!oAuth) {
				return { index: snap.index, redacted: "consent_withheld" as const };
			}
			const oCh = snap.origin_channel_id ?? null;
			let oParent = oCh ? (parentOf?.(oCh) ?? null) : null;
			if (!oParent && oCh) {
				const chRow = db.query<{ parent_id: bigint | null; channel_type: bigint }, [bigint]>(
					"SELECT parent_id, channel_type FROM channels WHERE channel_id = ?",
				).get(parseSnowflake(oCh));
				if (chRow?.parent_id && isThreadType(Number(chRow.channel_type))) oParent = chRow.parent_id.toString();
			}
			const oConfirmedId = oParent ?? oCh ?? confirmedId;
			if ((!ctrl.policy.includeBotMessages && oIsBot) || !this.control.hasAuthorConsent(ctrl, oConfirmedId, oAuth)) {
				return { index: snap.index, redacted: "consent_withheld" as const };
			}
			if (ctrl.policy.memberMode === "all") {
				if (rawSnapshots?.[idx]) keptRaw.push(rawSnapshots[idx]!);
				return { ...snap, origin_author_id: oAuth };
			}
			const orig = rawSnapshots?.[idx]?.message;
			if (orig && oCh) keptRaw.push({ message: { id: orig.id, channel_id: oCh, timestamp: orig.timestamp, content: snap.content } });
			return { ...snap, origin_author_id: oAuth };
		});
		return { snapshots: admitted, keptRaw };
	}

	/** ONE DOOR IN: checks channel, author, forward origin, thread title, aggregates, and mentions; returns already-redacted wire + message or null. */
	admitMessage(
		guildId: Snowflake, msg: DiscordMessage, parentId: Snowflake | null, observedAtMs = Date.now(),
		parentOf?: (channelId: Snowflake) => Snowflake | null,
	): { wire: MessageUpsertEvent; message: DiscordMessage } | null {
		if (msg.guild_id && msg.guild_id !== guildId) return null;
		const admission = this.messageAdmission(guildId, msg.channel_id, parentId, msg.author?.id ?? null,
			Boolean(msg.author?.bot || msg.webhook_id), msg.mentions);
		if (!admission) return null;
		const { ctrl, confirmedId, mentions } = admission;
		if (ctrl.policy.memberMode === "all") {
			const wire = discordMessageToWire(msg, guildId, observedAtMs);
			if (wire.snapshots?.length) {
				const res = this.admitSnapshots(ctrl, confirmedId, wire.snapshots, msg.message_snapshots, parentOf);
				wire.snapshots = res.snapshots;
				if (res.keptRaw.length !== (msg.message_snapshots?.length ?? 0)) {
					return { wire, message: { ...msg, message_snapshots: res.keptRaw } };
				}
			}
			return { wire, message: msg };
		}

		const filtered: DiscordMessage = {
			...msg,
			referenced_message: undefined,
			reactions: undefined,
			mentions,
			poll: msg.poll ? { ...msg.poll, results: undefined } : undefined,
		};
		if (msg.thread) {
			const th = msg.thread.parent_id === msg.channel_id ? this.admitChannel(guildId, msg.thread, observedAtMs) : null;
			filtered.thread = th ? { ...msg.thread, name: th.name ?? undefined, last_message_id: undefined } : undefined;
		}
		const wire = discordMessageToWire(filtered, guildId, observedAtMs);
		let keptSnapshots: NonNullable<DiscordMessage["message_snapshots"]> = [];
		if (wire.snapshots?.length) {
			const res = this.admitSnapshots(ctrl, confirmedId, wire.snapshots, msg.message_snapshots, parentOf);
			wire.snapshots = res.snapshots;
			keptSnapshots = res.keptRaw;
		}
		if (wire.reference?.kind === "forward" && !keptSnapshots.length) delete wire.reference;
		if (wire.inline_quote) {
			const qAuth = wire.inline_quote.author_id ?? null;
			if (!qAuth || !this.control.hasAuthorConsent(ctrl, confirmedId, qAuth)) delete wire.inline_quote;
		}
		const sanitizedMessage: DiscordMessage = {
			id: msg.id, channel_id: msg.channel_id, guild_id: guildId, timestamp: msg.timestamp,
			...(msg.edited_timestamp !== undefined ? { edited_timestamp: msg.edited_timestamp } : {}),
			...(msg.author ? { author: msg.author } : {}),
			...(msg.content !== undefined ? { content: msg.content } : {}),
			...(msg.attachments ? { attachments: msg.attachments } : {}),
			...(msg.embeds ? { embeds: msg.embeds } : {}),
			...(filtered.poll ? { poll: filtered.poll } : {}),
			...(filtered.mentions ? { mentions: filtered.mentions } : {}),
			...(filtered.thread ? { thread: filtered.thread } : {}),
			...(msg.message_snapshots ? { message_snapshots: keptSnapshots } : {}),
		};
		return { wire, message: sanitizedMessage };
	}

	async handleGuildJoin(guildId: Snowflake, installedBy?: Snowflake | null): Promise<GuildControl | null> {
		if (!this.isGuildPermitted(guildId)) { await this.rest.leaveGuild(guildId).catch(() => {}); return null; }
		const guildInfo = await this.rest.guild(guildId), gm = this.guildManifests.get(guildId);
		const defaultMode = this.manifest.bot.defaultGuildPolicy ?? "shared";
		const policy = gm?.policy ?? policyForMode(defaultMode, this.manifest.bot.defaultDeletePolicy ? { deletePolicy: this.manifest.bot.defaultDeletePolicy } : undefined);
		const ctrl = this.control.ensureGuildControl({ guildId, policy, name: guildInfo.name, ownerId: guildInfo.owner_id, installedBy: installedBy ?? null });
		const channels = await this.rest.guildChannels(guildId);
		if (!policy.requireManagerConfirmation) {
			const { explicit, defaultReadable } = await this.classifyChannelsForBot(guildInfo, channels);
			const scopedIds = [...explicit, ...defaultReadable].map((c) => c.id);
			this.control.setConfirmedChannels(guildId, scopedIds);
			const refreshed = this.control.guildControl(guildId)!;
			await this.hooks.onGuildActivated?.(refreshed);
			return refreshed;
		}
		if (ctrl.state === PENDING && !ctrl.noticeMessageId) await this.postOrUpdateNotice(ctrl, guildInfo, channels);
		return this.control.guildControl(guildId);
	}

	private async classifyChannelsForBot(guild: DiscordGuild, channels: DiscordChannel[]) {
		const botId = await this.ensureBotUserId(), roles = guild.roles ?? (await this.rest.guildRoles(guild.id));
		const botRoleIds = (await this.rest.guildMember(guild.id, botId))?.roles ?? [], botRoles = new Set(botRoleIds);
		const gm = this.guildManifests.get(guild.id), basePerms = liveBasePermissions(guild, roles, botId, botRoleIds);
		const explicit: ChannelLabel[] = [], defaultReadable: ChannelLabel[] = [], writable: DiscordChannel[] = [];
		for (const ch of channels) {
			if (isCategoryType(ch.type) || !MESSAGE_CHANNEL_TYPES.has(ch.type)) continue;
			if (gm && !guildAllowsChannel(gm, ch.id, ch.parent_id ?? null, ch.parent_id ?? null)) continue;
			const perms = liveChannelPermissions(guild.id, basePerms, botId, botRoleIds, ch.permission_overwrites);
			if ((perms & Perm.VIEW_CHANNEL) !== 0n && (perms & Perm.SEND_MESSAGES) !== 0n && (ch.type === ChannelType.GUILD_TEXT || ch.type === ChannelType.GUILD_ANNOUNCEMENT)) writable.push(ch);
			if ((perms & Perm.VIEW_CHANNEL) === 0n || (perms & Perm.READ_MESSAGE_HISTORY) === 0n) continue;
			(isExplicitBotGrant(ch, botId, botRoles, guild.id) ? explicit : defaultReadable).push({ id: ch.id, name: ch.name ?? ch.id });
		}
		return { explicit, defaultReadable, writable };
	}

	private async postOrUpdateNotice(ctrl: GuildControl, guildInfo?: DiscordGuild, channels?: DiscordChannel[]): Promise<void> {
		const g = guildInfo ?? (await this.rest.guild(ctrl.guildId)), chs = channels ?? (await this.rest.guildChannels(ctrl.guildId));
		const chMap = new Map(chs.map((c) => [c.id, c.name ?? c.id]));
		const payload = isGuildActive(ctrl)
			? buildActiveNotice({ guild: ctrl, channels: [...ctrl.channels].sort().map((id) => ({ id, name: chMap.get(id) ?? id })), sharerCount: this.control.sharersOf(ctrl.guildId).size, privacyUrl: this.manifest.bot.privacyUrl, sourceUrl: this.manifest.bot.sourceUrl, signInUrl: `${this.manifest.server.publicUrl}/signin` })
			: buildPendingNotice({ guildName: g.name, privacyUrl: this.manifest.bot.privacyUrl, sourceUrl: this.manifest.bot.sourceUrl });
		if (ctrl.noticeChannelId && ctrl.noticeMessageId) {
			try { await this.rest.editMessage(ctrl.noticeChannelId, ctrl.noticeMessageId, payload); return; }
			catch (err) { if (!(err instanceof DiscordHttpError) || (err.status !== 404 && err.status !== 403)) throw err; }
		}
		const target = (await this.classifyChannelsForBot(g, chs)).writable[0];
		if (target) this.control.setNotice(ctrl.guildId, target.id, (await this.rest.postMessage(target.id, payload)).id);
	}

	private async viewableConfirmedChannelsFor(guildId: Snowflake, userId: Snowflake, confirmedIds: Set<Snowflake>) {
		const [guild, roles, allChannels, member] = await Promise.all([this.rest.guild(guildId), this.rest.guildRoles(guildId), this.rest.guildChannels(guildId), this.rest.guildMember(guildId, userId)]);
		if (!member && guild.owner_id !== userId) return { guild, channels: [] as ChannelLabel[] };
		const memberRoleIds = member?.roles ?? [], basePerms = liveBasePermissions(guild, roles, userId, memberRoleIds);
		const channels = allChannels.filter((ch) => confirmedIds.has(ch.id))
			.filter((ch) => { const p = liveChannelPermissions(guildId, basePerms, userId, memberRoleIds, ch.permission_overwrites); return (p & Perm.VIEW_CHANNEL) !== 0n && (p & Perm.READ_MESSAGE_HISTORY) !== 0n; })
			.map((ch) => ({ id: ch.id, name: ch.name ?? ch.id })).sort((a, b) => a.id.localeCompare(b.id));
		return { guild, channels };
	}

	async handleDiscordEvent(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
		if (payload.type === 0) return { type: 1 };
		const ev = payload.event as Record<string, unknown> | undefined;
		if (ev?.type === "APPLICATION_AUTHORIZED") {
			const data = ev.data as Record<string, unknown> | undefined;
			const guild = data?.guild as Record<string, unknown> | undefined, user = data?.user as Record<string, unknown> | undefined;
			if (guild?.id) await this.handleGuildJoin(String(guild.id), user?.id ? String(user.id) : null);
		}
		return { ok: true };
	}

	async handleInteraction(interaction: Record<string, unknown>): Promise<Record<string, unknown>> {
		const type = Number(interaction.type);
		if (type === 1) return { type: 1 };
		const guildId = interaction.guild_id ? String(interaction.guild_id) : null, interactionId = String(interaction.id ?? "");
		const userId = (((interaction.member as Record<string, unknown> | undefined)?.user ?? interaction.user) as Record<string, unknown> | undefined)?.id ? String((((interaction.member as Record<string, unknown> | undefined)?.user ?? interaction.user) as Record<string, unknown>).id) : null;
		if (!userId) return { type: 4, data: buildEphemeralMessage("Could not identify your Discord account.") };
		const keyPanel = (revokedCount?: number) => buildKeyPanel({ activeKeyCount: this.control.keysHeldCount(userId), signInUrl: `${this.manifest.server.publicUrl}/signin`, publicUrl: this.manifest.server.publicUrl, revokedCount });
		const aboutPanel = (c: GuildControl) => buildAboutPanel({ provenance: this.provenance, guild: c, privacyUrl: this.manifest.bot.privacyUrl, sourceUrl: this.manifest.bot.sourceUrl, contact: this.manifest.bot.contact });

		if (type === 2) {
			const data = interaction.data as Record<string, unknown> | undefined;
			const cmd = String(data?.name ?? "");
			if (cmd === "key") return { type: 4, data: keyPanel() };
			const ctrl = guildId ? this.control.guildControl(guildId) : null;
			if (!ctrl || !guildId) return { type: 4, data: buildEphemeralMessage(guildId ? "This server is not configured." : "Run this command inside a server.") };
			if (cmd === "about") return { type: 4, data: aboutPanel(ctrl) };
			if (cmd === "sharing") return { type: 4, data: await this.renderMemberStatus(ctrl, userId) };
			if (cmd === "opt-out" || cmd === "opt-in") {
				const opts = (data?.options as Array<{ name?: string; value?: unknown }> | undefined) ?? [];
				const targetRaw = opts.find((o) => o.name === "user")?.value;
				const targetUserId = typeof targetRaw === "string" && targetRaw ? targetRaw : userId;
				if (targetUserId !== userId) {
					const [gInfo, roles, mem] = await Promise.all([this.rest.guild(guildId), this.rest.guildRoles(guildId), this.rest.guildMember(guildId, userId)]);
					if ((!mem && gInfo.owner_id !== userId) || !isManagerPermissions(liveBasePermissions(gInfo, roles, userId, mem?.roles ?? []))) {
						return { type: 4, data: buildEphemeralMessage("Only a server manager can change another member's opt-out setting.") };
					}
					if (!ctrl.policy.allowAdminOptOut && ctrl.policy.memberMode === "all") {
						return { type: 4, data: buildEphemeralMessage("Per-member opt-out is not enabled on this server.") };
					}
				}
				if (cmd === "opt-out") {
					this.control.optOutMember(guildId, targetUserId, userId, { interaction_id: interactionId, reason: targetUserId === userId ? "member_opt_out" : "admin_opt_out", set_by: userId });
					await this.hooks.onMemberWithdrawn?.(guildId, targetUserId);
					return { type: 4, data: buildEphemeralMessage(targetUserId === userId ? "You are opted out and all of your stored messages for this server have been erased from disk." : `Member <@${targetUserId}> has been opted out and all of their stored messages have been erased from disk.`) };
				}
				if (ctrl.policy.memberMode === "opt-in" && targetUserId === userId) return { type: 4, data: await this.renderMemberStatus(ctrl, userId) };
				const res = this.control.optInMember(guildId, targetUserId, userId, { interaction_id: interactionId });
				if (!res.ok) return { type: 4, data: buildEphemeralMessage("That member opted out themselves and must opt back in personally.") };
				return { type: 4, data: buildEphemeralMessage(targetUserId === userId ? "Your messages are now included in this server's context." : `Cleared the admin opt-out; <@${targetUserId}>'s messages can now be included.`) };
			}
			return { type: 4, data: buildEphemeralMessage(`Unknown command: ${cmd}`) };
		}
		if (type !== 3) return { type: 4, data: buildEphemeralMessage("Unsupported interaction.") };
		const customId = String((interaction.data as Record<string, unknown> | undefined)?.custom_id ?? "");
		const ctrl = guildId ? this.control.guildControl(guildId) : null;
		if (!guildId || !ctrl) return { type: 4, data: buildEphemeralMessage("This server is no longer active.") };

		if (customId === "du:about") return { type: 4, data: aboutPanel(ctrl) };
		if (customId === "du:keys") return { type: 4, data: keyPanel() };
		if (customId === "du:key-create") return { type: 4, data: buildKeyCreatedPanel(this.control.issueKey(userId, null, "discord-button"), this.manifest.server.publicUrl) };
		if (customId === "du:key-revoke-all") return { type: 4, data: keyPanel(this.control.revokeUserCredentials(userId)) };
		if (customId === "du:my-sharing") return { type: 4, data: await this.renderMemberStatus(ctrl, userId) };

		if (customId.startsWith("du:quick-share:") || customId.startsWith("du:share:")) {
			if (!isGuildActive(ctrl)) return { type: 4, data: buildEphemeralMessage("Message access is paused on this server.") };
			const suppliedFp = customId.split(":")[2] ?? "", isQuick = customId.startsWith("du:quick-share:");
			const { guild, channels: viewable } = await this.viewableConfirmedChannelsFor(guildId, userId, ctrl.channels);
			const expectedFp = isQuick ? channelsFingerprint(ctrl.channels) : channelsFingerprint(viewable.map((c) => c.id));
			if (suppliedFp !== expectedFp) return { type: 4, data: await this.renderMemberStatus(ctrl, userId, "stale") };
			const viewableIds = viewable.map((c) => c.id);
			let covered: Snowflake[];
			try {
				covered = this.control.shareMember(ctrl, userId, viewableIds, { interaction_id: interactionId, mode: isQuick ? "quick_share" : "panel_share", fingerprint: expectedFp, channels: viewableIds });
			} catch {
				return { type: 4, data: await this.renderMemberStatus(this.control.guildControl(guildId) ?? ctrl, userId, "stale") };
			}
			await this.hooks.onMemberShared?.(ctrl, userId, covered);
			await this.postOrUpdateNotice(this.control.guildControl(guildId)!, guild);
			return { type: 4, data: await this.renderMemberStatus(this.control.guildControl(guildId)!, userId, "shared") };
		}
		if (customId === "du:stop-sharing") {
			if (this.control.withdrawMember(guildId, userId, { interaction_id: interactionId, reason: "member_button" })) {
				await this.hooks.onMemberWithdrawn?.(guildId, userId);
				await this.postOrUpdateNotice(this.control.guildControl(guildId)!);
			}
			return { type: 4, data: await this.renderMemberStatus(this.control.guildControl(guildId)!, userId, "stopped") };
		}

		// Manager-only gate: current member (or owner) with ADMINISTRATOR or MANAGE_GUILD strictly
		const [guildInfo, roles, member] = await Promise.all([this.rest.guild(guildId), this.rest.guildRoles(guildId), this.rest.guildMember(guildId, userId)]);
		if ((!member && guildInfo.owner_id !== userId) || !isManagerPermissions(liveBasePermissions(guildInfo, roles, userId, member?.roles ?? []))) {
			return { type: 4, data: buildEphemeralMessage("Only a server manager can change server settings.") };
		}
		if (customId === "du:review" || customId.startsWith("du:review-toggle:")) {
			const includeAll = customId === "du:review-toggle:1", { explicit, defaultReadable } = await this.classifyChannelsForBot(guildInfo, await this.rest.guildChannels(guildId));
			const sel = includeAll ? [...explicit, ...defaultReadable] : explicit;
			return { type: customId.startsWith("du:review-toggle:") ? 7 : 4, data: buildReviewPanel({ guildName: guildInfo.name, explicitChannels: explicit, defaultReadableChannels: defaultReadable, includeAll, trialDays: this.manifest.bot.trialDays, fingerprint: channelsFingerprint(sel.map((c) => c.id)), canQuickShare: ctrl.policy.requireMemberOptIn }) };
		}
		if (customId.startsWith("du:confirm:") || customId.startsWith("du:confirm-share:")) {
			const [, action, suppliedFp = "", daysRaw = "0", allFlag] = customId.split(":"), includeAll = allFlag === "1";
			const allChannels = await this.rest.guildChannels(guildId), { explicit, defaultReadable } = await this.classifyChannelsForBot(guildInfo, allChannels);
			const selected = includeAll ? [...explicit, ...defaultReadable] : explicit, currentFp = channelsFingerprint(selected.map((c) => c.id));
			if (suppliedFp !== currentFp || !selected.length) return { type: 4, data: buildReviewPanel({ guildName: guildInfo.name, explicitChannels: explicit, defaultReadableChannels: defaultReadable, includeAll, trialDays: this.manifest.bot.trialDays, fingerprint: currentFp, canQuickShare: ctrl.policy.requireMemberOptIn }) };
			const selectedIds = selected.map((c) => c.id), days = Number(daysRaw);
			this.control.activateGuild(guildId, userId, selectedIds, days > 0 ? Date.now() + days * 86_400_000 : null);
			const activeCtrl = this.control.guildControl(guildId)!;
			await this.hooks.onGuildActivated?.(activeCtrl);
			let sharedNote = "";
			if (action === "confirm-share") {
				const ids = (await this.viewableConfirmedChannelsFor(guildId, userId, activeCtrl.channels)).channels.map((c) => c.id);
				const covered = this.control.shareMember(activeCtrl, userId, ids, { interaction_id: interactionId, mode: "confirm_and_share", fingerprint: currentFp, channels: ids });
				await this.hooks.onMemberShared?.(activeCtrl, userId, covered);
				sharedNote = ` Your own messages in **${covered.length}** channel${covered.length === 1 ? "" : "s"} are now shared too.`;
			}
			await this.postOrUpdateNotice(this.control.guildControl(guildId)!, guildInfo, allChannels);
			return { type: 4, data: buildEphemeralMessage(`Confirmed **${selectedIds.length}** channel${selectedIds.length === 1 ? "" : "s"} for **${guildInfo.name}**.${sharedNote}`) };
		}
		if (customId === "du:manage") return { type: 4, data: buildManagePanel({ guild: ctrl, confirmedCount: ctrl.channels.size, sharerCount: this.control.sharersOf(guildId).size }) };
		if (customId.startsWith("du:setting:")) {
			const [, , name, value] = customId.split(":");
			if (name && value && SETTINGS_OPTIONS[name]?.includes(value)) this.control.setGuildSetting(ctrl, name, value);
			const updated = this.control.guildControl(guildId)!;
			return { type: 7, data: buildManagePanel({ guild: updated, confirmedCount: updated.channels.size, sharerCount: this.control.sharersOf(guildId).size }) };
		}
		if (customId === "du:pause") {
			this.control.pauseGuild(guildId, "owner");
			await this.postOrUpdateNotice(this.control.guildControl(guildId)!, guildInfo);
			return { type: 4, data: buildEphemeralMessage(`Access paused for **${guildInfo.name}** and stored messages erased from disk.`) };
		}
		if (customId === "du:remove") return { type: 4, data: buildRemovalConfirmPanel(guildInfo.name) };
		if (customId === "du:remove-confirm") {
			if (ctrl.noticeChannelId && ctrl.noticeMessageId) await this.rest.deleteMessage(ctrl.noticeChannelId, ctrl.noticeMessageId).catch(() => {});
			this.control.leaveGuild(guildId);
			await this.rest.leaveGuild(guildId).catch(() => {});
			return { type: 4, data: buildEphemeralMessage(`Removed bot and erased all records for **${guildInfo.name}**.`) };
		}
		return { type: 4, data: buildEphemeralMessage("Unsupported action.") };
	}

	private async renderMemberStatus(ctrl: GuildControl, userId: Snowflake, justUpdated?: "shared" | "stopped" | "stale") {
		if (!ctrl.policy.requireMemberOptIn) {
			const optOutHint = ctrl.policy.memberMode === "opt-out" ? " Use `/opt-out` to exclude and erase your messages." : "";
			return buildEphemeralMessage(`**${ctrl.name ?? ctrl.guildId}** uses \`policy = "${ctrl.policy.mode}"\` in the operator's manifest.${optOutHint}`);
		}
		if (!isGuildActive(ctrl)) return buildEphemeralMessage("Message access is paused on this server until a manager confirms channels.");
		const { guild, channels: viewable } = await this.viewableConfirmedChannelsFor(ctrl.guildId, userId, ctrl.channels);
		const record = this.control.consentOf(ctrl.guildId, userId), chMap = new Map(viewable.map((c) => [c.id, c.name]));
		const sharedLabels: ChannelLabel[] = record?.choice === SHARE ? [...record.channels].sort().map((id) => ({ id, name: chMap.get(id) ?? id })) : [];
		return buildMemberStatusPanel({ guildName: guild.name, choice: record?.choice ?? null, sharedChannels: sharedLabels, viewableConfirmedChannels: viewable, fingerprint: channelsFingerprint(viewable.map((c) => c.id)), justUpdated });
	}

	async runMaintenance(departedCheckLimit = 20) {
		this.control.drainPendingErasures();
		const expiredTrials = this.control.endExpiredTrials();
		for (const gid of expiredTrials) { const c = this.control.guildControl(gid); if (c) await this.postOrUpdateNotice(c).catch(() => {}); }
		const removedGuilds: Snowflake[] = [], departedSharers: { guildId: Snowflake; userId: Snowflake }[] = [];
		const presentIds = await this.rest.botGuilds().then((gs) => new Set(gs.map((g) => g.id))).catch(() => null);
		for (const ctrl of this.control.allGuildControls()) {
			if (presentIds && !presentIds.has(ctrl.guildId)) {
				const everJoined = ctrl.channels.size > 0 || ctrl.ownerId !== null || ctrl.installedBy !== null || ctrl.confirmedBy !== null;
				if (everJoined) { this.control.leaveGuild(ctrl.guildId); removedGuilds.push(ctrl.guildId); }
				continue;
			}
			if (!ctrl.policy.requireMemberOptIn || !isGuildActive(ctrl)) continue;
			for (const uid of this.control.sharersToCheck(ctrl.guildId, departedCheckLimit)) {
				try {
					if (!(await this.rest.guildMember(ctrl.guildId, uid))) {
						if (this.control.withdrawMember(ctrl.guildId, uid, { reason: "member_departed" })) { departedSharers.push({ guildId: ctrl.guildId, userId: uid }); await this.hooks.onMemberWithdrawn?.(ctrl.guildId, uid); }
					} else this.control.markMemberChecked(ctrl.guildId, uid);
				} catch {}
			}
		}
		this.control.purgeExpiredRecords(this.manifest.storage.retentionDays);
		return { expiredTrials, removedGuilds, departedSharers };
	}
}
