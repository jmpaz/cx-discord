import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Perm } from "../../src/permissions.ts";
import { ChannelType, makeSnowflake } from "../../src/snowflake.ts";
import { DiscordStore } from "../../src/store.ts";
import { createHttpHandler } from "../../src/api/server.ts";
import { BotConsentController } from "../../src/bot/consent.ts";
import { ControlStore } from "../../src/bot/control-store.ts";
import { buildProvenance } from "../../src/bot/digest.ts";
import { DiscordRestClient } from "../../src/bot/discord-rest.ts";
import { parseManifestToml, renderManifestToml } from "../../src/bot/manifest.ts";
import { FakeDiscord } from "./fake-discord.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
	while (cleanups.length) cleanups.pop()!();
});

function makeTempDb(): { dir: string; dbPath: string } {
	const dir = mkdtempSync(join(tmpdir(), "discord-bot-search-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	return { dir, dbPath: join(dir, "bot.db") };
}

describe("Discord-Parity Search — Operators, Filter-Only Queries, BM25 Relevance, Cross-Server & Zero-Leak Isolation", () => {
	test("supports from:, in:, mentions:, has:*, pinned:, before:/after:/during:, exact phrases, -exclude, OR, prefix*, sort modes, offset pagination, and cross-server search without leaking hidden channels", async () => {
		const { dbPath } = makeTempDb();
		const fake = new FakeDiscord();
		const pubHex = await fake.initKeys();
		const g1 = "280000000000000001";
		const g2 = "280000000000000002";
		const aliceId = "380000000000000001";
		const bobId = "380000000000000002";
		const chGen = "480000000000000001";
		const chDesign = "480000000000000002";
		const chSecret = "480000000000000003";
		const chG2 = "480000000000000004";

		fake.addUser({ id: aliceId, username: "alice", global_name: "Alice" });
		fake.addUser({ id: bobId, username: "bob", global_name: "Bob" });
		fake.addGuild({ id: g1, name: "Studio", ownerId: aliceId });
		fake.addGuild({ id: g2, name: "Notes", ownerId: aliceId });
		fake.addRole(g1, { id: g1, name: "@everyone", permissions: Perm.VIEW_CHANNEL | Perm.READ_MESSAGE_HISTORY, position: 0 });
		fake.addRole(g2, { id: g2, name: "@everyone", permissions: Perm.VIEW_CHANNEL | Perm.READ_MESSAGE_HISTORY, position: 0 });
		fake.addMember(g1, aliceId, []);
		fake.addMember(g1, bobId, []);
		fake.addMember(g2, aliceId, []);
		fake.addMember(g2, bobId, []);
		fake.addChannel({ id: chGen, guild_id: g1, type: ChannelType.GUILD_TEXT, name: "general" });
		fake.addChannel({ id: chDesign, guild_id: g1, type: ChannelType.GUILD_TEXT, name: "design" });
		fake.addChannel({
			id: chSecret,
			guild_id: g1,
			type: ChannelType.GUILD_TEXT,
			name: "secret-lab",
			permission_overwrites: [{ id: g1, type: 0, allow: "0", deny: Perm.VIEW_CHANNEL.toString() }],
		});
		fake.addChannel({ id: chG2, guild_id: g2, type: ChannelType.GUILD_TEXT, name: "inbox" });

		const manifest = parseManifestToml(
			renderManifestToml({
				applicationId: fake.applicationId,
				storagePath: dbPath,
				publicUrl: "https://bot.example.test",
				guilds: [
					{ id: g1, name: "Studio", policy: "personal" },
					{ id: g2, name: "Notes", policy: "personal" },
				],
			}),
			{ env: { DISCORD_BOT_TOKEN: fake.botToken, DISCORD_PUBLIC_KEY: pubHex } },
		);

		const core = new DiscordStore(dbPath);
		cleanups.push(() => core.close());
		const control = new ControlStore(core);
		const rest = new DiscordRestClient({ apiBase: "https://discord.com/api/v10", botToken: fake.botToken, applicationId: fake.applicationId, fetchImpl: fake.fetchImpl });
		const prov = buildProvenance(process.cwd());
		const consent = new BotConsentController(manifest, control, rest, prov);
		const handler = createHttpHandler({ manifest, control, rest, consent, provenance: prov });

		control.ensureGuildControl({ guildId: g1, policy: manifest.guilds[0]!.policy, name: "Studio", ownerId: aliceId });
		control.ensureGuildControl({ guildId: g2, policy: manifest.guilds[1]!.policy, name: "Notes", ownerId: aliceId });
		control.setConfirmedChannels(g1, [chGen, chDesign, chSecret]);
		control.setConfirmedChannels(g2, [chG2]);

		const day1 = Date.UTC(2026, 11, 20, 12, 0, 0);
		const day2 = Date.UTC(2026, 11, 25, 15, 0, 0);
		const day3 = Date.UTC(2026, 11, 27, 18, 0, 0);

		const m1 = makeSnowflake(day1, 1).toString();
		const m2 = makeSnowflake(day2, 1).toString();
		const m3 = makeSnowflake(day2, 2).toString();
		const m4 = makeSnowflake(day3, 1).toString();
		const m5 = makeSnowflake(day3, 2).toString();
		const mSecret = makeSnowflake(day3, 3).toString();
		const mG2 = makeSnowflake(day3, 4).toString();

		control.appendWireEvents({ id: "test:search", kind: "bot_gateway", mode: "live" }, [
			{ kind: "user_upsert", id: aliceId, username: "alice", global_name: "Alice", observed_at_ms: day1 },
			{ kind: "user_upsert", id: bobId, username: "bob", global_name: "Bob", observed_at_ms: day1 },
			{ kind: "channel_upsert", id: chGen, guild_id: g1, channel_type: ChannelType.GUILD_TEXT, name: "general", observed_at_ms: day1 },
			{ kind: "channel_upsert", id: chDesign, guild_id: g1, channel_type: ChannelType.GUILD_TEXT, name: "design", observed_at_ms: day1 },
			{ kind: "channel_upsert", id: chSecret, guild_id: g1, channel_type: ChannelType.GUILD_TEXT, name: "secret-lab", observed_at_ms: day1 },
			{ kind: "channel_upsert", id: chG2, guild_id: g2, channel_type: ChannelType.GUILD_TEXT, name: "inbox", observed_at_ms: day1 },
			{
				kind: "message_upsert",
				id: m1,
				channel_id: chGen,
				guild_id: g1,
				author_id: aliceId,
				message_type: 0,
				sent_at_ms: day1,
				pinned: true,
				content: "pixel shader pipeline notes with shader architecture",
				observed_at_ms: day1,
			},
			{
				kind: "message_upsert",
				id: m2,
				channel_id: chDesign,
				guild_id: g1,
				author_id: bobId,
				message_type: 0,
				sent_at_ms: day2,
				content: "hey <@" + aliceId + "> check this screenshot https://example.test/demo",
				attachments: [{ id: "680000000000000001", filename: "mockup.png", content_type: "image/png", size: 1200 }],
				observed_at_ms: day2,
			},
			{
				kind: "message_upsert",
				id: m3,
				channel_id: chDesign,
				guild_id: g1,
				author_id: aliceId,
				message_type: 0,
				sent_at_ms: day2 + 1000,
				content: "quick poll for layout",
				poll: { question: "Grid or list?", options: [{ id: 1, text: "Grid" }, { id: 2, text: "List" }], multiple: false, finalized: false },
				observed_at_ms: day2 + 1000,
			},
			{
				kind: "message_upsert",
				id: m4,
				channel_id: chGen,
				guild_id: g1,
				author_id: bobId,
				message_type: 0,
				sent_at_ms: day3,
				content: "shader mention once on Dec 27",
				observed_at_ms: day3,
			},
			{
				kind: "message_upsert",
				id: m5,
				channel_id: chGen,
				guild_id: g1,
				author_id: aliceId,
				message_type: 0,
				sent_at_ms: day3 + 1000,
				content: "audio clip recorded",
				attachments: [{ id: "680000000000000002", filename: "memo.ogg", content_type: "audio/ogg", size: 500, voice: true }],
				observed_at_ms: day3 + 1000,
			},
			{
				kind: "message_upsert",
				id: mSecret,
				channel_id: chSecret,
				guild_id: g1,
				author_id: aliceId,
				message_type: 0,
				sent_at_ms: day3 + 2000,
				content: "top secret shader blueprint",
				observed_at_ms: day3 + 2000,
			},
			{
				kind: "message_upsert",
				id: mG2,
				channel_id: chG2,
				guild_id: g2,
				author_id: aliceId,
				message_type: 0,
				sent_at_ms: day3 + 3000,
				content: "cross-server shader note in Notes",
				observed_at_ms: day3 + 3000,
			},
		]);

		const aliceKey = control.issueKey(aliceId, null, "alice-all");
		const bobKey = control.issueKey(bobId, null, "bob-all");

		const mcpSearch = async (key: string, args: Record<string, unknown>) => {
			const res = await handler(new Request("https://bot.example.test/mcp", {
				method: "POST",
				headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "search", arguments: { ...args, format: "json" } } }),
			}));
			expect(res.status).toBe(200);
			const body = (await res.json()) as { result: { isError?: boolean; content: Array<{ text: string }>; structuredContent?: { hits: Array<{ guild_id: string; message: { id: string; content: string } }>; total_hits?: number; hasMore?: boolean } } };
			expect(body.result.isError).toBeUndefined();
			return body.result;
		};

		// 1. Pure filter searches (no text terms!): has:image, has:poll, has:audio, has:link, pinned:true
		const imgs = await mcpSearch(aliceKey, { guild_id: g1, query: "has:image in:design" });
		expect(imgs.structuredContent!.hits.map((h) => h.message.id)).toEqual([m2]);

		const polls = await mcpSearch(aliceKey, { guild_id: g1, query: "has:poll" });
		expect(polls.structuredContent!.hits.map((h) => h.message.id)).toEqual([m3]);

		const audio = await mcpSearch(aliceKey, { guild_id: g1, query: "has:sound" });
		expect(audio.structuredContent!.hits.map((h) => h.message.id)).toEqual([m5]);

		const pinned = await mcpSearch(aliceKey, { guild_id: g1, query: "pinned:true" });
		expect(pinned.structuredContent!.hits.map((h) => h.message.id)).toEqual([m1]);

		// 2. from: + mentions: + during:
		const mentioned = await mcpSearch(aliceKey, { guild_id: g1, query: "from:bob mentions:alice during:2026-12-25" });
		expect(mentioned.structuredContent!.hits.map((h) => h.message.id)).toEqual([m2]);

		// 3. Exact phrase + negation (-exclude) + prefix*
		const neg = await mcpSearch(aliceKey, { guild_id: g1, query: "shader -blueprint -architecture" });
		expect(neg.structuredContent!.hits.map((h) => h.message.id)).toEqual([m4]);

		const exact = await mcpSearch(aliceKey, { guild_id: g1, query: '"pixel shader"' });
		expect(exact.structuredContent!.hits.map((h) => h.message.id)).toEqual([m1]);

		const prefix = await mcpSearch(aliceKey, { guild_id: g1, query: "arch*" });
		expect(prefix.structuredContent!.hits.map((h) => h.message.id)).toEqual([m1]);

		// 4. Sort modes: relevance (m1 has "shader" twice -> beats m4!) vs newest (m4 beats m1) vs oldest (m1 first)
		const byRel = await mcpSearch(bobKey, { guild_id: g1, query: "shader", sort: "relevance" });
		expect(byRel.structuredContent!.hits.map((h) => h.message.id)).toEqual([m1, m4]);

		const byNew = await mcpSearch(bobKey, { guild_id: g1, query: "shader", sort: "newest" });
		expect(byNew.structuredContent!.hits.map((h) => h.message.id)).toEqual([m4, m1]);

		const byOld = await mcpSearch(bobKey, { guild_id: g1, query: "shader", sort: "oldest" });
		expect(byOld.structuredContent!.hits.map((h) => h.message.id)).toEqual([m1, m4]);

		// 5. Offset pagination
		const page2 = await mcpSearch(bobKey, { guild_id: g1, query: "shader", sort: "newest", limit: 1, offset: 1 });
		expect(page2.structuredContent!.hits.map((h) => h.message.id)).toEqual([m1]);

		// 6. Zero-leak isolation: bob searching in:secret-lab gets 0 hits (never leaks hidden channel)
		const bobSecret = await mcpSearch(bobKey, { guild_id: g1, query: "in:secret-lab shader" });
		expect(bobSecret.structuredContent!.hits).toEqual([]);

		// 7. Cross-server search when guild_id is omitted (MCP + GET /v1/search)
		const crossMcp = await mcpSearch(aliceKey, { query: "shader" });
		const crossIds = new Set(crossMcp.structuredContent!.hits.map((h) => h.message.id));
		expect(crossIds.has(m1)).toBe(true);
		expect(crossIds.has(m4)).toBe(true);
		expect(crossIds.has(mSecret)).toBe(true);
		expect(crossIds.has(mG2)).toBe(true);

		const crossHttp = await handler(new Request("https://bot.example.test/v1/search?q=has:image", {
			headers: { authorization: `Bearer ${aliceKey}` },
		}));
		expect(crossHttp.status).toBe(200);
		const crossHttpBody = (await crossHttp.json()) as { hits: Array<{ message: { id: string } }> };
		expect(crossHttpBody.hits.map((h) => h.message.id)).toEqual([m2]);
	});
});
