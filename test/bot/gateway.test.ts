import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Perm } from "../../src/permissions.ts";
import { createManifestOwnerGrant, createManifestOwnerReadContext, openAround, readContainer } from "../../src/query.ts";
import { ChannelType, parseSnowflake } from "../../src/snowflake.ts";
import { DiscordStore } from "../../src/store.ts";
import { BotConsentController } from "../../src/bot/consent.ts";
import { ControlStore, WITHHOLD } from "../../src/bot/control-store.ts";
import { DiscordRestClient } from "../../src/bot/discord-rest.ts";
import { buildProvenance } from "../../src/bot/digest.ts";
import { DiscordGatewayClient } from "../../src/bot/gateway.ts";
import { parseManifestToml, renderManifestToml } from "../../src/bot/manifest.ts";
import { FakeDiscord } from "./fake-discord.ts";

const cleanups: Array<() => void> = [];

afterEach(() => {
	while (cleanups.length) cleanups.pop()!();
});

function scanDiskForToken(dbPath: string, token: string): number {
	const needle = Buffer.from(token, "utf8");
	let hits = 0;
	for (const suffix of ["", "-wal", "-shm"]) {
		const p = `${dbPath}${suffix}`;
		if (!existsSync(p)) continue;
		const buf = readFileSync(p);
		let idx = 0;
		while ((idx = buf.indexOf(needle, idx)) !== -1) {
			hits++;
			idx += needle.length;
		}
	}
	return hits;
}

describe("Stage 2 — Live Gateway into Core Store, Honest Reconnect Gaps, and Confirmed-Scope Backfill", () => {
	test("Gateway ingests edits (revisions), deletes (zero-byte), exact reactions, ignores unconsented plaintext, and wipes instantly on GUILD_MEMBER_REMOVE", async () => {
		const dir = mkdtempSync(join(tmpdir(), "discord-bot-gw-"));
		const dbPath = join(dir, "bot.db");
		const fake = new FakeDiscord();
		const pubHex = await fake.initKeys();
		const wsUrl = fake.startGatewayServer();
		cleanups.push(() => fake.stopGatewayServer());
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

		const guildId = "210000000000000001";
		const aliceId = "310000000000000001";
		const bobId = "310000000000000002";
		const carolId = "310000000000000003"; // unconsented member!
		const chConfirmed = "410000000000000001";
		const chUnconfirmed = "410000000000000002";

		fake.addUser({ id: aliceId, username: "alice", global_name: "Alice" });
		fake.addUser({ id: bobId, username: "bob", global_name: "Bob" });
		fake.addUser({ id: carolId, username: "carol", global_name: "Carol" });
		fake.addGuild({ id: guildId, name: "Gateway Lab", ownerId: aliceId });
		fake.addMember(guildId, aliceId, []);
		fake.addMember(guildId, bobId, []);
		fake.addMember(guildId, carolId, []);
		fake.addChannel({
			id: chConfirmed,
			guild_id: guildId,
			type: ChannelType.GUILD_TEXT,
			name: "shared-room",
			permission_overwrites: [
				{ id: fake.botUser.id, type: 1, allow: (Perm.VIEW_CHANNEL | Perm.READ_MESSAGE_HISTORY | Perm.SEND_MESSAGES).toString(), deny: "0" },
			],
		});
		fake.addChannel({
			id: chUnconfirmed,
			guild_id: guildId,
			type: ChannelType.GUILD_TEXT,
			name: "unconfirmed-room",
		});

		// Pre-existing messages before Gateway connects
		const historicBob = fake.addMessage({ channel_id: chConfirmed, author_id: bobId, content: "BOB_HISTORIC_PRE_CONNECT" });
		fake.addMessage({ channel_id: chConfirmed, author_id: carolId, content: "CAROL_SECRET_UNCONSENTED_PRE" });
		fake.addMessage({ channel_id: chUnconfirmed, author_id: bobId, content: "BOB_UNCONFIRMED_CHANNEL_SECRET" });

		const manifest = parseManifestToml(
			renderManifestToml({
				applicationId: fake.applicationId,
				storagePath: dbPath,
				guilds: [{ id: guildId, name: "Gateway Lab", policy: "shared" }],
			}),
			{ env: { DISCORD_BOT_TOKEN: fake.botToken, DISCORD_PUBLIC_KEY: pubHex } },
		);
		manifest.bot.discordGatewayUrl = wsUrl;

		const core = new DiscordStore(dbPath);
		cleanups.push(() => core.close());
		const control = new ControlStore(core);
		const rest = new DiscordRestClient({
			apiBase: "https://discord.com/api/v10",
			botToken: fake.botToken,
			applicationId: fake.applicationId,
			fetchImpl: fake.fetchImpl,
		});
		const consent = new BotConsentController(manifest, control, rest, buildProvenance(process.cwd()));
		const gw = new DiscordGatewayClient({ manifest, control, rest, consent, reconnectBaseMs: 30 });
		cleanups.push(() => gw.stop());

		// Activate guild on chConfirmed ONLY; Alice & Bob share, Carol does NOT!
		await consent.handleGuildJoin(guildId, aliceId);
		control.activateGuild(guildId, aliceId, [chConfirmed], null);
		const active = control.guildControl(guildId)!;
		control.shareMember(active, aliceId, [chConfirmed], { test: true });
		control.shareMember(active, bobId, [chConfirmed], { test: true });

		await gw.start();
		await gw.waitUntilReady();
		await Bun.sleep(100);

		const ownerCtx = createManifestOwnerReadContext({
			grant: createManifestOwnerGrant("test:gateway"),
			principalUserId: parseSnowflake(aliceId),
			allowedGuilds: new Set([parseSnowflake(guildId)]),
			allowDms: false,
			enforcePermissions: false,
		});

		// 1. Backfill stored Bob's historic message in chConfirmed, NEVER Carol's, NEVER chUnconfirmed!
		const page = readContainer(core, ownerCtx, parseSnowflake(chConfirmed));
		expect(page?.messages.map((m) => m.messageId.toString())).toEqual([historicBob.id]);
		core.checkpoint();
		expect(scanDiskForToken(dbPath, "CAROL_SECRET_UNCONSENTED_PRE")).toBe(0);
		expect(scanDiskForToken(dbPath, "BOB_UNCONFIRMED_CHANNEL_SECRET")).toBe(0);

		// 2. Live MESSAGE_CREATE from Carol (unconsented) -> ZERO bytes stored!
		const carolLive = fake.addMessage({ channel_id: chConfirmed, author_id: carolId, content: "CAROL_LIVE_SECRET_9911" });
		fake.dispatchMessageCreate(carolLive);

		// 3. Live MESSAGE_CREATE + MESSAGE_UPDATE (edit revision!) + exact reaction from Alice!
		const aliceMsg = fake.addMessage({ channel_id: chConfirmed, author_id: aliceId, content: "ALICE_V1_DRAFT" });
		fake.dispatchMessageCreate(aliceMsg);
		await Bun.sleep(40);
		fake.editStoredMessage(chConfirmed, aliceMsg.id, "ALICE_V2_REVISED", true);
		fake.dispatchReaction("add", chConfirmed, aliceMsg.id, bobId, { name: "🔥" });
		await Bun.sleep(60);

		const opened = openAround(core, ownerCtx, parseSnowflake(chConfirmed), parseSnowflake(aliceMsg.id));
		expect(opened?.message.content).toBe("ALICE_V2_REVISED");
		expect(opened?.message.edits?.map((e) => e.content)).toEqual(["ALICE_V1_DRAFT", "ALICE_V2_REVISED"]);
		expect(opened?.message.reactions[0]?.mode).toBe("exact");
		expect(opened?.message.reactions[0]?.reactors?.map((r) => r.userId.toString())).toEqual([bobId]);

		core.checkpoint();
		expect(scanDiskForToken(dbPath, "CAROL_LIVE_SECRET_9911")).toBe(0);

		// 4. Live MESSAGE_DELETE wipes Alice's message & prior revision to ZERO bytes on disk!
		fake.deleteStoredMessage(chConfirmed, aliceMsg.id, true);
		await Bun.sleep(80);
		expect(scanDiskForToken(dbPath, "ALICE_V1_DRAFT")).toBe(0);
		expect(scanDiskForToken(dbPath, "ALICE_V2_REVISED")).toBe(0);

		// 5. Live GUILD_MEMBER_REMOVE for Bob -> instant withdrawal & ZERO bytes of Bob's historic message!
		expect(scanDiskForToken(dbPath, "BOB_HISTORIC_PRE_CONNECT")).toBeGreaterThan(0);
		fake.removeMember(guildId, bobId);
		await Bun.sleep(100);
		expect(control.choiceOf(guildId, bobId)).toBe(WITHHOLD);
		expect(scanDiskForToken(dbPath, "BOB_HISTORIC_PRE_CONNECT")).toBe(0);

		// 6. Simulate non-resumable Gateway drop -> records honest gap and backfills missed message after reconnect!
		const missedByAlice = fake.addMessage({ channel_id: chConfirmed, author_id: aliceId, content: "ALICE_DURING_OUTAGE" });
		fake.failNextResume = true;
		fake.forceDisconnectGateway(4000);
		await Bun.sleep(250);

		const afterReconnect = readContainer(core, ownerCtx, parseSnowflake(chConfirmed));
		expect(afterReconnect?.messages.some((m) => m.messageId.toString() === missedByAlice.id)).toBe(true);
		const spans = core.db
			.query<{ complete: bigint; reason: string | null }, [bigint]>(
				"SELECT complete, reason FROM coverage_spans WHERE channel_id = ?",
			)
			.all(parseSnowflake(chConfirmed));
		expect(spans.some((s) => Number(s.complete) === 1)).toBe(true);
	});

	test("refused channel fetches are visibly counted in bot_sync_refusals and cleared on retry once access agrees", async () => {
		const fake = new FakeDiscord();
		const pubHex = await fake.initKeys();
		const guildId = "210000000000000088";
		const ownerId = "310000000000000088";
		const chId = "410000000000000088";

		fake.addUser({ id: ownerId, username: "alice" });
		fake.addGuild({ id: guildId, name: "Refusal Lab", ownerId });
		fake.addMember(guildId, ownerId, []);
		fake.addChannel({ id: chId, guild_id: guildId, type: ChannelType.GUILD_TEXT, name: "scoped" });
		fake.addMessage({ channel_id: chId, author_id: ownerId, content: "Recovered after scope alignment" });

		let refuseMessages = true;
		const wrappedFetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (refuseMessages && url.includes(`/channels/${chId}/messages`)) {
				return Response.json({ code: 50001, message: "Missing Access" }, { status: 403 });
			}
			return fake.fetchImpl(input, init);
		}) as typeof fetch;

		const manifest = parseManifestToml(
			renderManifestToml({
				applicationId: fake.applicationId,
				storagePath: ":memory:",
				guilds: [{ id: guildId, name: "Refusal Lab", policy: "personal" }],
			}),
			{ env: { DISCORD_BOT_TOKEN: fake.botToken, DISCORD_PUBLIC_KEY: pubHex } },
		);

		const core = new DiscordStore(":memory:");
		cleanups.push(() => core.close());
		const control = new ControlStore(core);
		const rest = new DiscordRestClient({
			apiBase: "https://discord.com/api/v10",
			botToken: fake.botToken,
			applicationId: fake.applicationId,
			fetchImpl: wrappedFetch,
		});
		const consent = new BotConsentController(manifest, control, rest, buildProvenance(process.cwd()));
		const gw = new DiscordGatewayClient({ manifest, control, rest, consent });

		await consent.handleGuildJoin(guildId, ownerId);
		await gw.reconcileGuild(guildId);

		// Refusal was NOT dropped quietly: visibly recorded and counted!
		const refusals1 = control.activeSyncRefusals(guildId);
		expect(refusals1).toHaveLength(1);
		expect(refusals1[0]!.channelId).toBe(chId);
		expect(refusals1[0]!.count).toBe(1);
		expect(refusals1[0]!.reason).toBe("http_403");

		// Second failed pass increments count visibly
		await gw.reconcileGuild(guildId);
		expect(control.activeSyncRefusals(guildId)[0]!.count).toBe(2);

		// Once scopes/access agree, retry succeeds, stores the message, and clears the refusal!
		refuseMessages = false;
		const summary = await gw.reconcileGuild(guildId);
		expect(summary.messagesStored).toBe(1);
		expect(control.activeSyncRefusals(guildId)).toHaveLength(0);
	});

	test("setup --guild shared pre-seeded pending control posts the channel review notice on first GUILD_CREATE without duplicating on reconnect", async () => {
		const fake = new FakeDiscord();
		const pubHex = await fake.initKeys();
		const guildId = "270000000000000099";
		const ownerId = "370000000000000099";
		const chId = "470000000000000099";

		fake.addUser({ id: ownerId, username: "owner" });
		fake.addGuild({ id: guildId, name: "Workshop", ownerId });
		fake.addMember(guildId, ownerId);
		fake.addChannel({
			id: chId,
			guild_id: guildId,
			type: ChannelType.GUILD_TEXT,
			name: "general",
			permission_overwrites: [{
				id: fake.botUser.id,
				type: 1,
				allow: (Perm.VIEW_CHANNEL | Perm.SEND_MESSAGES | Perm.READ_MESSAGE_HISTORY).toString(),
				deny: "0",
			}],
		});

		const manifest = parseManifestToml(
			renderManifestToml({
				applicationId: fake.applicationId,
				storagePath: ":memory:",
				guilds: [{ id: guildId, name: "Workshop", policy: "shared" }],
			}),
			{ env: { DISCORD_BOT_TOKEN: fake.botToken, DISCORD_PUBLIC_KEY: pubHex } },
		);
		const core = new DiscordStore(":memory:");
		cleanups.push(() => core.close());
		const control = new ControlStore(core);
		const rest = new DiscordRestClient({
			apiBase: "https://discord.com/api/v10",
			botToken: fake.botToken,
			applicationId: fake.applicationId,
			fetchImpl: fake.fetchImpl,
		});
		const consent = new BotConsentController(manifest, control, rest, buildProvenance(process.cwd()));
		const gw = new DiscordGatewayClient({ manifest, control, rest, consent });

		// Reproduce runtime.ts startup when bot.toml came from `setup --guild ID:shared:Workshop`
		for (const gm of manifest.guilds) {
			control.allowGuild(gm.id);
			control.ensureGuildControl({ guildId: gm.id, policy: gm.policy, name: gm.name ?? null });
		}
		expect(control.guildControl(guildId)?.state).toBe("pending");
		expect(control.guildControl(guildId)?.noticeMessageId).toBeNull();

		// First GUILD_CREATE must post the Review channels notice immediately!
		await gw["handleDispatch"]("GUILD_CREATE", {
			id: guildId,
			name: "Workshop",
			owner_id: ownerId,
			roles: fake.roles.get(guildId) ?? [],
			channels: [fake.channels.get(chId)!],
			threads: [],
			members: [],
		}, false);

		const afterFirst = control.guildControl(guildId)!;
		expect(afterFirst.state).toBe("pending");
		expect(afterFirst.noticeChannelId).toBe(chId);
		expect(afterFirst.noticeMessageId).not.toBeNull();
		const noticesAfterFirst = (fake.messages.get(chId) ?? []).filter((m) => m.id === afterFirst.noticeMessageId);
		expect(noticesAfterFirst).toHaveLength(1);
		expect(JSON.stringify(noticesAfterFirst[0])).toContain("du:review");

		// Second GUILD_CREATE (reconnect) must NOT post a duplicate notice
		await gw["handleDispatch"]("GUILD_CREATE", {
			id: guildId,
			name: "Workshop",
			owner_id: ownerId,
			roles: fake.roles.get(guildId) ?? [],
			channels: [fake.channels.get(chId)!],
			threads: [],
			members: [],
		}, false);
		expect(control.guildControl(guildId)?.noticeMessageId).toBe(afterFirst.noticeMessageId);
		expect((fake.messages.get(chId) ?? []).length).toBe(1);
	});
});
