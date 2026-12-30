import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PrivacyReader } from "../../src/api/reading.ts";
import { BotConsentController } from "../../src/bot/consent.ts";
import { ControlStore } from "../../src/bot/control-store.ts";
import { DiscordRestClient } from "../../src/bot/discord-rest.ts";
import { DiscordGatewayClient } from "../../src/bot/gateway.ts";
import { parseManifestToml, renderManifestToml, type GuildPolicyMode } from "../../src/bot/manifest.ts";
import { ChannelType } from "../../src/snowflake.ts";
import { defaultMediaCacheDirForDb, DiscordStore, mediaCacheKey } from "../../src/store.ts";
import { FakeDiscord } from "./fake-discord.ts";
import { provenance } from "./offline.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
	while (cleanups.length) cleanups.pop()!();
});

const TINY_PNG = new Uint8Array([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
	0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
	0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
	0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
	0x42, 0x60, 0x82,
]);

const G = "291000000000000001";
const CH = "491000000000000001";
const OWNER = "391000000000000001";
const ALICE = "391000000000000002";
const BOB = "391000000000000003";

async function setupMediaHarness(policy: GuildPolicyMode, deletePolicy?: "hide" | "mark" | "erase") {
	const dir = mkdtempSync(join(tmpdir(), "discord-bot-media-erase-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	const dbPath = join(dir, "bot.db");
	const cacheDir = defaultMediaCacheDirForDb(dbPath)!;

	const fake = new FakeDiscord();
	const pubHex = await fake.initKeys();
	fake.addUser({ id: OWNER, username: "owner", global_name: "Owner" });
	fake.addUser({ id: ALICE, username: "alice", global_name: "Alice" });
	fake.addUser({ id: BOB, username: "bob", global_name: "Bob" });
	fake.addGuild({ id: G, name: "Media Guild", ownerId: OWNER });
	fake.addMember(G, OWNER);
	fake.addMember(G, ALICE);
	fake.addMember(G, BOB);
	fake.addChannel({ id: CH, guild_id: G, name: "files", type: ChannelType.GUILD_TEXT });

	const baseFetch = fake.fetchImpl;
	const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		if (url.startsWith("https://cdn.discordapp.com/")) {
			return new Response(TINY_PNG, { status: 200, headers: { "content-type": "image/png" } });
		}
		return baseFetch(input, init);
	}) as typeof fetch;

	const toml = `${renderManifestToml({
		applicationId: fake.applicationId,
		storagePath: dbPath,
		publicUrl: "https://bot.example.test",
		guilds: [{ id: G, name: "Media Guild", policy }],
	})}${deletePolicy ? `\ndelete_policy = "${deletePolicy}"\n` : ""}`;
	const manifest = parseManifestToml(toml, {
		env: { DISCORD_BOT_TOKEN: fake.botToken, DISCORD_PUBLIC_KEY: pubHex },
	});
	const core = new DiscordStore(dbPath);
	cleanups.push(() => { try { core.close(); } catch {} });
	const control = new ControlStore(core);
	const rest = new DiscordRestClient({
		apiBase: "https://discord.com/api/v10",
		botToken: fake.botToken,
		applicationId: fake.applicationId,
		fetchImpl,
	});
	const consent = new BotConsentController(manifest, control, rest, provenance);
	const gateway = new DiscordGatewayClient({ manifest, control, rest, consent });
	const reader = new PrivacyReader(control, rest, consent);

	control.allowGuild(G);
	await consent.handleGuildJoin(G, OWNER);
	if (policy === "shared") {
		control.activateGuild(G, OWNER, [CH], null);
		const ctrl = control.guildControl(G)!;
		control.shareMember(ctrl, OWNER, [CH], {});
		control.shareMember(ctrl, ALICE, [CH], {});
		control.shareMember(ctrl, BOB, [CH], {});
	}
	await gateway.reconcileGuild(G);
	return { dir, dbPath, cacheDir, fake, core, control, rest, consent, gateway, reader };
}

function listCacheFiles(cacheDir: string): string[] {
	if (!existsSync(cacheDir)) return [];
	return readdirSync(cacheDir).sort();
}

describe("media-cache physical erasure and orphan cleanup", () => {
	test("stop sharing removes all of that member's cached files while preserving identical files shared by another message", async () => {
		const h = await setupMediaHarness("shared");
		const caller = { userId: OWNER, guildId: G };

		// Alice and Bob each upload the exact same PNG bytes (shared file content across two messages)
		const aliceAtts = [1, 2, 3, 4, 5].map((n) => ({
			id: `79100000000000000${n}`,
			filename: `alice-${n}.png`,
			content_type: "image/png",
			size: TINY_PNG.byteLength,
			url: `https://cdn.discordapp.com/attachments/${CH}/alice-${n}.png?ex=9999999999`,
		}));
		const bobAtt = {
			id: "791000000000000099",
			filename: "bob-shared.png",
			content_type: "image/png",
			size: TINY_PNG.byteLength,
			url: `https://cdn.discordapp.com/attachments/${CH}/bob-shared.png?ex=9999999999`,
		};
		const mAlice = h.fake.addMessage({ channel_id: CH, author_id: ALICE, content: "five files", attachments: aliceAtts });
		const mBob = h.fake.addMessage({ channel_id: CH, author_id: BOB, content: "same png", attachments: [bobAtt] });
		await h.gateway.reconcileGuild(G);

		// Download all 5 of Alice's files + Bob's file into media-cache/
		for (const a of aliceAtts) {
			const res = await h.reader.openAttachment(caller, CH, mAlice.id, a.id);
			expect(res.media?.bytes.byteLength).toBe(TINY_PNG.byteLength);
		}
		const bobRes = await h.reader.openAttachment(caller, CH, mBob.id, bobAtt.id);
		expect(bobRes.media?.bytes.byteLength).toBe(TINY_PNG.byteLength);
		expect(listCacheFiles(h.cacheDir)).toHaveLength(12); // 6 .bin + 6 .json

		// Alice stops sharing -> all 5 of Alice's cached files vanish immediately, while Bob's stays intact!
		h.control.withdrawMember(G, ALICE, { via: "stop_sharing" });
		const bobKey = mediaCacheKey(CH, mBob.id, bobAtt.id);
		expect(listCacheFiles(h.cacheDir)).toEqual([`${bobKey}.bin`, `${bobKey}.json`]);

		// Bob's copy still serves cleanly
		const bobAfter = await h.reader.openAttachment(caller, CH, mBob.id, bobAtt.id);
		expect(bobAfter.media?.bytes.byteLength).toBe(TINY_PNG.byteLength);
	});

	test("/opt-out, GUILD_MEMBER_REMOVE, delete_policy erase (and hide->erase), edit attachment removal, and withdrawGuild all purge media-cache", async () => {
		const h = await setupMediaHarness("opt-out", "hide");
		const caller = { userId: OWNER, guildId: G };

		const attAlice1 = { id: "791000000000000101", filename: "a1.png", content_type: "image/png", size: TINY_PNG.byteLength, url: `https://cdn.discordapp.com/attachments/${CH}/a1.png?ex=9999999999` };
		const attAlice2 = { id: "791000000000000102", filename: "a2.png", content_type: "image/png", size: TINY_PNG.byteLength, url: `https://cdn.discordapp.com/attachments/${CH}/a2.png?ex=9999999999` };
		const attBob = { id: "791000000000000103", filename: "b1.png", content_type: "image/png", size: TINY_PNG.byteLength, url: `https://cdn.discordapp.com/attachments/${CH}/b1.png?ex=9999999999` };
		const attOwnerDel = { id: "791000000000000104", filename: "o1.png", content_type: "image/png", size: TINY_PNG.byteLength, url: `https://cdn.discordapp.com/attachments/${CH}/o1.png?ex=9999999999` };
		const attOwnerStay = { id: "791000000000000105", filename: "o2.png", content_type: "image/png", size: TINY_PNG.byteLength, url: `https://cdn.discordapp.com/attachments/${CH}/o2.png?ex=9999999999` };

		const mAlice = h.fake.addMessage({ channel_id: CH, author_id: ALICE, content: "two files", attachments: [attAlice1, attAlice2] });
		const mBob = h.fake.addMessage({ channel_id: CH, author_id: BOB, content: "bob file", attachments: [attBob] });
		const mOwnerDel = h.fake.addMessage({ channel_id: CH, author_id: OWNER, content: "will delete", attachments: [attOwnerDel] });
		const mOwnerStay = h.fake.addMessage({ channel_id: CH, author_id: OWNER, content: "stays until guild pause", attachments: [attOwnerStay] });
		await h.gateway.reconcileGuild(G);

		for (const [mid, aid] of [[mAlice.id, attAlice1.id], [mAlice.id, attAlice2.id], [mBob.id, attBob.id], [mOwnerDel.id, attOwnerDel.id], [mOwnerStay.id, attOwnerStay.id]] as const) {
			await h.reader.openAttachment(caller, CH, mid, aid);
		}
		expect(listCacheFiles(h.cacheDir)).toHaveLength(10);

		// 1. Message edit removing attAlice1 purges attAlice1 from media-cache while keeping attAlice2
		await h.gateway["handleDispatch"]("MESSAGE_UPDATE", {
			id: mAlice.id,
			channel_id: CH,
			guild_id: G,
			author: h.fake.users.get(ALICE),
			content: "one file left",
			edited_timestamp: new Date(Date.now() + 1000).toISOString(),
			attachments: [attAlice2],
		}, false);
		expect(existsSync(join(h.cacheDir, `${mediaCacheKey(CH, mAlice.id, attAlice1.id)}.bin`))).toBe(false);
		expect(existsSync(join(h.cacheDir, `${mediaCacheKey(CH, mAlice.id, attAlice2.id)}.bin`))).toBe(true);

		// 2. Alice /opt-out purges attAlice2 immediately
		h.control.optOutMember(G, ALICE, ALICE, { via: "slash_opt_out" });
		expect(existsSync(join(h.cacheDir, `${mediaCacheKey(CH, mAlice.id, attAlice2.id)}.bin`))).toBe(false);

		// 3. Bob leaves server (GUILD_MEMBER_REMOVE) -> purges attBob immediately
		await h.gateway["handleDispatch"]("GUILD_MEMBER_REMOVE", { guild_id: G, user: { id: BOB } }, false);
		expect(existsSync(join(h.cacheDir, `${mediaCacheKey(CH, mBob.id, attBob.id)}.bin`))).toBe(false);

		// 4. Soft-delete under hide keeps attOwnerDel for manager history, then switching hide -> erase purges it!
		await h.gateway["handleDispatch"]("MESSAGE_DELETE", { id: mOwnerDel.id, channel_id: CH, guild_id: G }, false);
		expect(existsSync(join(h.cacheDir, `${mediaCacheKey(CH, mOwnerDel.id, attOwnerDel.id)}.bin`))).toBe(true);
		h.control.setGuildSetting(h.control.guildControl(G)!, "deletes", "erase");
		expect(existsSync(join(h.cacheDir, `${mediaCacheKey(CH, mOwnerDel.id, attOwnerDel.id)}.bin`))).toBe(false);

		// 5. Direct delete under delete_policy="erase" purges immediately
		const attOwnerDel2 = { id: "791000000000000106", filename: "o3.png", content_type: "image/png", size: TINY_PNG.byteLength, url: `https://cdn.discordapp.com/attachments/${CH}/o3.png?ex=9999999999` };
		const mOwnerDel2 = h.fake.addMessage({ channel_id: CH, author_id: OWNER, content: "erase immediately", attachments: [attOwnerDel2] });
		await h.gateway.reconcileGuild(G);
		await h.reader.openAttachment(caller, CH, mOwnerDel2.id, attOwnerDel2.id);
		expect(existsSync(join(h.cacheDir, `${mediaCacheKey(CH, mOwnerDel2.id, attOwnerDel2.id)}.bin`))).toBe(true);
		await h.gateway["handleDispatch"]("MESSAGE_DELETE", { id: mOwnerDel2.id, channel_id: CH, guild_id: G }, false);
		expect(existsSync(join(h.cacheDir, `${mediaCacheKey(CH, mOwnerDel2.id, attOwnerDel2.id)}.bin`))).toBe(false);

		// 6. withdrawGuild (pauseGuild) purges attOwnerStay -> 0 files remain in media-cache/
		expect(existsSync(join(h.cacheDir, `${mediaCacheKey(CH, mOwnerStay.id, attOwnerStay.id)}.bin`))).toBe(true);
		h.control.pauseGuild(G, "owner");
		expect(listCacheFiles(h.cacheDir)).toEqual([]);
	});

	test("startup orphan cleanup recovers from a crash between DB erasure and disk unlink while keeping live cached files", async () => {
		const h = await setupMediaHarness("open");
		const caller = { userId: OWNER, guildId: G };

		const attLive = { id: "791000000000000201", filename: "live.png", content_type: "image/png", size: TINY_PNG.byteLength, url: `https://cdn.discordapp.com/attachments/${CH}/live.png?ex=9999999999` };
		const attCrash = { id: "791000000000000202", filename: "crashed.png", content_type: "image/png", size: TINY_PNG.byteLength, url: `https://cdn.discordapp.com/attachments/${CH}/crashed.png?ex=9999999999` };
		const mLive = h.fake.addMessage({ channel_id: CH, author_id: OWNER, content: "live file", attachments: [attLive] });
		const mCrash = h.fake.addMessage({ channel_id: CH, author_id: ALICE, content: "crashed erasure", attachments: [attCrash] });
		await h.gateway.reconcileGuild(G);

		await h.reader.openAttachment(caller, CH, mLive.id, attLive.id);
		await h.reader.openAttachment(caller, CH, mCrash.id, attCrash.id);

		// Simulate a crash right after DB deletion committed, before disk files were unlinked:
		// withdraw Alice, then re-plant Alice's cached files + stray .bin without .json + corrupt .json + .tmp file
		h.control.withdrawMember(G, ALICE, { via: "test" });
		const crashKey = mediaCacheKey(CH, mCrash.id, attCrash.id);
		mkdirSync(h.cacheDir, { recursive: true });
		writeFileSync(join(h.cacheDir, `${crashKey}.bin`), TINY_PNG);
		writeFileSync(join(h.cacheDir, `${crashKey}.json`), JSON.stringify({ channelId: CH, messageId: mCrash.id, attachmentId: attCrash.id, contentType: "image/png" }));
		writeFileSync(join(h.cacheDir, "deadbeef00000000.bin"), TINY_PNG); // orphan .bin without .json
		writeFileSync(join(h.cacheDir, "badjson000000000.json"), "{not-json");
		writeFileSync(join(h.cacheDir, "badjson000000000.bin"), TINY_PNG);
		writeFileSync(join(h.cacheDir, "stale.bin.tmp.12345"), TINY_PNG);

		// Readonly inspection reports exact orphan count without touching disk
		const ro = new DiscordStore(h.dbPath, { readonly: true });
		const report = ro.inspectOrphanedMediaCache();
		ro.close();
		expect(report.liveEntries).toBe(1);
		expect(report.orphanEntries).toBe(3); // crashKey, deadbeef, badjson
		expect(report.orphanFiles.length).toBe(6); // 5 files + 1 .tmp

		// Close and reopen writable store (simulating bot startup) -> startup sweep cleans all orphans and keeps live!
		h.core.close();
		const reopened = new DiscordStore(h.dbPath);
		cleanups.push(() => { try { reopened.close(); } catch {} });
		const liveKey = mediaCacheKey(CH, mLive.id, attLive.id);
		expect(listCacheFiles(h.cacheDir)).toEqual([`${liveKey}.bin`, `${liveKey}.json`]);
		expect(reopened.inspectOrphanedMediaCache().orphanEntries).toBe(0);
	});

	test("in-flight attachment download racing with withdrawal leaves zero cached files on disk", async () => {
		const h = await setupMediaHarness("shared");
		const caller = { userId: OWNER, guildId: G };
		const attRace = { id: "791000000000000301", filename: "race.png", content_type: "image/png", size: TINY_PNG.byteLength, url: `https://cdn.discordapp.com/attachments/${CH}/race.png?ex=9999999999` };
		const mRace = h.fake.addMessage({ channel_id: CH, author_id: ALICE, content: "race file", attachments: [attRace] });
		await h.gateway.reconcileGuild(G);

		// Intercept CDN fetch to withdraw Alice mid-download!
		const origFetch = h.rest.fetchRaw.bind(h.rest);
		h.rest.fetchRaw = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const res = await origFetch(input, init);
			h.control.withdrawMember(G, ALICE, { via: "mid_download_race" });
			return res;
		}) as typeof h.rest.fetchRaw;

		await expect(h.reader.openAttachment(caller, CH, mRace.id, attRace.id)).rejects.toThrow();
		expect(listCacheFiles(h.cacheDir)).toEqual([]);
	});
});
