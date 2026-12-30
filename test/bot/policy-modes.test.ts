import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Perm } from "../../src/permissions.ts";
import { ChannelType } from "../../src/snowflake.ts";
import { DiscordStore } from "../../src/store.ts";
import { createHttpHandler } from "../../src/api/server.ts";
import { runCli } from "../../src/bot/cli.ts";
import { BotConsentController } from "../../src/bot/consent.ts";
import { ACTIVE, ControlStore, WITHHOLD } from "../../src/bot/control-store.ts";
import { DiscordRestClient } from "../../src/bot/discord-rest.ts";
import { buildProvenance } from "../../src/bot/digest.ts";
import { DiscordGatewayClient } from "../../src/bot/gateway.ts";
import { parseManifestToml, renderManifestToml } from "../../src/bot/manifest.ts";
import { FakeDiscord } from "./fake-discord.ts";

const cleanups: Array<() => void> = [];

afterEach(() => {
	while (cleanups.length) cleanups.pop()!();
});

function makeTempDb(): { dir: string; dbPath: string } {
	const dir = mkdtempSync(join(tmpdir(), "discord-bot-modes-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	return { dir, dbPath: join(dir, "bot.db") };
}

function scanDisk(dbPath: string, needleStr: string): number {
	const needle = Buffer.from(needleStr, "utf8");
	let count = 0;
	for (const suffix of ["", "-wal", "-shm"]) {
		const p = `${dbPath}${suffix}`;
		if (!existsSync(p)) continue;
		const buf = readFileSync(p);
		if (buf.indexOf(needle) !== -1) count++;
	}
	return count;
}

describe("Guild Policy Modes — Open (1:1 live), Opt-Out (admin-settable), 3-Way Delete Policy, Composable Config", () => {
	test("open policy (two-person 1:1 live mode): zero-ceremony activation, live zero-delay read-through, channel permissions still enforced", async () => {
		const { dbPath } = makeTempDb();
		const fake = new FakeDiscord();
		const pubHex = await fake.initKeys();
		const guildId = "250000000000000001";
		const hostId = "350000000000000001";
		const partnerId = "350000000000000002";
		const chPublic = "450000000000000001";
		const chPrivate = "450000000000000002";

		fake.addUser({ id: hostId, username: "host", global_name: "Host" });
		fake.addUser({ id: partnerId, username: "partner", global_name: "Partner" });
		fake.addGuild({ id: guildId, name: "Two Builders", ownerId: hostId });
		fake.addMember(guildId, hostId, []);
		fake.addMember(guildId, partnerId, []);
		fake.addChannel({ id: chPublic, guild_id: guildId, type: ChannelType.GUILD_TEXT, name: "workbench" });
		fake.addChannel({
			id: chPrivate,
			guild_id: guildId,
			type: ChannelType.GUILD_TEXT,
			name: "owner-only",
			permission_overwrites: [
				{ id: guildId, type: 0, allow: "0", deny: Perm.VIEW_CHANNEL.toString() },
				{ id: fake.botUser.id, type: 1, allow: (Perm.VIEW_CHANNEL | Perm.READ_MESSAGE_HISTORY).toString(), deny: "0" },
			],
		});

		const m1 = fake.addMessage({ channel_id: chPublic, author_id: partnerId, content: "Zero-delay live message before any backfill" });
		const mPriv = fake.addMessage({ channel_id: chPrivate, author_id: hostId, content: "OWNER_ONLY_SECRET_NOTE" });

		const manifest = parseManifestToml(
			renderManifestToml({
				applicationId: fake.applicationId,
				storagePath: dbPath,
				publicUrl: "https://bot.example.test",
				guilds: [{ id: guildId, name: "Two Builders", policy: "open" }],
			}),
			{ env: { DISCORD_BOT_TOKEN: fake.botToken, DISCORD_PUBLIC_KEY: pubHex } },
		);

		expect(manifest.guilds[0]!.policy).toMatchObject({
			mode: "open",
			memberMode: "all",
			deletePolicy: "hide",
			requireManagerConfirmation: false,
			autoConfirmChannels: true,
			liveReadThrough: true,
		});

		const core = new DiscordStore(dbPath);
		cleanups.push(() => core.close());
		const control = new ControlStore(core);
		const rest = new DiscordRestClient({ apiBase: "https://discord.com/api/v10", botToken: fake.botToken, applicationId: fake.applicationId, fetchImpl: fake.fetchImpl });
		const provenance = buildProvenance(process.cwd());
		const consent = new BotConsentController(manifest, control, rest, provenance);
		const handler = createHttpHandler({ manifest, control, rest, consent, provenance });

		// Auto-activates on join without pending notice ceremony
		const ctrl = await consent.handleGuildJoin(guildId, hostId);
		expect(ctrl?.state).toBe(ACTIVE);
		expect(ctrl?.channels.has(chPublic)).toBe(true);

		// Notice: NO reconcileGuild was run yet — querying immediately still returns m1 live with zero delay!
		const partnerKey = control.issueKey(partnerId, guildId, "partner");
		const hostKey = control.issueKey(hostId, guildId, "host");

		const liveRes = await handler(new Request(`https://bot.example.test/v1/channels/${chPublic}/messages`, { headers: { authorization: `Bearer ${partnerKey}` } }));
		expect(liveRes.status).toBe(200);
		const liveData = (await liveRes.json()) as { messages: { id: string; content: string }[] };
		expect(liveData.messages.some((m) => m.id === m1.id && m.content === "Zero-delay live message before any backfill")).toBe(true);

		// Open single message live before backfill too
		const openRes = await handler(new Request(`https://bot.example.test/v1/channels/${chPublic}/messages/${m1.id}`, { headers: { authorization: `Bearer ${partnerKey}` } }));
		expect(openRes.status).toBe(200);
		expect(JSON.stringify(await openRes.json())).toContain("Zero-delay live message");

		// Discord channel-level permissions are STILL enforced fail-closed: Partner cannot read owner-only channel!
		const deniedRes = await handler(new Request(`https://bot.example.test/v1/channels/${chPrivate}/messages`, { headers: { authorization: `Bearer ${partnerKey}` } }));
		expect(deniedRes.status).toBe(403);
		// Host CAN read owner-only channel live before backfill!
		const ownerRes = await handler(new Request(`https://bot.example.test/v1/channels/${chPrivate}/messages`, { headers: { authorization: `Bearer ${hostKey}` } }));
		expect(ownerRes.status).toBe(200);
		expect(JSON.stringify(await ownerRes.json())).toContain(mPriv.content!);
	});

	test("opt-out policy (community mode): channel permissions baseline, included by default, self opt-out AND admin-set opt-out erase to 0 bytes, admin cannot override self opt-out, live bot-permission revocation unconfirms channel", async () => {
		const { dir, dbPath } = makeTempDb();
		const fake = new FakeDiscord();
		const pubHex = await fake.initKeys();
		const guildId = "250000000000000002";
		const adminId = "350000000000000010";
		const memberA = "350000000000000011";
		const memberB = "350000000000000012";
		const chAllowed = "450000000000000010";
		const chBotBlocked = "450000000000000011";

		fake.addUser({ id: adminId, username: "admin", global_name: "Admin" });
		fake.addUser({ id: memberA, username: "membera", global_name: "Member A" });
		fake.addUser({ id: memberB, username: "memberb", global_name: "Member B" });
		fake.addGuild({ id: guildId, name: "Community Server", ownerId: adminId });
		fake.addMember(guildId, adminId, []);
		fake.addMember(guildId, memberA, []);
		fake.addMember(guildId, memberB, []);
		fake.addChannel({ id: chAllowed, guild_id: guildId, type: ChannelType.GUILD_TEXT, name: "general" });
		fake.addChannel({
			id: chBotBlocked,
			guild_id: guildId,
			type: ChannelType.GUILD_TEXT,
			name: "bot-cannot-see",
			permission_overwrites: [{ id: fake.botUser.id, type: 1, allow: "0", deny: Perm.VIEW_CHANNEL.toString() }],
		});

		const mA = fake.addMessage({ channel_id: chAllowed, author_id: memberA, content: "CANARY_MEMBER_A_OPT_OUT_111" });
		const mB = fake.addMessage({ channel_id: chAllowed, author_id: memberB, content: "CANARY_MEMBER_B_ADMIN_OPT_OUT_222" });
		fake.addMessage({ channel_id: chBotBlocked, author_id: memberA, content: "CANARY_BOT_BLOCKED_CHANNEL_333" });

		// Verify CLI setup supports opt-out + --delete-policy erase
		const cfgPath = join(dir, "community.toml");
		expect(
			await runCli([
				"setup",
				"--out",
				cfgPath,
				"--app-id",
				fake.applicationId,
				"--storage",
				dbPath,
				"--guild",
				`${guildId}:opt-out:Community Server`,
				"--delete-policy",
				"erase",
			]),
		).toBe(0);
		const manifest = parseManifestToml(readFileSync(cfgPath, "utf8"), {
			env: { DISCORD_BOT_TOKEN: fake.botToken, DISCORD_PUBLIC_KEY: pubHex },
		});

		expect(manifest.guilds[0]!.policy).toMatchObject({
			mode: "opt-out",
			memberMode: "opt-out",
			deletePolicy: "erase",
			allowAdminOptOut: true,
		});

		const core = new DiscordStore(dbPath);
		cleanups.push(() => core.close());
		const control = new ControlStore(core);
		const rest = new DiscordRestClient({ apiBase: "https://discord.com/api/v10", botToken: fake.botToken, applicationId: fake.applicationId, fetchImpl: fake.fetchImpl });
		const provenance = buildProvenance(process.cwd());
		const consent = new BotConsentController(manifest, control, rest, provenance);
		const gw = new DiscordGatewayClient({ manifest, control, rest, consent });
		const handler = createHttpHandler({ manifest, control, rest, consent, provenance });

		const ctrl = await consent.handleGuildJoin(guildId, adminId);
		expect(ctrl?.state).toBe(ACTIVE);
		expect(ctrl?.channels.has(chAllowed)).toBe(true);
		expect(ctrl?.channels.has(chBotBlocked)).toBe(false); // Channel-level permission baseline!

		await gw.reconcileGuild(guildId);
		core.checkpoint();
		expect(scanDisk(dbPath, "CANARY_MEMBER_A_OPT_OUT_111")).toBeGreaterThan(0);
		expect(scanDisk(dbPath, "CANARY_MEMBER_B_ADMIN_OPT_OUT_222")).toBeGreaterThan(0);
		expect(scanDisk(dbPath, "CANARY_BOT_BLOCKED_CHANNEL_333")).toBe(0);

		// Non-manager (memberA) CANNOT opt out memberB!
		const forbiddenAdminOptOut = await consent.handleInteraction({
			id: "optout-unauth-1",
			type: 2,
			guild_id: guildId,
			member: { user: { id: memberA } },
			data: { name: "opt-out", options: [{ name: "user", value: memberB }] },
		});
		expect(JSON.stringify(forbiddenAdminOptOut)).toContain("Only a server manager");
		expect(control.choiceOf(guildId, memberB)).toBeNull();

		// Admin CAN opt out memberB -> erases memberB to 0 bytes on disk!
		const adminOptOut = await consent.handleInteraction({
			id: "optout-admin-1",
			type: 2,
			guild_id: guildId,
			member: { user: { id: adminId } },
			data: { name: "opt-out", options: [{ name: "user", value: memberB }] },
		});
		expect(JSON.stringify(adminOptOut)).toContain("opted out");
		expect(control.choiceOf(guildId, memberB)).toBe(WITHHOLD);
		expect(scanDisk(dbPath, "CANARY_MEMBER_B_ADMIN_OPT_OUT_222")).toBe(0);

		// MemberA opts THEMSELVES out -> erases memberA to 0 bytes on disk!
		const selfOptOut = await consent.handleInteraction({
			id: "optout-self-1",
			type: 2,
			guild_id: guildId,
			member: { user: { id: memberA } },
			data: { name: "opt-out" },
		});
		expect(JSON.stringify(selfOptOut)).toContain("opted out");
		expect(scanDisk(dbPath, "CANARY_MEMBER_A_OPT_OUT_111")).toBe(0);

		// Admin CANNOT override memberA's own self-opt-out via /opt-in user:memberA!
		const overrideAttempt = await consent.handleInteraction({
			id: "optin-override-1",
			type: 2,
			guild_id: guildId,
			member: { user: { id: adminId } },
			data: { name: "opt-in", options: [{ name: "user", value: memberA }] },
		});
		expect(JSON.stringify(overrideAttempt)).toContain("themselves");
		expect(control.choiceOf(guildId, memberA)).toBe(WITHHOLD);

		// Admin CAN clear their own admin-set opt-out for memberB!
		const clearAdminOptOut = await consent.handleInteraction({
			id: "optin-admin-clear-1",
			type: 2,
			guild_id: guildId,
			member: { user: { id: adminId } },
			data: { name: "opt-in", options: [{ name: "user", value: memberB }] },
		});
		expect(JSON.stringify(clearAdminOptOut)).toContain("included");
		expect(control.choiceOf(guildId, memberB)).not.toBe(WITHHOLD);

		// API read sees neither opted-out memberA's message nor bot-blocked channel!
		const adminKey = control.issueKey(adminId, guildId, "admin");
		const res = await handler(new Request(`https://bot.example.test/v1/channels/${chAllowed}/messages`, { headers: { authorization: `Bearer ${adminKey}` } }));
		const body = await res.text();
		expect(body).not.toContain("CANARY_MEMBER_A_OPT_OUT_111");

		// Live CHANNEL_UPDATE revoking bot VIEW_CHANNEL immediately unconfirms chAllowed!
		const deniedOverwrites = [{ id: fake.botUser.id, type: 1 as const, allow: "0", deny: Perm.VIEW_CHANNEL.toString() }];
		fake.setChannelOverwrites(chAllowed, deniedOverwrites);
		await (gw as unknown as { handleDispatch: (t: string, d: Record<string, unknown>, gap: boolean) => Promise<void> }).handleDispatch(
			"CHANNEL_UPDATE",
			{ ...fake.channels.get(chAllowed)!, permission_overwrites: deniedOverwrites },
			false,
		);
		expect(control.guildControl(guildId)?.channels.has(chAllowed)).toBe(false);
		expect(mA.id).toBeTruthy();
		expect(mB.id).toBeTruthy();
	});

	test("3-way configurable delete_policy: hide (default: removed from model context, private edit+delete history kept), mark ([deleted] marker + private history), erase (0 bytes on disk)", async () => {
		const cases = ["hide", "mark", "erase"] as const;
		for (const deletePolicy of cases) {
			const { dbPath } = makeTempDb();
			const fake = new FakeDiscord();
			const pubHex = await fake.initKeys();
			const guildId = "250000000000000030";
			const ownerId = "350000000000000030";
			const memberId = "350000000000000031";
			const chId = "450000000000000030";

			fake.addUser({ id: ownerId, username: "owner", global_name: "Owner" });
			fake.addUser({ id: memberId, username: "writer", global_name: "Writer" });
			fake.addGuild({ id: guildId, name: `Del-${deletePolicy}`, ownerId });
			fake.addMember(guildId, ownerId, []);
			fake.addMember(guildId, memberId, []);
			fake.addChannel({ id: chId, guild_id: guildId, type: ChannelType.GUILD_TEXT, name: "chat" });

			const origCanary = `CANARY_DEL_ORIG_${deletePolicy}_991`;
			const editCanary = `CANARY_DEL_EDIT_${deletePolicy}_992`;
			const keptCanary = `CANARY_KEPT_${deletePolicy}_993`;
			const mKeep = fake.addMessage({ channel_id: chId, author_id: memberId, content: keptCanary });
			const mDel = fake.addMessage({ channel_id: chId, author_id: memberId, content: origCanary });

			const manifest = parseManifestToml(
				`
schema = "discord-bot/v1"
[bot]
application_id = "${fake.applicationId}"
bot_token_env = "DISCORD_BOT_TOKEN"
public_key_env = "DISCORD_PUBLIC_KEY"
discord_gateway_url = "${fake.startGatewayServer()}"
[storage]
path = "${dbPath}"
[[guilds]]
id = "${guildId}"
name = "Del-${deletePolicy}"
policy = "open"
delete_policy = "${deletePolicy}"
`,
				{ env: { DISCORD_BOT_TOKEN: fake.botToken, DISCORD_PUBLIC_KEY: pubHex } },
			);
			cleanups.push(() => fake.stopGatewayServer());

			const core = new DiscordStore(dbPath);
			cleanups.push(() => core.close());
			const control = new ControlStore(core);
			const rest = new DiscordRestClient({ apiBase: "https://discord.com/api/v10", botToken: fake.botToken, applicationId: fake.applicationId, fetchImpl: fake.fetchImpl });
			const provenance = buildProvenance(process.cwd());
			const consent = new BotConsentController(manifest, control, rest, provenance);
			const gw = new DiscordGatewayClient({ manifest, control, rest, consent });
			const handler = createHttpHandler({ manifest, control, rest, consent, provenance });

			await gw.start();
			await gw.waitUntilReady(3000);
			cleanups.push(() => gw.stop());
			await Bun.sleep(80);

			// Edit mDel, then delete mDel live over Gateway!
			fake.editStoredMessage(chId, mDel.id, editCanary, true);
			await Bun.sleep(60);
			fake.deleteStoredMessage(chId, mDel.id, true);
			await Bun.sleep(80);

			const memberKey = control.issueKey(memberId, guildId, "member");
			const ownerKey = control.issueKey(ownerId, guildId, "owner");

			// 1. Default model/API context representation NEVER contains deleted content in any of the 3 modes!
			const msgRes = await handler(new Request(`https://bot.example.test/v1/channels/${chId}/messages`, { headers: { authorization: `Bearer ${memberKey}` } }));
			expect(msgRes.status).toBe(200);
			const msgData = (await msgRes.json()) as { messages: Array<{ id: string; content: string; deleted?: boolean; redacted?: boolean }> };
			const msgJson = JSON.stringify(msgData);
			expect(msgJson).toContain(keptCanary);
			expect(msgJson).not.toContain(origCanary);
			expect(msgJson).not.toContain(editCanary);

			// Search never returns deleted content either
			const searchRes = await handler(new Request(`https://bot.example.test/v1/servers/${guildId}/search?q=${encodeURIComponent(editCanary)}`, { headers: { authorization: `Bearer ${ownerKey}` } }));
			const searchData = (await searchRes.json()) as { hits: unknown[] };
			expect(searchData.hits).toHaveLength(0);

			if (deletePolicy === "hide") {
				// No [deleted] marker in model context!
				expect(msgData.messages.some((m) => m.id === mDel.id)).toBe(false);
				// Private server delete+edit history IS retained for server manager!
				const histRes = await handler(new Request(`https://bot.example.test/v1/channels/${chId}/deleted`, { headers: { authorization: `Bearer ${ownerKey}` } }));
				expect(histRes.status).toBe(200);
				const histText = await histRes.text();
				expect(histText).toContain(origCanary);
				expect(histText).toContain(editCanary);
				// Non-manager CANNOT read private deleted history!
				const nonMgrHist = await handler(new Request(`https://bot.example.test/v1/channels/${chId}/deleted`, { headers: { authorization: `Bearer ${memberKey}` } }));
				expect(nonMgrHist.status).toBe(403);
				// Member withdrawal STILL wipes private deleted history to 0 bytes on disk!
				control.withdrawMember(guildId, memberId, { reason: "test_withdraw" });
				expect(scanDisk(dbPath, origCanary)).toBe(0);
				expect(scanDisk(dbPath, editCanary)).toBe(0);
			} else if (deletePolicy === "mark") {
				// Model context shows explicit [deleted] marker (with zero deleted content)!
				const marker = msgData.messages.find((m) => m.id === mDel.id);
				expect(marker).toBeDefined();
				expect(marker?.content).toBe("[deleted]");
				expect(marker?.deleted).toBe(true);
				// Private server delete+edit history IS retained for server manager!
				const histRes = await handler(new Request(`https://bot.example.test/v1/channels/${chId}/deleted`, { headers: { authorization: `Bearer ${ownerKey}` } }));
				expect(histRes.status).toBe(200);
				const histText = await histRes.text();
				expect(histText).toContain(origCanary);
				expect(histText).toContain(editCanary);
			} else {
				// "erase": completely omitted from context, empty private history, AND 0 bytes on raw disk!
				expect(msgData.messages.some((m) => m.id === mDel.id)).toBe(false);
				const histRes = await handler(new Request(`https://bot.example.test/v1/channels/${chId}/deleted`, { headers: { authorization: `Bearer ${ownerKey}` } }));
				expect(histRes.status).toBe(200);
				const histData = (await histRes.json()) as { deleted: unknown[] };
				expect(histData.deleted).toHaveLength(0);
				expect(scanDisk(dbPath, origCanary)).toBe(0);
				expect(scanDisk(dbPath, editCanary)).toBe(0);
			}
			expect(mKeep.id).toBeTruthy();
		}
	});

	const sharedProvenance = buildProvenance(process.cwd());
	const expectedCoreMode = { shared: "opt_in", open: "open", "opt-out": "opt_out" } as const;
	const expectedCoreDelete = { hide: "retain_hidden", mark: "retain_marked", erase: "physical_erase" } as const;

	for (const mode of ["shared", "open", "opt-out"] as const) {
		for (const deletePolicy of ["hide", "mark", "erase"] as const) {
			test(`reconciled 9-mode matrix (${mode} x ${deletePolicy}): single core archive owner, explicit core policy map, stale-REST protection, and 0-byte erase/exit`, async () => {
				const { dbPath } = makeTempDb();
				const fake = new FakeDiscord();
				const pubHex = await fake.initKeys();
				const guildId = "260000000000000001";
				const ownerId = "360000000000000001";
				const authorId = "360000000000000002";
				const readerId = "360000000000000003";
				const chId = "460000000000000001";

				fake.addUser({ id: ownerId, username: "owner", global_name: "Owner" });
				fake.addUser({ id: authorId, username: "author", global_name: "Author" });
				fake.addUser({ id: readerId, username: "reader", global_name: "Reader" });
				fake.addGuild({ id: guildId, name: `${mode}-${deletePolicy}`, ownerId });
				fake.addMember(guildId, ownerId, []);
				fake.addMember(guildId, authorId, []);
				fake.addMember(guildId, readerId, []);
				fake.addChannel({ id: chId, guild_id: guildId, type: ChannelType.GUILD_TEXT, name: "room" });

				const v1 = `MATRIX_V1_${mode}_${deletePolicy}_771`;
				const v2 = `MATRIX_V2_${mode}_${deletePolicy}_772`;
				const msg = fake.addMessage({ channel_id: chId, author_id: authorId, content: v1 });

				const manifest = parseManifestToml(
					`
schema = "discord-bot/v1"
[bot]
application_id = "${fake.applicationId}"
bot_token_env = "DISCORD_BOT_TOKEN"
public_key_env = "DISCORD_PUBLIC_KEY"
[storage]
path = "${dbPath}"
[[guilds]]
id = "${guildId}"
name = "${mode}-${deletePolicy}"
policy = "${mode}"
delete_policy = "${deletePolicy}"
`,
					{ env: { DISCORD_BOT_TOKEN: fake.botToken, DISCORD_PUBLIC_KEY: pubHex } },
				);

				const core = new DiscordStore(dbPath);
				cleanups.push(() => core.close());
				const control = new ControlStore(core);
				const rest = new DiscordRestClient({ apiBase: "https://discord.com/api/v10", botToken: fake.botToken, applicationId: fake.applicationId, fetchImpl: fake.fetchImpl });
				const consent = new BotConsentController(manifest, control, rest, sharedProvenance);
				const gw = new DiscordGatewayClient({ manifest, control, rest, consent });
				const handler = createHttpHandler({ manifest, control, rest, consent, provenance: sharedProvenance });

				// Single core archive owner: NO duplicate bot_deleted_history table exists
				expect(core.db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'bot_deleted_history'").get()).toBeNull();

				await consent.handleGuildJoin(guildId, ownerId);
				if (mode === "shared") {
					control.activateGuild(guildId, ownerId, [chId], null);
					control.shareMember(control.guildControl(guildId)!, authorId, [chId], { source: "test" });
				}

				// Verify core guilds.settings_json carries explicit 1-to-1 membership_mode + deleted_messages
				const guildRow = core.db.query<{ consent_state: string; settings_json: string | null }, [bigint]>(
					"SELECT consent_state, settings_json FROM guilds WHERE guild_id = ?",
				).get(BigInt(guildId));
				expect(guildRow?.consent_state).toBe("active");
				const coreSettings = JSON.parse(guildRow?.settings_json ?? "{}") as { membership_mode?: string; deleted_messages?: string };
				expect(coreSettings.membership_mode).toBe(expectedCoreMode[mode]);
				expect(coreSettings.deleted_messages).toBe(expectedCoreDelete[deletePolicy]);

				const ownerKey = control.issueKey(ownerId, guildId, "owner");
				const readerKey = control.issueKey(readerId, guildId, "reader");

				// Open mode reads live before gateway/backfill delivery; shared/opt-out wait for ingestion
				const preRes = await handler(new Request(`https://bot.example.test/v1/channels/${chId}/messages`, { headers: { authorization: `Bearer ${readerKey}` } }));
				expect(preRes.status).toBe(200);
				const preData = (await preRes.json()) as { messages: Array<{ content: string }> };
				expect(preData.messages.some((m) => m.content === v1)).toBe(mode === "open");

				// Ingest original via gateway, then edit (even if REST still returned stale v1, liveReadThrough must never roll back v2!), then delete
				const dispatch = (kind: string, payload: object) =>
					(gw as unknown as { handleDispatch: (t: string, d: Record<string, unknown>, gap: boolean) => Promise<void> }).handleDispatch(kind, { ...payload }, false);
				await dispatch("MESSAGE_CREATE", { ...msg, guild_id: guildId });
				await dispatch("MESSAGE_UPDATE", { id: msg.id, channel_id: chId, guild_id: guildId, author: msg.author, content: v2, edited_timestamp: new Date().toISOString() });

				// Positive control before deletion (also tests stale-REST protection when open liveReadThrough runs before fake REST updates!)
				const beforeDel = await handler(new Request(`https://bot.example.test/v1/channels/${chId}/messages`, { headers: { authorization: `Bearer ${readerKey}` } }));
				expect(JSON.stringify(await beforeDel.json())).toContain(v2);
				expect(scanDisk(dbPath, v1)).toBeGreaterThan(0);
				expect(scanDisk(dbPath, v2)).toBeGreaterThan(0);

				// Delete live over Gateway (and remove from FakeDiscord REST)
				fake.deleteStoredMessage(chId, msg.id, false);
				await dispatch("MESSAGE_DELETE", { id: msg.id, channel_id: chId, guild_id: guildId });

				// Default read & search after delete
				const afterRes = await handler(new Request(`https://bot.example.test/v1/channels/${chId}/messages`, { headers: { authorization: `Bearer ${readerKey}` } }));
				expect(afterRes.status).toBe(200);
				const afterData = (await afterRes.json()) as { messages: Array<{ id: string; content: string; deleted?: boolean }> };
				expect(JSON.stringify(afterData)).not.toContain(v1);
				expect(JSON.stringify(afterData)).not.toContain(v2);

				const searchRes = await handler(new Request(`https://bot.example.test/v1/servers/${guildId}/search?q=${encodeURIComponent(v2)}`, { headers: { authorization: `Bearer ${ownerKey}` } }));
				expect(((await searchRes.json()) as { hits: unknown[] }).hits).toHaveLength(0);

				// Ordinary reader is ALWAYS denied manager deleted history
				const deniedHist = await handler(new Request(`https://bot.example.test/v1/channels/${chId}/deleted`, { headers: { authorization: `Bearer ${readerKey}` } }));
				expect(deniedHist.status).toBe(403);

				const mgrHistRes = await handler(new Request(`https://bot.example.test/v1/channels/${chId}/deleted`, { headers: { authorization: `Bearer ${ownerKey}` } }));
				expect(mgrHistRes.status).toBe(200);
				const mgrHist = (await mgrHistRes.json()) as { deleted: Array<{ content: string; edits: Array<{ content: string }> }> };

				if (deletePolicy === "erase") {
					// IMMEDIATE 0-byte physical erasure across .db, -wal, and -shm without extra maintenance!
					expect(afterData.messages).toHaveLength(0);
					expect(mgrHist.deleted).toHaveLength(0);
					expect(core.hasPendingErasureCheckpoint()).toBe(false);
					expect(core.db.query("SELECT 1 FROM message_revisions WHERE message_id = ?").get(BigInt(msg.id))).toBeNull();
					expect(core.db.query("SELECT body_zstd FROM messages WHERE message_id = ?").get(BigInt(msg.id))).toEqual({ body_zstd: null });
					expect(scanDisk(dbPath, v1)).toBe(0);
					expect(scanDisk(dbPath, v2)).toBe(0);
				} else {
					if (deletePolicy === "mark") {
						expect(afterData.messages).toHaveLength(1);
						expect(afterData.messages[0]).toMatchObject({ id: msg.id, content: "[deleted]", deleted: true });
					} else {
						expect(afterData.messages).toHaveLength(0);
					}
					// Single core archive preserves both first & edited revision for verified manager only
					expect(mgrHist.deleted).toHaveLength(1);
					expect(mgrHist.deleted[0]!.content).toBe(v2);
					expect(mgrHist.deleted[0]!.edits.map((e) => e.content)).toEqual([v1, v2]);

					// Author withdrawal / opt-out wipes retained deleted history + revisions + WAL to 0 raw bytes!
					if (mode === "opt-out") {
						control.optOutMember(guildId, authorId, ownerId, { reason: "admin_opt_out" });
						const cl = core.db.query<{ detail_json: string | null }, [bigint, bigint]>(
							"SELECT detail_json FROM change_log WHERE guild_id = ? AND kind = 'author_withdraw' AND author_id = ? ORDER BY seq DESC LIMIT 1",
						).get(BigInt(guildId), BigInt(authorId));
						expect(JSON.parse(cl?.detail_json ?? "{}").set_by).toBe(ownerId);
					} else {
						control.withdrawMember(guildId, authorId, { reason: "exit" });
					}
					expect(core.hasPendingErasureCheckpoint()).toBe(false);
					expect(scanDisk(dbPath, v1)).toBe(0);
					expect(scanDisk(dbPath, v2)).toBe(0);
					const afterExitHist = await handler(new Request(`https://bot.example.test/v1/channels/${chId}/deleted`, { headers: { authorization: `Bearer ${ownerKey}` } }));
					expect(((await afterExitHist.json()) as { deleted: unknown[] }).deleted).toHaveLength(0);
				}
			});
		}
	}

	test("switching an active guild from hide -> erase via setGuildSetting retroactively scrubs retained deleted history and truncates WAL to 0 bytes", async () => {
		const { dbPath } = makeTempDb();
		const fake = new FakeDiscord();
		const pubHex = await fake.initKeys();
		const guildId = "260000000000000099", ownerId = "360000000000000099", authorId = "360000000000000098", chId = "460000000000000099";
		fake.addUser({ id: ownerId, username: "owner" });
		fake.addUser({ id: authorId, username: "author" });
		fake.addGuild({ id: guildId, name: "RetroScrub", ownerId });
		fake.addMember(guildId, ownerId, []);
		fake.addMember(guildId, authorId, []);
		fake.addChannel({ id: chId, guild_id: guildId, type: ChannelType.GUILD_TEXT, name: "chat" });
		const canary = "RETROACTIVE_SWITCH_CANARY_884";
		const msg = fake.addMessage({ channel_id: chId, author_id: authorId, content: canary });
		const manifest = parseManifestToml(
			`schema = "discord-bot/v1"\n[bot]\napplication_id = "${fake.applicationId}"\nbot_token_env = "DISCORD_BOT_TOKEN"\npublic_key_env = "DISCORD_PUBLIC_KEY"\n[storage]\npath = "${dbPath}"\n[[guilds]]\nid = "${guildId}"\npolicy = "open"\ndelete_policy = "hide"\n`,
			{ env: { DISCORD_BOT_TOKEN: fake.botToken, DISCORD_PUBLIC_KEY: pubHex } },
		);
		const core = new DiscordStore(dbPath);
		cleanups.push(() => core.close());
		const control = new ControlStore(core);
		const rest = new DiscordRestClient({ apiBase: "https://discord.com/api/v10", botToken: fake.botToken, applicationId: fake.applicationId, fetchImpl: fake.fetchImpl });
		const consent = new BotConsentController(manifest, control, rest, sharedProvenance);
		const gw = new DiscordGatewayClient({ manifest, control, rest, consent });
		await consent.handleGuildJoin(guildId, ownerId);
		const dispatch = (kind: string, payload: object) =>
			(gw as unknown as { handleDispatch: (t: string, d: Record<string, unknown>, gap: boolean) => Promise<void> }).handleDispatch(kind, { ...payload }, false);
		await dispatch("MESSAGE_CREATE", { ...msg, guild_id: guildId });
		await dispatch("MESSAGE_DELETE", { id: msg.id, channel_id: chId, guild_id: guildId });
		expect(scanDisk(dbPath, canary)).toBeGreaterThan(0);

		control.setGuildSetting(control.guildControl(guildId)!, "deletes", "erase");
		expect(core.hasPendingErasureCheckpoint()).toBe(false);
		expect(scanDisk(dbPath, canary)).toBe(0);
	});
});
