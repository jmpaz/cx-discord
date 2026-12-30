import { isDmType, isThreadType, MessageFlags, MessageType, type Snowflake } from "../snowflake.ts";
import type {
	AttachmentWire, ChannelUpsertEvent, ComponentWire, EmbedWire, ForwardSnapshotWire,
	MessageReferenceWire, MessageUpsertEvent, PermissionEpochEvent, PollWire, ReactionCountWire, UserInline,
} from "../wire.ts";
import type { DiscordChannel, DiscordMember, DiscordMessage, DiscordRole, DiscordUser } from "./discord-rest.ts";

export function discordUserToInline(user: DiscordUser | undefined, nick?: string | null): UserInline | undefined {
	if (!user?.id) return undefined;
	return {
		id: user.id,
		...(user.username ? { username: user.username } : {}),
		...(user.global_name !== undefined ? { global_name: user.global_name } : {}),
		...(nick !== undefined ? { nick } : {}),
		...(user.avatar !== undefined ? { avatar: user.avatar } : {}),
		...(user.bot ? { bot: true } : {}),
		...(user.system ? { system: true } : {}),
	};
}

export function discordChannelToWire(ch: DiscordChannel, observedAtMs: number): ChannelUpsertEvent {
	return {
		kind: "channel_upsert",
		observed_at_ms: observedAtMs,
		id: ch.id,
		guild_id: isDmType(ch.type) ? null : (ch.guild_id ?? null),
		channel_type: ch.type,
		...(ch.name !== undefined ? { name: ch.name } : {}),
		...(ch.topic !== undefined ? { topic: ch.topic } : {}),
		...(ch.parent_id !== undefined ? { parent_id: ch.parent_id } : {}),
		...(ch.position !== undefined ? { position: ch.position } : {}),
		...(ch.nsfw ? { nsfw: true } : {}),
		...(ch.flags !== undefined ? { flags: ch.flags } : {}),
		...(ch.owner_id !== undefined ? { owner_id: ch.owner_id } : {}),
		...(ch.last_message_id !== undefined ? { last_message_id: ch.last_message_id } : {}),
		...(ch.recipients?.length
			? { recipients: ch.recipients.map((r) => r.id), recipient_users: ch.recipients.map((r) => discordUserToInline(r)!).filter(Boolean) }
			: {}),
		...(ch.thread_metadata
			? {
					thread_metadata: {
						archived: Boolean(ch.thread_metadata.archived),
						...(ch.thread_metadata.locked !== undefined ? { locked: ch.thread_metadata.locked } : {}),
						...(ch.thread_metadata.auto_archive_duration !== undefined ? { auto_archive_duration: ch.thread_metadata.auto_archive_duration } : {}),
						archive_timestamp_ms: ch.thread_metadata.archive_timestamp ? Date.parse(ch.thread_metadata.archive_timestamp) : null,
						create_timestamp_ms: ch.thread_metadata.create_timestamp ? Date.parse(ch.thread_metadata.create_timestamp) : null,
					},
				}
			: {}),
	};
}

export function mapAttachment(raw: Record<string, unknown>, flags: number): AttachmentWire {
	const contentType = typeof raw.content_type === "string" ? raw.content_type : undefined;
	const durationSecs = typeof raw.duration_secs === "number" ? raw.duration_secs : undefined;
	const isVoice = ((flags & MessageFlags.IS_VOICE_MESSAGE) !== 0 && (Boolean(contentType?.startsWith("audio/")) || durationSecs !== undefined)) || Boolean(raw.waveform);
	return {
		id: String(raw.id),
		filename: String(raw.filename ?? "attachment"),
		...(contentType ? { content_type: contentType } : {}),
		...(typeof raw.size === "number" ? { size: raw.size } : {}),
		...(typeof raw.width === "number" ? { width: raw.width } : {}),
		...(typeof raw.height === "number" ? { height: raw.height } : {}),
		...(typeof raw.description === "string" && raw.description ? { description: raw.description } : {}),
		...(typeof raw.url === "string" ? { url: raw.url } : {}),
		...(typeof raw.proxy_url === "string" ? { proxy_url: raw.proxy_url } : {}),
		...(durationSecs !== undefined ? { duration_secs: durationSecs } : {}),
		...(typeof raw.waveform === "string" ? { waveform: raw.waveform } : {}),
		...(isVoice ? { voice: true } : {}),
		...(raw.ephemeral ? { ephemeral: true } : {}),
	};
}

export function mapEmbed(raw: Record<string, unknown>): EmbedWire {
	const out: EmbedWire = {};
	if (typeof raw.type === "string") out.type = raw.type;
	if (typeof raw.url === "string") out.url = raw.url;
	if (typeof raw.title === "string") out.title = raw.title;
	if (typeof raw.description === "string") out.description = raw.description;
	if (typeof raw.timestamp === "string") out.timestamp = raw.timestamp;
	if (typeof raw.color === "number") out.color = raw.color;
	const provider = raw.provider as Record<string, unknown> | undefined;
	if (typeof provider?.name === "string") out.site_name = provider.name;
	const thumb = raw.thumbnail as Record<string, unknown> | undefined;
	if (typeof thumb?.url === "string") out.thumbnail_url = thumb.url;
	const img = raw.image as Record<string, unknown> | undefined;
	if (typeof img?.url === "string") out.image_url = img.url;
	const video = raw.video as Record<string, unknown> | undefined;
	if (typeof video?.url === "string") out.video_url = video.url;
	const author = raw.author as Record<string, unknown> | undefined;
	if (typeof author?.name === "string") out.author = { name: author.name, ...(typeof author.url === "string" ? { url: author.url } : {}), ...(typeof author.icon_url === "string" ? { icon_url: author.icon_url } : {}) };
	if (Array.isArray(raw.fields)) {
		out.fields = raw.fields
			.filter((f): f is Record<string, unknown> => Boolean(f && typeof f === "object"))
			.map((f) => ({ name: String(f.name ?? ""), value: String(f.value ?? ""), ...(typeof f.inline === "boolean" ? { inline: f.inline } : {}) }));
	}
	const footer = raw.footer as Record<string, unknown> | undefined;
	if (typeof footer?.text === "string") out.footer = { text: footer.text, ...(typeof footer.icon_url === "string" ? { icon_url: footer.icon_url } : {}) };
	return out;
}

function mapPoll(raw: Record<string, unknown> | undefined): PollWire | undefined {
	if (!raw) return undefined;
	const question = typeof (raw.question as Record<string, unknown> | undefined)?.text === "string" ? String((raw.question as Record<string, unknown>).text) : "";
	if (!question) return undefined;
	const answers = Array.isArray(raw.answers) ? (raw.answers as Record<string, unknown>[]) : [];
	const results = raw.results as { is_finalized?: boolean; answer_counts?: { id: number; count: number; me_voted?: boolean }[] } | undefined;
	const counts = new Map((results?.answer_counts ?? []).map((c) => [c.id, c]));
	return {
		question,
		...(typeof raw.allow_multiselect === "boolean" ? { multiple: raw.allow_multiselect } : {}),
		...(typeof raw.expiry === "string" ? { expires_at_ms: Date.parse(raw.expiry) } : {}),
		...(results?.is_finalized ? { finalized: true } : {}),
		options: answers.map((a) => {
			const id = typeof a.answer_id === "number" ? a.answer_id : undefined;
			const countInfo = id !== undefined ? counts.get(id) : undefined;
			return { ...(id !== undefined ? { id } : {}), text: String((a.poll_media as Record<string, unknown> | undefined)?.text ?? ""), ...(countInfo ? { votes: countInfo.count, me_voted: countInfo.me_voted } : {}) };
		}),
	};
}

function flattenComponents(rawList: Record<string, unknown>[] | undefined): ComponentWire[] {
	if (!rawList?.length) return [];
	const out: ComponentWire[] = [];
	const walk = (nodes: Record<string, unknown>[]) => {
		for (const node of nodes) {
			const t = Number(node.type);
			if (t === 10 && typeof node.content === "string") out.push({ kind: "text", text: node.content });
			else if (t === 2) out.push({ kind: "button", ...(typeof node.label === "string" ? { label: node.label } : {}), ...(typeof node.url === "string" ? { url: node.url } : {}), ...(node.disabled ? { disabled: true } : {}) });
			else if (t === 3 && typeof node.placeholder === "string") out.push({ kind: "select", placeholder: node.placeholder });
			if (Array.isArray(node.components)) walk(node.components as Record<string, unknown>[]);
		}
	};
	walk(rawList);
	return out;
}

export function mentionFields(msg: Partial<DiscordMessage>, users: DiscordMessage["mentions"]) {
	return {
		...(msg.mention_everyone !== undefined && { mention_everyone: msg.mention_everyone }),
		...(users && { mention_user_ids: users.map(u => u.id) }),
		...(msg.mention_roles && { mention_role_ids: msg.mention_roles }),
		...(msg.mention_channels && { mention_channel_ids: msg.mention_channels.map(c => c.id) }),
	};
}

export function discordMessageToWire(msg: DiscordMessage, guildId: Snowflake | null, observedAtMs: number): MessageUpsertEvent {
	const flags = msg.flags ?? 0;
	const msgType = msg.type ?? MessageType.DEFAULT;
	const refRaw = msg.message_reference;
	let reference: MessageReferenceWire | null = null;
	if (refRaw?.channel_id) {
		const kind = refRaw.type === 1 || (msg.message_snapshots && msg.message_snapshots.length > 0) ? "forward" : msgType === MessageType.THREAD_STARTER_MESSAGE ? "thread_starter" : "reply";
		reference = { kind, channel_id: refRaw.channel_id, ...(refRaw.guild_id !== undefined ? { guild_id: refRaw.guild_id } : {}), ...(refRaw.message_id ? { message_id: refRaw.message_id } : {}) };
	}
	const snapshots: ForwardSnapshotWire[] = (msg.message_snapshots ?? []).map((entry, idx) => {
		const inner = entry.message;
		const innerFlags = inner.flags ?? 0;
		return {
			index: idx, origin_guild_id: refRaw?.guild_id ?? guildId, origin_channel_id: refRaw?.channel_id ?? null,
			origin_message_id: refRaw?.message_id ?? null, origin_author_id: inner.author?.id ?? null,
			...(inner.author ? { origin_author: discordUserToInline(inner.author) } : {}),
			...(inner.timestamp ? { sent_at_ms: Date.parse(inner.timestamp) } : {}),
			edited_at_ms: inner.edited_timestamp ? Date.parse(inner.edited_timestamp) : null,
			content: inner.content ?? "", flags: innerFlags,
			...(inner.attachments?.length ? { attachments: inner.attachments.map((a) => mapAttachment(a, innerFlags)) } : {}),
			...(inner.embeds?.length ? { embeds: inner.embeds.map(mapEmbed) } : {}),
			...(inner.sticker_items?.length ? { stickers: inner.sticker_items.map((s) => ({ id: s.id, name: s.name })) } : {}),
			...(inner.components?.length ? { components: flattenComponents(inner.components) } : {}),
		};
	});
	const reactions: ReactionCountWire[] | undefined = msg.reactions?.length
		? msg.reactions.map((r) => ({ emoji: { ...(r.emoji.id ? { id: r.emoji.id } : {}), name: r.emoji.name ?? "", ...(r.emoji.animated ? { animated: true } : {}) }, count: r.count, ...(r.count_details?.burst ? { burst_count: r.count_details.burst } : {}), ...(r.me ? { me: true } : {}) }))
		: undefined;
	const poll = mapPoll(msg.poll);
	const components = flattenComponents(msg.components);
	const threadWire = msg.thread ? discordChannelToWire(msg.thread, observedAtMs) : null;
	return {
		kind: "message_upsert", observed_at_ms: observedAtMs, id: msg.id, channel_id: msg.channel_id, guild_id: msg.guild_id ?? guildId,
		author_id: msg.author?.id ?? null, ...(msg.author ? { author: discordUserToInline(msg.author) } : {}),
		...(msg.webhook_id ? { webhook_id: msg.webhook_id } : {}), message_type: msgType, flags,
		sent_at_ms: Date.parse(msg.timestamp), edited_at_ms: msg.edited_timestamp ? Date.parse(msg.edited_timestamp) : null,
		content: msg.content ?? "", ...(msg.pinned ? { pinned: true } : {}), ...(msg.tts ? { tts: true } : {}),
		...mentionFields(msg, msg.mentions),
		...(msg.mentions?.length ? { mention_users: msg.mentions.map(u => discordUserToInline(u)!).filter(Boolean) } : {}),
		...(reference ? { reference } : {}),
		...(msg.attachments?.length ? { attachments: msg.attachments.map((a) => mapAttachment(a, flags)) } : {}),
		...(msg.embeds?.length ? { embeds: msg.embeds.map(mapEmbed) } : {}),
		...(snapshots.length ? { snapshots } : {}),
		...(msg.sticker_items?.length ? { stickers: msg.sticker_items.map((s) => ({ id: s.id, name: s.name })) } : {}),
		...(poll ? { poll } : {}), ...(components.length ? { components } : {}), ...(reactions ? { reactions } : {}),
		...(threadWire ? { thread: { id: threadWire.id, guild_id: threadWire.guild_id, channel_type: threadWire.channel_type, name: threadWire.name, parent_id: threadWire.parent_id, owner_id: threadWire.owner_id, starter_message_id: msg.id, starter_author_id: msg.author?.id ?? null, thread_metadata: threadWire.thread_metadata, last_message_id: threadWire.last_message_id } } : {}),
	};
}

export function buildPermissionEpochEvent(p: {
	guildId: Snowflake; observedAtMs: number; complete: boolean; roles?: DiscordRole[];
	members?: DiscordMember[]; channels?: DiscordChannel[]; threadMembers?: { thread_id: Snowflake; user_id: Snowflake; present: boolean }[];
}): PermissionEpochEvent {
	return {
		kind: "permission_epoch", guild_id: p.guildId, effective_at_ms: p.observedAtMs, observed_at_ms: p.observedAtMs, complete: p.complete,
		...(p.roles ? { roles: p.roles.map((r) => ({ id: r.id, name: r.name, permissions: r.permissions, position: r.position, ...(r.managed ? { managed: true } : {}) })) } : {}),
		...(p.members ? { member_roles: p.members.filter((m) => m.user?.id).map((m) => ({ user_id: m.user!.id, role_ids: m.roles, present: true })) } : {}),
		...(p.channels ? { channel_overwrites: p.channels.filter((c) => !isThreadType(c.type)).map((c) => ({ channel_id: c.id, overwrites: (c.permission_overwrites ?? []).map((ow) => ({ target_id: ow.id, target_type: ow.type === 1 ? ("member" as const) : ("role" as const), allow: ow.allow, deny: ow.deny })) })) } : {}),
		...(p.threadMembers?.length ? { thread_members: p.threadMembers } : {}),
	};
}
