import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createManifestOwnerGrant } from "../../src/query.ts";
import { Perm } from "../../src/permissions.ts";
import { ChannelType } from "../../src/snowflake.ts";
import { DiscordStore } from "../../src/store.ts";
import { ControlStore } from "../../src/bot/control-store.ts";
import { buildPermissionEpochEvent } from "../../src/bot/discord-wire.ts";
import { policyForMode } from "../../src/bot/manifest.ts";
import { createDiscordPlugin, DISCORD_PLUGIN_API_VERSION, ownsDiscordRef } from "../../src/plugin.ts";
import { FakeDiscord } from "./fake-discord.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
	while (cleanups.length) cleanups.pop()!();
});

function makeTempDb(): { dir: string; dbPath: string } {
	const dir = mkdtempSync(join(tmpdir(), "discord-bot-plugin-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	return { dir, dbPath: join(dir, "bot.db") };
}

describe("Self-Contained Discord Plugin (In-Process Runtime Consumption + Standalone Parity)", () => {
	test("consumes discord.db readonly in-process with searchLane, URL backlinks, MCP parity, and live permission isolation", async () => {
		const { dbPath } = makeTempDb();
		const fake = new FakeDiscord();
		const guildId = "270000000000000001";
		const ownerId = "370000000000000001";
		const guestId = "370000000000000002";
		const pubCh = "470000000000000001";
		const privCh = "470000000000000002";

		fake.addUser({ id: ownerId, username: "owner", global_name: "Owner" });
		fake.addUser({ id: guestId, username: "guest", global_name: "Guest" });
		fake.addGuild({ id: guildId, name: "Plugin Studio", ownerId });
		fake.addRole(guildId, { id: guildId, name: "@everyone", permissions: Perm.VIEW_CHANNEL | Perm.READ_MESSAGE_HISTORY, position: 0 });
		fake.addMember(guildId, ownerId, []);
		fake.addMember(guildId, guestId, []);
		fake.addChannel({ id: pubCh, guild_id: guildId, type: ChannelType.GUILD_TEXT, name: "links" });
		fake.addChannel({
			id: privCh,
			guild_id: guildId,
			type: ChannelType.GUILD_TEXT,
			name: "private",
			permission_overwrites: [{ id: guildId, type: 0, allow: "0", deny: Perm.VIEW_CHANNEL.toString() }],
		});

		const seedStore = new DiscordStore(dbPath);
		const seedControl = new ControlStore(seedStore);
		seedControl.ensureGuildControl({ guildId, policy: { ...policyForMode("personal"), ownerGrant: createManifestOwnerGrant("test_personal") }, name: "Plugin Studio", ownerId });
		seedControl.setConfirmedChannels(guildId, [pubCh, privCh]);
		seedControl.appendWireEvents({ id: "test:plugin", kind: "bot_gateway", mode: "live" }, [
			{ kind: "guild_upsert", id: guildId, name: "Plugin Studio", owner_id: ownerId, observed_at_ms: 1000 },
			buildPermissionEpochEvent({
				guildId,
				observedAtMs: 1000,
				complete: true,
				roles: fake.roles.get(guildId) ?? [],
				members: [
					{ user: { id: ownerId }, roles: [] },
					{ user: { id: guestId }, roles: [] },
				],
				channels: [fake.channels.get(pubCh)!, fake.channels.get(privCh)!],
			}),
			{ kind: "user_upsert", id: ownerId, username: "owner", global_name: "Owner", observed_at_ms: 1000 },
			{ kind: "channel_upsert", id: pubCh, guild_id: guildId, channel_type: ChannelType.GUILD_TEXT, name: "links", observed_at_ms: 1000 },
			{ kind: "channel_upsert", id: privCh, guild_id: guildId, channel_type: ChannelType.GUILD_TEXT, name: "private", observed_at_ms: 1000 },
			{
				kind: "message_upsert",
				id: "570000000000000001",
				channel_id: pubCh,
				guild_id: guildId,
				author_id: ownerId,
				message_type: 0,
				sent_at_ms: 2000,
				content: "great essay https://example.org/essay?utm_source=test on plugins",
				observed_at_ms: 2000,
			},
			{
				kind: "message_upsert",
				id: "570000000000000002",
				channel_id: privCh,
				guild_id: guildId,
				author_id: ownerId,
				message_type: 0,
				sent_at_ms: 3000,
				content: `private reference https://example.org/essay and https://discord.com/channels/${guildId}/${pubCh}/570000000000000001`,
				observed_at_ms: 3000,
			},
			{
				kind: "message_upsert",
				id: "570000000000000003",
				channel_id: pubCh,
				guild_id: guildId,
				author_id: ownerId,
				message_type: 19,
				sent_at_ms: 4000,
				content: `follow-up pointing to https://discord.com/channels/${guildId}/${pubCh}/570000000000000001`,
				reference: { kind: "reply", guild_id: guildId, channel_id: pubCh, message_id: "570000000000000001" },
				observed_at_ms: 4000,
			},
		]);
		seedStore.close();

		const plugin = createDiscordPlugin({
			dbPath,
			botToken: fake.botToken,
			applicationId: fake.applicationId,
			personalGuildIds: [guildId],
			readonly: true,
			fetchImpl: fake.fetchImpl,
		});
		cleanups.push(() => plugin.close());

		expect(plugin.apiVersion).toBe(DISCORD_PLUGIN_API_VERSION);
		expect(plugin.id).toBe("discord");
		expect(ownsDiscordRef("source:discord")).toBe(true);
		expect(ownsDiscordRef(`discord:channel:${pubCh}`)).toBe(true);
		expect(ownsDiscordRef(`https://discord.com/channels/${guildId}/${pubCh}/570000000000000001`)).toBe(true);
		expect(ownsDiscordRef("arena:channel:123")).toBe(false);

		// O(1) revision token + searchLane: owner sees both, guest sees ONLY public channel
		expect(plugin.revision({ userId: ownerId, guildId: null })).toMatch(/^discord:v1:all:\d+:\d+:\d+$/);
		const ownerLane = await plugin.searchLane({ userId: ownerId, guildId: null }, "essay");
		expect(ownerLane.hits.length).toBe(2);
		expect(ownerLane.hits.every((h) => h.score >= 0 && h.score <= 1)).toBe(true);
		expect(ownerLane.truncated).toBe(false);
		expect(ownerLane.partial).toBe(false);
		expect(ownerLane.revision).toBe(plugin.revision({ userId: ownerId, guildId: null }));
		const guestLane = await plugin.searchLane({ userId: guestId, guildId: null }, "essay");
		expect(guestLane.hits.length).toBe(1);
		expect(guestLane.hits[0]!.ref).toBe(`discord:message:${pubCh}:570000000000000001`);

		// Cross-source URL backlinks (canonicalized, tracking params stripped, live permission-gated)
		const ownerBl = await plugin.backlinksForUrl({ userId: ownerId, guildId: null }, "https://example.org/essay");
		expect(ownerBl.length).toBe(2);
		const guestBl = await plugin.backlinksForUrl({ userId: guestId, guildId: null }, "https://example.org/essay");
		expect(guestBl.length).toBe(1);
		expect(guestBl[0]!.ref).toBe(`discord:message:${pubCh}:570000000000000001`);

		// First-class connections graph ("connections are the content") with live permission isolation
		const ownerConns = await plugin.connections({ userId: ownerId, guildId: null }, `discord:message:${pubCh}:570000000000000001`);
		expect(ownerConns.kind).toBe("message");
		if (ownerConns.kind === "message") {
			expect(ownerConns.replies.map((r) => r.ref)).toEqual([`discord:message:${pubCh}:570000000000000003`]);
			expect(ownerConns.cited_by.map((c) => c.ref)).toEqual([
				`discord:message:${pubCh}:570000000000000003`,
				`discord:message:${privCh}:570000000000000002`,
			]);
			expect(ownerConns.url_siblings[0]?.holders.map((h) => h.ref)).toEqual([`discord:message:${privCh}:570000000000000002`]);
		}
		const guestConns = await plugin.connections({ userId: guestId, guildId: null }, `discord:message:${pubCh}:570000000000000001`);
		expect(guestConns.kind).toBe("message");
		if (guestConns.kind === "message") {
			expect(guestConns.replies.map((r) => r.ref)).toEqual([`discord:message:${pubCh}:570000000000000003`]);
			expect(guestConns.cited_by.map((c) => c.ref)).toEqual([`discord:message:${pubCh}:570000000000000003`]);
			expect(guestConns.url_siblings).toEqual([]);
		}

		// Direct in-process MCP call uses exact same PrivacyReader
		const mcpRes = await plugin.callMcpTool({ userId: guestId, guildId: null }, "list", { guild_id: guildId });
		const text = ((mcpRes?.result as { content?: Array<{ text?: string }> })?.content?.[0]?.text) ?? "";
		expect(text).toContain("#links");
		expect(text).not.toContain("#private");
	});

	test("readonly searchLane avoids activeThreads/per-hit REST waterfalls and reuses 5s guild access cache", async () => {
		const { dbPath } = makeTempDb();
		const guildId = "410000000000000001";
		const pubCh = "420000000000000001";
		const ownerId = "430000000000000001";

		const fake = new FakeDiscord();
		fake.addUser({ id: ownerId, username: "owner", global_name: "Owner" });
		fake.addGuild({ id: guildId, name: "Fast Lane Guild", ownerId });
		fake.addRole(guildId, { id: guildId, name: "@everyone", permissions: Perm.VIEW_CHANNEL | Perm.READ_MESSAGE_HISTORY, position: 0 });
		fake.addMember(guildId, ownerId, []);
		fake.addChannel({ id: pubCh, guild_id: guildId, type: ChannelType.GUILD_TEXT, name: "notes" });

		const seedStore = new DiscordStore(dbPath);
		const seedControl = new ControlStore(seedStore);
		seedControl.ensureGuildControl({ guildId, policy: { ...policyForMode("personal"), ownerGrant: createManifestOwnerGrant("test_fastlane") }, name: "Fast Lane Guild", ownerId });
		seedControl.setConfirmedChannels(guildId, [pubCh]);
		seedControl.appendWireEvents({ id: "test:fastlane", kind: "bot_gateway", mode: "live" }, [
			{ kind: "guild_upsert", id: guildId, name: "Fast Lane Guild", owner_id: ownerId, observed_at_ms: 1000 },
			buildPermissionEpochEvent({
				guildId,
				observedAtMs: 1000,
				complete: true,
				roles: [{ id: guildId, name: "@everyone", permissions: (Perm.VIEW_CHANNEL | Perm.READ_MESSAGE_HISTORY).toString(), position: 0 }],
				members: [{ user: { id: ownerId }, roles: [] }],
				channels: [{ id: pubCh, guild_id: guildId, type: ChannelType.GUILD_TEXT, name: "notes", permission_overwrites: [] }],
			}),
			{ kind: "channel_upsert", id: pubCh, guild_id: guildId, channel_type: ChannelType.GUILD_TEXT, name: "notes", observed_at_ms: 1000 },
			{ kind: "user_upsert", id: ownerId, username: "owner", global_name: "Owner", bot: false, observed_at_ms: 1000 },
			{
				kind: "message_upsert",
				channel_id: pubCh,
				id: "580000000000000001",
				guild_id: guildId,
				author_id: ownerId,
				message_type: 0,
				sent_at_ms: 2000,
				content: "Testing fastlane token with <#420000000000000001> reference",
				observed_at_ms: 2000,
			},
		]);
		seedStore.close();

		const calls: string[] = [];
		const baseFetch = fake.fetchImpl;
		const countingFetch = (async (input: string | URL | Request, init?: RequestInit) => {
			calls.push(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
			return baseFetch(input, init);
		}) as typeof fetch;

		const plugin = createDiscordPlugin({
			dbPath,
			botToken: fake.botToken,
			applicationId: fake.applicationId,
			personalGuildIds: [guildId],
			readonly: true,
			fetchImpl: countingFetch,
		});
		cleanups.push(() => plugin.close());

		const first = await plugin.searchLane({ userId: ownerId, guildId: null }, "fastlane", { limit: 10 });
		expect(first.hits.length).toBe(1);
		expect(calls.some((u) => u.includes("/threads/active"))).toBe(false);
		expect(calls.length).toBe(4);

		// Second and concurrent calls within the 5s TTL reuse cached live guild access with 0 extra REST calls
		calls.length = 0;
		const [second, third] = await Promise.all([
			plugin.searchLane({ userId: ownerId, guildId: null }, "fastlane", { limit: 10 }),
			plugin.searchLane({ userId: ownerId, guildId: null }, "token", { limit: 10 }),
		]);
		expect(second.hits.length).toBe(1);
		expect(third.hits.length).toBe(1);
		expect(calls.length).toBe(0);
	});
});
