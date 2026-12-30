import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Perm } from "../../src/permissions.ts";
import { ChannelType } from "../../src/snowflake.ts";
import { DiscordStore } from "../../src/store.ts";
import { WIRE_SCHEMA } from "../../src/wire.ts";
import { BotConsentController, verifyDiscordSignature } from "../../src/bot/consent.ts";
import { ACTIVE, ControlStore, PENDING, SHARE, WITHHOLD } from "../../src/bot/control-store.ts";
import { DiscordRestClient } from "../../src/bot/discord-rest.ts";
import { buildProvenance } from "../../src/bot/digest.ts";
import { parseManifestToml, renderManifestToml } from "../../src/bot/manifest.ts";
import { assertValidComponentsV2 } from "./fake-discord.ts";
import { FakeDiscord } from "./fake-discord.ts";

const tempDirs: string[] = [];

function makeTempDb(): { dir: string; dbPath: string } {
	const dir = mkdtempSync(join(tmpdir(), "discord-bot-consent-"));
	tempDirs.push(dir);
	return { dir, dbPath: join(dir, "bot.db") };
}

function scanDiskForToken(dbPath: string, token: string): number {
	const needle = Buffer.from(token, "utf8");
	let total = 0;
	for (const suffix of ["", "-wal", "-shm", ".cols"]) {
		const p = `${dbPath}${suffix}`;
		if (!existsSync(p)) continue;
		const buf = readFileSync(p);
		let idx = 0;
		while ((idx = buf.indexOf(needle, idx)) !== -1) {
			total++;
			idx += needle.length;
		}
	}
	return total;
}

function findCustomIds(node: unknown, out: string[] = []): string[] {
	if (!node || typeof node !== "object") return out;
	if (Array.isArray(node)) {
		for (const item of node) findCustomIds(item, out);
		return out;
	}
	const obj = node as Record<string, unknown>;
	if (typeof obj.custom_id === "string") out.push(obj.custom_id);
	if (Array.isArray(obj.components)) findCustomIds(obj.components, out);
	return out;
}

afterEach(() => {
	while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("Stage 1 — Manifest, One-Press Two-Member Consent, Personal Mode, and Zero-Byte Withdrawal", () => {
	test("manifest rejects inline secrets and compiles personal vs shared policies without special-casing", () => {
		const inlineBad = `
schema = "discord-bot/v1"
[bot]
application_id = "900000000000000001"
bot_token = "never-put-inline"
public_key_env = "PUB"
`;
		expect(() => parseManifestToml(inlineBad, { env: { PUB: "a".repeat(64) } })).toThrow(/must not be embedded inline/);

		const rendered = renderManifestToml({
			applicationId: "900000000000000001",
			storagePath: "/tmp/test.db",
			guilds: [
				{ id: "100000000000000001", name: "Personal Lab", policy: "personal" },
				{ id: "100000000000000002", name: "Shared Club", policy: "shared" },
			],
		});
		const parsed = parseManifestToml(rendered, {
			env: { DISCORD_BOT_TOKEN: "tok", DISCORD_PUBLIC_KEY: "b".repeat(64) },
		});
		expect(parsed.guilds).toHaveLength(2);
		expect(parsed.guilds[0]!.policy).toMatchObject({
			mode: "personal",
			requireManagerConfirmation: false,
			requireMemberOptIn: false,
			autoConfirmChannels: true,
			includeBotMessages: true,
		});
		expect(parsed.guilds[0]!.policy.ownerGrant?.kind).toBe("owner_full");
		expect(parsed.guilds[1]!.policy).toEqual({
			mode: "shared",
			memberMode: "opt-in",
			deletePolicy: "erase",
			requireManagerConfirmation: true,
			requireMemberOptIn: true,
			autoConfirmChannels: false,
			includeBotMessages: false,
			allowAdminOptOut: false,
			liveReadThrough: false,
		});
	});

	test("two-member shared server: zero reads before confirm, one-press Confirm & Share, one-press Share, TOCTOU guard, and verified zero-byte withdrawal", async () => {
		const { dbPath } = makeTempDb();
		const fake = new FakeDiscord();
		const pubHex = await fake.initKeys();

		const guildId = "200000000000000001";
		const aliceId = "300000000000000001"; // owner / manager
		const bobId = "300000000000000002"; // second member (friend)
		const chGeneral = "400000000000000001";
		const chPrivate = "400000000000000002";

		fake.addUser({ id: aliceId, username: "alice", global_name: "Alice" });
		fake.addUser({ id: bobId, username: "bob", global_name: "Bob" });
		fake.addGuild({ id: guildId, name: "Two Friends", ownerId: aliceId });
		fake.addMember(guildId, aliceId, []);
		fake.addMember(guildId, bobId, []);

		// Explicit grant to bot on #general; #private has no bot grant and denies @everyone
		fake.addChannel({
			id: chGeneral,
			guild_id: guildId,
			type: ChannelType.GUILD_TEXT,
			name: "general",
			permission_overwrites: [
				{ id: fake.botUser.id, type: 1, allow: (Perm.VIEW_CHANNEL | Perm.READ_MESSAGE_HISTORY | Perm.SEND_MESSAGES).toString(), deny: "0" },
			],
		});
		fake.addChannel({
			id: chPrivate,
			guild_id: guildId,
			type: ChannelType.GUILD_TEXT,
			name: "private-notes",
			permission_overwrites: [
				{ id: guildId, type: 0, allow: "0", deny: Perm.VIEW_CHANNEL.toString() },
			],
		});
		fake.addMessage({ channel_id: chGeneral, author_id: bobId, content: "early message before confirmation" });

		const manifest = parseManifestToml(
			renderManifestToml({
				applicationId: fake.applicationId,
				storagePath: dbPath,
				guilds: [{ id: guildId, name: "Two Friends", policy: "shared" }],
			}),
			{ env: { DISCORD_BOT_TOKEN: fake.botToken, DISCORD_PUBLIC_KEY: pubHex } },
		);

		const core = new DiscordStore(dbPath);
		const control = new ControlStore(core);
		const rest = new DiscordRestClient({
			apiBase: "https://discord.com/api/v10",
			botToken: fake.botToken,
			applicationId: fake.applicationId,
			fetchImpl: fake.fetchImpl,
		});
		const consent = new BotConsentController(manifest, control, rest, buildProvenance(process.cwd()));

		// 1. Ed25519 signature verification works
		const sampleBody = JSON.stringify({ type: 1 });
		const signedHeaders = await fake.signRequest(sampleBody);
		expect(
			await verifyDiscordSignature(pubHex, signedHeaders["x-signature-ed25519"]!, signedHeaders["x-signature-timestamp"]!, sampleBody),
		).toBe(true);
		expect(
			await verifyDiscordSignature(pubHex, signedHeaders["x-signature-ed25519"]!, signedHeaders["x-signature-timestamp"]!, sampleBody + "x"),
		).toBe(false);

		// 2. Join guild -> pending notice posted; ZERO message reads occurred!
		const joined = await consent.handleGuildJoin(guildId, aliceId);
		expect(joined?.state).toBe(PENDING);
		expect(fake.audit.messageReadsByGuild.get(guildId) ?? 0).toBe(0);
		expect(joined?.noticeChannelId).toBe(chGeneral);
		expect(joined?.noticeMessageId).toBeTruthy();

		// Non-manager cannot review
		const bobReview = await consent.handleInteraction({
			id: "901",
			type: 3,
			guild_id: guildId,
			member: { user: { id: bobId } },
			data: { custom_id: "du:review" },
		});
		expect(JSON.stringify(bobReview)).toContain("Only a server manager");

		// 3. Alice reviews channels -> sees Confirm & share my messages (one-press!)
		const reviewResp = await consent.handleInteraction({
			id: "902",
			type: 3,
			guild_id: guildId,
			member: { user: { id: aliceId } },
			data: { custom_id: "du:review" },
		});
		assertValidComponentsV2(reviewResp.data as Record<string, unknown>);
		const reviewIds = findCustomIds(reviewResp.data);
		const confirmShareId = reviewIds.find((id) => id.startsWith("du:confirm-share:"));
		expect(confirmShareId).toBeTruthy();

		// 4. Alice presses Confirm & share my messages -> active AND Alice is opted in on ONE press!
		const confirmResp = await consent.handleInteraction({
			id: "903",
			type: 3,
			guild_id: guildId,
			member: { user: { id: aliceId } },
			data: { custom_id: confirmShareId },
		});
		assertValidComponentsV2(confirmResp.data as Record<string, unknown>);
		const activeGuild = control.guildControl(guildId)!;
		expect(activeGuild.state).toBe(ACTIVE);
		expect([...activeGuild.channels]).toEqual([chGeneral]);
		expect(control.choiceOf(guildId, aliceId)).toBe(SHARE);
		expect(control.choiceOf(guildId, bobId)).toBeNull();

		// 5. Inspect updated active notice -> has direct one-press Share my messages button!
		const noticeMsg = fake.messages.get(chGeneral)!.find((m) => m.id === activeGuild.noticeMessageId)!;
		const noticeIds = findCustomIds(noticeMsg);
		const quickShareId = noticeIds.find((id) => id.startsWith("du:quick-share:"));
		expect(quickShareId).toBeTruthy();

		// 6. TOCTOU guard: stale fingerprint is rejected cleanly
		const staleResp = await consent.handleInteraction({
			id: "904",
			type: 3,
			guild_id: guildId,
			member: { user: { id: bobId } },
			data: { custom_id: "du:quick-share:0000000000000000" },
		});
		expect(JSON.stringify(staleResp)).toContain("confirmed channels changed");
		expect(control.choiceOf(guildId, bobId)).toBeNull();

		// 7. Bob presses Share my messages directly on the active notice -> ONE PRESS!
		const bobShareResp = await consent.handleInteraction({
			id: "905",
			type: 3,
			guild_id: guildId,
			member: { user: { id: bobId } },
			data: { custom_id: quickShareId },
		});
		assertValidComponentsV2(bobShareResp.data as Record<string, unknown>);
		expect(control.choiceOf(guildId, bobId)).toBe(SHARE);
		expect([...control.consentOf(guildId, bobId)!.channels]).toEqual([chGeneral]);

		// 8. Ingest Bob's rich data with unique canaries across message, edit revision, attachment, URL, forward snapshot, thread title, and wire log!
		const canaries = {
			original: "CANARY_BOB_ORIG_7f9a2c",
			edited: "CANARY_BOB_EDIT_8b3e1d",
			attachment: "CANARY_BOB_FILE_4c6d9e.pdf",
			altText: "CANARY_BOB_ALT_2e1f8a",
			urlToken: "canary-bob-url-9d4a7b",
			forwardText: "CANARY_BOB_FWD_5a8c3f",
			threadTitle: "CANARY_BOB_THREAD_6e2b4d",
		};
		const witness = { id: "bot:gw:test", kind: "bot_gateway" as const, mode: "live" as const };
		const msgId = fake.nextSnowflake();
		const fwdMsgId = fake.nextSnowflake();
		const threadId = fake.nextSnowflake();

		control.appendWireEvents(witness, [
			{
				kind: "channel_upsert",
				id: chGeneral,
				guild_id: guildId,
				channel_type: ChannelType.GUILD_TEXT,
				name: "general",
				observed_at_ms: Date.now(),
			},
			{
				kind: "channel_upsert",
				id: threadId,
				guild_id: guildId,
				channel_type: ChannelType.PUBLIC_THREAD,
				parent_id: chGeneral,
				owner_id: bobId,
				name: canaries.threadTitle,
				observed_at_ms: Date.now(),
			},
			{
				kind: "message_upsert",
				id: msgId,
				channel_id: chGeneral,
				guild_id: guildId,
				author_id: bobId,
				author: { id: bobId, username: "bob", nick: "BobNick" },
				message_type: 0,
				content: `${canaries.original} https://example.org/${canaries.urlToken}`,
				attachments: [{ id: fake.nextSnowflake(), filename: canaries.attachment, description: canaries.altText }],
				observed_at_ms: Date.now(),
			},
			{
				kind: "message_patch",
				id: msgId,
				channel_id: chGeneral,
				guild_id: guildId,
				content: `${canaries.edited} https://example.org/${canaries.urlToken}`,
				edited_at_ms: Date.now() + 1000,
				observed_at_ms: Date.now() + 1000,
			},
			{
				kind: "message_upsert",
				id: fwdMsgId,
				channel_id: chGeneral,
				guild_id: guildId,
				author_id: aliceId,
				message_type: 0,
				content: "Alice forwards Bob's message",
				reference: { kind: "forward", guild_id: guildId, channel_id: chGeneral, message_id: msgId },
				snapshots: [
					{
						index: 0,
						origin_guild_id: guildId,
						origin_channel_id: chGeneral,
						origin_message_id: msgId,
						origin_author_id: bobId,
						content: canaries.forwardText,
					},
				],
				observed_at_ms: Date.now() + 2000,
			},
		]);
		core.checkpoint();
		// Confirm canaries exist on disk BEFORE withdrawal
		expect(scanDiskForToken(dbPath, canaries.edited)).toBeGreaterThan(0);
		expect(scanDiskForToken(dbPath, canaries.threadTitle)).toBeGreaterThan(0);

		// 9. Bob presses Stop sharing -> ALL 7 canaries drop to ZERO raw bytes anywhere on disk!
		const stopResp = await consent.handleInteraction({
			id: "906",
			type: 3,
			guild_id: guildId,
			member: { user: { id: bobId } },
			data: { custom_id: "du:stop-sharing" },
		});
		assertValidComponentsV2(stopResp.data as Record<string, unknown>);
		expect(control.choiceOf(guildId, bobId)).toBe(WITHHOLD);

		for (const [label, token] of Object.entries(canaries)) {
			expect(scanDiskForToken(dbPath, token), `Canary ${label} must have 0 bytes on disk after withdrawal`).toBe(0);
		}
		core.close();
	});

	test("personal policy is purely a manifest line: auto-activates on join without pending ceremony", async () => {
		const { dbPath } = makeTempDb();
		const fake = new FakeDiscord();
		const pubHex = await fake.initKeys();
		const guildId = "200000000000000099";
		const ownerId = "300000000000000099";
		const chNotes = "400000000000000099";

		fake.addUser({ id: ownerId, username: "owner" });
		fake.addGuild({ id: guildId, name: "Personal Server", ownerId });
		fake.addChannel({ id: chNotes, guild_id: guildId, type: ChannelType.GUILD_TEXT, name: "notes" });

		const manifest = parseManifestToml(
			renderManifestToml({
				applicationId: fake.applicationId,
				storagePath: dbPath,
				guilds: [{ id: guildId, name: "Personal Server", policy: "personal" }],
			}),
			{ env: { DISCORD_BOT_TOKEN: fake.botToken, DISCORD_PUBLIC_KEY: pubHex } },
		);

		const core = new DiscordStore(dbPath);
		const control = new ControlStore(core);
		const rest = new DiscordRestClient({
			apiBase: "https://discord.com/api/v10",
			botToken: fake.botToken,
			applicationId: fake.applicationId,
			fetchImpl: fake.fetchImpl,
		});
		const consent = new BotConsentController(manifest, control, rest, buildProvenance(process.cwd()));

		const ctrl = await consent.handleGuildJoin(guildId, ownerId);
		expect(ctrl?.state).toBe(ACTIVE);
		expect(ctrl?.policy.mode).toBe("personal");
		expect([...ctrl!.channels]).toEqual([chNotes]);
		expect(consent.canPersistMessage(guildId, chNotes, null, ownerId, false)).toBe(true);
		expect(consent.canPersistMessage(guildId, chNotes, null, fake.botUser.id, true)).toBe(true);
		core.close();
	});

	test("MANAGE_CHANNELS alone cannot confirm or manage; only Owner, ADMINISTRATOR, or MANAGE_GUILD may", async () => {
		const fake = new FakeDiscord();
		const pubHex = await fake.initKeys();
		const guildId = "200000000000000077";
		const ownerId = "300000000000000071";
		const chMgrId = "300000000000000072";
		const srvMgrId = "300000000000000073";
		const roleChMgr = "500000000000000071";
		const roleSrvMgr = "500000000000000072";
		const chMain = "400000000000000071";

		fake.addUser({ id: ownerId, username: "owner" });
		fake.addUser({ id: chMgrId, username: "chanmgr" });
		fake.addUser({ id: srvMgrId, username: "servermgr" });
		fake.addGuild({ id: guildId, name: "Perm Check", ownerId });
		fake.addRole(guildId, { id: roleChMgr, name: "channel-mod", permissions: Perm.MANAGE_CHANNELS });
		fake.addRole(guildId, { id: roleSrvMgr, name: "server-mod", permissions: Perm.MANAGE_GUILD });
		fake.addMember(guildId, ownerId, []);
		fake.addMember(guildId, chMgrId, [roleChMgr]);
		fake.addMember(guildId, srvMgrId, [roleSrvMgr]);
		fake.addChannel({
			id: chMain,
			guild_id: guildId,
			type: ChannelType.GUILD_TEXT,
			name: "general",
			permission_overwrites: [
				{ id: fake.botUser.id, type: 1, allow: (Perm.VIEW_CHANNEL | Perm.READ_MESSAGE_HISTORY | Perm.SEND_MESSAGES).toString(), deny: "0" },
			],
		});

		const manifest = parseManifestToml(
			renderManifestToml({
				applicationId: fake.applicationId,
				storagePath: ":memory:",
				guilds: [{ id: guildId, name: "Perm Check", policy: "shared" }],
			}),
			{ env: { DISCORD_BOT_TOKEN: fake.botToken, DISCORD_PUBLIC_KEY: pubHex } },
		);

		const core = new DiscordStore(":memory:");
		const control = new ControlStore(core);
		const rest = new DiscordRestClient({
			apiBase: "https://discord.com/api/v10",
			botToken: fake.botToken,
			applicationId: fake.applicationId,
			fetchImpl: fake.fetchImpl,
		});
		const consent = new BotConsentController(manifest, control, rest, buildProvenance(process.cwd()));
		await consent.handleGuildJoin(guildId, ownerId);

		// Member with ONLY MANAGE_CHANNELS is rejected on every manager action!
		for (const customId of ["du:review", "du:manage", "du:pause", "du:remove"]) {
			const res = await consent.handleInteraction({
				id: `deny-${customId}`,
				type: 3,
				guild_id: guildId,
				member: { user: { id: chMgrId } },
				data: { custom_id: customId },
			});
			expect(JSON.stringify(res)).toContain("Only a server manager");
		}
		expect(control.guildControl(guildId)!.state).toBe(PENDING);

		// Member with MANAGE_GUILD CAN review and confirm!
		const reviewRes = await consent.handleInteraction({
			id: "allow-review",
			type: 3,
			guild_id: guildId,
			member: { user: { id: srvMgrId } },
			data: { custom_id: "du:review" },
		});
		assertValidComponentsV2(reviewRes.data as Record<string, unknown>);
		expect(JSON.stringify(reviewRes)).toContain("Review channels");
		core.close();
	});
});
