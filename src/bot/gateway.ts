import { Perm } from "../permissions.ts";
import { ChannelType, isThreadType, parseSnowflake, type Snowflake } from "../snowflake.ts";
import type { CoverageSpanEvent, WireEvent, Witness } from "../wire.ts";
import { liveBasePermissions, liveChannelPermissions, type BotConsentController } from "./consent.ts";
import { ControlStore, isGuildActive, PENDING, type GuildControl } from "./control-store.ts";
import { DiscordHttpError, type DiscordChannel, type DiscordMember, type DiscordMessage, type DiscordRestClient, type DiscordRole, type DiscordUser } from "./discord-rest.ts";
import { buildPermissionEpochEvent, discordMessageToWire, mapAttachment, mapEmbed, mentionFields } from "./discord-wire.ts";
import { GatewaySocket } from "./gateway-socket.ts";
import { guildAllowsChannel, type Manifest } from "./manifest.ts";

export const GATEWAY_INTENTS = (1 << 0) | (1 << 1) | (1 << 9) | (1 << 10) | (1 << 15);

export interface ReconcileSummary { guildId: Snowflake; channelsScanned: number; messagesStored: number; messagesSkippedUnconsented: number; coverageSpansRecorded: number }
export interface GatewayClientOptions { manifest: Manifest; control: ControlStore; rest: DiscordRestClient; consent: BotConsentController; onError?: (err: unknown, context: string) => void; reconnectBaseMs?: number }

export class DiscordGatewayClient {
	private readonly socket: GatewaySocket;
	private readonly channelParents = new Map<Snowflake, Snowflake | null>();
	private readonly inFlightDeletes = new Map<Snowflake, Set<Snowflake>>();

	constructor(private readonly opts: GatewayClientOptions) {
		this.socket = new GatewaySocket({
			token: opts.manifest.bot.botToken, intents: GATEWAY_INTENTS,
			resolveUrl: async () => opts.manifest.bot.discordGatewayUrl ?? (await opts.rest.gatewayBot()).url,
			onDispatch: (type, d, gap) => this.handleDispatch(type, d, gap),
			onError: opts.onError, reconnectBaseMs: opts.reconnectBaseMs,
		});
	}

	private get liveWitness(): Witness { return { id: `bot:gateway:${this.opts.manifest.bot.applicationId}`, kind: "bot_gateway", account_id: this.opts.manifest.bot.applicationId, mode: "live" }; }
	private get backfillWitness(): Witness { return { id: `bot:rest:${this.opts.manifest.bot.applicationId}`, kind: "bot_rest", account_id: this.opts.manifest.bot.applicationId, mode: "backfill" }; }
	private readonly parentLookup = (chId: Snowflake) => this.channelParents.get(chId) ?? null;

	start(): Promise<void> { return this.socket.start(); }
	waitUntilReady(timeoutMs = 5000): Promise<void> { return this.socket.waitUntilReady(timeoutMs); }
	stop(): void { this.socket.stop(); }

	private async handleDispatch(type: string, d: Record<string, unknown>, afterUncapturedGap: boolean): Promise<void> {
		const nowMs = Date.now();
		switch (type) {
			case "READY": { if (afterUncapturedGap) await this.recordGapAndReconcileAll(nowMs); return; }
			case "RESUMED": return;
			case "GUILD_CREATE": {
				const guildId = String(d.id);
				if (!this.opts.consent.isGuildPermitted(guildId)) return;
				let ctrl = this.opts.control.guildControl(guildId);
				if (!ctrl || (ctrl.state === PENDING && !ctrl.noticeMessageId && ctrl.policy.requireManagerConfirmation)) {
					ctrl = await this.opts.consent.handleGuildJoin(guildId);
				}
				if (!ctrl) return;
				const channels = (d.channels as DiscordChannel[] | undefined) ?? [], threads = (d.threads as DiscordChannel[] | undefined) ?? [];
				for (const ch of [...channels, ...threads]) this.channelParents.set(ch.id, ch.parent_id ?? null);
				const events: WireEvent[] = [{ kind: "guild_upsert", observed_at_ms: nowMs, id: guildId, name: String(d.name ?? ""), owner_id: d.owner_id ? String(d.owner_id) : undefined, icon: (d.icon as string | null) ?? null }];
				if (isGuildActive(ctrl)) {
					const gm = this.opts.consent.manifestForGuild(guildId);
					if (ctrl.policy.autoConfirmChannels) {
						const botId = await this.opts.consent.ensureBotUserId();
						const roles = (d.roles as DiscordRole[]) ?? [];
						const botMem = ((d.members as DiscordMember[]) ?? []).find((m) => m.user?.id === botId) ?? await this.opts.rest.guildMember(guildId, botId).catch(() => null);
						const botRoles = botMem?.roles ?? [];
						const base = liveBasePermissions({ id: guildId, owner_id: String(d.owner_id ?? "") }, roles, botId, botRoles);
						const scoped = channels.filter((c) => {
							if (c.type === ChannelType.GUILD_CATEGORY) return false;
							if (gm && !guildAllowsChannel(gm, c.id, c.parent_id ?? null, c.parent_id ?? null)) return false;
							const p = liveChannelPermissions(guildId, base, botId, botRoles, c.permission_overwrites);
							return (p & Perm.VIEW_CHANNEL) !== 0n && (p & Perm.READ_MESSAGE_HISTORY) !== 0n;
						}).map((c) => c.id);
						this.opts.control.setConfirmedChannels(guildId, scoped);
						ctrl = this.opts.control.guildControl(guildId)!;
					}
					const active = ctrl;
					events.push(buildPermissionEpochEvent({ guildId, observedAtMs: nowMs, complete: true, roles: (d.roles as DiscordRole[]) ?? [], members: (d.members as DiscordMember[]) ?? [], channels: channels.filter((c) => active.channels.has(c.id)) }));
					for (const ch of [...channels, ...threads]) {
						const admitted = this.opts.consent.admitChannel(guildId, ch, nowMs);
						if (admitted) events.push(admitted);
					}
				}
				this.opts.control.appendWireEvents(this.liveWitness, events);
				if (isGuildActive(ctrl) && this.opts.manifest.gateway.reconcileOnConnect) await this.reconcileGuild(guildId);
				return;
			}
			case "GUILD_DELETE": {
				const guildId = d.id ? String(d.id) : null;
				if (guildId && d.unavailable !== true && this.opts.control.guildControl(guildId)) {
					this.opts.control.leaveGuild(guildId);
				}
				return;
			}
			case "CHANNEL_CREATE":
			case "CHANNEL_UPDATE": {
				const ch = d as unknown as DiscordChannel;
				if (!ch.guild_id) return;
				this.channelParents.set(ch.id, ch.parent_id ?? null);
				let ctrl = this.opts.control.guildControl(ch.guild_id);
				if (!ctrl || !isGuildActive(ctrl)) return;
				const gm = this.opts.consent.manifestForGuild(ch.guild_id);
				if (ctrl.policy.autoConfirmChannels && ch.type !== ChannelType.GUILD_CATEGORY) {
					const allowedByManifest = !gm || guildAllowsChannel(gm, ch.id, ch.parent_id ?? null, ch.parent_id ?? null);
					const canRead = allowedByManifest && (await this.botCanReadChannel(ch.guild_id, ch));
					if (canRead && !ctrl.channels.has(ch.id)) {
						this.opts.control.setConfirmedChannels(ch.guild_id, [...ctrl.channels, ch.id]);
						ctrl = this.opts.control.guildControl(ch.guild_id)!;
					} else if (!canRead && ctrl.channels.has(ch.id)) {
						this.opts.control.removeConfirmedChannel(ch.guild_id, ch.id);
						ctrl = this.opts.control.guildControl(ch.guild_id)!;
					}
				}
				const admitted = this.opts.consent.admitChannel(ch.guild_id, ch, nowMs);
				if (!admitted) return;
				const events: WireEvent[] = [admitted];
				if (ctrl.channels.has(ch.id)) events.unshift(buildPermissionEpochEvent({ guildId: ch.guild_id, observedAtMs: nowMs, complete: false, channels: [ch] }));
				this.opts.control.appendWireEvents(this.liveWitness, events);
				return;
			}
			case "CHANNEL_DELETE":
			case "THREAD_DELETE": {
				const chId = String(d.id), guildId = d.guild_id ? String(d.guild_id) : null;
				if (guildId) this.opts.control.removeConfirmedChannel(guildId, chId);
				this.opts.control.appendWireEvents(this.liveWitness, [{ kind: "channel_delete", observed_at_ms: nowMs, id: chId, guild_id: guildId }]);
				return;
			}
			case "THREAD_CREATE":
			case "THREAD_UPDATE": {
				const th = d as unknown as DiscordChannel;
				if (!th.guild_id) return;
				this.channelParents.set(th.id, th.parent_id ?? null);
				const admitted = this.opts.consent.admitChannel(th.guild_id, th, nowMs);
				if (admitted) this.opts.control.appendWireEvents(this.liveWitness, [admitted]);
				return;
			}
			case "THREAD_MEMBERS_UPDATE": {
				const guildId = d.guild_id ? String(d.guild_id) : null, ctrl = guildId ? this.opts.control.guildControl(guildId) : null;
				if (!guildId || !ctrl || !isGuildActive(ctrl)) return;
				const tid = String(d.id);
				const added = ((d.added_members as { user_id?: Snowflake }[]) ?? []).filter((m) => m.user_id).map((m) => ({ thread_id: tid, user_id: m.user_id!, present: true }));
				const removed = ((d.removed_member_ids as Snowflake[]) ?? []).map((uid) => ({ thread_id: tid, user_id: uid, present: false }));
				if (added.length || removed.length) this.opts.control.appendWireEvents(this.liveWitness, [buildPermissionEpochEvent({ guildId, observedAtMs: nowMs, complete: false, threadMembers: [...added, ...removed] })]);
				return;
			}
			case "GUILD_ROLE_CREATE":
			case "GUILD_ROLE_UPDATE":
			case "GUILD_ROLE_DELETE":
			case "GUILD_MEMBER_UPDATE": {
				const guildId = d.guild_id ? String(d.guild_id) : null, ctrl = guildId ? this.opts.control.guildControl(guildId) : null;
				if (!guildId || !ctrl || !isGuildActive(ctrl)) return;
				if (type === "GUILD_ROLE_DELETE") this.opts.control.appendWireEvents(this.liveWitness, [{ kind: "permission_epoch", guild_id: guildId, effective_at_ms: nowMs, observed_at_ms: nowMs, complete: false, roles: [{ id: String(d.role_id), name: "", permissions: "0", position: 0, deleted: true }] }]);
				else if (type === "GUILD_MEMBER_UPDATE") { const u = d.user as DiscordUser | undefined; if (u?.id) this.opts.control.appendWireEvents(this.liveWitness, [{ kind: "permission_epoch", guild_id: guildId, effective_at_ms: nowMs, observed_at_ms: nowMs, complete: false, member_roles: [{ user_id: u.id, role_ids: (d.roles as Snowflake[]) ?? [], present: true }] }]); }
				else if (d.role) this.opts.control.appendWireEvents(this.liveWitness, [buildPermissionEpochEvent({ guildId, observedAtMs: nowMs, complete: false, roles: [d.role as DiscordRole] })]);
				return;
			}
			case "GUILD_MEMBER_REMOVE": {
				const guildId = String(d.guild_id), uid = (d.user as DiscordUser | undefined)?.id;
				if (!uid) return;
				const ctrl = this.opts.control.guildControl(guildId);
				if (ctrl && isGuildActive(ctrl)) this.opts.control.appendWireEvents(this.liveWitness, [{ kind: "permission_epoch", guild_id: guildId, effective_at_ms: nowMs, observed_at_ms: nowMs, complete: false, member_roles: [{ user_id: uid, role_ids: [], present: false }] }]);
				if (this.opts.control.withdrawMember(guildId, uid, { reason: "gateway_member_remove" })) await this.opts.consent.hooks.onMemberWithdrawn?.(guildId, uid);
				return;
			}
			case "MESSAGE_CREATE": {
				const rawMsg = d as unknown as DiscordMessage;
				if (!rawMsg.guild_id) return;
				const parentId = await this.resolveParentId(rawMsg.channel_id);
				const [msg] = await this.opts.consent.hydrateSameGuildForwardAuthors(rawMsg.guild_id, [rawMsg]);
				const admitted = this.opts.consent.admitMessage(rawMsg.guild_id, msg!, parentId, nowMs, this.parentLookup);
				if (!admitted) return;
				this.opts.control.appendWireEvents(this.liveWitness, [admitted.wire]);
				return;
			}
			case "MESSAGE_UPDATE": {
				const rawMsg = d as unknown as Partial<DiscordMessage> & { id: Snowflake; channel_id: Snowflake };
				if (!rawMsg.guild_id) return;
				const parentId = await this.resolveParentId(rawMsg.channel_id);
				const [msg] = await this.opts.consent.hydrateSameGuildForwardAuthors(rawMsg.guild_id, [rawMsg]);
				const existing = this.opts.control.core.db.query<{ author_id: bigint | null; webhook_id: bigint | null }, [bigint, bigint]>("SELECT author_id, webhook_id FROM messages WHERE channel_id = ? AND message_id = ?").get(parseSnowflake(msg!.channel_id), parseSnowflake(msg!.id));
				const authorId = msg!.author?.id ?? (existing?.author_id ? existing.author_id.toString() : null);
				let isBot = Boolean(msg!.author?.bot || msg!.webhook_id || existing?.webhook_id);
				if (!isBot && !msg!.author && existing?.author_id) isBot = Number(this.opts.control.core.db.query<{ bot: bigint }, [bigint]>("SELECT bot FROM users WHERE user_id = ?").get(existing.author_id)?.bot ?? 0) === 1;
				if (existing) {
					const admission = this.opts.consent.messageAdmission(rawMsg.guild_id, msg!.channel_id, parentId, authorId, isBot, msg!.mentions);
					if (!admission) return;
					const flags = msg!.flags ?? 0;
					let snapshots: ReturnType<typeof discordMessageToWire>["snapshots"];
					if (msg!.message_snapshots?.length) {
						const rawWire = discordMessageToWire(
							{ ...msg!, timestamp: msg!.timestamp ?? new Date(nowMs).toISOString() } as DiscordMessage,
							rawMsg.guild_id,
							nowMs,
						);
						if (rawWire.snapshots?.length) {
							snapshots = this.opts.consent.admitSnapshots(admission.ctrl, admission.confirmedId, rawWire.snapshots, msg!.message_snapshots, this.parentLookup).snapshots;
						}
					}
					this.opts.control.appendWireEvents(this.liveWitness, [{
						kind: "message_patch", observed_at_ms: nowMs, id: msg!.id, channel_id: msg!.channel_id, guild_id: rawMsg.guild_id,
						...mentionFields(msg!, admission.mentions),
						...(msg!.edited_timestamp !== undefined ? { edited_at_ms: msg!.edited_timestamp ? Date.parse(msg!.edited_timestamp) : null } : {}),
						...(msg!.content !== undefined ? { content: msg!.content } : {}), ...(msg!.flags !== undefined ? { flags: msg!.flags } : {}), ...(msg!.pinned !== undefined ? { pinned: msg!.pinned } : {}),
						...(msg!.attachments ? { attachments: msg!.attachments.map((a) => mapAttachment(a, flags)) } : {}), ...(msg!.embeds ? { embeds: msg!.embeds.map(mapEmbed) } : {}),
						...(snapshots?.length ? { snapshots } : {}),
					}]);
				} else if (msg!.timestamp) {
					const admitted = this.opts.consent.admitMessage(rawMsg.guild_id, msg! as DiscordMessage, parentId, nowMs, this.parentLookup);
					if (admitted) this.opts.control.appendWireEvents(this.liveWitness, [admitted.wire]);
				}
				return;
			}
			case "MESSAGE_DELETE":
			case "MESSAGE_DELETE_BULK": {
				const guildId = d.guild_id ? String(d.guild_id) : null;
				const chId = String(d.channel_id);
				const ids = type === "MESSAGE_DELETE" ? (d.id ? [String(d.id)] : []) : ((d.ids as Snowflake[]) ?? []);
				if (!guildId || !ids.length) return;
				const ctrl = this.opts.control.guildControl(guildId);
				if (!ctrl || !isGuildActive(ctrl)) return;
				const parentId = await this.resolveParentId(chId);
				const confirmedId = parentId && ctrl.channels.has(parentId) ? parentId : chId;
				if (!ctrl.channels.has(confirmedId)) return;
				const activeSet = this.inFlightDeletes.get(chId);
				if (activeSet) for (const id of ids) activeSet.add(id);
				this.opts.control.handleMessageDelete(guildId, chId, ids, nowMs, this.liveWitness);
				return;
			}
			case "MESSAGE_REACTION_ADD":
			case "MESSAGE_REACTION_REMOVE": {
				const guildId = d.guild_id ? String(d.guild_id) : null, emojiRaw = d.emoji as { id?: Snowflake | null; name?: string | null; animated?: boolean } | undefined;
				const ctrl = guildId ? this.opts.control.guildControl(guildId) : null;
				if (!guildId || !emojiRaw?.name || !ctrl || !isGuildActive(ctrl)) return;
				const chId = String(d.channel_id), msgId = String(d.message_id), userId = String(d.user_id), parentId = await this.resolveParentId(chId);
				const confirmedId = parentId && ctrl.channels.has(parentId) ? parentId : chId;
				if (!ctrl.channels.has(confirmedId)) return;
				const emoji = { ...(emojiRaw.id ? { id: emojiRaw.id } : {}), name: emojiRaw.name, ...(emojiRaw.animated ? { animated: true } : {}) };
				this.opts.control.core.db.transaction(() => {
					if (!this.opts.consent.canPersistMessage(guildId, chId, parentId, userId, false) || !this.hasLiveMessage(guildId, chId, msgId)) return;
					this.opts.control.appendWireEvents(this.liveWitness, [{ kind: "reaction_delta", observed_at_ms: nowMs, channel_id: chId, message_id: msgId, guild_id: guildId, op: type === "MESSAGE_REACTION_ADD" ? "add" : "remove", emoji, user_id: userId, ...(d.burst ? { burst: true } : {}) }]);
				})();
				return;
			}
			case "MESSAGE_REACTION_REMOVE_ALL":
			case "MESSAGE_REACTION_REMOVE_EMOJI": {
				const guildId = d.guild_id ? String(d.guild_id) : null, ctrl = guildId ? this.opts.control.guildControl(guildId) : null;
				if (!guildId || !ctrl || !isGuildActive(ctrl)) return;
				const chId = String(d.channel_id), parentId = await this.resolveParentId(chId);
				if (!ctrl.channels.has(parentId && ctrl.channels.has(parentId) ? parentId : chId)) return;
				const emojiRaw = d.emoji as { id?: Snowflake | null; name?: string | null } | undefined;
				this.opts.control.appendWireEvents(this.liveWitness, [{ kind: "reaction_delta", observed_at_ms: nowMs, channel_id: chId, message_id: String(d.message_id), guild_id: guildId, op: type === "MESSAGE_REACTION_REMOVE_ALL" ? "clear_all" : "remove_emoji", ...(emojiRaw?.name ? { emoji: { ...(emojiRaw.id ? { id: emojiRaw.id } : {}), name: emojiRaw.name } } : {}) }]);
				return;
			}
			case "CHANNEL_PINS_UPDATE": {
				const guildId = d.guild_id ? String(d.guild_id) : null, ctrl = guildId ? this.opts.control.guildControl(guildId) : null;
				if (!guildId || !ctrl || !isGuildActive(ctrl)) return;
				const chId = String(d.channel_id), parentId = await this.resolveParentId(chId);
				if (ctrl.channels.has(parentId && ctrl.channels.has(parentId) ? parentId : chId)) await this.syncPinsIfChanged(guildId, chId, parentId, nowMs);
				return;
			}
		}
	}

	private async botCanReadChannel(guildId: Snowflake, ch: DiscordChannel): Promise<boolean> {
		try {
			const [guild, roles, botId] = await Promise.all([
				this.opts.rest.guild(guildId),
				this.opts.rest.guildRoles(guildId),
				this.opts.consent.ensureBotUserId(),
			]);
			const botMem = await this.opts.rest.guildMember(guildId, botId).catch(() => null);
			const botRoles = botMem?.roles ?? [];
			const base = liveBasePermissions(guild, roles, botId, botRoles);
			const p = liveChannelPermissions(guildId, base, botId, botRoles, ch.permission_overwrites);
			return (p & Perm.VIEW_CHANNEL) !== 0n && (p & Perm.READ_MESSAGE_HISTORY) !== 0n;
		} catch {
			return false;
		}
	}

	private async resolveParentId(channelId: Snowflake): Promise<Snowflake | null> {
		if (this.channelParents.has(channelId)) return this.channelParents.get(channelId)!;
		const row = this.opts.control.core.db.query<{ parent_id: bigint | null; channel_type: bigint }, [bigint]>("SELECT parent_id, channel_type FROM channels WHERE channel_id = ?").get(parseSnowflake(channelId));
		if (row) { const p = isThreadType(Number(row.channel_type)) && row.parent_id ? row.parent_id.toString() : null; this.channelParents.set(channelId, p); return p; }
		try { const ch = await this.opts.rest.channel(channelId); const p = isThreadType(ch.type) ? (ch.parent_id ?? null) : null; this.channelParents.set(channelId, p); return p; } catch { return null; }
	}

	private currentScope(guildId: Snowflake, confirmedId?: Snowflake, sequence?: bigint): boolean {
		const ctrl = this.opts.control.guildControl(guildId);
		return Boolean(ctrl && isGuildActive(ctrl) && (!confirmedId || ctrl.channels.has(confirmedId)) && (sequence === undefined || this.opts.control.consentSequence(guildId) === sequence));
	}

	private hasLiveMessage(guildId: Snowflake, channelId: Snowflake, messageId: Snowflake): boolean {
		return Boolean(
			this.opts.control.core.db.query("SELECT 1 FROM messages WHERE guild_id = ? AND channel_id = ? AND message_id = ? AND state = 0")
				.get(parseSnowflake(guildId), parseSnowflake(channelId), parseSnowflake(messageId)),
		);
	}

	private async syncPinsIfChanged(guildId: Snowflake, channelId: Snowflake, parentId: Snowflake | null, observedAtMs: number): Promise<void> {
		const sequence = this.opts.control.consentSequence(guildId);
		if (!this.currentScope(guildId, parentId ?? channelId, sequence)) return;
		const pins = await this.opts.rest.channelPins(channelId);
		this.opts.control.core.db.transaction(() => {
			if (!this.currentScope(guildId, parentId ?? channelId, sequence)) return;
			const nextIds = pins.map((m) => m.id).filter((id) => this.hasLiveMessage(guildId, channelId, id)).sort();
			const currIds = this.opts.control.core.db.query<{ message_id: bigint }, [bigint]>("SELECT message_id FROM messages WHERE channel_id = ? AND pinned = 1 AND state = 0").all(parseSnowflake(channelId)).map((r) => r.message_id.toString()).sort();
			if (nextIds.length === currIds.length && nextIds.every((id, i) => id === currIds[i])) return;
			this.opts.control.appendWireEvents(this.backfillWitness, [{ kind: "pin_snapshot", observed_at_ms: observedAtMs, channel_id: channelId, pinned_message_ids: nextIds }]);
		})();
	}

	private async recordGapAndReconcileAll(observedAtMs: number): Promise<void> {
		for (const ctrl of this.opts.control.allGuildControls()) {
			if (!isGuildActive(ctrl)) continue;
			const gaps: CoverageSpanEvent[] = [...ctrl.channels].map((chId) => ({ kind: "coverage_span", observed_at_ms: observedAtMs, channel_id: chId, guild_id: ctrl.guildId, low_message_id: null, high_message_id: null, reaches_start: false, reaches_head: false, complete: false, reason: "gateway_gap_after_reconnect" }));
			if (gaps.length) this.opts.control.appendWireEvents(this.liveWitness, gaps);
			await this.reconcileGuild(ctrl.guildId);
		}
	}

	async reconcileGuild(guildId: Snowflake, opts: { historyLimit?: number; onlyChannels?: Snowflake[] } = {}): Promise<ReconcileSummary> {
		const ctrl = this.opts.control.guildControl(guildId);
		if (!ctrl || !isGuildActive(ctrl)) return { guildId, channelsScanned: 0, messagesStored: 0, messagesSkippedUnconsented: 0, coverageSpansRecorded: 0 };
		const nowMs = Date.now(), sequence = this.opts.control.consentSequence(guildId);
		const [guild, roles, channels, members, activeThreads] = await Promise.all([
			this.opts.rest.guild(guildId), this.opts.rest.guildRoles(guildId), this.opts.rest.guildChannels(guildId),
			this.opts.rest.guildMembers(guildId).catch(() => [] as DiscordMember[]), this.opts.rest.activeThreads(guildId).catch(() => ({ threads: [] as DiscordChannel[] })),
		]);
		const targetSet = opts.onlyChannels ? new Set(opts.onlyChannels.filter((id) => ctrl.channels.has(id))) : new Set(ctrl.channels);
		const scopedChannels = channels.filter((c) => targetSet.has(c.id)), confirmedChannelsAll = channels.filter((c) => ctrl.channels.has(c.id));
		const scopedThreads: DiscordChannel[] = activeThreads.threads.filter((th) => th.parent_id && targetSet.has(th.parent_id));
		const threadMemberRecords: { thread_id: Snowflake; user_id: Snowflake; present: boolean }[] = [];
		for (const ch of scopedChannels) {
			const [pub, priv] = await Promise.all([this.opts.rest.archivedPublicThreads(ch.id).catch(() => ({ threads: [] as DiscordChannel[] })), this.opts.rest.archivedPrivateThreads(ch.id).catch(() => ({ threads: [] as DiscordChannel[] }))]);
			for (const th of [...pub.threads, ...priv.threads]) if (th.parent_id === ch.id && !scopedThreads.some((x) => x.id === th.id)) scopedThreads.push(th);
		}
		for (const th of scopedThreads) {
			this.channelParents.set(th.id, th.parent_id ?? null);
			if (th.type === ChannelType.PRIVATE_THREAD) for (const tm of await this.opts.rest.threadMembers(th.id).catch(() => [])) threadMemberRecords.push({ thread_id: th.id, user_id: tm.user_id, present: true });
		}
		this.opts.control.core.db.transaction(() => {
			if (!this.currentScope(guildId, undefined, sequence)) return;
			const channelEvents = [...scopedChannels, ...scopedThreads].map((c) => this.opts.consent.admitChannel(guildId, c, nowMs)).filter((e): e is NonNullable<typeof e> => e !== null);
			this.opts.control.appendWireEvents(this.backfillWitness, [
				{ kind: "guild_upsert", observed_at_ms: nowMs, id: guild.id, name: guild.name, owner_id: guild.owner_id, icon: guild.icon ?? null },
				buildPermissionEpochEvent({ guildId, observedAtMs: nowMs, complete: true, roles, members, channels: confirmedChannelsAll, threadMembers: threadMemberRecords }),
				...channelEvents,
			]);
		})();
		const maxPer = opts.historyLimit ?? this.opts.manifest.gateway.reconcileHistoryLimit;
		let messagesStored = 0, messagesSkippedUnconsented = 0, coverageSpansRecorded = 0;
		for (const c of [...scopedChannels.map((c) => ({ id: c.id, parentId: null as Snowflake | null })), ...scopedThreads.map((t) => ({ id: t.id, parentId: t.parent_id ?? null }))]) {
			if (!this.currentScope(guildId, undefined, sequence)) break;
			const res = await this.backfillContainer(ctrl, c.id, c.parentId, maxPer, sequence);
			if (!res) continue;
			messagesStored += res.stored; messagesSkippedUnconsented += res.skipped; coverageSpansRecorded++;
			await this.syncPinsIfChanged(guildId, c.id, c.parentId, Date.now()).catch(() => {});
		}
		return { guildId, channelsScanned: coverageSpansRecorded, messagesStored, messagesSkippedUnconsented, coverageSpansRecorded };
	}

	backfillMemberChannels(guild: GuildControl, _userId: Snowflake, channelIds: Snowflake[]): Promise<ReconcileSummary> { return this.reconcileGuild(guild.guildId, { onlyChannels: channelIds }); }

	private async backfillContainer(ctrl: GuildControl, channelId: Snowflake, parentId: Snowflake | null, maxMessages: number, sequence: bigint) {
		const { guildId } = ctrl, observedAtMs = Date.now();
		const inScope = () => this.currentScope(guildId, parentId ?? channelId, sequence);
		let remaining = maxMessages, before: Snowflake | undefined, reachesStart = false, failure: string | undefined;
		let lowId: bigint | null = null, highId: bigint | null = null, stored = 0, skipped = 0;
		const deletedDuringFetch = new Set<Snowflake>();
		this.inFlightDeletes.set(channelId, deletedDuringFetch);
		try {
			while (remaining > 0 && inScope()) {
				const pageSize = Math.min(100, remaining);
				let page: DiscordMessage[];
				try {
					page = await this.opts.rest.channelMessages(channelId, { limit: pageSize, before });
				} catch (err) {
					failure = err instanceof DiscordHttpError ? `http_${err.status}` : "fetch_failed";
					break;
				}
				if (!page.length) { reachesStart = true; break; }
				const hydratedPage = await this.opts.consent.hydrateSameGuildForwardAuthors(guildId, page);
				const accepted = this.opts.control.core.db.transaction(() => {
					if (!inScope()) return false;
					const events: WireEvent[] = [];
					for (const msg of hydratedPage) {
						if (msg.channel_id !== channelId) throw new Error("Unexpected history channel");
						if (deletedDuringFetch.has(msg.id)) continue;
						const admitted = this.opts.consent.admitMessage(guildId, msg, parentId, observedAtMs, this.parentLookup);
						if (!admitted) { skipped++; continue; }
						const mid = parseSnowflake(msg.id);
						if (lowId === null || mid < lowId) lowId = mid;
						if (highId === null || mid > highId) highId = mid;
						events.push(admitted.wire);
					}
					if (events.length) this.opts.control.appendWireEvents(this.backfillWitness, events);
					stored += events.length;
					return true;
				})();
				if (!accepted) return null;
				remaining -= page.length;
				if (page.length < pageSize) { reachesStart = true; break; }
				before = page.reduce((min, cur) => (BigInt(cur.id) < BigInt(min.id) ? cur : min), page[0]!).id;
			}
			return this.opts.control.core.db.transaction(() => {
				if (!inScope()) return null;
				if (failure) this.opts.control.recordSyncRefusal(guildId, channelId, "backfill_fetch", failure);
				else this.opts.control.resolveSyncRefusals(guildId, channelId);
				const reason = failure ?? (reachesStart ? undefined : "history_limit_reached");
				this.opts.control.appendWireEvents(this.backfillWitness, [{
					kind: "coverage_span", observed_at_ms: observedAtMs, channel_id: channelId, guild_id: guildId,
					low_message_id: lowId ? lowId.toString() : null, high_message_id: highId ? highId.toString() : null,
					reaches_start: reachesStart, reaches_head: !failure, complete: !failure,
					...(reason ? { reason } : {}),
				}]);
				return { stored, skipped };
			})();
		} finally {
			this.inFlightDeletes.delete(channelId);
		}
	}
}
