import { ChannelType, isCategoryType, isDmType, isThreadType, snowflakeToMs } from "./snowflake.ts";
import type { DiscordStore } from "./store.ts";

export const Perm = {
	ADMINISTRATOR: 1n << 3n,
	MANAGE_CHANNELS: 1n << 4n,
	MANAGE_GUILD: 1n << 5n,
	VIEW_CHANNEL: 1n << 10n,
	SEND_MESSAGES: 1n << 11n,
	READ_MESSAGE_HISTORY: 1n << 16n,
	MANAGE_THREADS: 1n << 34n,
	ALL: (1n << 53n) - 1n,
} as const;

export type OverwriteEntry = {
	targetId: bigint;
	targetType: 0 | 1; // 0=role, 1=member
	allow: bigint;
	deny: bigint;
};

export type ReconstructedGuildPermissions = {
	guildId: bigint;
	ownerId: bigint | null;
	atMs: number;
	epochAtMs: number;
	complete: boolean;
	roles: Map<bigint, bigint>;
	memberRoles: Map<bigint, { present: boolean; roles: bigint[] }>;
	channelOverwrites: Map<bigint, OverwriteEntry[]>;
	threadMembers: Map<bigint, Set<bigint>>;
};

export type VisibilityVerdict = {
	userId: bigint;
	channelId: bigint;
	atMs: number;
	verdict: "visible" | "hidden" | "unknown";
	canView: boolean;
	canReadHistory: boolean;
	permissions: bigint | null;
	basis: "exact_epoch" | "partial_epoch" | "dm_recipients" | "missing_epoch";
	epochAtMs: number | null;
	reason?: string;
};

export type ChannelAudience = {
	channelId: bigint;
	guildId: bigint | null;
	atMs: number;
	basis: "exact_epoch" | "partial_epoch" | "dm_recipients" | "missing_epoch";
	epochAtMs: number | null;
	readableUserIds: bigint[];
	viewOnlyUserIds: bigint[];
	hiddenUserIds: bigint[];
};

export type ChannelAccessDiff = {
	channelId: bigint;
	channelName: string | null;
	t1Ms: number;
	t2Ms: number;
	gainedRead: bigint[];
	lostRead: bigint[];
	unchangedReadCount: number;
	basisT1: ChannelAudience["basis"];
	basisT2: ChannelAudience["basis"];
};

export function reconstructGuildPermissions(store: DiscordStore, guildId: bigint, atMs: number): ReconstructedGuildPermissions | null {
	const guild = store.db.query<{ owner_id: bigint | null }, [bigint]>("SELECT owner_id FROM guilds WHERE guild_id = ?").get(guildId);
	const base = store.db.query<{ epoch_id: bigint; effective_at_ms: bigint }, [bigint, bigint]>(
		"SELECT epoch_id, effective_at_ms FROM permission_epochs WHERE guild_id = ? AND complete = 1 AND effective_at_ms <= ? ORDER BY effective_at_ms DESC, epoch_id DESC LIMIT 1",
	).get(guildId, BigInt(Math.trunc(atMs)));

	const epochs = base
		? store.db.query<{ epoch_id: bigint; effective_at_ms: bigint; complete: bigint }, [bigint, bigint, bigint, bigint, bigint]>(`
			SELECT epoch_id, effective_at_ms, complete FROM permission_epochs
			WHERE guild_id = ? AND effective_at_ms <= ?
				AND (effective_at_ms > ? OR (effective_at_ms = ? AND epoch_id >= ?))
			ORDER BY effective_at_ms ASC, epoch_id ASC
		`).all(guildId, BigInt(Math.trunc(atMs)), base.effective_at_ms, base.effective_at_ms, base.epoch_id)
		: store.db.query<{ epoch_id: bigint; effective_at_ms: bigint; complete: bigint }, [bigint, bigint]>(
			"SELECT epoch_id, effective_at_ms, complete FROM permission_epochs WHERE guild_id = ? AND effective_at_ms <= ? ORDER BY effective_at_ms ASC, epoch_id ASC",
		).all(guildId, BigInt(Math.trunc(atMs)));

	if (epochs.length === 0) return null;

	const roles = new Map<bigint, bigint>();
	const memberRoles = new Map<bigint, { present: boolean; roles: bigint[] }>();
	const channelOverwrites = new Map<bigint, OverwriteEntry[]>();
	const threadMembers = new Map<bigint, Set<bigint>>();

	const qRoles = store.db.prepare<{ role_id: bigint; permissions: bigint; deleted: bigint }, [bigint]>(
		"SELECT role_id, permissions, deleted FROM epoch_roles WHERE epoch_id = ?",
	);
	const qMembers = store.db.prepare<{ user_id: bigint; present: bigint; role_ids_json: string }, [bigint]>(
		"SELECT user_id, present, role_ids_json FROM epoch_member_roles WHERE epoch_id = ?",
	);
	const qOverwrites = store.db.prepare<{ channel_id: bigint; target_id: bigint; target_type: bigint; allow: bigint; deny: bigint }, [bigint]>(
		"SELECT channel_id, target_id, target_type, allow, deny FROM epoch_overwrites WHERE epoch_id = ?",
	);
	const qThreadMembers = store.db.prepare<{ thread_id: bigint; user_id: bigint; present: bigint }, [bigint]>(
		"SELECT thread_id, user_id, present FROM epoch_thread_members WHERE epoch_id = ?",
	);

	for (const ep of epochs) {
		if (Number(ep.complete) === 1) {
			roles.clear();
			memberRoles.clear();
			channelOverwrites.clear();
			threadMembers.clear();
		}
		for (const r of qRoles.all(ep.epoch_id)) {
			if (Number(r.deleted) === 1) roles.delete(r.role_id);
			else roles.set(r.role_id, r.permissions);
		}
		for (const m of qMembers.all(ep.epoch_id)) {
			const parsed = (JSON.parse(m.role_ids_json) as string[]).map((id) => BigInt(id));
			memberRoles.set(m.user_id, { present: Number(m.present) === 1, roles: parsed });
		}
		// Channel overwrites in an epoch replace that channel's overwrite list
		const grouped = new Map<bigint, OverwriteEntry[]>();
		for (const ow of qOverwrites.all(ep.epoch_id)) {
			let list = grouped.get(ow.channel_id);
			if (!list) {
				list = [];
				grouped.set(ow.channel_id, list);
			}
			const t = Number(ow.target_type);
			if (t === 0 || t === 1) {
				list.push({ targetId: ow.target_id, targetType: t, allow: ow.allow, deny: ow.deny });
			}
		}
		for (const [chId, list] of grouped) channelOverwrites.set(chId, list);

		for (const tm of qThreadMembers.all(ep.epoch_id)) {
			let set = threadMembers.get(tm.thread_id);
			if (!set) {
				set = new Set<bigint>();
				threadMembers.set(tm.thread_id, set);
			}
			if (Number(tm.present) === 1) set.add(tm.user_id);
			else set.delete(tm.user_id);
		}
	}

	return {
		guildId,
		ownerId: guild?.owner_id ?? null,
		atMs,
		epochAtMs: Number(epochs.at(-1)!.effective_at_ms),
		complete: Boolean(base),
		roles,
		memberRoles,
		channelOverwrites,
		threadMembers,
	};
}

/** Pure stateless 53-bit Discord base permission computation (shared by live bots and temporal readers). */
export function computeBasePermissionsPure(input: {
	guildId: bigint;
	ownerId: bigint | null;
	roles: ReadonlyMap<bigint, bigint>;
	userId: bigint;
	memberRoleIds: readonly bigint[];
}): bigint {
	if (input.ownerId !== null && input.userId === input.ownerId) return Perm.ALL;
	let perms = input.roles.get(input.guildId) ?? 0n;
	for (const roleId of input.memberRoleIds) {
		perms |= input.roles.get(roleId) ?? 0n;
	}
	if ((perms & Perm.ADMINISTRATOR) !== 0n) return Perm.ALL;
	return perms;
}

/** Pure stateless 53-bit Discord channel overwrite application (@everyone -> role OR -> member). */
export function applyChannelOverwritesPure(input: {
	guildId: bigint;
	basePermissions: bigint;
	userId: bigint;
	memberRoleIds: readonly bigint[];
	overwrites: readonly OverwriteEntry[];
}): bigint {
	if ((input.basePermissions & Perm.ADMINISTRATOR) !== 0n) return Perm.ALL;
	if (input.overwrites.length === 0) return input.basePermissions;

	let perms = input.basePermissions;
	for (const ow of input.overwrites) {
		if (ow.targetType === 0 && ow.targetId === input.guildId) {
			perms = (perms & ~ow.deny) | ow.allow;
			break;
		}
	}

	const memberRoleSet = new Set(input.memberRoleIds);
	let roleAllow = 0n;
	let roleDeny = 0n;
	for (const ow of input.overwrites) {
		if (ow.targetType === 0 && ow.targetId !== input.guildId && memberRoleSet.has(ow.targetId)) {
			roleAllow |= ow.allow;
			roleDeny |= ow.deny;
		}
	}
	perms = (perms & ~roleDeny) | roleAllow;

	for (const ow of input.overwrites) {
		if (ow.targetType === 1 && ow.targetId === input.userId) {
			perms = (perms & ~ow.deny) | ow.allow;
			break;
		}
	}
	return perms;
}

export function computeBasePermissions(state: ReconstructedGuildPermissions, userId: bigint): bigint | null {
	if (state.ownerId !== null && userId === state.ownerId) return Perm.ALL;
	const member = state.memberRoles.get(userId);
	if (!member || !member.present) return null;
	return computeBasePermissionsPure({
		guildId: state.guildId,
		ownerId: state.ownerId,
		roles: state.roles,
		userId,
		memberRoleIds: member.roles,
	});
}

export function computeChannelPermissions(
	state: ReconstructedGuildPermissions,
	userId: bigint,
	channelId: bigint,
	channelType: number,
	parentId: bigint | null,
): bigint | null {
	const base = computeBasePermissions(state, userId);
	if (base === null) return null;
	const overwriteChannelId = isThreadType(channelType) && parentId !== null ? parentId : channelId;
	return applyChannelOverwritesPure({
		guildId: state.guildId,
		basePermissions: base,
		userId,
		memberRoleIds: state.memberRoles.get(userId)?.roles ?? [],
		overwrites: state.channelOverwrites.get(overwriteChannelId) ?? [],
	});
}

export function evaluateMemberChannelAccess(
	store: DiscordStore,
	state: ReconstructedGuildPermissions,
	userId: bigint,
	channelId: bigint,
	channelType: number,
	parentId: bigint | null,
): VisibilityVerdict {
	const basis = state.complete ? "exact_epoch" : "partial_epoch";
	if (isCategoryType(channelType)) {
		const children = store.db.query<{ channel_id: bigint; channel_type: bigint }, [bigint]>(
			"SELECT channel_id, channel_type FROM channels WHERE parent_id = ? AND channel_type != 4",
		).all(channelId);
		const anyVisible = children.some((child) => {
			const res = evaluateMemberChannelAccess(store, state, userId, child.channel_id, Number(child.channel_type), channelId);
			return res.canView;
		});
		return {
			userId,
			channelId,
			atMs: state.atMs,
			verdict: anyVisible ? "visible" : "hidden",
			canView: anyVisible,
			canReadHistory: anyVisible,
			permissions: null,
			basis,
			epochAtMs: state.epochAtMs,
		};
	}

	const member = state.memberRoles.get(userId);
	const isOwner = state.ownerId !== null && userId === state.ownerId;
	if (!isOwner && !member) {
		return {
			userId,
			channelId,
			atMs: state.atMs,
			verdict: state.complete ? "hidden" : "unknown",
			canView: false,
			canReadHistory: false,
			permissions: null,
			basis,
			epochAtMs: state.epochAtMs,
			reason: state.complete ? "user_not_in_guild" : "member_state_not_observed",
		};
	}
	if (!isOwner && member && !member.present) {
		return {
			userId,
			channelId,
			atMs: state.atMs,
			verdict: "hidden",
			canView: false,
			canReadHistory: false,
			permissions: null,
			basis,
			epochAtMs: state.epochAtMs,
			reason: "user_left_guild",
		};
	}

	const perms = computeChannelPermissions(state, userId, channelId, channelType, parentId);
	if (perms === null) {
		return {
			userId,
			channelId,
			atMs: state.atMs,
			verdict: "hidden",
			canView: false,
			canReadHistory: false,
			permissions: null,
			basis,
			epochAtMs: state.epochAtMs,
			reason: "no_base_permissions",
		};
	}

	let canView = (perms & Perm.VIEW_CHANNEL) !== 0n;
	let reason: string | undefined;
	if (!canView) reason = "missing_view_channel";

	if (canView && channelType === ChannelType.PRIVATE_THREAD) {
		const isManager = (perms & (Perm.MANAGE_THREADS | Perm.ADMINISTRATOR)) !== 0n;
		const isThreadMember = state.threadMembers.get(channelId)?.has(userId) === true;
		if (!isManager && !isThreadMember) {
			canView = false;
			reason = "not_in_private_thread";
		}
	}

	const canReadHistory = canView && (perms & Perm.READ_MESSAGE_HISTORY) !== 0n;
	if (canView && !canReadHistory) reason = "missing_read_message_history";

	return {
		userId,
		channelId,
		atMs: state.atMs,
		verdict: canReadHistory ? "visible" : "hidden",
		canView,
		canReadHistory,
		permissions: perms,
		basis,
		epochAtMs: state.epochAtMs,
		...(reason ? { reason } : {}),
	};
}

export function resolveTimestampInput(atMsOrMessageId: number | bigint): number {
	return typeof atMsOrMessageId === "bigint" ? snowflakeToMs(atMsOrMessageId) : atMsOrMessageId;
}

/** Answers: "Could user U see channel C (or message M) at time T?" */
export function couldUserSeeThen(
	store: DiscordStore,
	channelId: bigint,
	userId: bigint,
	atMsOrMessageId: number | bigint,
	options: { dmSelfUserId?: bigint } = {},
): VisibilityVerdict {
	const atMs = resolveTimestampInput(atMsOrMessageId);
	const ch = store.db.query<{ guild_id: bigint | null; channel_type: bigint; parent_id: bigint | null }, [bigint]>(
		"SELECT guild_id, channel_type, parent_id FROM channels WHERE channel_id = ?",
	).get(channelId);
	if (!ch) {
		return {
			userId, channelId, atMs, verdict: "unknown", canView: false, canReadHistory: false,
			permissions: null, basis: "missing_epoch", epochAtMs: null, reason: "channel_unknown",
		};
	}

	const channelType = Number(ch.channel_type);
	if (isDmType(channelType) || ch.guild_id === null) {
		const recipients = new Set(
			store.db.query<{ user_id: bigint }, [bigint]>("SELECT user_id FROM dm_recipients WHERE channel_id = ?").all(channelId).map((r) => r.user_id),
		);
		if (options.dmSelfUserId !== undefined) recipients.add(options.dmSelfUserId);
		const member = recipients.has(userId);
		return {
			userId, channelId, atMs,
			verdict: member ? "visible" : "hidden",
			canView: member,
			canReadHistory: member,
			permissions: null,
			basis: "dm_recipients",
			epochAtMs: null,
			...(member ? {} : { reason: "not_dm_recipient" }),
		};
	}

	const state = reconstructGuildPermissions(store, ch.guild_id, atMs);
	if (!state) {
		return {
			userId, channelId, atMs, verdict: "unknown", canView: false, canReadHistory: false,
			permissions: null, basis: "missing_epoch", epochAtMs: null, reason: "no_permission_epoch_at_timestamp",
		};
	}

	return evaluateMemberChannelAccess(store, state, userId, channelId, channelType, ch.parent_id);
}

/** Answers: "Who could see channel C (or message M) at time T?" */
export function whoCouldSeeThen(
	store: DiscordStore,
	channelId: bigint,
	atMsOrMessageId: number | bigint,
	options: { dmSelfUserId?: bigint } = {},
): ChannelAudience {
	const atMs = resolveTimestampInput(atMsOrMessageId);
	const ch = store.db.query<{ guild_id: bigint | null; channel_type: bigint; parent_id: bigint | null }, [bigint]>(
		"SELECT guild_id, channel_type, parent_id FROM channels WHERE channel_id = ?",
	).get(channelId);
	if (!ch) {
		return { channelId, guildId: null, atMs, basis: "missing_epoch", epochAtMs: null, readableUserIds: [], viewOnlyUserIds: [], hiddenUserIds: [] };
	}

	const channelType = Number(ch.channel_type);
	if (isDmType(channelType) || ch.guild_id === null) {
		const recipients = new Set(
			store.db.query<{ user_id: bigint }, [bigint]>("SELECT user_id FROM dm_recipients WHERE channel_id = ?").all(channelId).map((r) => r.user_id),
		);
		if (options.dmSelfUserId !== undefined) recipients.add(options.dmSelfUserId);
		const sorted = [...recipients].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
		return { channelId, guildId: null, atMs, basis: "dm_recipients", epochAtMs: null, readableUserIds: sorted, viewOnlyUserIds: [], hiddenUserIds: [] };
	}

	const state = reconstructGuildPermissions(store, ch.guild_id, atMs);
	if (!state) {
		return { channelId, guildId: ch.guild_id, atMs, basis: "missing_epoch", epochAtMs: null, readableUserIds: [], viewOnlyUserIds: [], hiddenUserIds: [] };
	}

	const candidateUsers = new Set<bigint>();
	if (state.ownerId !== null) candidateUsers.add(state.ownerId);
	for (const [uid, info] of state.memberRoles) {
		if (info.present) candidateUsers.add(uid);
	}

	const readableUserIds: bigint[] = [];
	const viewOnlyUserIds: bigint[] = [];
	const hiddenUserIds: bigint[] = [];
	for (const uid of [...candidateUsers].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
		const v = evaluateMemberChannelAccess(store, state, uid, channelId, channelType, ch.parent_id);
		if (v.canReadHistory) readableUserIds.push(uid);
		else if (v.canView) viewOnlyUserIds.push(uid);
		else hiddenUserIds.push(uid);
	}

	return {
		channelId,
		guildId: ch.guild_id,
		atMs,
		basis: state.complete ? "exact_epoch" : "partial_epoch",
		epochAtMs: state.epochAtMs,
		readableUserIds,
		viewOnlyUserIds,
		hiddenUserIds,
	};
}

/** Compares who could read every channel in a guild at t1 vs t2 — highlighting access gained and lost. */
export function permissionDiff(store: DiscordStore, guildId: bigint, t1Ms: number, t2Ms: number): ChannelAccessDiff[] {
	const channels = store.db.query<{ channel_id: bigint; name: string | null; channel_type: bigint }, [bigint]>(
		"SELECT channel_id, name, channel_type FROM channels WHERE guild_id = ? AND channel_type != 4 ORDER BY channel_id ASC",
	).all(guildId);

	const diffs: ChannelAccessDiff[] = [];
	for (const ch of channels) {
		const a1 = whoCouldSeeThen(store, ch.channel_id, t1Ms);
		const a2 = whoCouldSeeThen(store, ch.channel_id, t2Ms);
		const s1 = new Set(a1.readableUserIds);
		const s2 = new Set(a2.readableUserIds);
		const gainedRead = a2.readableUserIds.filter((u) => !s1.has(u));
		const lostRead = a1.readableUserIds.filter((u) => !s2.has(u));
		const unchangedReadCount = a2.readableUserIds.filter((u) => s1.has(u)).length;
		diffs.push({
			channelId: ch.channel_id,
			channelName: ch.name,
			t1Ms,
			t2Ms,
			gainedRead,
			lostRead,
			unchangedReadCount,
			basisT1: a1.basis,
			basisT2: a2.basis,
		});
	}
	return diffs;
}
