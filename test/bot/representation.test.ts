import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChannelType, MessageType } from "../../src/snowflake.ts";
import { DiscordStore } from "../../src/store.ts";
import { ControlStore } from "../../src/bot/control-store.ts";
import { policyForMode } from "../../src/bot/manifest.ts";
import { DiscordRestClient } from "../../src/bot/discord-rest.ts";
import { buildPermissionEpochEvent, discordChannelToWire, discordMessageToWire } from "../../src/bot/discord-wire.ts";
import { PrivacyReader } from "../../src/api/reading.ts";
import { McpHandler } from "../../src/api/mcp.ts";
import { FakeDiscord } from "./fake-discord.ts";

describe("One-to-One Discord Context Representation", () => {
	test("resolves every Discord inline token, topic link, forward, reply, poll, embed, attachment, reaction, pin, edit, system message, and honest partial count", async () => {
		const dir = mkdtempSync(join(tmpdir(), "discord-repr-test-"));
		const core = new DiscordStore(join(dir, "bot.db"));
		try {
			const fake = new FakeDiscord();
			const rest = new DiscordRestClient({ apiBase: "https://discord.com/api/v10", botToken: fake.botToken, applicationId: fake.applicationId, fetchImpl: fake.fetchImpl });
			const control = new ControlStore(core);

			const guildId = "500000000000000001";
			const ownerId = "600000000000000001";
			const memberId = "600000000000000002";
			const guestId = "600000000000000003";
			const optedOutId = "600000000000000004";
			const uncachedMentionId = "600000000000000005";
			const roleId = "500000000000000099";

			const catId = "700000000000000000";
			const pubChId = "700000000000000001";
			const refChId = "700000000000000002";
			const hiddenChId = "700000000000000003";
			const threadId = "700000000000000010";
			const forumId = "700000000000000020";

			fake.addGuild({ id: guildId, name: "Studio", ownerId });
			fake.addRole(guildId, { id: roleId, name: "Core", permissions: 66560n, position: 1 });
			fake.addUser({ id: ownerId, username: "owner", global_name: "Owner" });
			fake.addUser({ id: memberId, username: "maya", global_name: "Maya" });
			fake.addUser({ id: guestId, username: "guest", global_name: "Guest" });
			fake.addUser({ id: optedOutId, username: "quiet", global_name: "QuietOne" });
			fake.addUser({ id: uncachedMentionId, username: "lin", global_name: "Lin" });
			fake.addMember(guildId, ownerId, [roleId]);
			fake.addMember(guildId, memberId, [roleId], "MayaK");
			fake.addMember(guildId, guestId, []);
			fake.addMember(guildId, optedOutId, []);
			fake.addMember(guildId, uncachedMentionId, [], "LinN");

			fake.addChannel({ id: catId, guild_id: guildId, type: ChannelType.GUILD_CATEGORY, name: "Stream", permission_overwrites: [] });
			fake.addChannel({
				id: pubChId,
				guild_id: guildId,
				type: ChannelType.GUILD_TEXT,
				name: "general",
				parent_id: catId,
				topic: `Pinned note https://discord.com/channels/${guildId}/${refChId}/800000000000000001 and <#${hiddenChId}>`,
				permission_overwrites: [],
			});
			fake.addChannel({ id: refChId, guild_id: guildId, type: ChannelType.GUILD_TEXT, name: "notes", parent_id: catId, permission_overwrites: [] });
			fake.addChannel({
				id: hiddenChId,
				guild_id: guildId,
				type: ChannelType.GUILD_TEXT,
				name: "vault-secret",
				parent_id: catId,
				permission_overwrites: [
					{ id: guildId, type: 0, allow: "0", deny: "1024" },
					{ id: roleId, type: 0, allow: "66560", deny: "0" },
				],
			});
			fake.addChannel({
				id: forumId,
				guild_id: guildId,
				type: ChannelType.GUILD_FORUM,
				name: "projects",
				parent_id: catId,
				available_tags: [{ id: "901", name: "RFC" }],
				permission_overwrites: [],
			});
			fake.addChannel({
				id: threadId,
				guild_id: guildId,
				type: ChannelType.PUBLIC_THREAD,
				name: "spec-thread",
				parent_id: pubChId,
				owner_id: ownerId,
				total_message_sent: 35,
				thread_metadata: { archived: false, locked: false },
			});

			const policy = policyForMode("opt-out", { deletePolicy: "hide" });
			control.ensureGuildControl({ guildId, policy, name: "Studio", ownerId });
			control.activateGuild(guildId, ownerId, [pubChId, refChId, hiddenChId, forumId], null);
			control.optOutMember(guildId, optedOutId, optedOutId, { via: "test" });

			const nowMs = Date.now();
			const rawTargetMsg = {
				id: "800000000000000001",
				channel_id: refChId,
				guild_id: guildId,
				author: { id: ownerId, username: "owner", global_name: "Owner" },
				timestamp: "2026-12-20T14:00:00.000Z",
				content: "Architecture notes for <@600000000000000002>.",
			};
			const rawHiddenMsg = {
				id: "800000000000000002",
				channel_id: hiddenChId,
				guild_id: guildId,
				author: { id: ownerId, username: "owner", global_name: "Owner" },
				timestamp: "2026-12-20T15:00:00.000Z",
				content: "TOP_SECRET_VAULT_PAYLOAD",
			};
			const rawRichMsg = {
				id: "800000000000000003",
				channel_id: pubChId,
				guild_id: guildId,
				author: { id: memberId, username: "maya", global_name: "Maya" },
				timestamp: "2026-12-21T09:15:00.000Z",
				edited_timestamp: "2026-12-21T09:20:00.000Z",
				pinned: true,
				content:
					`Hi <@${ownerId}> <@${uncachedMentionId}> <@&${roleId}> @everyone, see <#${threadId}>, ` +
					`https://discord.com/channels/${guildId}/${refChId}/800000000000000001, ` +
					`https://discord.com/channels/${guildId}/${hiddenChId}/800000000000000002, ` +
					`and <@${optedOutId}> at <t:1766308500:f> <:rocket:911223344556677889> </sync:922334455667788990>`,
				message_reference: { type: 0, guild_id: guildId, channel_id: refChId, message_id: "800000000000000001" },
				attachments: [{ id: "850000000000000001", filename: "clip.ogg", content_type: "audio/ogg", size: 24576, duration_secs: 42, description: "voice summary", waveform: "AA==" }],
				embeds: [{ site_name: "Example", author: { name: "Doc" }, title: "Spec", description: "Details", fields: [{ name: "Status", value: "Ready" }], footer: { text: "v1" }, url: "https://example.org/spec" }],
				sticker_items: [{ id: "860000000000000001", name: "wave" }],
				poll: { question: { text: "Ship today?" }, allow_multiselect: false, answers: [{ answer_id: 1, poll_media: { text: "Yes" } }] },
			};
			const rawFwdMsg = {
				id: "800000000000000004",
				channel_id: pubChId,
				guild_id: guildId,
				author: { id: ownerId, username: "owner", global_name: "Owner" },
				timestamp: "2026-12-21T10:00:00.000Z",
				content: "",
				message_reference: { type: 1, guild_id: guildId, channel_id: refChId, message_id: "800000000000000001" },
				message_snapshots: [{ message: rawTargetMsg }],
			};
			const rawSysMsg = {
				id: "800000000000000005",
				channel_id: pubChId,
				guild_id: guildId,
				author: { id: guestId, username: "guest", global_name: "Guest" },
				timestamp: "2026-12-21T10:05:00.000Z",
				type: MessageType.USER_JOIN,
				content: "",
			};

			control.appendWireEvents({ id: "test:seed", kind: "bot_rest", mode: "backfill" }, [
				{ kind: "guild_upsert", observed_at_ms: nowMs, id: guildId, name: "Studio", owner_id: ownerId, icon: null },
				buildPermissionEpochEvent({
					guildId,
					observedAtMs: nowMs,
					complete: true,
					roles: fake.roles.get(guildId) ?? [],
					members: [...fake.members.entries()].filter(([k]) => k.startsWith(`${guildId}:`)).map(([, m]) => m),
					channels: [...fake.channels.values()].filter((c) => c.guild_id === guildId && c.type !== ChannelType.PUBLIC_THREAD),
				}),
				...[...fake.channels.values()].map((c) => discordChannelToWire(c, nowMs)),
				{ kind: "user_upsert", observed_at_ms: nowMs, guild_id: guildId, id: ownerId, username: "owner", global_name: "Owner" },
				{ kind: "user_upsert", observed_at_ms: nowMs, guild_id: guildId, id: memberId, username: "maya", global_name: "Maya", nick: "MayaK" },
				{ kind: "user_upsert", observed_at_ms: nowMs, guild_id: guildId, id: guestId, username: "guest", global_name: "Guest" },
				discordMessageToWire(rawTargetMsg, guildId, nowMs),
				discordMessageToWire(rawHiddenMsg, guildId, nowMs),
				discordMessageToWire(rawRichMsg, guildId, nowMs),
				discordMessageToWire(rawFwdMsg, guildId, nowMs),
				discordMessageToWire(rawSysMsg, guildId, nowMs),
				{ kind: "reaction_delta", observed_at_ms: nowMs, guild_id: guildId, channel_id: pubChId, message_id: rawRichMsg.id, user_id: ownerId, emoji: { name: "🔥" }, op: "add" },
				{ kind: "coverage_span", observed_at_ms: nowMs, guild_id: guildId, channel_id: pubChId, low_message_id: rawRichMsg.id, high_message_id: rawSysMsg.id, reaches_start: false, reaches_head: true, complete: false, reason: "history_limit_reached" },
			]);

			const reader = new PrivacyReader(control, rest);
			const mcp = new McpHandler(reader);

			// 1. Owner view: sees everything including vault-secret link resolution, REST fallback @LinN, honest partial history, forum tags, and one-call open({ ref })
			const ownerList = await mcp.handle({ userId: ownerId, guildId: null }, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list", arguments: { guild_id: guildId } } });
			const ownerListText = (ownerList.body as any).result.content[0].text as string;
			expect(ownerListText).toContain("Stream / #general");
			expect(ownerListText).toContain("partial history");
			expect(ownerListText).toContain("of ~35 messages");
			expect(ownerListText).toContain("forum tags: RFC");
			expect(ownerListText).toContain("Stream / #notes");
			expect(ownerListText).toContain("Architecture notes for @MayaK.");
			expect(ownerListText).toContain("Stream / #vault-secret");

			const ownerOpen = await mcp.handle({ userId: ownerId, guildId: null }, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "open", arguments: { channel_id: pubChId } } });
			const ownerOpenText = (ownerOpen.body as any).result.content[0].text as string;
			expect((ownerOpen.body as any).result.structuredContent).toBeUndefined();
			const ownerOpenData = await mcp.handle({ userId: ownerId, guildId: null }, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "open", arguments: { channel_id: pubChId, format: "json" } } });
			const ownerOpenJson = (ownerOpenData.body as any).result.structuredContent;
			expect(ownerOpenText).toContain("@Owner");
			expect(ownerOpenText).toContain("@LinN");
			expect(ownerOpenText).toContain("@Core");
			expect(ownerOpenText).toContain("#general > spec-thread");
			expect(ownerOpenText).toContain("discord:thread:700000000000000010");
			expect(ownerOpenText).toContain("Architecture notes for @MayaK.");
			expect(ownerOpenText).toContain("TOP_SECRET_VAULT_PAYLOAD");
			expect(ownerOpenText).toContain("@member-");
			expect(ownerOpenText).not.toContain("QuietOne");
			expect(ownerOpenText).toContain("UTC");
			expect(ownerOpenText).toContain(":rocket:");
			expect(ownerOpenText).toContain("`/sync`");
			expect(ownerOpenText).toContain("[pinned]");
			expect(ownerOpenText).toContain("Ship today?");
			expect(ownerOpenText).toContain(":wave:");
			expect(ownerOpenText).toContain("🔥×1 (Owner)");
			expect(ownerOpenText).toContain("Forwarded** from Stream / #notes · Owner");
			expect(ownerOpenText).toContain("discord:message:700000000000000002:800000000000000001");
			expect(ownerOpenText).toContain("Guest joined the server.");
			expect(ownerOpenText).toContain("clip.ogg");
			expect(ownerOpenText).toContain("0:42");
			const richStruct = ownerOpenJson.messages.find((m: any) => m.id === rawRichMsg.id);
			expect(richStruct.content).toContain(`<@${ownerId}>`);
			expect(richStruct.rendered_content).toContain("@Owner");
			expect(richStruct.references.length).toBeGreaterThanOrEqual(8);
			expect(richStruct.mentions.roles.some((r: any) => r.name === "Core")).toBe(true);
			expect(richStruct.mentions.everyone).toBe(true);

			// One-call open({ ref }) on returned message ref
			const followed = await mcp.handle({ userId: ownerId, guildId: null }, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "open", arguments: { ref: `discord:message:${refChId}:800000000000000001` } } });
			expect((followed.body as any).result.isError).toBeUndefined();
			expect((followed.body as any).result.content[0].text).toContain("Architecture notes for @MayaK.");

			// 2. Guest view (no Core role): sees #general and #notes, NEVER sees #vault-secret name, topic link target, or message link target!
			const guestList = await mcp.handle({ userId: guestId, guildId: null }, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "list", arguments: { guild_id: guildId } } });
			const guestListAll = JSON.stringify(guestList.body);
			expect(guestListAll).not.toContain("vault-secret");
			expect(guestListAll).not.toContain("TOP_SECRET_VAULT_PAYLOAD");
			expect((guestList.body as any).result.content[0].text).toContain("#unknown-channel");

			const guestOpen = await mcp.handle({ userId: guestId, guildId: null }, { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "open", arguments: { channel_id: pubChId } } });
			const guestOpenAll = JSON.stringify(guestOpen.body);
			expect(guestOpenAll).not.toContain("vault-secret");
			expect(guestOpenAll).not.toContain("TOP_SECRET_VAULT_PAYLOAD");
			expect(guestOpenAll).not.toContain("QuietOne");
			expect((guestOpen.body as any).result.content[0].text).toContain("Architecture notes for @MayaK.");

			// Guest cannot follow the hidden ref directly
			const guestHiddenFollow = await mcp.handle({ userId: guestId, guildId: null }, { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "open", arguments: { ref: `discord:message:${hiddenChId}:800000000000000002` } } });
			expect((guestHiddenFollow.body as any).result.isError).toBe(true);
		} finally {
			core.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("cross-guild links respect live guild membership and key scope, and readonly ControlStore/PrivacyReader never writes", async () => {
		const dir = mkdtempSync(join(tmpdir(), "discord-crossguild-repr-"));
		const dbPath = join(dir, "bot.db");
		const fake = new FakeDiscord();
		const rest = new DiscordRestClient({ apiBase: "https://discord.com/api/v10", botToken: fake.botToken, applicationId: fake.applicationId, fetchImpl: fake.fetchImpl });

		const gA = "510000000000000001";
		const gB = "510000000000000002";
		const alice = "610000000000000001";
		const bob = "610000000000000002";
		const chA = "710000000000000001";
		const chB = "710000000000000002";

		fake.addGuild({ id: gA, name: "GuildA", ownerId: alice });
		fake.addGuild({ id: gB, name: "GuildB", ownerId: alice });
		fake.addUser({ id: alice, username: "alice", global_name: "Alice" });
		fake.addUser({ id: bob, username: "bob", global_name: "Bob" });
		fake.addMember(gA, alice, []);
		fake.addMember(gA, bob, []);
		fake.addMember(gB, alice, []); // Bob is NOT in GuildB!
		fake.addChannel({ id: chA, guild_id: gA, type: ChannelType.GUILD_TEXT, name: "room-a", permission_overwrites: [] });
		fake.addChannel({ id: chB, guild_id: gB, type: ChannelType.GUILD_TEXT, name: "secret-guild-b", permission_overwrites: [] });

		const wCore = new DiscordStore(dbPath);
		const wCtrl = new ControlStore(wCore);
		const nowMs = Date.parse("2026-12-20T00:00:00.000Z");
		for (const [gid, chId, name] of [[gA, chA, "GuildA"], [gB, chB, "GuildB"]] as const) {
			wCtrl.ensureGuildControl({ guildId: gid, policy: policyForMode("open"), name, ownerId: alice });
			wCtrl.activateGuild(gid, alice, [chId], null);
		}
		wCtrl.appendWireEvents({ id: "cg:seed", kind: "bot_rest", mode: "backfill" }, [
			{ kind: "guild_upsert", observed_at_ms: nowMs, id: gA, name: "GuildA", owner_id: alice, icon: null },
			{ kind: "guild_upsert", observed_at_ms: nowMs, id: gB, name: "GuildB", owner_id: alice, icon: null },
			buildPermissionEpochEvent({ guildId: gA, observedAtMs: nowMs, complete: true, roles: fake.roles.get(gA) ?? [], members: [fake.members.get(`${gA}:${alice}`)!, fake.members.get(`${gA}:${bob}`)!], channels: [fake.channels.get(chA)!] }),
			buildPermissionEpochEvent({ guildId: gB, observedAtMs: nowMs, complete: true, roles: fake.roles.get(gB) ?? [], members: [fake.members.get(`${gB}:${alice}`)!], channels: [fake.channels.get(chB)!] }),
			discordChannelToWire(fake.channels.get(chA)!, nowMs),
			discordChannelToWire(fake.channels.get(chB)!, nowMs),
			{ kind: "user_upsert", observed_at_ms: nowMs, guild_id: gA, id: alice, username: "alice", global_name: "Alice" },
			{ kind: "user_upsert", observed_at_ms: nowMs, guild_id: gB, id: alice, username: "alice", global_name: "Alice" },
			discordMessageToWire({ id: "810000000000000001", channel_id: chB, guild_id: gB, author: { id: alice, username: "alice", global_name: "Alice" }, timestamp: "2026-12-22T10:00:00.000Z", content: "GUILD_B_PRIVATE_NOTE" }, gB, nowMs),
			discordMessageToWire({ id: "810000000000000002", channel_id: chA, guild_id: gA, author: { id: alice, username: "alice", global_name: "Alice" }, timestamp: "2026-12-22T10:05:00.000Z", content: `See https://discord.com/channels/${gB}/${chB}/810000000000000001` }, gA, nowMs),
		]);
		wCore.close();

		const roCore = new DiscordStore(dbPath, { readonly: true });
		try {
			const roCtrl = new ControlStore(roCore, { readonly: true });
			const roReader = new PrivacyReader(roCtrl, rest, undefined, { readonly: true });

			// Alice (unscoped key, member of both) sees GuildB link resolved!
			const aliceMsg = await roReader.openMessage({ userId: alice, guildId: null }, chA, "810000000000000002");
			expect(aliceMsg.message.rendered_content).toContain("#secret-guild-b");
			expect(aliceMsg.message.rendered_content).toContain("GUILD_B_PRIVATE_NOTE");

			// Alice with a GuildA-scoped key MUST NOT resolve GuildB!
			const aliceScoped = await roReader.openMessage({ userId: alice, guildId: gA }, chA, "810000000000000002");
			expect(JSON.stringify(aliceScoped)).not.toContain("secret-guild-b");
			expect(JSON.stringify(aliceScoped)).not.toContain("GUILD_B_PRIVATE_NOTE");

			// Bob (not a member of GuildB) MUST NOT resolve GuildB!
			const bobMsg = await roReader.openMessage({ userId: bob, guildId: null }, chA, "810000000000000002");
			expect(JSON.stringify(bobMsg)).not.toContain("secret-guild-b");
			expect(JSON.stringify(bobMsg)).not.toContain("GUILD_B_PRIVATE_NOTE");
		} finally {
			roCore.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
