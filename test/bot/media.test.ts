import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Perm } from "../../src/permissions.ts";
import { createManifestOwnerGrant } from "../../src/query.ts";
import { ChannelType } from "../../src/snowflake.ts";
import { DiscordStore } from "../../src/store.ts";
import { AttachmentMediaStore } from "../../src/later/enrichment.ts";
import { CxImageCliDescriber, type ImageDescriberProfile } from "../../src/api/media.ts";
import { createHttpHandler } from "../../src/api/server.ts";
import { createDiscordPlugin } from "../../src/plugin.ts";
import { BotConsentController } from "../../src/bot/consent.ts";
import { ControlStore } from "../../src/bot/control-store.ts";
import { buildProvenance } from "../../src/bot/digest.ts";
import { DiscordRestClient } from "../../src/bot/discord-rest.ts";
import { parseManifestToml, policyForMode, renderManifestToml } from "../../src/bot/manifest.ts";
import { ObservationPusher } from "../../src/bot/observation-push.ts";
import { FakeDiscord } from "./fake-discord.ts";

// Valid 1x1 red PNG (67 bytes)
const TINY_PNG = new Uint8Array([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
	0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
	0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
	0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
	0xde, 0x00, 0x00, 0x00, 0x0c, 0x49, 0x44, 0x41,
	0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00,
	0x00, 0x03, 0x01, 0x01, 0x00, 0x18, 0xdd, 0x8d,
	0xb0, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e,
	0x44, 0xae, 0x42, 0x60, 0x82,
]);

const TINY_MP4 = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);

const cleanups: Array<() => void> = [];
afterEach(() => {
	while (cleanups.length) cleanups.pop()!();
});

function makeTempDb(): { dir: string; dbPath: string } {
	const dir = mkdtempSync(join(tmpdir(), "discord-bot-media-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	return { dir, dbPath: join(dir, "bot.db") };
}

describe("Discord Media Retrieval — Signed CDN Refresh, MCP Image Delivery, Videos, Linked Images & Alt-Text Search", () => {
	test("refreshes stripped Discord CDN URLs (eliminating 404s), delivers real PNG bytes over MCP and HTTP, streams video ranges, extracts linked og:image, indexes alt text, and enforces live permissions", async () => {
		const { dbPath } = makeTempDb();
		const fake = new FakeDiscord();
		const pubHex = await fake.initKeys();
		const guildId = "290000000000000001";
		const ownerId = "390000000000000001";
		const guestId = "390000000000000002";
		const pubChId = "490000000000000001";
		const privChId = "490000000000000002";
		const imgMsgId = "590000000000000001";
		const vidMsgId = "590000000000000002";
		const linkMsgId = "590000000000000003";
		const privMsgId = "590000000000000004";
		const ssrfMsgId = "590000000000000005";
		const imgAttId = "690000000000000001";
		const vidAttId = "690000000000000002";
		const privAttId = "690000000000000003";

		fake.addUser({ id: ownerId, username: "owner", global_name: "Owner" });
		fake.addUser({ id: guestId, username: "guest", global_name: "Guest" });
		fake.addGuild({ id: guildId, name: "Media Lab", ownerId });
		fake.addRole(guildId, { id: guildId, name: "@everyone", permissions: Perm.VIEW_CHANNEL | Perm.READ_MESSAGE_HISTORY, position: 0 });
		fake.addMember(guildId, ownerId, []);
		fake.addMember(guildId, guestId, []);
		fake.addChannel({ id: pubChId, guild_id: guildId, type: ChannelType.GUILD_TEXT, name: "screenshots" });
		fake.addChannel({
			id: privChId,
			guild_id: guildId,
			type: ChannelType.GUILD_TEXT,
			name: "private-shots",
			permission_overwrites: [{ id: guildId, type: 0, allow: "0", deny: Perm.VIEW_CHANNEL.toString() }],
		});

		const futureEx = Math.floor(Date.now() / 1000 + 86400).toString(16);
		let refreshCalls = 0;

		const customFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			const u = new URL(urlStr);

			// Discord official signed-URL refresh endpoint
			if (u.hostname === "discord.com" && u.pathname.endsWith("/attachments/refresh-urls")) {
				refreshCalls++;
				const body = JSON.parse(String(init?.body ?? "{}")) as { attachment_urls?: string[] };
				const refreshed_urls = (body.attachment_urls ?? []).map((orig) => {
					const clean = orig.split("?")[0]!;
					return { original: orig, refreshed: `${clean}?ex=${futureEx}&is=67000000&hm=validsig123` };
				});
				return Response.json({ refreshed_urls });
			}

			// Realistic Discord CDN: ALWAYS returns 404 when unsigned (missing ex/hm) — matching real IMG_5865.png failure!
			if (u.hostname === "cdn.discordapp.com") {
				if (!u.searchParams.get("ex") || u.searchParams.get("hm") !== "validsig123") {
					return new Response("This content is no longer available.", { status: 404 });
				}
				if (u.pathname.endsWith("/IMG_5865.png") || u.pathname.endsWith("/secret.png")) {
					return new Response(TINY_PNG, { status: 200, headers: { "content-type": "image/png" } });
				}
				if (u.pathname.endsWith("/clip.mp4")) {
					const range = new Headers(init?.headers).get("range");
					if (range === "bytes=0-3") {
						return new Response(TINY_MP4.slice(0, 4), {
							status: 206,
							headers: { "content-type": "video/mp4", "content-range": `bytes 0-3/${TINY_MP4.byteLength}` },
						});
					}
					return new Response(TINY_MP4, { status: 200, headers: { "content-type": "video/mp4" } });
				}
				return new Response("Not Found", { status: 404 });
			}

			// External HTML page with og:image + direct preview image
			if (u.hostname === "example.test" && u.pathname === "/article") {
				return new Response(
					`<html><head><meta property="og:image" content="https://cdn.example.test/hero.png"></head><body>hello</body></html>`,
					{ status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
				);
			}
			if (u.hostname === "cdn.example.test" && u.pathname === "/hero.png") {
				return new Response(TINY_PNG, { status: 200, headers: { "content-type": "image/png" } });
			}
			if (u.hostname === "cdn.example.test" && u.pathname === "/embed.png") {
				return new Response(TINY_PNG, { status: 200, headers: { "content-type": "image/png" } });
			}

			return fake.fetchImpl(input, init);
		}) as typeof fetch;

		const manifest = parseManifestToml(
			renderManifestToml({
				applicationId: fake.applicationId,
				storagePath: dbPath,
				publicUrl: "https://bot.example.test",
				guilds: [{ id: guildId, name: "Media Lab", policy: "personal" }],
			}),
			{ env: { DISCORD_BOT_TOKEN: fake.botToken, DISCORD_PUBLIC_KEY: pubHex } },
		);

		const core = new DiscordStore(dbPath);
		cleanups.push(() => core.close());
		const control = new ControlStore(core);
		const mediaStore = new AttachmentMediaStore(core);
		const rest = new DiscordRestClient({ apiBase: "https://discord.com/api/v10", botToken: fake.botToken, applicationId: fake.applicationId, fetchImpl: customFetch });
		const prov = buildProvenance(process.cwd());
		const consent = new BotConsentController(manifest, control, rest, prov);
		const handler = createHttpHandler({ manifest, control, rest, consent, provenance: prov });

		control.ensureGuildControl({ guildId, policy: manifest.guilds[0]!.policy, name: "Media Lab", ownerId });
		control.setConfirmedChannels(guildId, [pubChId, privChId]);

		const imgCdnClean = `https://cdn.discordapp.com/attachments/${pubChId}/${imgAttId}/IMG_5865.png`;
		const vidCdnClean = `https://cdn.discordapp.com/attachments/${pubChId}/${vidAttId}/clip.mp4`;
		const privCdnClean = `https://cdn.discordapp.com/attachments/${privChId}/${privAttId}/secret.png`;

		control.appendWireEvents({ id: "test:media", kind: "bot_gateway", mode: "live" }, [
			{ kind: "channel_upsert", id: pubChId, guild_id: guildId, channel_type: ChannelType.GUILD_TEXT, name: "screenshots", observed_at_ms: 1000 },
			{ kind: "channel_upsert", id: privChId, guild_id: guildId, channel_type: ChannelType.GUILD_TEXT, name: "private-shots", observed_at_ms: 1000 },
			{
				kind: "message_upsert",
				id: imgMsgId,
				channel_id: pubChId,
				guild_id: guildId,
				author_id: ownerId,
				message_type: 0,
				sent_at_ms: 2000,
				content: "fresh screenshot",
				attachments: [{
					id: imgAttId,
					filename: "IMG_5865.png",
					content_type: "image/png",
					size: TINY_PNG.byteLength,
					width: 1170,
					height: 2532,
					url: `${imgCdnClean}?ex=expired&is=0&hm=old`,
				}],
				observed_at_ms: 2000,
			},
			{
				kind: "message_upsert",
				id: vidMsgId,
				channel_id: pubChId,
				guild_id: guildId,
				author_id: ownerId,
				message_type: 0,
				sent_at_ms: 3000,
				content: "screen recording",
				attachments: [{
					id: vidAttId,
					filename: "clip.mp4",
					content_type: "video/mp4",
					size: TINY_MP4.byteLength,
					url: `${vidCdnClean}?ex=expired&is=0&hm=old`,
				}],
				observed_at_ms: 3000,
			},
			{
				kind: "message_upsert",
				id: linkMsgId,
				channel_id: pubChId,
				guild_id: guildId,
				author_id: ownerId,
				message_type: 0,
				sent_at_ms: 4000,
				content: "check https://example.test/article",
				embeds: [{ title: "Article", url: "https://example.test/article", image_url: "https://cdn.example.test/embed.png" }],
				observed_at_ms: 4000,
			},
			{
				kind: "message_upsert",
				id: privMsgId,
				channel_id: privChId,
				guild_id: guildId,
				author_id: ownerId,
				message_type: 0,
				sent_at_ms: 5000,
				content: "private shot",
				attachments: [{
					id: privAttId,
					filename: "secret.png",
					content_type: "image/png",
					size: TINY_PNG.byteLength,
					url: `${privCdnClean}?ex=expired&is=0&hm=old`,
				}],
				observed_at_ms: 5000,
			},
			{
				kind: "message_upsert",
				id: ssrfMsgId,
				channel_id: pubChId,
				guild_id: guildId,
				author_id: ownerId,
				message_type: 0,
				sent_at_ms: 6000,
				content: "blocked link http://127.0.0.1:9999/secret.png",
				observed_at_ms: 6000,
			},
		]);

		// Record rich alt text in AttachmentMediaStore -> must appear in hydration AND immediately be searchable!
		const enriched = mediaStore.upsert({
			kind: "attachment_media",
			observed_at_ms: 2500,
			channel_id: pubChId,
			message_id: imgMsgId,
			attachment_id: imgAttId,
			state: "retained",
			content_type: "image/png",
			byte_size: TINY_PNG.byteLength,
			description: "Dark-mode Discord chat screenshot showing 404 attachment error for IMG_5865.png with turquoise badge",
			model: "test-vision-v1",
			prompt_version: "v1",
		});
		expect(enriched).toBe(true);

		const ownerKey = control.issueKey(ownerId, guildId, "owner-test");
		const guestKey = control.issueKey(guestId, guildId, "guest-test");

		const callMcp = async (key: string, name: string, args: Record<string, unknown>) => {
			const res = await handler(new Request("https://bot.example.test/mcp", {
				method: "POST",
				headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
			}));
			expect(res.status).toBe(200);
			return (await res.json()) as { result: { isError?: boolean; content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>; structuredContent?: Record<string, unknown> } };
		};

		// 1. Opening the channel in document mode delivers BOTH the transcript AND real inline PNG bytes automatically!
		const chOpen = await callMcp(ownerKey, "open", { ref: `discord:channel:${pubChId}` });
		expect(chOpen.result.isError).toBeUndefined();
		const chText = chOpen.result.content[0]!.text!;
		expect(chText).toContain("IMG_5865.png");
		expect(chText).toContain("hm=validsig123"); // Fresh signed URL, NOT stripped 404!
		expect(chText).toContain("turquoise badge"); // Visual description surfaced!
		const chImages = chOpen.result.content.filter((c) => c.type === "image");
		expect(chImages.length).toBeGreaterThanOrEqual(2); // IMG_5865.png + embed.png
		expect(Buffer.from(chImages[0]!.data!, "base64")).toEqual(Buffer.from(TINY_PNG));
		expect(refreshCalls).toBe(1); // Batched into a SINGLE refresh-urls call!

		// 2. Direct attachment open by discord:attachment:... ref returns exact PNG bytes + metadata
		const attRef = `discord:attachment:${pubChId}:${imgMsgId}:${imgAttId}`;
		const attOpen = await callMcp(ownerKey, "open", { ref: attRef });
		expect(attOpen.result.isError).toBeUndefined();
		expect(attOpen.result.content[0]!.text).toContain("IMG_5865.png");
		expect(attOpen.result.content[0]!.text).toContain("https://bot.example.test/v1/attachments/");
		expect(attOpen.result.content[1]?.type).toBe("image");
		expect(attOpen.result.content[1]?.mimeType).toBe("image/png");
		expect(Buffer.from(attOpen.result.content[1]!.data!, "base64")).toEqual(Buffer.from(TINY_PNG));
		// Cache hit -> no second refresh-urls call needed!
		expect(refreshCalls).toBe(1);

		// 3. Linked HTML page -> og:image resolution via discord:link-media:... ref!
		const linkOpen = await callMcp(ownerKey, "open", { ref: `discord:link-media:${pubChId}:${linkMsgId}:0` });
		expect(linkOpen.result.isError).toBeUndefined();
		expect(linkOpen.result.content[0]!.text).toContain("https://cdn.example.test/hero.png");
		expect(linkOpen.result.content[1]?.type).toBe("image");
		expect(Buffer.from(linkOpen.result.content[1]!.data!, "base64")).toEqual(Buffer.from(TINY_PNG));

		// 4. Embed image via discord:embed-media:... ref!
		const embOpen = await callMcp(ownerKey, "open", { ref: `discord:embed-media:${pubChId}:${linkMsgId}:0:image` });
		expect(embOpen.result.isError).toBeUndefined();
		expect(embOpen.result.content[1]?.type).toBe("image");
		expect(Buffer.from(embOpen.result.content[1]!.data!, "base64")).toEqual(Buffer.from(TINY_PNG));

		// 5. SSRF guard blocks private loopback links!
		const ssrfOpen = await callMcp(ownerKey, "open", { ref: `discord:link-media:${pubChId}:${ssrfMsgId}:0` });
		expect(ssrfOpen.result.isError).toBe(true);
		expect(ssrfOpen.result.content[0]!.text).toMatch(/Private IP|blocked/i);

		// 6. Authenticated HTTP video streaming (full 200 + 206 Range request)
		const vidRes = await handler(new Request(`https://bot.example.test/v1/attachments/${pubChId}/${vidMsgId}/${vidAttId}`, {
			headers: { authorization: `Bearer ${ownerKey}` },
		}));
		expect(vidRes.status).toBe(200);
		expect(vidRes.headers.get("content-type")).toBe("video/mp4");
		expect(new Uint8Array(await vidRes.arrayBuffer())).toEqual(TINY_MP4);

		const rangeRes = await handler(new Request(`https://bot.example.test/v1/attachments/${pubChId}/${vidMsgId}/${vidAttId}`, {
			headers: { authorization: `Bearer ${ownerKey}`, range: "bytes=0-3" },
		}));
		expect(rangeRes.status).toBe(206);
		expect(rangeRes.headers.get("content-range")).toBe(`bytes 0-3/${TINY_MP4.byteLength}`);
		expect(new Uint8Array(await rangeRes.arrayBuffer())).toEqual(TINY_MP4.slice(0, 4));

		// 7. Live permission isolation: guest CANNOT download private channel attachment via HTTP OR MCP!
		const privHttp = await handler(new Request(`https://bot.example.test/v1/attachments/${privChId}/${privMsgId}/${privAttId}`, {
			headers: { authorization: `Bearer ${guestKey}` },
		}));
		expect(privHttp.status).toBe(403);
		const privMcp = await callMcp(guestKey, "open", { ref: `discord:attachment:${privChId}:${privMsgId}:${privAttId}` });
		expect(privMcp.result.isError).toBe(true);

		// 8. Alt text recorded in attachment_media is immediately searchable via FTS!
		const searchHit = await callMcp(ownerKey, "search", { guild_id: guildId, query: "turquoise" });
		expect(searchHit.result.isError).toBeUndefined();
		expect(searchHit.result.content[0]!.text).toContain("fresh screenshot");

		// 9. ObservationPusher refreshes Discord CDN URLs before pushing to runtime!
		const pushedBatches: Array<{ observations: Array<{ nativeKind: string; payload: Record<string, unknown> }> }> = [];
		const pusher = new ObservationPusher(
			control,
			{ enabled: true, endpoint: "http://127.0.0.1:9999/ingest", token: "tok", pollIntervalMs: 60_000, batchSize: 100 },
			{
				rest,
				fetchImpl: (async (_u, init) => {
					pushedBatches.push(JSON.parse(String(init?.body ?? "{}")));
					return Response.json({ accepted: 10 });
				}) as typeof fetch,
			},
		);
		const pushRes = await pusher.flushOnce();
		expect(pushRes.pushed).toBeGreaterThan(0);
		const imgObs = pushedBatches.flatMap((b) => b.observations).find(
			(o) => o.nativeKind === "message" && o.payload.id === imgMsgId,
		);
		expect(imgObs).toBeDefined();
		const pushedAtts = imgObs!.payload.attachments as Array<{ url?: string }>;
		expect(pushedAtts[0]?.url).toContain("hm=validsig123");

		// 10. representation: "text" omits inline images and answers with the transcript; JSON only on request; image_cursor paginates cleanly
		const textOnly = await callMcp(ownerKey, "open", { ref: `discord:channel:${pubChId}`, representation: "text" });
		expect(textOnly.result.content.filter((c) => c.type === "image").length).toBe(0);
		expect(textOnly.result.structuredContent).toBeUndefined();
		expect(textOnly.result.content[0]!.text!.startsWith("# ")).toBe(true);
		const asJson = await callMcp(ownerKey, "open", { ref: `discord:channel:${pubChId}`, representation: "text", format: "json" });
		expect(asJson.result.structuredContent).toBeDefined();
		for (const [name, args] of [["list", {}], ["search", { query: "a" }], ["changes", {}]] as const) {
			expect((await callMcp(ownerKey, name, args)).result.structuredContent, name).toBeUndefined();
			const data = await callMcp(ownerKey, name, { ...args, format: "json" });
			expect(JSON.parse(data.result.content[0]!.text!), name).toEqual(data.result.structuredContent!);
		}

		const page1 = await callMcp(ownerKey, "open", { ref: `discord:channel:${pubChId}`, images: 1 });
		expect(page1.result.content.filter((c) => c.type === "image").length).toBe(1);
		const cursorMatch = /image_cursor:\s*"([0-9]+)"/.exec(page1.result.content[0]!.text!);
		expect(cursorMatch).not.toBeNull();
		const page2 = await callMcp(ownerKey, "open", { ref: `discord:channel:${pubChId}`, images: 1, image_cursor: cursorMatch![1]! });
		expect(page2.result.content.filter((c) => c.type === "image").length).toBe(1);
	});

	test("falls back to GET /channels/:ch/messages/:msg when POST /attachments/refresh-urls rejects unsigned URLs", async () => {
		const { dbPath } = makeTempDb();
		const fake = new FakeDiscord();
		const pubHex = await fake.initKeys();
		const guildId = "290000000000000010";
		const ownerId = "390000000000000010";
		const chId = "490000000000000010";
		const msgId = "590000000000000010";
		const attId = "690000000000000010";

		fake.addUser({ id: ownerId, username: "owner", global_name: "Owner" });
		fake.addGuild({ id: guildId, name: "Fallback Lab", ownerId });
		fake.addRole(guildId, { id: guildId, name: "@everyone", permissions: Perm.VIEW_CHANNEL | Perm.READ_MESSAGE_HISTORY, position: 0 });
		fake.addMember(guildId, ownerId, []);
		fake.addChannel({ id: chId, guild_id: guildId, type: ChannelType.GUILD_TEXT, name: "shots" });

		const futureEx = Math.floor(Date.now() / 1000 + 86400).toString(16);
		const cleanUrl = `https://cdn.discordapp.com/attachments/${chId}/${attId}/IMG_5865.png`;
		const freshSigned = `${cleanUrl}?ex=${futureEx}&is=67000000&hm=frommsgfallback`;
		let msgFallbackHits = 0;

		const customFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			const u = new URL(urlStr);
			if (u.hostname === "discord.com" && u.pathname.endsWith("/attachments/refresh-urls")) {
				return new Response(JSON.stringify({ message: "Invalid Form Body" }), { status: 400 });
			}
			if (u.hostname === "discord.com" && u.pathname === `/api/v10/channels/${chId}/messages/${msgId}`) {
				msgFallbackHits++;
				return Response.json({
					id: msgId,
					channel_id: chId,
					author: { id: ownerId, username: "owner", global_name: "Owner" },
					content: "fallback test",
					timestamp: new Date(2000).toISOString(),
					attachments: [{ id: attId, filename: "IMG_5865.png", content_type: "image/png", size: TINY_PNG.byteLength, url: freshSigned }],
				});
			}
			if (u.hostname === "cdn.discordapp.com") {
				if (u.searchParams.get("hm") !== "frommsgfallback") return new Response("404", { status: 404 });
				return new Response(TINY_PNG, { status: 200, headers: { "content-type": "image/png" } });
			}
			return fake.fetchImpl(input, init);
		}) as typeof fetch;

		const manifest = parseManifestToml(
			renderManifestToml({ applicationId: fake.applicationId, storagePath: dbPath, publicUrl: "https://bot.example.test", guilds: [{ id: guildId, name: "Fallback Lab", policy: "personal" }] }),
			{ env: { DISCORD_BOT_TOKEN: fake.botToken, DISCORD_PUBLIC_KEY: pubHex } },
		);
		const core = new DiscordStore(dbPath);
		cleanups.push(() => core.close());
		const control = new ControlStore(core);
		const rest = new DiscordRestClient({ apiBase: "https://discord.com/api/v10", botToken: fake.botToken, applicationId: fake.applicationId, fetchImpl: customFetch });
		const prov = buildProvenance(process.cwd());
		const consent = new BotConsentController(manifest, control, rest, prov);
		const handler = createHttpHandler({ manifest, control, rest, consent, provenance: prov });

		control.ensureGuildControl({ guildId, policy: manifest.guilds[0]!.policy, name: "Fallback Lab", ownerId });
		control.setConfirmedChannels(guildId, [chId]);
		control.appendWireEvents({ id: "test:fb", kind: "bot_gateway", mode: "live" }, [
			{ kind: "channel_upsert", id: chId, guild_id: guildId, channel_type: ChannelType.GUILD_TEXT, name: "shots", observed_at_ms: 1000 },
			{
				kind: "message_upsert",
				id: msgId,
				channel_id: chId,
				guild_id: guildId,
				author_id: ownerId,
				message_type: 0,
				sent_at_ms: 2000,
				content: "fallback test",
				attachments: [{ id: attId, filename: "IMG_5865.png", content_type: "image/png", size: TINY_PNG.byteLength, url: cleanUrl }],
				observed_at_ms: 2000,
			},
		]);

		const key = control.issueKey(ownerId, guildId, "fb-test");
		const res = await handler(new Request("https://bot.example.test/mcp", {
			method: "POST",
			headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "open", arguments: { ref: `discord:attachment:${chId}:${msgId}:${attId}` } } }),
		}));
		expect(res.status).toBe(200);
		const body = (await res.json()) as { result: { isError?: boolean; content: Array<{ type: string; text?: string; data?: string; mimeType?: string }> } };
		expect(body.result.isError).toBeUndefined();
		expect(msgFallbackHits).toBe(1);
		expect(body.result.content[0]!.text).toContain("hm=frommsgfallback");
		expect(body.result.content[1]?.type).toBe("image");
		expect(Buffer.from(body.result.content[1]!.data!, "base64")).toEqual(Buffer.from(TINY_PNG));
	});

	test("invokes configured describer on openAttachment/plugin, invalidates on byte or profile/layout change, updates FTS, preserves Discord alt text, and wires CxImageCliDescriber", async () => {
		const dir = mkdtempSync(join(tmpdir(), "discord-media-describer-"));
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
		const dbPath = join(dir, "discord.db");

		const fake = new FakeDiscord();
		const guildId = "910000000000000001";
		const ownerId = "910000000000000010";
		const chId = "910000000000000100";
		const msgId = "910000000000001001";
		const attId = "910000000000002001";

		const bytesA = TINY_PNG;
		const bytesB = new Uint8Array([...TINY_PNG, 0x00, 0x02]);
		const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
		let currentBytes = bytesA;
		let activeProfile: ImageDescriberProfile = { model: "mock-v1", revision: "rev-1", layout: false };
		let calls = 0;

		const cleanUrl = `https://cdn.discordapp.com/attachments/${chId}/${attId}/plate.png`;
		const signedUrl = `${cleanUrl}?ex=7fffffff&is=67000000&hm=sigok`;

		fake.addUser({ id: ownerId, username: "owner", global_name: "Owner" });
		fake.addGuild({ id: guildId, name: "Describer Guild", ownerId });
		fake.addRole(guildId, { id: guildId, name: "@everyone", permissions: Perm.VIEW_CHANNEL | Perm.READ_MESSAGE_HISTORY, position: 0 });
		fake.addMember(guildId, ownerId, []);
		fake.addChannel({ id: chId, guild_id: guildId, type: ChannelType.GUILD_TEXT, name: "plates" });

		const customFetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.endsWith("/attachments/refresh-urls")) {
				return Response.json({ refreshed_urls: [{ original: cleanUrl, refreshed: signedUrl }] });
			}
			if (url === signedUrl) {
				return new Response(currentBytes, { status: 200, headers: { "content-type": "image/png" } });
			}
			return fake.fetchImpl(input, init);
		}) as unknown as typeof fetch;

		const plugin = createDiscordPlugin({
			dbPath,
			botToken: fake.botToken,
			applicationId: fake.applicationId,
			personalGuildIds: [guildId],
			fetchImpl: customFetch,
			describer: {
				profile: () => activeProfile,
				async describe({ bytes }) {
					calls++;
					const isA = sha(bytes) === sha(bytesA);
					const word = isA ? "kingfisher" : "willow";
					return {
						description: `${word} plate (${activeProfile.revision})`,
						searchText: word,
						layout: activeProfile.layout ? "Layout coordinates: x from left, y from top, in thousandths (0-1000) of the full image.\nplate: x=420 y=610" : null,
						model: activeProfile.model ?? undefined,
						promptVersion: activeProfile.revision ?? undefined,
					};
				},
			},
		});
		cleanups.push(() => plugin.close());

		plugin.control.ensureGuildControl({
			guildId,
			policy: { ...policyForMode("personal"), ownerGrant: createManifestOwnerGrant("test_describer_personal") },
			name: "Describer Guild",
			ownerId,
		});
		plugin.control.setConfirmedChannels(guildId, [chId]);
		plugin.control.appendWireEvents({ id: "test:desc", kind: "bot_gateway", mode: "live" }, [
			{ kind: "channel_upsert", id: chId, guild_id: guildId, channel_type: ChannelType.GUILD_TEXT, name: "plates", observed_at_ms: 1000 },
			{
				kind: "message_upsert",
				id: msgId,
				channel_id: chId,
				guild_id: guildId,
				author_id: ownerId,
				message_type: 0,
				sent_at_ms: 2000,
				content: "attached specimen",
				attachments: [{
					id: attId,
					filename: "plate.png",
					content_type: "image/png",
					size: bytesA.byteLength,
					description: "Discord author alt text preserved",
					url: cleanUrl,
				}],
				observed_at_ms: 2000,
			},
		]);

		const caller = { userId: ownerId, guildId };

		// 1. openAttachment invokes describer once, preserves Discord alt text, and indexes FTS
		const first = await plugin.reader.openAttachment(caller, chId, msgId, attId);
		expect(calls).toBe(1);
		expect(first.attachment.description).toBe("Discord author alt text preserved");
		expect(first.attachment.visual_description).toBe("kingfisher plate (rev-1)");
		expect((await plugin.search(caller, { guildId, query: "kingfisher" })).hits).toHaveLength(1);

		// 2. Repeat openAttachment with same bytes & profile reuses cached reading (0 extra calls)
		const second = await plugin.reader.openAttachment(caller, chId, msgId, attId);
		expect(calls).toBe(1);
		expect(second.attachment.visual_description).toBe("kingfisher plate (rev-1)");

		// 3. Source byte replacement invalidates cache, re-describes, and replaces old FTS token with new one
		currentBytes = bytesB;
		const replaced = await plugin.reader.openAttachment(caller, chId, msgId, attId, { refresh: true });
		expect(calls).toBe(2);
		expect(replaced.attachment.visual_description).toBe("willow plate (rev-1)");
		expect((await plugin.search(caller, { guildId, query: "willow" })).hits).toHaveLength(1);
		expect((await plugin.search(caller, { guildId, query: "kingfisher" })).hits).toHaveLength(0);

		// 4. Changing profile (revision + layout=true) re-describes same bytes, surfaces layout separately, excludes layout from FTS
		activeProfile = { model: "mock-v1", revision: "rev-2-layout", layout: true };
		const withLayout = await plugin.reader.openAttachment(caller, chId, msgId, attId);
		expect(calls).toBe(3);
		expect(withLayout.attachment.visual_description).toBe("willow plate (rev-2-layout)");
		expect(withLayout.attachment.visual_layout).toContain("x=420 y=610");
		expect(withLayout.attachment.description).toBe("Discord author alt text preserved");
		expect((await plugin.search(caller, { guildId, query: "420" })).hits).toHaveLength(0);

		// 5. Configurable CxImageCliDescriber reads CONTEXTUALIZE_CX_IMAGE + CX_IMAGE_LAYOUT=1 cleanly
		const fakeCli = join(dir, "fake-cx-image.sh");
		writeFileSync(fakeCli, `#!/usr/bin/env bash
if [ "$1" = "revision" ]; then
  echo '{"version":1,"revision":"cli-rev-layout","model":"cli-model","layout":true}'
  exit 0
fi
cat >/dev/null
echo '{"version":1,"revision":"cli-rev-layout","model":"cli-model","text":"CLI Discord prose","searchText":"cli discord","layout":"Layout coordinates: x from left, y from top, in thousandths (0-1000) of the full image.\\nmark: x=333 y=777"}'
`);
		chmodSync(fakeCli, 0o755);
		const cliDesc = CxImageCliDescriber.fromEnv({ CONTEXTUALIZE_CX_IMAGE: fakeCli, CX_IMAGE_LAYOUT: "1" })!;
		expect(cliDesc).toBeDefined();
		expect(await cliDesc.profile()).toEqual({ model: "cli-model", revision: "cli-rev-layout", layout: true });
		const out = await cliDesc.describe({ bytes: bytesA, contentType: "image/png" });
		expect(out.description).toBe("CLI Discord prose");
		expect(out.layout).toContain("mark: x=333 y=777");
	});

	test("fences late superseded attachment reads, evicts stale readings & FTS on replacement failure, and coalesces identical in-flight opens", async () => {
		const bytesA = TINY_PNG;
		const bytesB = new Uint8Array([...TINY_PNG, 0x00, 0x09]);
		const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

		const runScenario = async (mode: "race" | "failure" | "identical") => {
			const dir = mkdtempSync(join(tmpdir(), `discord-media-${mode}-`));
			cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
			const fake = new FakeDiscord();
			const guildId = "920000000000000001";
			const ownerId = "920000000000000010";
			const chId = "920000000000000100";
			const msgId = "920000000000001001";
			const attId = "920000000000002001";
			const cleanUrl = `https://cdn.discordapp.com/attachments/${chId}/${attId}/frame.png`;
			const signedUrl = `${cleanUrl}?ex=7fffffff&is=67000000&hm=sigok`;

			fake.addUser({ id: ownerId, username: "owner", global_name: "Owner" });
			fake.addGuild({ id: guildId, name: "Concurrency Guild", ownerId });
			fake.addRole(guildId, { id: guildId, name: "@everyone", permissions: Perm.VIEW_CHANNEL | Perm.READ_MESSAGE_HISTORY, position: 0 });
			fake.addMember(guildId, ownerId, []);
			fake.addChannel({ id: chId, guild_id: guildId, type: ChannelType.GUILD_TEXT, name: "frames" });

			let source = bytesA;
			let calls = 0;
			const started = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const customFetch = (async (input: string | URL | Request, init?: RequestInit) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
				if (url.endsWith("/attachments/refresh-urls")) {
					return Response.json({ refreshed_urls: [{ original: cleanUrl, refreshed: signedUrl }] });
				}
				if (url === signedUrl) {
					return new Response(source, { status: 200, headers: { "content-type": "image/png" } });
				}
				return fake.fetchImpl(input, init);
			}) as unknown as typeof fetch;

			const plugin = createDiscordPlugin({
				dbPath: join(dir, "discord.db"),
				botToken: fake.botToken,
				applicationId: fake.applicationId,
				personalGuildIds: [guildId],
				fetchImpl: customFetch,
				describer: {
					async describe({ bytes }) {
						calls++;
						const isOld = sha(bytes) === sha(bytesA);
						if (isOld) {
							started.resolve();
							await release.promise;
						} else if (mode === "failure") {
							throw new Error("reader unavailable");
						}
						const word = isOld ? "kingfisher" : "willow";
						return { description: word, searchText: word, model: "m1", promptVersion: "v1" };
					},
				},
			});
			try {
				plugin.control.ensureGuildControl({
					guildId,
					policy: { ...policyForMode("personal"), ownerGrant: createManifestOwnerGrant("test_race_personal") },
					name: "Concurrency Guild",
					ownerId,
				});
				plugin.control.setConfirmedChannels(guildId, [chId]);
				plugin.control.appendWireEvents({ id: `test:${mode}`, kind: "bot_gateway", mode: "live" }, [
					{ kind: "channel_upsert", id: chId, guild_id: guildId, channel_type: ChannelType.GUILD_TEXT, name: "frames", observed_at_ms: 1000 },
					{
						kind: "message_upsert",
						id: msgId,
						channel_id: chId,
						guild_id: guildId,
						author_id: ownerId,
						message_type: 0,
						sent_at_ms: 2000,
						content: "frame attachment",
						attachments: [{ id: attId, filename: "frame.png", content_type: "image/png", size: bytesA.byteLength, url: cleanUrl }],
						observed_at_ms: 2000,
					},
				]);

				const caller = { userId: ownerId, guildId };
				const first = plugin.reader.openAttachment(caller, chId, msgId, attId, { refresh: true });
				await started.promise;
				if (mode === "failure") {
					release.resolve();
					await first;
				}
				if (mode !== "identical") source = bytesB;
				const second = plugin.reader.openAttachment(caller, chId, msgId, attId, { refresh: true });
				const secondDoneFirst = mode === "identical"
					? false
					: await Promise.race([second.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 300))]);
				release.resolve();
				const [, secondRes] = await Promise.all([first, second]);
				const oldHits = (await plugin.search(caller, { guildId, query: "kingfisher" })).hits.length;
				const freshHits = (await plugin.search(caller, { guildId, query: "willow" })).hits.length;
				return { calls, secondDoneFirst, oldHits, freshHits, secondDesc: secondRes.attachment.visual_description ?? null };
			} finally {
				plugin.close();
			}
		};

		const race = await runScenario("race");
		expect(race).toEqual({ calls: 2, secondDoneFirst: true, oldHits: 0, freshHits: 1, secondDesc: "willow" });

		const failure = await runScenario("failure");
		expect(failure).toEqual({ calls: 2, secondDoneFirst: true, oldHits: 0, freshHits: 0, secondDesc: null });

		const identical = await runScenario("identical");
		expect(identical).toEqual({ calls: 1, secondDoneFirst: false, oldHits: 1, freshHits: 0, secondDesc: "kingfisher" });
	});

	test("MCP serves audio as audio block, video as binary resource, oversized media as resource_link without local_path, and enforces permissions", async () => {
		const guildId = "291000000000000099";
		const ownerId = "400000000000000099";
		const outsiderId = "400000000000000098";
		const chId = "391000000000000099";
		const oggMsgId = "591000000000000001";
		const oggAttId = "691000000000000001";
		const movMsgId = "591000000000000002";
		const movAttId = "691000000000000002";
		const bigMsgId = "591000000000000003";
		const bigAttId = "691000000000000003";

		const fakeOgg = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0x00, 0x02, 0x01, 0x02]);
		const fakeMov = new Uint8Array([0x00, 0x00, 0x00, 0x14, 0x66, 0x74, 0x79, 0x70, 0x71, 0x74, 0x20, 0x20]);
		const oggUrl = `https://cdn.discordapp.com/attachments/${chId}/${oggAttId}/voice-message.ogg`;
		const movUrl = `https://cdn.discordapp.com/attachments/${chId}/${movAttId}/clip.mov`;
		const bigUrl = `https://cdn.discordapp.com/attachments/${chId}/${bigAttId}/long-capture.mp4`;

		const fake = new FakeDiscord();
		fake.addUser({ id: ownerId, username: "owner", global_name: "Owner" });
		fake.addUser({ id: outsiderId, username: "outsider", global_name: "Outsider" });
		fake.addGuild({ id: guildId, name: "Media MCP Guild", ownerId });
		fake.addRole(guildId, { id: guildId, name: "@everyone", permissions: Perm.VIEW_CHANNEL | Perm.READ_MESSAGE_HISTORY, position: 0 });
		fake.addMember(guildId, ownerId, []);
		fake.addChannel({ id: chId, guild_id: guildId, type: ChannelType.GUILD_TEXT, name: "recordings", permission_overwrites: [] });

		let describerCalls = 0;
		const dir = mkdtempSync(join(tmpdir(), "cx-discord-mcp-av-"));
		const dbPath = join(dir, "discord.db");
		const plugin = createDiscordPlugin({
			dbPath,
			botToken: fake.botToken,
			applicationId: fake.applicationId,
			discordApiBase: "https://discord.com/api/v10",
			publicUrl: "https://bot.example.test",
			personalGuildIds: [guildId],
			describer: {
				async describe() {
					describerCalls++;
					return { description: "should not run for audio or video" };
				},
			},
			fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
				const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
				if (raw.startsWith("https://discord.com/api/v10")) {
					if (raw.endsWith("/attachments/refresh-urls") && init?.method === "POST") {
						const body = JSON.parse(String(init.body ?? "{}")) as { attachment_urls?: string[] };
						const refreshed_urls = (body.attachment_urls ?? []).map((u) => ({
							original: u,
							refreshed: `${u}?ex=7fffffff&is=67000000&hm=ok`,
						}));
						return new Response(JSON.stringify({ refreshed_urls }), { status: 200, headers: { "content-type": "application/json" } });
					}
					return fake.fetchImpl(input, init);
				}
				if (raw.startsWith(oggUrl)) return new Response(fakeOgg, { status: 200, headers: { "content-type": "audio/ogg" } });
				if (raw.startsWith(movUrl)) return new Response(fakeMov, { status: 200, headers: { "content-type": "video/quicktime" } });
				if (raw.startsWith(bigUrl)) return new Response(new Uint8Array(16), { status: 200, headers: { "content-type": "video/mp4", "content-length": String(18 * 1024 * 1024) } });
				return new Response("not found", { status: 404 });
			}) as unknown as typeof fetch,
		});

		try {
			plugin.control.ensureGuildControl({
				guildId,
				policy: { ...policyForMode("personal"), ownerGrant: createManifestOwnerGrant("test_av_personal") },
				name: "Media MCP Guild",
				ownerId,
			});
			plugin.control.setConfirmedChannels(guildId, [chId]);
			plugin.control.appendWireEvents({ id: "test:av", kind: "bot_gateway", mode: "live" }, [
				{ kind: "channel_upsert", id: chId, guild_id: guildId, channel_type: ChannelType.GUILD_TEXT, name: "recordings", observed_at_ms: 1000 },
				{
					kind: "message_upsert",
					id: oggMsgId,
					channel_id: chId,
					guild_id: guildId,
					author_id: ownerId,
					message_type: 0,
					sent_at_ms: 2000,
					content: "",
					attachments: [{ id: oggAttId, filename: "voice-message.ogg", content_type: "audio/ogg", size: fakeOgg.byteLength, duration_secs: 42, voice: true, url: oggUrl }],
					observed_at_ms: 2000,
				},
				{
					kind: "message_upsert",
					id: movMsgId,
					channel_id: chId,
					guild_id: guildId,
					author_id: ownerId,
					message_type: 0,
					sent_at_ms: 3000,
					content: "quick demo clip",
					attachments: [{ id: movAttId, filename: "clip.mov", content_type: "video/quicktime", size: fakeMov.byteLength, url: movUrl }],
					observed_at_ms: 3000,
				},
				{
					kind: "message_upsert",
					id: bigMsgId,
					channel_id: chId,
					guild_id: guildId,
					author_id: ownerId,
					message_type: 0,
					sent_at_ms: 4000,
					content: "large recording",
					attachments: [{ id: bigAttId, filename: "long-capture.mp4", content_type: "video/mp4", size: 18 * 1024 * 1024, url: bigUrl }],
					observed_at_ms: 4000,
				},
			]);

			const owner = { userId: ownerId, guildId };
			const oggRef = `discord:attachment:${chId}:${oggMsgId}:${oggAttId}`;
			const movRef = `discord:attachment:${chId}:${movMsgId}:${movAttId}`;
			const bigRef = `discord:attachment:${chId}:${bigMsgId}:${bigAttId}`;
			const callOpen = async (caller: { userId: string; guildId: string }, args: Record<string, unknown>) => {
				const raw = (await plugin.callMcpTool(caller, "open", args)) as { result: { isError?: boolean; content: Array<Record<string, unknown>> } };
				return raw.result;
			};

			// 1. Channel listing makes it plain how to open audio and video without inlining bytes
			const chRes = await callOpen(owner, { ref: `discord:channel:${chId}` });
			expect(chRes.content).toHaveLength(1);
			const chText = String(chRes.content[0]!.text);
			expect(chText).toContain(`Audio: \`voice-message.ogg\``);
			expect(chText).toContain(`open \`${oggRef}\``);
			expect(chText).toContain(`Video: \`clip.mov\``);
			expect(chText).toContain(`open \`${movRef}\``);

			// 2. Direct attachment open returns native MCP audio block with exact bytes and zero local_path
			const oggRes = await callOpen(owner, { ref: oggRef, format: "json" });
			expect(String(oggRes.content[0]!.text)).not.toContain("local_path");
			expect(String(oggRes.content[0]!.text)).not.toContain("Local cached file");
			const audioBlock = oggRes.content.find((c) => c.type === "audio");
			expect(audioBlock).toEqual({
				type: "audio",
				mimeType: "audio/ogg",
				data: Buffer.from(fakeOgg).toString("base64"),
			});

			// 3. Direct video attachment open returns native MCP binary resource block with exact bytes
			const movRes = await callOpen(owner, { ref: movRef });
			expect(String(movRes.content[0]!.text)).not.toContain("Local cached file");
			const videoBlock = movRes.content.find((c) => c.type === "resource");
			expect(videoBlock).toEqual({
				type: "resource",
				resource: {
					uri: movRef,
					mimeType: "video/quicktime",
					blob: Buffer.from(fakeMov).toString("base64"),
				},
			});

			// 4. Opening a message directly attaches its audio / video inline (and representation=text omits bytes)
			const msgOggRes = await callOpen(owner, { ref: `discord:message:${chId}:${oggMsgId}` });
			expect(msgOggRes.content.find((c) => c.type === "audio")).toEqual({
				type: "audio",
				mimeType: "audio/ogg",
				data: Buffer.from(fakeOgg).toString("base64"),
			});
			const msgMovRes = await callOpen(owner, { ref: `discord:message:${chId}:${movMsgId}` });
			expect(msgMovRes.content.find((c) => c.type === "resource")).toEqual({
				type: "resource",
				resource: {
					uri: movRef,
					mimeType: "video/quicktime",
					blob: Buffer.from(fakeMov).toString("base64"),
				},
			});
			const msgTextOnly = await callOpen(owner, { ref: `discord:message:${chId}:${oggMsgId}`, representation: "text" });
			expect(msgTextOnly.content.every((c) => c.type === "text")).toBeTrue();

			// 5. Oversized video (>12 MB) does not fail silently: returns explicit notice + resource_link
			const bigRes = await callOpen(owner, { ref: bigRef });
			expect(String(bigRes.content[0]!.text)).toContain("exceeds the 12 MB inline MCP limit");
			expect(bigRes.content.find((c) => c.type === "resource_link")).toMatchObject({
				type: "resource_link",
				name: "long-capture.mp4",
				mimeType: "video/mp4",
			});

			// 6. Describer never runs on audio or video
			expect(describerCalls).toBe(0);

			// 7. Same access checks as text apply to audio/video bytes (non-member denied)
			const denied = await callOpen({ userId: outsiderId, guildId }, { ref: oggRef });
			expect(denied.isError).toBeTrue();
			expect(denied.content.some((c) => c.type === "audio")).toBeFalse();
		} finally {
			plugin.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
