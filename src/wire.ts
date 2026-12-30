import { isDmType, parseOptionalSnowflake, parseSnowflake, snowflakeToMs, type Snowflake } from "./snowflake.ts";

export const WIRE_SCHEMA = "discord-shape/v1" as const;

export type WitnessKind = "bot_gateway" | "bot_rest" | "connector" | "client_vesktop" | "export";
export type CaptureMode = "live" | "backfill" | "scroll" | "reconcile" | "poll";

export type Witness = {
	id: string;
	kind: WitnessKind;
	account_id?: Snowflake;
	mode: CaptureMode;
	endpoint?: string;
	connector_account?: string;
};

export type UserInline = {
	id: Snowflake;
	username?: string;
	global_name?: string | null;
	display_name?: string | null;
	nick?: string | null;
	avatar?: string | null;
	bot?: boolean;
	system?: boolean;
};

export type EmojiKey = {
	id?: Snowflake | null;
	name: string;
	animated?: boolean;
};

export function canonicalEmojiKey(emoji: EmojiKey): string {
	if (emoji.id) {
		return `custom:${parseSnowflake(emoji.id, "emoji.id")}:${emoji.name}${emoji.animated ? ":a" : ""}`;
	}
	return `unicode:${emoji.name}`;
}

export function parseEmojiKey(key: string): EmojiKey {
	if (key.startsWith("unicode:")) return { name: key.slice("unicode:".length) };
	const m = /^custom:([0-9]{1,20}):([^:]+)(?::(a))?$/.exec(key);
	if (m) return { id: m[1]!, name: m[2]!, ...(m[3] ? { animated: true } : {}) };
	return { name: key };
}

export type AttachmentWire = {
	id: Snowflake;
	filename: string;
	content_type?: string;
	size?: number;
	width?: number;
	height?: number;
	description?: string;
	url?: string;
	proxy_url?: string;
	duration_secs?: number;
	waveform?: string;
	voice?: boolean;
	ephemeral?: boolean;
};

export type EmbedWire = {
	type?: string;
	url?: string;
	title?: string;
	description?: string;
	site_name?: string;
	thumbnail_url?: string;
	image_url?: string;
	video_url?: string;
	author?: { name: string; url?: string; icon_url?: string };
	fields?: { name: string; value: string; inline?: boolean }[];
	footer?: { text: string; icon_url?: string };
	timestamp?: string;
	color?: number;
};

export type StickerWire = { id?: Snowflake; name: string };

export type PollWire = {
	question: string;
	multiple?: boolean;
	expires_at_ms?: number;
	finalized?: boolean;
	options: { id?: number; text: string; emoji?: string; votes?: number; me_voted?: boolean }[];
};

export type ComponentWire = {
	kind: string;
	text?: string;
	label?: string;
	url?: string;
	placeholder?: string;
	options?: string[];
	media?: { url?: string; description?: string; spoiler?: true }[];
	disabled?: true;
	spoiler?: true;
};

export type ReactionCountWire = {
	emoji: EmojiKey;
	count: number;
	burst_count?: number;
	me?: boolean;
	user_ids?: Snowflake[];
	burst_user_ids?: Snowflake[];
};

export type ForwardSnapshotWire = {
	index: number;
	origin_guild_id?: Snowflake | null;
	origin_channel_id?: Snowflake | null;
	origin_message_id?: Snowflake | null;
	origin_author_id?: Snowflake | null;
	origin_author?: UserInline;
	sent_at_ms?: number;
	edited_at_ms?: number | null;
	content?: string;
	flags?: number;
	attachments?: AttachmentWire[];
	embeds?: EmbedWire[];
	stickers?: StickerWire[];
	components?: ComponentWire[];
	redacted?: "consent_withheld" | "budget_unchecked" | null;
};

export type MessageReferenceWire = {
	kind: "reply" | "forward" | "thread_starter";
	guild_id?: Snowflake | null;
	channel_id: Snowflake;
	message_id?: Snowflake;
};

export type InlineQuoteWire = {
	message_id: Snowflake;
	channel_id: Snowflake;
	author_id?: Snowflake | null;
	author?: UserInline;
	sent_at_ms?: number;
	content?: string;
	redacted?: boolean;
	quoted?: "part" | "whole";
};

export type ThreadMetadataWire = {
	archived: boolean;
	locked?: boolean;
	auto_archive_duration?: number;
	archive_timestamp_ms?: number | null;
	create_timestamp_ms?: number | null;
};

export type DeletedMessagePolicy = "retain_hidden" | "retain_marked" | "physical_erase";
export type MembershipMode = "opt_in" | "opt_out" | "open";

export type ServerConsentSettings = {
	names?: "hidden" | "placeholder" | "shown";
	size?: "hidden" | "words";
	reply?: "none" | "part" | "whole";
	deleted_messages?: DeletedMessagePolicy;
	membership_mode?: MembershipMode;
};

export type WireEventBase = {
	observed_at_ms: number;
	witness_id?: string;
};

export type GuildUpsertEvent = WireEventBase & {
	kind: "guild_upsert";
	id: Snowflake;
	name: string;
	owner_id?: Snowflake;
	icon?: string | null;
	unavailable?: boolean;
};

export type ChannelUpsertEvent = WireEventBase & {
	kind: "channel_upsert";
	id: Snowflake;
	guild_id: Snowflake | null;
	channel_type: number;
	name?: string | null;
	topic?: string | null;
	parent_id?: Snowflake | null;
	position?: number;
	nsfw?: boolean;
	flags?: number;
	owner_id?: Snowflake | null;
	starter_message_id?: Snowflake | null;
	starter_author_id?: Snowflake | null;
	recipients?: Snowflake[];
	recipient_users?: UserInline[];
	thread_metadata?: ThreadMetadataWire;
	applied_tags?: Snowflake[];
	last_message_id?: Snowflake | null;
	message_count?: number;
	total_message_sent?: number;
};

export type ChannelDeleteEvent = WireEventBase & {
	kind: "channel_delete";
	id: Snowflake;
	guild_id: Snowflake | null;
};

export type UserUpsertEvent = WireEventBase & {
	kind: "user_upsert";
	id: Snowflake;
	username?: string;
	global_name?: string | null;
	nick?: string | null;
	guild_id?: Snowflake | null;
	avatar?: string | null;
	bot?: boolean;
	system?: boolean;
};

type MessageMentions = {
	mention_everyone?: boolean;
	mention_user_ids?: Snowflake[];
	mention_role_ids?: Snowflake[];
	mention_channel_ids?: Snowflake[];
};

export type MessageUpsertEvent = WireEventBase & MessageMentions & {
	kind: "message_upsert";
	id: Snowflake;
	channel_id: Snowflake;
	guild_id: Snowflake | null;
	author_id: Snowflake | null;
	author?: UserInline;
	webhook_id?: Snowflake | null;
	message_type: number;
	flags?: number;
	sent_at_ms?: number;
	edited_at_ms?: number | null;
	content: string;
	pinned?: boolean;
	tts?: boolean;
	mention_users?: UserInline[];
	reference?: MessageReferenceWire | null;
	inline_quote?: InlineQuoteWire | null;
	attachments?: AttachmentWire[];
	embeds?: EmbedWire[];
	snapshots?: ForwardSnapshotWire[];
	stickers?: StickerWire[];
	poll?: PollWire | null;
	components?: ComponentWire[];
	reactions?: ReactionCountWire[];
	thread?: Omit<ChannelUpsertEvent, "kind" | "observed_at_ms" | "witness_id"> | null;
	call?: { ended_at_ms?: number | null; participant_ids?: Snowflake[] } | null;
	redacted?: {
		reason: "consent_withheld" | "budget_unchecked";
		word_count?: number;
		author_placeholder?: string;
	} | null;
};

export type MessagePatchEvent = WireEventBase & MessageMentions & {
	kind: "message_patch";
	id: Snowflake;
	channel_id: Snowflake;
	guild_id: Snowflake | null;
	edited_at_ms?: number | null;
	content?: string;
	flags?: number;
	pinned?: boolean;
	attachments?: AttachmentWire[];
	embeds?: EmbedWire[];
	snapshots?: ForwardSnapshotWire[];
	components?: ComponentWire[];
	poll?: PollWire | null;
};

export type MessageDeleteEvent = WireEventBase & {
	kind: "message_delete";
	channel_id: Snowflake;
	guild_id: Snowflake | null;
	message_ids: Snowflake[];
};

export type ReactionDeltaEvent = WireEventBase & {
	kind: "reaction_delta";
	channel_id: Snowflake;
	message_id: Snowflake;
	guild_id: Snowflake | null;
	op: "add" | "remove" | "remove_emoji" | "clear_all";
	emoji?: EmojiKey;
	user_id?: Snowflake;
	burst?: boolean;
};

export type ReactionSnapshotEvent = WireEventBase & {
	kind: "reaction_snapshot";
	channel_id: Snowflake;
	message_id: Snowflake;
	mode: "exact" | "count_only";
	reactions: ReactionCountWire[];
};

export type PinDeltaEvent = WireEventBase & {
	kind: "pin_delta";
	channel_id: Snowflake;
	message_id: Snowflake;
	pinned: boolean;
	pinned_at_ms?: number | null;
};

export type PinSnapshotEvent = WireEventBase & {
	kind: "pin_snapshot";
	channel_id: Snowflake;
	pinned_message_ids: Snowflake[];
	last_pin_at_ms?: number | null;
};

export type CoverageSpanEvent = WireEventBase & {
	kind: "coverage_span";
	channel_id: Snowflake;
	guild_id: Snowflake | null;
	low_message_id: Snowflake | null;
	high_message_id: Snowflake | null;
	reaches_start: boolean;
	reaches_head: boolean;
	complete: boolean;
	reason?: string;
};

export type ConsentChangeEvent = WireEventBase & {
	kind: "consent_change";
	seq?: number;
	guild_id: Snowflake;
	action: "member_shared" | "member_withheld" | "server_activated" | "server_paused" | "server_left" | "server_settings";
	user_id?: Snowflake;
	actor_user_id?: Snowflake;
	confirmed_channel_ids?: Snowflake[];
	settings?: ServerConsentSettings;
	reason?: string;
};

export type RoleOverwriteWire = {
	target_id: Snowflake;
	target_type: "role" | "member";
	allow: string;
	deny: string;
};

export type PermissionEpochEvent = WireEventBase & {
	kind: "permission_epoch";
	guild_id: Snowflake;
	effective_at_ms: number;
	complete: boolean;
	roles?: { id: Snowflake; name: string; permissions: string; position: number; managed?: boolean; deleted?: boolean }[];
	member_roles?: { user_id: Snowflake; role_ids: Snowflake[]; present: boolean }[];
	channel_overwrites?: { channel_id: Snowflake; overwrites: RoleOverwriteWire[] }[];
	thread_members?: { thread_id: Snowflake; user_id: Snowflake; present: boolean }[];
};

export type WireEvent =
	| GuildUpsertEvent
	| ChannelUpsertEvent
	| ChannelDeleteEvent
	| UserUpsertEvent
	| MessageUpsertEvent
	| MessagePatchEvent
	| MessageDeleteEvent
	| ReactionDeltaEvent
	| ReactionSnapshotEvent
	| PinDeltaEvent
	| PinSnapshotEvent
	| CoverageSpanEvent
	| ConsentChangeEvent
	| PermissionEpochEvent;

export type WireBatch = {
	schema: typeof WIRE_SCHEMA;
	witness: Witness;
	events: WireEvent[];
};

const WITNESS_KINDS = new Set<WitnessKind>(["bot_gateway", "bot_rest", "connector", "client_vesktop", "export"]);
const CAPTURE_MODES = new Set<CaptureMode>(["live", "backfill", "scroll", "reconcile", "poll"]);
const TZ_RE = /(?:Z|[+-]\d{2}:\d{2})$/;
const BITFIELD_RE = /^[0-9]{1,20}$/;

export function normalizeTimestampMs(value: unknown, field: string): number {
	if (typeof value === "number") {
		if (!Number.isFinite(value) || value < 0) throw new Error(`Invalid ${field}: expected finite epoch ms`);
		return Math.trunc(value);
	}
	if (typeof value === "string") {
		if (!TZ_RE.test(value)) throw new Error(`Invalid ${field}: ISO timestamp must include explicit timezone`);
		const ms = Date.parse(value);
		if (!Number.isFinite(ms)) throw new Error(`Invalid ${field}: unparseable ISO timestamp`);
		return Math.trunc(ms);
	}
	throw new Error(`Invalid ${field}: expected epoch ms or zoned ISO-8601 string`);
}

function asObject(value: unknown, field: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error(`Invalid ${field}: expected object`);
	}
	return value as Record<string, unknown>;
}

export function validateWitness(value: unknown): Witness {
	const raw = asObject(value, "witness");
	if (typeof raw.id !== "string" || !raw.id.trim()) throw new Error("Invalid witness.id");
	if (!WITNESS_KINDS.has(raw.kind as WitnessKind)) throw new Error(`Invalid witness.kind: ${String(raw.kind)}`);
	if (!CAPTURE_MODES.has(raw.mode as CaptureMode)) throw new Error(`Invalid witness.mode: ${String(raw.mode)}`);
	if (raw.account_id !== undefined) parseSnowflake(raw.account_id, "witness.account_id");
	return {
		id: raw.id.trim(),
		kind: raw.kind as WitnessKind,
		mode: raw.mode as CaptureMode,
		...(raw.account_id !== undefined ? { account_id: String(raw.account_id) } : {}),
		...(typeof raw.endpoint === "string" && raw.endpoint ? { endpoint: raw.endpoint } : {}),
		...(typeof raw.connector_account === "string" && raw.connector_account ? { connector_account: raw.connector_account } : {}),
	};
}

export function validateWireEvent(value: unknown): WireEvent {
	const raw = asObject(value, "event");
	const kind = raw.kind;
	if (typeof kind !== "string") throw new Error("Missing event.kind");
	const observed_at_ms = normalizeTimestampMs(raw.observed_at_ms, `${kind}.observed_at_ms`);

	switch (kind) {
		case "guild_upsert": {
			parseSnowflake(raw.id, "guild_upsert.id");
			if (typeof raw.name !== "string") throw new Error("Invalid guild_upsert.name");
			if (raw.owner_id !== undefined) parseSnowflake(raw.owner_id, "guild_upsert.owner_id");
			return { ...(raw as GuildUpsertEvent), observed_at_ms };
		}
		case "channel_upsert": {
			parseSnowflake(raw.id, "channel_upsert.id");
			const guildId = parseOptionalSnowflake(raw.guild_id, "channel_upsert.guild_id");
			if (typeof raw.channel_type !== "number" || !Number.isInteger(raw.channel_type)) {
				throw new Error("Invalid channel_upsert.channel_type");
			}
			if (isDmType(raw.channel_type) && guildId !== null) {
				throw new Error("DM/Group DM channel_upsert must have guild_id: null");
			}
			if (!isDmType(raw.channel_type) && guildId === null) {
				throw new Error("Guild channel_upsert must specify a non-null guild_id");
			}
			if (raw.parent_id !== undefined && raw.parent_id !== null) parseSnowflake(raw.parent_id, "channel_upsert.parent_id");
			if (raw.owner_id !== undefined && raw.owner_id !== null) parseSnowflake(raw.owner_id, "channel_upsert.owner_id");
			if (raw.starter_message_id !== undefined && raw.starter_message_id !== null) {
				parseSnowflake(raw.starter_message_id, "channel_upsert.starter_message_id");
			}
			if (raw.starter_author_id !== undefined && raw.starter_author_id !== null) {
				parseSnowflake(raw.starter_author_id, "channel_upsert.starter_author_id");
			}
			if (Array.isArray(raw.recipients)) {
				for (const r of raw.recipients) parseSnowflake(r, "channel_upsert.recipients[]");
			}
			return { ...(raw as ChannelUpsertEvent), observed_at_ms };
		}
		case "channel_delete": {
			parseSnowflake(raw.id, "channel_delete.id");
			parseOptionalSnowflake(raw.guild_id, "channel_delete.guild_id");
			return { ...(raw as ChannelDeleteEvent), observed_at_ms };
		}
		case "user_upsert": {
			parseSnowflake(raw.id, "user_upsert.id");
			parseOptionalSnowflake(raw.guild_id, "user_upsert.guild_id");
			return { ...(raw as UserUpsertEvent), observed_at_ms };
		}
		case "message_upsert": {
			const msgId = parseSnowflake(raw.id, "message_upsert.id");
			parseSnowflake(raw.channel_id, "message_upsert.channel_id");
			parseOptionalSnowflake(raw.guild_id, "message_upsert.guild_id");
			parseOptionalSnowflake(raw.author_id, "message_upsert.author_id");
			if (typeof raw.message_type !== "number" || !Number.isInteger(raw.message_type)) {
				throw new Error("Invalid message_upsert.message_type");
			}
			if (typeof raw.content !== "string") throw new Error("Invalid message_upsert.content");
			const sent_at_ms = raw.sent_at_ms !== undefined
				? normalizeTimestampMs(raw.sent_at_ms, "message_upsert.sent_at_ms")
				: snowflakeToMs(msgId);
			const edited_at_ms = raw.edited_at_ms === undefined || raw.edited_at_ms === null
				? null
				: normalizeTimestampMs(raw.edited_at_ms, "message_upsert.edited_at_ms");
			if (raw.reference) {
				const ref = asObject(raw.reference, "message_upsert.reference");
				parseSnowflake(ref.channel_id, "message_upsert.reference.channel_id");
				if (ref.message_id !== undefined) parseSnowflake(ref.message_id, "message_upsert.reference.message_id");
			}
			return { ...(raw as MessageUpsertEvent), sent_at_ms, edited_at_ms, observed_at_ms };
		}
		case "message_patch": {
			parseSnowflake(raw.id, "message_patch.id");
			parseSnowflake(raw.channel_id, "message_patch.channel_id");
			parseOptionalSnowflake(raw.guild_id, "message_patch.guild_id");
			const edited_at_ms = raw.edited_at_ms === undefined
				? undefined
				: raw.edited_at_ms === null
					? null
					: normalizeTimestampMs(raw.edited_at_ms, "message_patch.edited_at_ms");
			return { ...(raw as MessagePatchEvent), ...(edited_at_ms !== undefined ? { edited_at_ms } : {}), observed_at_ms };
		}
		case "message_delete": {
			parseSnowflake(raw.channel_id, "message_delete.channel_id");
			parseOptionalSnowflake(raw.guild_id, "message_delete.guild_id");
			if (!Array.isArray(raw.message_ids) || raw.message_ids.length === 0) {
				throw new Error("Invalid message_delete.message_ids");
			}
			for (const id of raw.message_ids) parseSnowflake(id, "message_delete.message_ids[]");
			return { ...(raw as MessageDeleteEvent), observed_at_ms };
		}
		case "reaction_delta": {
			parseSnowflake(raw.channel_id, "reaction_delta.channel_id");
			parseSnowflake(raw.message_id, "reaction_delta.message_id");
			parseOptionalSnowflake(raw.guild_id, "reaction_delta.guild_id");
			if (!["add", "remove", "remove_emoji", "clear_all"].includes(String(raw.op))) {
				throw new Error("Invalid reaction_delta.op");
			}
			if (raw.user_id !== undefined) parseSnowflake(raw.user_id, "reaction_delta.user_id");
			return { ...(raw as ReactionDeltaEvent), observed_at_ms };
		}
		case "reaction_snapshot": {
			parseSnowflake(raw.channel_id, "reaction_snapshot.channel_id");
			parseSnowflake(raw.message_id, "reaction_snapshot.message_id");
			if (raw.mode !== "exact" && raw.mode !== "count_only") throw new Error("Invalid reaction_snapshot.mode");
			if (!Array.isArray(raw.reactions)) throw new Error("Invalid reaction_snapshot.reactions");
			return { ...(raw as ReactionSnapshotEvent), observed_at_ms };
		}
		case "pin_delta": {
			parseSnowflake(raw.channel_id, "pin_delta.channel_id");
			parseSnowflake(raw.message_id, "pin_delta.message_id");
			if (typeof raw.pinned !== "boolean") throw new Error("Invalid pin_delta.pinned");
			const pinned_at_ms = raw.pinned_at_ms === undefined || raw.pinned_at_ms === null
				? null
				: normalizeTimestampMs(raw.pinned_at_ms, "pin_delta.pinned_at_ms");
			return { ...(raw as PinDeltaEvent), pinned_at_ms, observed_at_ms };
		}
		case "pin_snapshot": {
			parseSnowflake(raw.channel_id, "pin_snapshot.channel_id");
			if (!Array.isArray(raw.pinned_message_ids)) throw new Error("Invalid pin_snapshot.pinned_message_ids");
			for (const id of raw.pinned_message_ids) parseSnowflake(id, "pin_snapshot.pinned_message_ids[]");
			return { ...(raw as PinSnapshotEvent), observed_at_ms };
		}
		case "coverage_span": {
			parseSnowflake(raw.channel_id, "coverage_span.channel_id");
			parseOptionalSnowflake(raw.guild_id, "coverage_span.guild_id");
			parseOptionalSnowflake(raw.low_message_id, "coverage_span.low_message_id");
			parseOptionalSnowflake(raw.high_message_id, "coverage_span.high_message_id");
			if (typeof raw.reaches_start !== "boolean" || typeof raw.reaches_head !== "boolean" || typeof raw.complete !== "boolean") {
				throw new Error("Invalid coverage_span boolean flags");
			}
			return { ...(raw as CoverageSpanEvent), observed_at_ms };
		}
		case "consent_change": {
			parseSnowflake(raw.guild_id, "consent_change.guild_id");
			if (!["member_shared", "member_withheld", "server_activated", "server_paused", "server_left", "server_settings"].includes(String(raw.action))) {
				throw new Error("Invalid consent_change.action");
			}
			if (raw.user_id !== undefined) parseSnowflake(raw.user_id, "consent_change.user_id");
			if (raw.actor_user_id !== undefined) parseSnowflake(raw.actor_user_id, "consent_change.actor_user_id");
			if (Array.isArray(raw.confirmed_channel_ids)) {
				for (const c of raw.confirmed_channel_ids) parseSnowflake(c, "consent_change.confirmed_channel_ids[]");
			}
			if (raw.settings !== undefined) {
				const s = asObject(raw.settings, "consent_change.settings");
				if (s.deleted_messages !== undefined && !["retain_hidden", "retain_marked", "physical_erase"].includes(String(s.deleted_messages))) {
					throw new Error("Invalid consent_change.settings.deleted_messages");
				}
				if (s.membership_mode !== undefined && !["opt_in", "opt_out", "open"].includes(String(s.membership_mode))) {
					throw new Error("Invalid consent_change.settings.membership_mode");
				}
			}
			return { ...(raw as ConsentChangeEvent), observed_at_ms };
		}
		case "permission_epoch": {
			parseSnowflake(raw.guild_id, "permission_epoch.guild_id");
			const effective_at_ms = normalizeTimestampMs(raw.effective_at_ms, "permission_epoch.effective_at_ms");
			if (typeof raw.complete !== "boolean") throw new Error("Invalid permission_epoch.complete");
			if (Array.isArray(raw.roles)) {
				for (const r of raw.roles) {
					const ro = asObject(r, "permission_epoch.roles[]");
					parseSnowflake(ro.id, "role.id");
					if (typeof ro.permissions !== "string" || !BITFIELD_RE.test(ro.permissions)) {
						throw new Error("Invalid role.permissions bitfield string");
					}
				}
			}
			if (Array.isArray(raw.channel_overwrites)) {
				for (const co of raw.channel_overwrites) {
					const obj = asObject(co, "permission_epoch.channel_overwrites[]");
					parseSnowflake(obj.channel_id, "channel_overwrites.channel_id");
					if (!Array.isArray(obj.overwrites)) throw new Error("Invalid channel_overwrites.overwrites");
					for (const ov of obj.overwrites) {
						const o = asObject(ov, "overwrite");
						parseSnowflake(o.target_id, "overwrite.target_id");
						if (o.target_type !== "role" && o.target_type !== "member") throw new Error("Invalid overwrite.target_type");
						if (typeof o.allow !== "string" || !BITFIELD_RE.test(o.allow) || typeof o.deny !== "string" || !BITFIELD_RE.test(o.deny)) {
							throw new Error("Invalid overwrite bitfield string");
						}
					}
				}
			}
			return { ...(raw as PermissionEpochEvent), effective_at_ms, observed_at_ms };
		}
		default:
			throw new Error(`Unknown WireEvent kind: ${kind}`);
	}
}

export function validateWireBatch(value: unknown): WireBatch {
	const raw = asObject(value, "batch");
	if (raw.schema !== WIRE_SCHEMA) throw new Error(`Expected schema ${WIRE_SCHEMA}`);
	const witness = validateWitness(raw.witness);
	if (!Array.isArray(raw.events)) throw new Error("Invalid batch.events: expected array");
	return {
		schema: WIRE_SCHEMA,
		witness,
		events: raw.events.map(validateWireEvent),
	};
}

export function parseNdjsonWire(input: string): WireBatch[] {
	const batches: WireBatch[] = [];
	for (const line of input.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		batches.push(validateWireBatch(JSON.parse(trimmed)));
	}
	return batches;
}
