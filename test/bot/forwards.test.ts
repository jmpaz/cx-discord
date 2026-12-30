import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PrivacyReader } from "../../src/api/reading.ts";
import { BotConsentController } from "../../src/bot/consent.ts";
import { ControlStore, allGuildSettings, toWireConsentSettings } from "../../src/bot/control-store.ts";
import { DiscordRestClient } from "../../src/bot/discord-rest.ts";
import { DiscordGatewayClient } from "../../src/bot/gateway.ts";
import { parseManifestToml, renderManifestToml, type GuildPolicyMode } from "../../src/bot/manifest.ts";
import { buildManagePanel } from "../../src/bot/notice.ts";
import { ChannelType, MessageFlags, MessageType } from "../../src/snowflake.ts";
import { DiscordStore } from "../../src/store.ts";
import { WIRE_SCHEMA, validateWireBatch } from "../../src/wire.ts";
import { FakeDiscord } from "./fake-discord.ts";
import { provenance } from "./offline.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
	while (cleanups.length) cleanups.pop()!();
});

function scanDisk(dbPath: string, needle: string): number {
	const bufNeedle = Buffer.from(needle, "utf8");
	let hits = 0;
	for (const suffix of ["", "-wal", "-shm"]) {
		const p = `${dbPath}${suffix}`;
		if (!existsSync(p)) continue;
		const buf = readFileSync(p);
		let idx = 0;
		while ((idx = buf.indexOf(bufNeedle, idx)) !== -1) {
			hits++;
			idx += bufNeedle.length;
		}
	}
	return hits;
}

const DEST_G = "290000000000000001";
const ORIG_G = "290000000000000002";
const DEST_CH = "490000000000000001";
const ORIG_CH = "490000000000000002";
const OWNER = "390000000000000001";
const ALICE = "390000000000000002"; // sharing member of DEST_G
const BOB = "390000000000000003"; // member of DEST_G (unshared in shared mode, or opted out)
const OUTSIDER = "390000000000000004"; // member of ORIG_G ONLY, NOT a member of DEST_G

async function setupMultiGuild(policy: GuildPolicyMode, dbPath = ":memory:") {
	const fake = new FakeDiscord();
	const pubHex = await fake.initKeys();
	fake.addUser({ id: OWNER, username: "owner", global_name: "Owner" });
	fake.addUser({ id: ALICE, username: "alice", global_name: "Alice" });
	fake.addUser({ id: BOB, username: "bob", global_name: "Bob" });
	fake.addUser({ id: OUTSIDER, username: "outsider", global_name: "Outsider" });

	fake.addGuild({ id: DEST_G, name: "Dest Guild", ownerId: OWNER });
	fake.addMember(DEST_G, OWNER);
	fake.addMember(DEST_G, ALICE);
	fake.addMember(DEST_G, BOB);
	fake.addChannel({ id: DEST_CH, guild_id: DEST_G, name: "dest-room", type: ChannelType.GUILD_TEXT });

	fake.addGuild({ id: ORIG_G, name: "Origin Guild", ownerId: OUTSIDER });
	fake.addMember(ORIG_G, OUTSIDER);
	fake.addMember(ORIG_G, BOB);
	fake.addMember(ORIG_G, ALICE);
	fake.addChannel({ id: ORIG_CH, guild_id: ORIG_G, name: "origin-room", type: ChannelType.GUILD_TEXT });

	const manifest = parseManifestToml(
		renderManifestToml({
			applicationId: fake.applicationId,
			storagePath: dbPath,
			publicUrl: "https://bot.example.test",
			guilds: [
				{ id: DEST_G, name: "Dest Guild", policy },
				{ id: ORIG_G, name: "Origin Guild", policy: "shared" },
			],
		}),
		{ env: { DISCORD_BOT_TOKEN: fake.botToken, DISCORD_PUBLIC_KEY: pubHex } },
	);
	const core = new DiscordStore(dbPath);
	cleanups.push(() => core.close());
	const control = new ControlStore(core);
	const rest = new DiscordRestClient({
		apiBase: "https://discord.com/api/v10",
		botToken: fake.botToken,
		applicationId: fake.applicationId,
		fetchImpl: fake.fetchImpl,
	});
	const consent = new BotConsentController(manifest, control, rest, provenance);
	const gateway = new DiscordGatewayClient({ manifest, control, rest, consent });
	const reader = new PrivacyReader(control, rest, consent);

	control.allowGuild(DEST_G);
	control.allowGuild(ORIG_G);
	await consent.handleGuildJoin(DEST_G, OWNER);
	await consent.handleGuildJoin(ORIG_G, OUTSIDER);
	if (policy === "shared") {
		control.activateGuild(DEST_G, OWNER, [DEST_CH], null);
		control.shareMember(control.guildControl(DEST_G)!, OWNER, [DEST_CH], {});
		control.shareMember(control.guildControl(DEST_G)!, ALICE, [DEST_CH], {});
	}
	// Activate ORIG_G as shared, with OUTSIDER NOT sharing in ORIG_G
	control.activateGuild(ORIG_G, OUTSIDER, [ORIG_CH], null);
	await gateway.reconcileGuild(DEST_G);
	await gateway.reconcileGuild(ORIG_G);
	return { fake, core, control, rest, consent, gateway, reader };
}

describe("outside forwards mirror Discord across every policy", () => {
	for (const policy of ["shared", "opt-out", "open", "personal"] as const) {
		test(`policy=${policy}: shows outside forwards from unknown or non-member authors; redacts only non-consenting/opted-out members of this server`, async () => {
			const h = await setupMultiGuild(policy);
			if (policy !== "shared") {
				// Bob opts out on DEST_G
				h.control.optOutMember(DEST_G, BOB, BOB, { via: "test" });
			}

			// 1. Unknown author (real Discord snapshot shape — no author field)
			const mUnknown = h.fake.addMessage({
				channel_id: DEST_CH,
				author_id: ALICE,
				content: "",
				flags: MessageFlags.HAS_SNAPSHOT,
				message_reference: { type: 1, guild_id: "999999999999999991", channel_id: "999999999999999992", message_id: "999999999999999993" },
				message_snapshots: [{ message: { id: "999999999999999993", channel_id: "999999999999999992", timestamp: new Date().toISOString(), content: "FWD_UNKNOWN_AUTHOR_TOKEN" } }],
			});

			// 2. Known non-member author (OUTSIDER is in ORIG_G and did NOT opt in there, and is NOT a member of DEST_G)
			const mOutsider = h.fake.addMessage({
				channel_id: DEST_CH,
				author_id: ALICE,
				content: "",
				flags: MessageFlags.HAS_SNAPSHOT,
				message_reference: { type: 1, guild_id: ORIG_G, channel_id: ORIG_CH, message_id: "888888888888888801" },
				message_snapshots: [{ message: { id: "888888888888888801", channel_id: ORIG_CH, author: { id: OUTSIDER }, timestamp: new Date().toISOString(), content: "FWD_OUTSIDER_NONMEMBER_TOKEN" } }],
			});

			// 3. Known member of DEST_G who did NOT opt in (shared) or opted out (opt-out/open/personal)
			const mBob = h.fake.addMessage({
				channel_id: DEST_CH,
				author_id: ALICE,
				content: "",
				flags: MessageFlags.HAS_SNAPSHOT,
				message_reference: { type: 1, guild_id: ORIG_G, channel_id: ORIG_CH, message_id: "888888888888888802" },
				message_snapshots: [{ message: { id: "888888888888888802", channel_id: ORIG_CH, author: { id: BOB }, timestamp: new Date().toISOString(), content: "FWD_BLOCKED_MEMBER_TOKEN" } }],
			});

			// 4. Known sharing/included member of DEST_G (ALICE)
			const mAlice = h.fake.addMessage({
				channel_id: DEST_CH,
				author_id: OWNER,
				content: "",
				flags: MessageFlags.HAS_SNAPSHOT,
				message_reference: { type: 1, guild_id: ORIG_G, channel_id: ORIG_CH, message_id: "888888888888888803" },
				message_snapshots: [{ message: { id: "888888888888888803", channel_id: ORIG_CH, author: { id: ALICE }, timestamp: new Date().toISOString(), content: "FWD_CONSENTED_MEMBER_TOKEN" } }],
			});

			await h.gateway.reconcileGuild(DEST_G);

			const caller = { userId: OWNER, guildId: DEST_G };
			const page = await h.reader.readMessages(caller, DEST_CH);
			const byId = new Map(page.messages.map((m) => [m.id, m]));

			expect(byId.get(mUnknown.id)?.forwards[0]?.redacted).toBe(false);
			expect(byId.get(mUnknown.id)?.forwards[0]?.content).toBe("FWD_UNKNOWN_AUTHOR_TOKEN");

			expect(byId.get(mOutsider.id)?.forwards[0]?.redacted).toBe(false);
			expect(byId.get(mOutsider.id)?.forwards[0]?.content).toBe("FWD_OUTSIDER_NONMEMBER_TOKEN");

			expect(byId.get(mBob.id)?.forwards[0]?.redacted).toBe(true);
			expect(JSON.stringify(byId.get(mBob.id))).not.toContain("FWD_BLOCKED_MEMBER_TOKEN");

			expect(byId.get(mAlice.id)?.forwards[0]?.redacted).toBe(false);
			expect(byId.get(mAlice.id)?.forwards[0]?.content).toBe("FWD_CONSENTED_MEMBER_TOKEN");

			// Search hits inside visible outside forwards work, and blocked ones never match
			const hitUnknown = await h.reader.searchGuild(caller, DEST_G, { query: "FWD_UNKNOWN_AUTHOR_TOKEN" });
			expect(hitUnknown.hits.map((x) => x.message.id)).toContain(mUnknown.id);
			const hitOutsider = await h.reader.searchGuild(caller, DEST_G, { query: "FWD_OUTSIDER_NONMEMBER_TOKEN" });
			expect(hitOutsider.hits.map((x) => x.message.id)).toContain(mOutsider.id);
			const hitBlocked = await h.reader.searchGuild(caller, DEST_G, { query: "FWD_BLOCKED_MEMBER_TOKEN" });
			expect(hitBlocked.hits).toHaveLength(0);
		});
	}

	test("edits of a forward update snapshot content and FTS, and /opt-out after the fact erases outside-forwarded words to 0 bytes on disk", async () => {
		const dir = mkdtempSync(join(tmpdir(), "discord-bot-fwd-optout-"));
		const dbPath = join(dir, "bot.db");
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

		const h = await setupMultiGuild("opt-out", dbPath);
		const caller = { userId: OWNER, guildId: DEST_G };

		// Alice forwards Bob's message from ORIG_G into DEST_G (Bob has NOT opted out yet)
		const fwdMsg = h.fake.addMessage({
			channel_id: DEST_CH,
			author_id: ALICE,
			content: "",
			flags: MessageFlags.HAS_SNAPSHOT,
			message_reference: { type: 1, guild_id: ORIG_G, channel_id: ORIG_CH, message_id: "888888888888888901" },
			message_snapshots: [{ message: { id: "888888888888888901", channel_id: ORIG_CH, author: { id: BOB }, timestamp: new Date().toISOString(), content: "BOB_FWD_INITIAL_CANARY https://example.org/bob-fwd" } }],
		});
		await h.gateway.reconcileGuild(DEST_G);

		expect((await h.reader.openMessage(caller, DEST_CH, fwdMsg.id)).message.forwards[0]?.content).toContain("BOB_FWD_INITIAL_CANARY");
		expect((await h.reader.searchGuild(caller, DEST_G, { query: "BOB_FWD_INITIAL_CANARY" })).hits).toHaveLength(1);

		// Live MESSAGE_UPDATE edits the forward's snapshot content
		await h.gateway["handleDispatch"](
			"MESSAGE_UPDATE",
			{
				id: fwdMsg.id,
				channel_id: DEST_CH,
				guild_id: DEST_G,
				author: { id: ALICE, username: "alice" },
				edited_timestamp: new Date(Date.now() + 1000).toISOString(),
				flags: MessageFlags.HAS_SNAPSHOT,
				message_reference: { type: 1, guild_id: ORIG_G, channel_id: ORIG_CH, message_id: "888888888888888901" },
				message_snapshots: [{ message: { id: "888888888888888901", channel_id: ORIG_CH, author: { id: BOB }, timestamp: new Date().toISOString(), content: "BOB_FWD_EDITED_CANARY https://example.org/bob-fwd-v2" } }],
			},
			false,
		);

		expect((await h.reader.openMessage(caller, DEST_CH, fwdMsg.id)).message.forwards[0]?.content).toContain("BOB_FWD_EDITED_CANARY");
		expect((await h.reader.searchGuild(caller, DEST_G, { query: "BOB_FWD_EDITED_CANARY" })).hits).toHaveLength(1);
		expect((await h.reader.searchGuild(caller, DEST_G, { query: "BOB_FWD_INITIAL_CANARY" })).hits).toHaveLength(0);

		h.core.checkpoint();
		expect(scanDisk(dbPath, "BOB_FWD_EDITED_CANARY")).toBeGreaterThan(0);

		// Bob runs /opt-out in DEST_G -> outside forward of Bob's message in DEST_G is erased to 0 raw bytes!
		h.control.optOutMember(DEST_G, BOB, BOB, { via: "slash_opt_out" });
		expect((await h.reader.openMessage(caller, DEST_CH, fwdMsg.id)).message.forwards[0]?.redacted).toBe(true);
		expect((await h.reader.searchGuild(caller, DEST_G, { query: "BOB_FWD_EDITED_CANARY" })).hits).toHaveLength(0);
		expect(scanDisk(dbPath, "BOB_FWD_EDITED_CANARY")).toBe(0);
		expect(scanDisk(dbPath, "bob-fwd-v2")).toBe(0);
	});

	test("reconcile backfill upgrades a previously dropped outside-forward snapshot on an opt-in server", async () => {
		const h = await setupMultiGuild("shared");
		const caller = { userId: OWNER, guildId: DEST_G };

		// Insert a carrier message whose forward snapshot was previously dropped as consent_withheld
		const fwdMsg = h.fake.addMessage({
			channel_id: DEST_CH,
			author_id: ALICE,
			content: "",
			flags: MessageFlags.HAS_SNAPSHOT,
			message_reference: { type: 1, guild_id: "999999999999999991", channel_id: "999999999999999992", message_id: "999999999999999999" },
			message_snapshots: [{ message: { id: "999999999999999999", channel_id: "999999999999999992", timestamp: new Date().toISOString(), content: "RESTORED_BY_BACKFILL_TOKEN" } }],
		});
		h.control.appendWireEvents({ id: "legacy-writer", kind: "bot_gateway", mode: "live" }, [{
			kind: "message_upsert",
			observed_at_ms: Date.now(),
			id: fwdMsg.id,
			channel_id: DEST_CH,
			guild_id: DEST_G,
			author_id: ALICE,
			message_type: 0,
			flags: MessageFlags.HAS_SNAPSHOT,
			sent_at_ms: Date.parse(fwdMsg.timestamp),
			content: "",
			snapshots: [{ index: 0, redacted: "consent_withheld" }],
		}]);

		// Before reconcile: snapshot is redacted
		expect((await h.reader.openMessage(caller, DEST_CH, fwdMsg.id)).message.forwards[0]?.redacted).toBe(true);

		// Normal reconcile backfill brings the snapshot back and indexes it in FTS
		await h.gateway.reconcileGuild(DEST_G);
		expect((await h.reader.openMessage(caller, DEST_CH, fwdMsg.id)).message.forwards[0]?.redacted).toBe(false);
		expect((await h.reader.openMessage(caller, DEST_CH, fwdMsg.id)).message.forwards[0]?.content).toBe("RESTORED_BY_BACKFILL_TOKEN");
		expect((await h.reader.searchGuild(caller, DEST_G, { query: "RESTORED_BY_BACKFILL_TOKEN" })).hits).toHaveLength(1);
	});

	test("legacy forwards setting in settings_json, bot.toml, and server_settings wire events is ignored cleanly", async () => {
		const h = await setupMultiGuild("shared");

		// 1. Existing DB row with legacy settings_json containing "forwards" loads cleanly
		h.core.db.query("UPDATE bot_guild_control SET settings_json = ? WHERE guild_id = ?").run(
			JSON.stringify({ forwards: "outside", names: "shown" }),
			BigInt(DEST_G),
		);
		const ctrl = h.control.guildControl(DEST_G)!;
		const settings = allGuildSettings(ctrl);
		expect(settings.names).toBe("shown");
		expect("forwards" in settings).toBe(false);
		const wireSettings = toWireConsentSettings(settings, ctrl.policy);
		expect("forwards" in wireSettings).toBe(false);

		// Manage panel renders without any Forwards button or mention
		const panelJson = JSON.stringify(buildManagePanel({ guild: ctrl, confirmedCount: 1, sharerCount: 1 }));
		expect(panelJson).not.toContain("du:setting:forwards");
		expect(panelJson).not.toContain("Forwards:");

		// 2. Legacy bot.toml with forwards = "outside" under [[guilds]] parses cleanly
		const legacyToml = `${renderManifestToml({
			applicationId: "990000000000000001",
			storagePath: ":memory:",
			publicUrl: "https://bot.example.test",
			guilds: [{ id: DEST_G, policy: "shared" }],
		})}\nforwards = "outside"\n`;
		const parsed = parseManifestToml(legacyToml, {
			env: { DISCORD_BOT_TOKEN: "tok", DISCORD_PUBLIC_KEY: "00".repeat(32) },
			requireSecrets: true,
		});
		expect(parsed.guilds).toHaveLength(1);

		// 3. Legacy server_settings wire event with forwards field validates and ingests cleanly
		const legacyBatch = validateWireBatch({
			schema: WIRE_SCHEMA,
			witness: { id: "legacy-bot", kind: "bot_gateway", mode: "live" },
			events: [{
				kind: "consent_change",
				observed_at_ms: Date.now(),
				guild_id: DEST_G,
				action: "server_settings",
				settings: { names: "shown", forwards: "outside" },
			}],
		});
		expect(() => h.core.ingestBatch(legacyBatch)).not.toThrow();
		const storedRow = h.core.db.query<{ settings_json: string | null }, [bigint]>(
			"SELECT settings_json FROM guilds WHERE guild_id = ?",
		).get(BigInt(DEST_G));
		expect(JSON.parse(storedRow?.settings_json ?? "{}")).not.toHaveProperty("forwards");
	});

	test("same-guild forward from a hidden channel shows copied content without leaking origin channel metadata, while still enforcing original author consent", async () => {
		const h = await setupMultiGuild("shared");
		const HIDDEN_CH = "490000000000000099";
		const GUEST = "390000000000000099";
		h.fake.addUser({ id: GUEST, username: "guest", global_name: "Guest" });
		h.fake.addMember(DEST_G, GUEST, []);
		h.fake.addChannel({
			id: HIDDEN_CH,
			guild_id: DEST_G,
			type: ChannelType.GUILD_TEXT,
			name: "secret-staff-lounge",
			permission_overwrites: [
				{ id: h.fake.botUser.id, type: 1, allow: (1024n | 65536n).toString(), deny: "0" },
				{ id: GUEST, type: 1, allow: "0", deny: "1024" },
			],
		});
		h.control.activateGuild(DEST_G, OWNER, [DEST_CH, HIDDEN_CH], null);
		const ctrl = h.control.guildControl(DEST_G)!;
		h.control.shareMember(ctrl, ALICE, [DEST_CH, HIDDEN_CH], {});
		// Bob does NOT share in HIDDEN_CH

		const aliceSecret = h.fake.addMessage({ channel_id: HIDDEN_CH, author_id: ALICE, content: "STAFF_SHARED_FORWARD_TOKEN" });
		const bobSecret = h.fake.addMessage({ channel_id: HIDDEN_CH, author_id: BOB, content: "STAFF_UNSHARED_FORWARD_TOKEN" });

		const fwdAlice = h.fake.addMessage({
			channel_id: DEST_CH,
			author_id: ALICE,
			content: "sharing this note",
			flags: MessageFlags.HAS_SNAPSHOT,
			message_reference: { type: 1, guild_id: DEST_G, channel_id: HIDDEN_CH, message_id: aliceSecret.id },
			message_snapshots: [{ message: { ...aliceSecret, author: h.fake.users.get(ALICE)! } }],
		});
		const fwdBob = h.fake.addMessage({
			channel_id: DEST_CH,
			author_id: ALICE,
			content: "forwarding unshared author",
			flags: MessageFlags.HAS_SNAPSHOT,
			message_reference: { type: 1, guild_id: DEST_G, channel_id: HIDDEN_CH, message_id: bobSecret.id },
			message_snapshots: [{ message: { ...bobSecret, author: h.fake.users.get(BOB)! } }],
		});
		await h.gateway.reconcileGuild(DEST_G);

		const guestCaller = { userId: GUEST, guildId: DEST_G };
		const page = await h.reader.readMessages(guestCaller, DEST_CH);
		const byId = new Map(page.messages.map((m) => [m.id, m]));

		// Alice's consented message forwarded from HIDDEN_CH IS visible to Guest, with ZERO hidden channel metadata!
		const shownFwd = byId.get(fwdAlice.id)?.forwards[0];
		expect(shownFwd?.redacted).toBe(false);
		expect(shownFwd?.content).toBe("STAFF_SHARED_FORWARD_TOKEN");
		expect(shownFwd?.origin_channel_id).toBeNull();
		expect(shownFwd?.origin_message_id).toBeNull();
		expect(shownFwd?.origin_channel_name).toBeNull();
		expect(shownFwd?.origin_place).toBeNull();
		expect(shownFwd?.origin_ref).toBeNull();
		expect(JSON.stringify(page)).not.toContain(HIDDEN_CH);
		expect(JSON.stringify(page)).not.toContain("secret-staff-lounge");
		expect(JSON.stringify(page)).not.toContain(aliceSecret.id);

		// Search matches the visible forwarded copy without leaking hidden origin metadata
		const searchHit = await h.reader.searchGuild(guestCaller, DEST_G, { query: "STAFF_SHARED_FORWARD_TOKEN" });
		expect(searchHit.hits.map((x) => x.message.id)).toEqual([fwdAlice.id]);
		expect(JSON.stringify(searchHit)).not.toContain(HIDDEN_CH);
		expect(JSON.stringify(searchHit)).not.toContain("secret-staff-lounge");

		// Bob did NOT opt in -> Bob's forwarded message stays redacted!
		expect(byId.get(fwdBob.id)?.forwards[0]?.redacted).toBe(true);
		expect(JSON.stringify(page)).not.toContain("STAFF_UNSHARED_FORWARD_TOKEN");

		// If Alice later withdraws (/opt-out), the forwarded copy disappears immediately
		h.control.withdrawMember(DEST_G, ALICE, { via: "slash_stop" });
		const afterWithdraw = await h.reader.readMessages(guestCaller, DEST_CH);
		expect(JSON.stringify(afterWithdraw)).not.toContain("STAFF_SHARED_FORWARD_TOKEN");
	});

	test("same-guild forward without inline author resolves via live REST and redacts on every policy if author cannot be resolved", async () => {
		for (const policy of ["shared", "opt-out", "open", "personal"] as const) {
			const h = await setupMultiGuild(policy);
			if (policy !== "shared") h.control.optOutMember(DEST_G, BOB, BOB, { via: "test" });
			const OTHER_CH = "490000000000000077";
			// Add another channel in DEST_G that is NOT confirmed (so origin is NOT in local SQLite messages table, forcing live REST lookup!)
			h.fake.addChannel({
				id: OTHER_CH,
				guild_id: DEST_G,
				type: ChannelType.GUILD_TEXT,
				name: "unconfirmed-side",
				permission_overwrites: [{ id: h.fake.botUser.id, type: 1, allow: (1024n | 65536n).toString(), deny: "0" }],
			});
			if (policy === "shared") {
				h.control.activateGuild(DEST_G, OWNER, [DEST_CH, OTHER_CH], null);
				h.control.shareMember(h.control.guildControl(DEST_G)!, ALICE, [DEST_CH, OTHER_CH], {});
			}

			// Origin messages in OTHER_CH (never ingested into local DB when we only reconcile DEST_CH)
			const origAlice = h.fake.addMessage({ channel_id: OTHER_CH, author_id: ALICE, content: "LIVE_RESOLVED_ALICE_MSG" });
			const origBob = h.fake.addMessage({ channel_id: OTHER_CH, author_id: BOB, content: "LIVE_RESOLVED_BOB_MSG" });

			// Real Discord wire shape: message_snapshots[].message OMITS author!
			const fwdAlice = h.fake.addMessage({
				channel_id: DEST_CH,
				author_id: ALICE,
				content: "",
				flags: MessageFlags.HAS_SNAPSHOT,
				message_reference: { type: 1, guild_id: DEST_G, channel_id: OTHER_CH, message_id: origAlice.id },
				message_snapshots: [{ message: { id: origAlice.id, channel_id: OTHER_CH, timestamp: origAlice.timestamp, content: "LIVE_RESOLVED_ALICE_MSG" } }],
			});
			const fwdBob = h.fake.addMessage({
				channel_id: DEST_CH,
				author_id: ALICE,
				content: "",
				flags: MessageFlags.HAS_SNAPSHOT,
				message_reference: { type: 1, guild_id: DEST_G, channel_id: OTHER_CH, message_id: origBob.id },
				message_snapshots: [{ message: { id: origBob.id, channel_id: OTHER_CH, timestamp: origBob.timestamp, content: "LIVE_RESOLVED_BOB_MSG" } }],
			});
			// Unresolvable same-guild forward (origin message deleted / missing on Discord)
			const fwdMissing = h.fake.addMessage({
				channel_id: DEST_CH,
				author_id: ALICE,
				content: "",
				flags: MessageFlags.HAS_SNAPSHOT,
				message_reference: { type: 1, guild_id: DEST_G, channel_id: OTHER_CH, message_id: "999999999999999888" },
				message_snapshots: [{ message: { id: "999999999999999888", channel_id: OTHER_CH, timestamp: new Date().toISOString(), content: "UNRESOLVABLE_SAME_GUILD_MSG" } }],
			});

			// Only reconcile DEST_CH so OTHER_CH is NOT in local SQLite — resolution MUST happen via live REST!
			await h.gateway.reconcileGuild(DEST_G, { onlyChannels: [DEST_CH] });

			const caller = { userId: OWNER, guildId: DEST_G };
			const page = await h.reader.readMessages(caller, DEST_CH);
			const byId = new Map(page.messages.map((m) => [m.id, m]));

			// Alice's author was resolved live via REST -> shown!
			expect(byId.get(fwdAlice.id)?.forwards[0]?.redacted).toBe(false);
			expect(byId.get(fwdAlice.id)?.forwards[0]?.content).toBe("LIVE_RESOLVED_ALICE_MSG");
			expect(byId.get(fwdAlice.id)?.forwards[0]?.origin_author_id).toBe(ALICE);

			// Bob's author was resolved live via REST -> Bob is unshared (shared) or opted out (opt-out/open/personal) -> redacted!
			expect(byId.get(fwdBob.id)?.forwards[0]?.redacted).toBe(true);
			expect(JSON.stringify(byId.get(fwdBob.id))).not.toContain("LIVE_RESOLVED_BOB_MSG");

			// Unresolvable same-guild forward -> redacted on EVERY policy!
			expect(byId.get(fwdMissing.id)?.forwards[0]?.redacted).toBe(true);
			expect(JSON.stringify(byId.get(fwdMissing.id))).not.toContain("UNRESOLVABLE_SAME_GUILD_MSG");
		}
	});

	test("cross-channel Discord parity: private THREAD_CREATED hidden from non-members, opted-out thread title redacted on open/personal, link embed-title mentions sanitized, and forward search snippets never leak redacted forwards", async () => {
		const h = await setupMultiGuild("open");
		h.control.optOutMember(DEST_G, BOB, BOB, { via: "test" });
		const GUEST = "390000000000000091";
		const PRIV_TH = "490000000000000091";
		const PUB_TH = "490000000000000092";
		h.fake.addUser({ id: GUEST, username: "guest", global_name: "Guest" });
		h.fake.addMember(DEST_G, GUEST, []);
		// Private thread owned by Alice; Guest is NOT a member
		h.fake.addChannel({
			id: PRIV_TH,
			guild_id: DEST_G,
			type: ChannelType.PRIVATE_THREAD,
			parent_id: DEST_CH,
			owner_id: ALICE,
			name: "SECRET_PRIVATE_THREAD_NAME_42",
		});
		h.fake.addThreadMember(PRIV_TH, ALICE);
		h.fake.addThreadMember(PRIV_TH, OWNER);
		// Public thread owned by Bob (who is opted out in setupMultiGuild("open")!)
		h.fake.addChannel({
			id: PUB_TH,
			guild_id: DEST_G,
			type: ChannelType.PUBLIC_THREAD,
			parent_id: DEST_CH,
			owner_id: BOB,
			name: "OPTED_OUT_BOB_THREAD_TITLE",
		});

		// THREAD_CREATED system message in DEST_CH pointing to the private thread
		const privCreated = h.fake.addMessage({
			channel_id: DEST_CH,
			author_id: ALICE,
			type: MessageType.THREAD_CREATED,
			content: "SECRET_PRIVATE_THREAD_NAME_42",
			message_reference: { guild_id: DEST_G, channel_id: PRIV_TH },
		});
		// Message with an embed title mentioning opted-out Bob, linked from another message
		const embedTarget = h.fake.addMessage({
			channel_id: DEST_CH,
			author_id: ALICE,
			content: "",
			embeds: [{ title: `Note for <@${BOB}> on budget` }],
		});
		const linkMsg = h.fake.addMessage({
			channel_id: DEST_CH,
			author_id: ALICE,
			content: `See https://discord.com/channels/${DEST_G}/${DEST_CH}/${embedTarget.id}`,
		});
		await h.gateway.reconcileGuild(DEST_G);

		const guestCaller = { userId: GUEST, guildId: DEST_G };
		const ownerCaller = { userId: OWNER, guildId: DEST_G };

		// 1. Guest (non-member of PRIV_TH) does NOT see THREAD_CREATED or its private title in readMessages, openMessage, search, or wire!
		const guestPage = await h.reader.readMessages(guestCaller, DEST_CH);
		expect(guestPage.messages.some((m) => m.id === privCreated.id)).toBe(false);
		expect(JSON.stringify(guestPage)).not.toContain("SECRET_PRIVATE_THREAD_NAME_42");
		await expect(h.reader.openMessage(guestCaller, DEST_CH, privCreated.id)).rejects.toThrow();
		const guestSearch = await h.reader.searchGuild(guestCaller, DEST_G, { query: "SECRET_PRIVATE_THREAD_NAME_42" });
		expect(guestSearch.hits).toHaveLength(0);
		const guestWire = await h.reader.readWire(guestCaller, { guildId: DEST_G });
		expect(JSON.stringify(guestWire)).not.toContain("SECRET_PRIVATE_THREAD_NAME_42");

		// Owner (member of PRIV_TH) DOES see THREAD_CREATED!
		const ownerPage = await h.reader.readMessages(ownerCaller, DEST_CH);
		expect(ownerPage.messages.some((m) => m.id === privCreated.id)).toBe(true);

		// 2. Public thread owned by opted-out Bob has its title redacted even on policy="open"!
		const channels = await h.reader.listChannels(guestCaller, DEST_G);
		const bobThread = channels.channels.find((c) => c.id === PUB_TH);
		expect(bobThread).toBeDefined();
		expect(bobThread?.name).toBe("[redacted]");
		expect(JSON.stringify(channels)).not.toContain("OPTED_OUT_BOB_THREAD_TITLE");

		// 3. Link preview excerpt from embed title rewrites opted-out Bob's mention!
		const openedLink = await h.reader.openMessage(guestCaller, DEST_CH, linkMsg.id);
		expect(openedLink.message.rendered_content).not.toContain(`<@${BOB}>`);
	});

	test("VIEW_CHANNEL without READ_MESSAGE_HISTORY shows channel name in lists and mentions while denying message history", async () => {
		const h = await setupMultiGuild("open");
		const GUEST = "390000000000000095";
		const NO_HIST_CH = "490000000000000095";
		const NO_VIEW_CH = "490000000000000096";
		h.fake.addUser({ id: GUEST, username: "guest", global_name: "Guest" });
		h.fake.addMember(DEST_G, GUEST, []);
		h.fake.addChannel({
			id: NO_HIST_CH,
			guild_id: DEST_G,
			type: ChannelType.GUILD_TEXT,
			name: "announcements-live-only",
			permission_overwrites: [
				{ id: h.fake.botUser.id, type: 1, allow: (1024n | 65536n).toString(), deny: "0" },
				{ id: GUEST, type: 1, allow: "1024", deny: "65536" }, // VIEW_CHANNEL yes, READ_MESSAGE_HISTORY no
			],
		});
		h.fake.addChannel({
			id: NO_VIEW_CH,
			guild_id: DEST_G,
			type: ChannelType.GUILD_TEXT,
			name: "hidden-vault",
			permission_overwrites: [
				{ id: h.fake.botUser.id, type: 1, allow: (1024n | 65536n).toString(), deny: "0" },
				{ id: GUEST, type: 1, allow: "0", deny: "1024" }, // VIEW_CHANNEL no
			],
		});
		h.control.setConfirmedChannels(DEST_G, [DEST_CH, NO_HIST_CH, NO_VIEW_CH]);
		const noHistMsg = h.fake.addMessage({ channel_id: NO_HIST_CH, author_id: ALICE, content: "NO_HISTORY_SECRET_BODY" });
		const mentionMsg = h.fake.addMessage({
			channel_id: DEST_CH,
			author_id: ALICE,
			content: `Check <#${NO_HIST_CH}> and <#${NO_VIEW_CH}> and https://discord.com/channels/${DEST_G}/${NO_HIST_CH}/${noHistMsg.id}`,
		});
		await h.gateway.reconcileGuild(DEST_G);

		const guestCaller = { userId: GUEST, guildId: DEST_G };

		// 1. listChannels shows NO_HIST_CH by name (with zero history count/last_message_id) and hides NO_VIEW_CH
		const listed = await h.reader.listChannels(guestCaller, DEST_G);
		const noHistInfo = listed.channels.find((c) => c.id === NO_HIST_CH);
		expect(noHistInfo?.name).toBe("announcements-live-only");
		expect(noHistInfo?.message_count).toBe(0);
		expect(noHistInfo?.last_message_id).toBeNull();
		expect(listed.channels.some((c) => c.id === NO_VIEW_CH)).toBe(false);
		expect(JSON.stringify(listed)).not.toContain("hidden-vault");

		// 2. <#NO_HIST_CH> and message link resolve channel name without leaking message content; <#NO_VIEW_CH> renders #unknown-channel
		const opened = await h.reader.openMessage(guestCaller, DEST_CH, mentionMsg.id);
		expect(opened.message.rendered_content).toContain("#announcements-live-only");
		expect(opened.message.rendered_content).toContain("#unknown-channel");
		expect(JSON.stringify(opened)).not.toContain("hidden-vault");
		expect(JSON.stringify(opened)).not.toContain("NO_HISTORY_SECRET_BODY");

		// 3. History reads and search on NO_HIST_CH remain strictly denied / zero-leak
		await expect(h.reader.readMessages(guestCaller, NO_HIST_CH)).rejects.toThrow();
		const s = await h.reader.searchGuild(guestCaller, DEST_G, { query: "NO_HISTORY_SECRET_BODY" });
		expect(s.hits).toHaveLength(0);
	});
});
