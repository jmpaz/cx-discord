import { createHash } from "node:crypto";
import type { Snowflake } from "../snowflake.ts";
import type { BuildProvenance } from "./digest.ts";
import { allGuildSettings, guildSetting, SHARE, type GuildControl } from "./control-store.ts";

export const COMPONENTS_V2_FLAG = 1 << 15;
export const EPHEMERAL_FLAG = 1 << 6;
export const V2_EPHEMERAL_FLAGS = COMPONENTS_V2_FLAG | EPHEMERAL_FLAG;

export const ComponentType = {
	ACTION_ROW: 1,
	BUTTON: 2,
	STRING_SELECT: 3,
	TEXT_DISPLAY: 10,
	SEPARATOR: 14,
	CONTAINER: 17,
} as const;

export const ButtonStyle = {
	PRIMARY: 1,
	SECONDARY: 2,
	SUCCESS: 3,
	DANGER: 4,
	LINK: 5,
} as const;

export interface ChannelLabel {
	id: Snowflake;
	name: string;
}

export const PRIVACY_NOTICE = `Discord Bot — Privacy & Data Handling

What this bot reads and stores:
- On shared servers, the bot reads ZERO messages until a server manager explicitly confirms which channels are in scope.
- Even after channels are confirmed, messages from members who have not opted in are NEVER stored in plaintext on disk.
- A member's choice to share is bound to the exact confirmed channels visible to them when they press the button.
- Pressing "Stop sharing" or leaving the server immediately removes that member's message text, edit revisions, attachments, links, forward snapshots, thread titles, and search index entries from disk (verified to zero surviving bytes).
- On a personal server declared with policy = "personal" in the operator's manifest, configured channels are active inherently; the server owner and live members can read only the configured channels and private threads their live Discord permissions allow.
- Sign in with Discord uses the minimal "identify" scope only to verify your Discord user ID, and revokes the Discord OAuth token immediately after verification.
`;

export function channelsFingerprint(channelIds: Iterable<Snowflake>): string {
	const sorted = [...new Set(channelIds)].sort();
	return createHash("sha256").update(sorted.join(",")).digest("hex").slice(0, 16);
}

function textDisplay(content: string): Record<string, unknown> {
	return { type: ComponentType.TEXT_DISPLAY, content };
}

function separator(): Record<string, unknown> {
	return { type: ComponentType.SEPARATOR, divider: true, spacing: 1 };
}

function button(opts: {
	label: string;
	customId?: string;
	url?: string;
	style: number;
	disabled?: boolean;
}): Record<string, unknown> {
	return {
		type: ComponentType.BUTTON,
		style: opts.style,
		label: opts.label.slice(0, 80),
		...(opts.customId ? { custom_id: opts.customId } : {}),
		...(opts.url ? { url: opts.url } : {}),
		...(opts.disabled ? { disabled: true } : {}),
	};
}

function actionRow(components: Record<string, unknown>[]): Record<string, unknown> {
	return { type: ComponentType.ACTION_ROW, components };
}

function container(children: Record<string, unknown>[]): Record<string, unknown> {
	return { type: ComponentType.CONTAINER, components: children };
}

function formatChannelMentions(channels: ChannelLabel[], maxShown = 25): string {
	if (!channels.length) return "_None_";
	const shown = channels.slice(0, maxShown).map((c) => `<#${c.id}>`);
	const extra = channels.length > maxShown ? ` (+${channels.length - maxShown} more)` : "";
	return `${shown.join(", ")}${extra}`;
}

export function buildPendingNotice(params: {
	guildName: string;
	privacyUrl: string;
	sourceUrl?: string | null;
}): Record<string, unknown> {
	const links = [
		`[Privacy](${params.privacyUrl})`,
		...(params.sourceUrl ? [`[Source](${params.sourceUrl})`] : []),
	].join(" · ");
	return {
		flags: COMPONENTS_V2_FLAG,
		allowed_mentions: { parse: [] },
		components: [
			container([
				textDisplay(
					`### Message access is paused for **${params.guildName}**\n` +
						"Nothing is read or stored yet. A server manager must review and confirm which channels are in scope before any messages can be read.",
				),
				separator(),
				actionRow([
					button({ label: "Review channels", customId: "du:review", style: ButtonStyle.PRIMARY }),
					button({ label: "About", customId: "du:about", style: ButtonStyle.SECONDARY }),
					button({ label: "Remove bot", customId: "du:remove", style: ButtonStyle.DANGER }),
				]),
				textDisplay(`-# ${links}`),
			]),
		],
	};
}

export function buildReviewPanel(params: {
	guildName: string;
	explicitChannels: ChannelLabel[];
	defaultReadableChannels: ChannelLabel[];
	includeAll: boolean;
	trialDays: number;
	fingerprint: string;
	canQuickShare: boolean;
}): Record<string, unknown> {
	const selected = params.includeAll
		? [...params.explicitChannels, ...params.defaultReadableChannels]
		: params.explicitChannels;
	const hasSelection = selected.length > 0;
	const flagAll = params.includeAll ? "1" : "0";
	const lines: string[] = [
		`### Review channels for **${params.guildName}**`,
		`**Channels to confirm (${params.explicitChannels.length}):** ${formatChannelMentions(params.explicitChannels)}`,
	];
	if (params.defaultReadableChannels.length > 0) {
		lines.push(
			`**Readable without a grant to the bot (${params.defaultReadableChannels.length}):** ${formatChannelMentions(params.defaultReadableChannels)}`,
		);
		lines.push(
			params.includeAll
				? "_Including all readable channels above._"
				: "_Only channels explicitly granted to this bot are selected by default._",
		);
	}
	if (!hasSelection) {
		lines.push("Grant this bot `View Channel` on the channels you want to include, or include all readable channels below.");
	}
	if (params.trialDays > 0) {
		lines.push(`Access will automatically pause after **${params.trialDays} days** unless renewed.`);
	}

	const primaryButtons: Record<string, unknown>[] = [];
	if (params.canQuickShare) {
		primaryButtons.push(
			button({
				label: "Confirm & share my messages",
				customId: `du:confirm-share:${params.fingerprint}:${params.trialDays}:${flagAll}`,
				style: ButtonStyle.SUCCESS,
				disabled: !hasSelection,
			}),
		);
	}
	primaryButtons.push(
		button({
			label: "Confirm only",
			customId: `du:confirm:${params.fingerprint}:${params.trialDays}:${flagAll}`,
			style: ButtonStyle.PRIMARY,
			disabled: !hasSelection,
		}),
	);
	if (params.defaultReadableChannels.length > 0) {
		const total = params.explicitChannels.length + params.defaultReadableChannels.length;
		primaryButtons.push(
			button({
				label: params.includeAll ? "Explicit grants only" : `Include all ${total} channels`,
				customId: `du:review-toggle:${params.includeAll ? "0" : "1"}`,
				style: ButtonStyle.SECONDARY,
			}),
		);
	}

	return {
		flags: V2_EPHEMERAL_FLAGS,
		allowed_mentions: { parse: [] },
		components: [
			container([
				textDisplay(lines.join("\n\n")),
				separator(),
				actionRow(primaryButtons),
			]),
		],
	};
}

export function buildActiveNotice(params: {
	guild: GuildControl;
	channels: ChannelLabel[];
	sharerCount: number;
	privacyUrl: string;
	sourceUrl?: string | null;
	signInUrl?: string | null;
}): Record<string, unknown> {
	const fp = channelsFingerprint(params.channels.map((c) => c.id));
	const expiry =
		params.guild.expiresAtMs !== null
			? `\nActive until <t:${Math.floor(params.guild.expiresAtMs / 1000)}:D>.`
			: "";
	const sharerLine =
		params.sharerCount === 0
			? "No members are sharing yet."
			: params.sharerCount === 1
				? "**1 member** is sharing."
				: `**${params.sharerCount} members** are sharing.`;
	const footer = [
		`[Privacy](${params.privacyUrl})`,
		...(params.sourceUrl ? [`[Source](${params.sourceUrl})`] : []),
		...(params.signInUrl ? [`[Sign in](${params.signInUrl})`] : []),
	].join(" · ");

	return {
		flags: COMPONENTS_V2_FLAG,
		allowed_mentions: { parse: [] },
		components: [
			container([
				textDisplay(
					`### Message sharing for **${params.guild.name ?? params.guild.guildId}**\n` +
						`Only messages from members who opt in are stored or served. Press **Share my messages** below to share yours in these channels, or **My sharing** to inspect or stop at any time.\n\n` +
						`**Confirmed channels (${params.channels.length}):** ${formatChannelMentions(params.channels)}\n` +
						`${sharerLine}${expiry}`,
				),
				separator(),
				actionRow([
					button({ label: "Share my messages", customId: `du:quick-share:${fp}`, style: ButtonStyle.SUCCESS }),
					button({ label: "My sharing", customId: "du:my-sharing", style: ButtonStyle.PRIMARY }),
					button({ label: "Keys", customId: "du:keys", style: ButtonStyle.SECONDARY }),
					button({ label: "About", customId: "du:about", style: ButtonStyle.SECONDARY }),
					button({ label: "Manage", customId: "du:manage", style: ButtonStyle.SECONDARY }),
				]),
				textDisplay(`-# ${footer}`),
			]),
		],
	};
}

export function buildMemberStatusPanel(params: {
	guildName: string;
	choice: string | null;
	sharedChannels: ChannelLabel[];
	viewableConfirmedChannels: ChannelLabel[];
	fingerprint: string;
	justUpdated?: "shared" | "stopped" | "stale";
}): Record<string, unknown> {
	const isSharing = params.choice === SHARE;
	const newChannels = params.viewableConfirmedChannels.filter(
		(c) => !params.sharedChannels.some((s) => s.id === c.id),
	);
	const lines: string[] = [`### Your sharing in **${params.guildName}**`];
	if (params.justUpdated === "shared") {
		lines.push("You are now sharing your messages in the channels listed below.");
	} else if (params.justUpdated === "stopped") {
		lines.push("Sharing stopped. All of your stored messages, edits, attachments, and search entries for this server have been erased from disk.");
	} else if (params.justUpdated === "stale") {
		lines.push("The confirmed channels changed since that button was posted. Review the current list below before sharing.");
	}

	if (isSharing) {
		lines.push(`**Currently shared (${params.sharedChannels.length}):** ${formatChannelMentions(params.sharedChannels)}`);
		if (newChannels.length > 0) {
			lines.push(`**Newly confirmed channels you can view (${newChannels.length}):** ${formatChannelMentions(newChannels)}`);
		}
	} else {
		const prefix = params.justUpdated === "stopped" ? "" : "Your messages are **not shared** and are never stored in plaintext.\n";
		lines.push(`${prefix}**Channels you would share (${params.viewableConfirmedChannels.length}):** ${formatChannelMentions(params.viewableConfirmedChannels)}`);
	}

	const buttons: Record<string, unknown>[] = [];
	if (!isSharing || newChannels.length > 0) {
		buttons.push(
			button({
				label: isSharing ? "Include new channels" : "Share my messages",
				customId: `du:share:${params.fingerprint}`,
				style: ButtonStyle.SUCCESS,
				disabled: params.viewableConfirmedChannels.length === 0,
			}),
		);
	}
	if (isSharing) {
		buttons.push(
			button({
				label: "Stop sharing",
				customId: "du:stop-sharing",
				style: ButtonStyle.DANGER,
			}),
		);
	}

	return {
		flags: V2_EPHEMERAL_FLAGS,
		allowed_mentions: { parse: [] },
		components: [
			container([
				textDisplay(lines.join("\n\n")),
				...(buttons.length ? [separator(), actionRow(buttons)] : []),
			]),
		],
	};
}

export function buildManagePanel(params: {
	guild: GuildControl;
	confirmedCount: number;
	sharerCount: number;
}): Record<string, unknown> {
	const settings = allGuildSettings(params.guild);
	const lines = [
		`### Manage **${params.guild.name ?? params.guild.guildId}**`,
		`Confirmed channels: **${params.confirmedCount}** · Sharing members: **${params.sharerCount}**`,
		`Redaction settings: names=\`${settings.names}\`, size=\`${settings.size}\`, reply=\`${settings.reply}\`, deletes=\`${settings.deletes}\``,
	];

	const nextOption = (key: string, options: readonly string[]): string => {
		const cur = guildSetting(params.guild, key);
		const idx = options.indexOf(cur);
		return options[(idx + 1) % options.length]!;
	};

	return {
		flags: V2_EPHEMERAL_FLAGS,
		allowed_mentions: { parse: [] },
		components: [
			container([
				textDisplay(lines.join("\n")),
				separator(),
				actionRow([
					button({ label: `Names: ${settings.names}`, customId: `du:setting:names:${nextOption("names", ["placeholder", "hidden", "shown"])}`, style: ButtonStyle.SECONDARY }),
					button({ label: `Size: ${settings.size}`, customId: `du:setting:size:${nextOption("size", ["words", "none"])}`, style: ButtonStyle.SECONDARY }),
					button({ label: `Reply: ${settings.reply}`, customId: `du:setting:reply:${nextOption("reply", ["none", "part", "whole"])}`, style: ButtonStyle.SECONDARY }),
					button({ label: `Deletes: ${settings.deletes}`, customId: `du:setting:deletes:${nextOption("deletes", ["hide", "mark", "erase"])}`, style: ButtonStyle.SECONDARY }),
				]),
				actionRow([
					button({ label: "Review channels", customId: "du:review", style: ButtonStyle.PRIMARY }),
					button({ label: "Pause access", customId: "du:pause", style: ButtonStyle.DANGER }),
					button({ label: "Remove bot", customId: "du:remove", style: ButtonStyle.DANGER }),
				]),
			]),
		],
	};
}

export function buildRemovalConfirmPanel(guildName: string): Record<string, unknown> {
	return {
		flags: V2_EPHEMERAL_FLAGS,
		allowed_mentions: { parse: [] },
		components: [
			container([
				textDisplay(
					`### Remove bot from **${guildName}**?\n` +
						"This erases all stored messages, search entries, sharing records, and server-scoped keys for this server, deletes the notice, and leaves the server.",
				),
				separator(),
				actionRow([
					button({ label: "Confirm removal", customId: "du:remove-confirm", style: ButtonStyle.DANGER }),
				]),
			]),
		],
	};
}

export function buildKeyPanel(params: {
	activeKeyCount: number;
	signInUrl: string;
	publicUrl: string;
	revokedCount?: number;
}): Record<string, unknown> {
	const lines = [
		"### API & MCP Keys",
		`You currently have **${params.activeKeyCount}** active key${params.activeKeyCount === 1 ? "" : "s"} / OAuth grant${params.activeKeyCount === 1 ? "" : "s"}.`,
		`API base: \`${params.publicUrl}/v1\` · Hosted MCP: \`${params.publicUrl}/mcp\``,
	];
	if (params.revokedCount !== undefined) {
		lines.push(`Revoked **${params.revokedCount}** credential${params.revokedCount === 1 ? "" : "s"}.`);
	}
	return {
		flags: V2_EPHEMERAL_FLAGS,
		allowed_mentions: { parse: [] },
		components: [
			container([
				textDisplay(lines.join("\n\n")),
				separator(),
				actionRow([
					button({ label: "Create API key", customId: "du:key-create", style: ButtonStyle.PRIMARY }),
					button({ label: "Sign in with Discord", url: params.signInUrl, style: ButtonStyle.LINK }),
					...(params.activeKeyCount > 0
						? [button({ label: "Revoke all my keys", customId: "du:key-revoke-all", style: ButtonStyle.DANGER })]
						: []),
				]),
			]),
		],
	};
}

export function buildKeyCreatedPanel(rawKey: string, publicUrl: string): Record<string, unknown> {
	return {
		flags: V2_EPHEMERAL_FLAGS,
		allowed_mentions: { parse: [] },
		components: [
			container([
				textDisplay(
					"### New API Key Created\n" +
						"Copy this key now — it is hashed on disk and will not be shown again.\n" +
						`\`\`\`\n${rawKey}\n\`\`\`\n` +
						`Send as \`Authorization: Bearer <your-key>\` to \`${publicUrl}/v1\` or \`${publicUrl}/mcp\`.`,
				),
			]),
		],
	};
}

export function buildAboutPanel(params: {
	provenance: BuildProvenance;
	guild: GuildControl;
	privacyUrl: string;
	sourceUrl?: string | null;
	contact?: string | null;
}): Record<string, unknown> {
	const lines = [
		"### About this Bot",
		`Version: \`${params.provenance.version}\` · Source digest: \`${params.provenance.digest}\`` +
			(params.provenance.commit ? ` · Commit: \`${params.provenance.commit.slice(0, 12)}\`` : ""),
		`Server policy: \`${params.guild.policy.mode}\` · State: \`${params.guild.state}\``,
		"Stored records: only messages from opted-in members in confirmed channels (or manifest-scoped channels on personal servers), plus sharing audit timestamps and hashed API keys.",
	];
	if (params.contact) lines.push(`Operator contact: ${params.contact}`);
	const links = [
		`[Privacy](${params.privacyUrl})`,
		...(params.sourceUrl ? [`[Source](${params.sourceUrl})`] : []),
	].join(" · ");
	lines.push(`-# ${links}`);
	return {
		flags: V2_EPHEMERAL_FLAGS,
		allowed_mentions: { parse: [] },
		components: [container([textDisplay(lines.join("\n\n"))])],
	};
}

export function buildEphemeralMessage(text: string): Record<string, unknown> {
	return {
		flags: V2_EPHEMERAL_FLAGS,
		allowed_mentions: { parse: [] },
		components: [container([textDisplay(text)])],
	};
}

export const SLASH_COMMANDS = [
	{ name: "sharing", description: "Check or change whether your messages are shared here", type: 1 },
	{
		name: "opt-out",
		description: "Opt out of message inclusion (managers can also opt out another member)",
		type: 1,
		options: [{ name: "user", description: "Member to opt out (managers only)", type: 6, required: false }],
	},
	{
		name: "opt-in",
		description: "Re-include messages (managers can clear an admin-set opt-out)",
		type: 1,
		options: [{ name: "user", description: "Member whose admin opt-out to clear (managers only)", type: 6, required: false }],
	},
	{ name: "key", description: "Create or revoke API / MCP keys for your account", type: 1 },
	{ name: "about", description: "Inspect this bot's code digest, policy, and stored records", type: 1 },
];
