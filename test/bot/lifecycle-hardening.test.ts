import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Perm } from "../../src/permissions.ts";
import { createManifestOwnerGrant, createManifestOwnerReadContext, openAround } from "../../src/query.ts";
import { ChannelType, parseSnowflake } from "../../src/snowflake.ts";
import { DiscordStore } from "../../src/store.ts";
import { parseNdjsonWire } from "../../src/wire.ts";
import { createHttpHandler } from "../../src/api/server.ts";
import { PrivacyReader } from "../../src/api/reading.ts";
import { BotConsentController } from "../../src/bot/consent.ts";
import { ACTIVE, ControlStore, PENDING, SHARE } from "../../src/bot/control-store.ts";
import { DiscordRestClient } from "../../src/bot/discord-rest.ts";
import { buildProvenance } from "../../src/bot/digest.ts";
import { DiscordGatewayClient } from "../../src/bot/gateway.ts";
import { parseManifestToml, policyForMode, renderManifestToml } from "../../src/bot/manifest.ts";
import { FakeDiscord } from "./fake-discord.ts";

const cleanups: Array<() => void> = [];

afterEach(() => {
	while (cleanups.length) cleanups.pop()!();
});

function makeTempDb(): { dir: string; dbPath: string } {
	const dir = mkdtempSync(join(tmpdir(), "discord-bot-lifecycle-"));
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

describe("Lifecycle Hardening — Decision Lifetime, Sign-In Lifecycle, Shared Admission, History & Delivery Lifetime", () => {
	test("decision lifetime: refuses stale grants, never restores personal from disk alone, clears core grants on leave, shares interaction claims in SQLite, commits atomically, and recovers interrupted erasure", async () => {
		const { dbPath } = makeTempDb();
		const fake = new FakeDiscord();
		const pubHex = await fake.initKeys();
		const guildId = "260000000000000001";
		const personalId = "260000000000000002";
		const aliceId = "360000000000000001";
		const bobId = "360000000000000002";
		const ch1 = "460000000000000001";
		const ch2 = "460000000000000002";

		fake.addUser({ id: aliceId, username: "alice" });
		fake.addUser({ id: bobId, username: "bob" });
		fake.addGuild({ id: guildId, name: "Shared", ownerId: aliceId });
		fake.addGuild({ id: personalId, name: "Personal", ownerId: aliceId });
		fake.addMember(guildId, aliceId, []);
		fake.addMember(guildId, bobId, []);
		fake.addChannel({ id: ch1, guild_id: guildId, type: ChannelType.GUILD_TEXT, name: "c1" });
		fake.addChannel({ id: ch2, guild_id: guildId, type: ChannelType.GUILD_TEXT, name: "c2" });

		const manifest = parseManifestToml(
			renderManifestToml({
				applicationId: fake.applicationId,
				storagePath: dbPath,
				guilds: [
					{ id: guildId, name: "Shared", policy: "shared" },
					{ id: personalId, name: "Personal", policy: "personal" },
				],
			}),
			{ env: { DISCORD_BOT_TOKEN: fake.botToken, DISCORD_PUBLIC_KEY: pubHex } },
		);

		const core1 = new DiscordStore(dbPath);
		const control1 = new ControlStore(core1);
		const rest = new DiscordRestClient({ apiBase: "https://discord.com/api/v10", botToken: fake.botToken, applicationId: fake.applicationId, fetchImpl: fake.fetchImpl });
		const prov = buildProvenance(process.cwd());

		// 1. Personal mode registered with manifest grant -> active; on NEW ControlStore without manifest grant, MUST NOT restore personal access from disk alone!
		control1.ensureGuildControl({ guildId: personalId, policy: manifest.guilds[1]!.policy, name: "Personal", ownerId: aliceId });
		expect(control1.guildControl(personalId)!.policy.mode).toBe("personal");
		control1.setConfirmedChannels(personalId, [ch2]);
		core1.ingestBatch({
			schema: "discord-shape/v1",
			witness: { id: "test", kind: "bot_gateway", mode: "live" },
			events: [
				{ kind: "channel_upsert", observed_at_ms: 1000, id: ch2, guild_id: personalId, channel_type: 0, name: "notes" },
				{ kind: "message_upsert", observed_at_ms: 1001, id: "960000000000000001", channel_id: ch2, guild_id: personalId, author_id: aliceId, message_type: 0, sent_at_ms: 1001, content: "SURVIVES_PERSONAL_RESTART" },
			],
		});
		core1.close();

		const core2 = new DiscordStore(dbPath);
		cleanups.push(() => core2.close());
		const control2 = new ControlStore(core2);
		const reloadedPersonal = control2.guildControl(personalId)!;
		expect(reloadedPersonal.policy.mode).toBe("shared");
		expect(reloadedPersonal.policy.requireMemberOptIn).toBe(true);
		expect(reloadedPersonal.policy.ownerGrant).toBeUndefined();

		// 1b. Restarting with a fresh manifest OwnerFullGrant MUST preserve personal messages and emit ZERO server_paused events!
		const pausesBefore = core2.db.query<{ n: bigint }, [bigint]>("SELECT COUNT(*) AS n FROM change_log WHERE guild_id = ? AND kind = 'server_paused'").get(BigInt(personalId))!.n;
		control2.ensureGuildControl({ guildId: personalId, policy: manifest.guilds[1]!.policy, name: "Personal", ownerId: aliceId });
		expect(control2.guildControl(personalId)!.policy.mode).toBe("personal");
		const pausesAfter = core2.db.query<{ n: bigint }, [bigint]>("SELECT COUNT(*) AS n FROM change_log WHERE guild_id = ? AND kind = 'server_paused'").get(BigInt(personalId))!.n;
		expect(pausesAfter).toBe(pausesBefore);
		const survived = core2.db.query<{ state: bigint }, [bigint, bigint]>("SELECT state FROM messages WHERE channel_id = ? AND message_id = ?").get(BigInt(ch2), 960000000000000001n);
		expect(Number(survived?.state)).toBe(0);

		// 1c. Explicitly downgrading personal -> shared STILL triggers server_paused and scrubs stored messages!
		control2.ensureGuildControl({ guildId: personalId, policy: policyForMode("shared"), name: "Personal", ownerId: aliceId });
		expect(control2.guildControl(personalId)!.policy.mode).toBe("shared");
		const downgraded = core2.db.query<{ state: bigint }, [bigint, bigint]>("SELECT state FROM messages WHERE channel_id = ? AND message_id = ?").get(BigInt(ch2), 960000000000000001n);
		expect(Number(downgraded?.state)).toBe(2);

		// 1d. Pausing and reactivating a guild clears guild-pause WITHDRAWN tombstones for non-withheld authors
		// so refill restores live messages and real thread titles, while keeping consent_withheld authors blocked.
		const openId = "260000000000000003";
		const openCh = "460000000000000003";
		const openThread = "460000000000000004";
		const aliceMsgId = "960000000000000011";
		const bobMsgId = "960000000000000012";
		fake.addGuild({ id: openId, name: "OpenGuild", ownerId: aliceId });
		fake.addMember(openId, aliceId, []);
		fake.addMember(openId, bobId, []);
		fake.addChannel({ id: openCh, guild_id: openId, type: ChannelType.GUILD_TEXT, name: "general" });
		control2.ensureGuildControl({ guildId: openId, policy: policyForMode("open"), name: "OpenGuild", ownerId: aliceId });
		control2.activateGuild(openId, aliceId, [openCh], null);
		control2.appendWireEvents({ id: "test:open", kind: "bot_gateway", mode: "live" }, [
			{ kind: "channel_upsert", id: openCh, guild_id: openId, channel_type: ChannelType.GUILD_TEXT, name: "general", observed_at_ms: 2000 },
			{ kind: "message_upsert", id: aliceMsgId, channel_id: openCh, guild_id: openId, author_id: aliceId, message_type: 0, sent_at_ms: 2001, content: "ALICE_STARTER_MSG", observed_at_ms: 2001 },
			{ kind: "message_upsert", id: bobMsgId, channel_id: openCh, guild_id: openId, author_id: bobId, message_type: 0, sent_at_ms: 2002, content: "BOB_OPTOUT_MSG", observed_at_ms: 2002 },
			{ kind: "channel_upsert", id: openThread, guild_id: openId, parent_id: openCh, channel_type: ChannelType.PUBLIC_THREAD, name: "Architecture Thread", starter_message_id: aliceMsgId, observed_at_ms: 2003 },
		]);
		control2.withdrawMember(openId, bobId, { test: "bob-opt-out" });
		control2.pauseGuild(openId, "owner");
		expect(Number(core2.db.query<{ state: bigint }, [bigint, bigint]>("SELECT state FROM messages WHERE channel_id = ? AND message_id = ?").get(BigInt(openCh), BigInt(aliceMsgId))?.state)).toBe(2);
		expect(core2.db.query<{ name: string }, [bigint]>("SELECT name FROM channels WHERE channel_id = ?").get(BigInt(openThread))?.name).toBe("[redacted]");
		control2.activateGuild(openId, aliceId, [openCh], null);
		// Alice's guild-pause tombstone is cleared; Bob's individual consent_withheld tombstone stays intact.
		expect(core2.db.query<{ state: bigint }, [bigint, bigint]>("SELECT state FROM messages WHERE channel_id = ? AND message_id = ?").get(BigInt(openCh), BigInt(aliceMsgId))).toBeNull();
		expect(Number(core2.db.query<{ state: bigint }, [bigint, bigint]>("SELECT state FROM messages WHERE channel_id = ? AND message_id = ?").get(BigInt(openCh), BigInt(bobMsgId))?.state)).toBe(2);
		// Re-ingesting refills Alice's message + un-redacts her thread title, while Bob's message stays blocked.
		control2.appendWireEvents({ id: "test:refill", kind: "bot_rest", mode: "reconcile" }, [
			{ kind: "message_upsert", id: aliceMsgId, channel_id: openCh, guild_id: openId, author_id: aliceId, message_type: 0, sent_at_ms: 2001, content: "ALICE_STARTER_MSG", observed_at_ms: 2010 },
			{ kind: "message_upsert", id: bobMsgId, channel_id: openCh, guild_id: openId, author_id: bobId, message_type: 0, sent_at_ms: 2002, content: "BOB_OPTOUT_MSG", observed_at_ms: 2010 },
			{ kind: "channel_upsert", id: openThread, guild_id: openId, parent_id: openCh, channel_type: ChannelType.PUBLIC_THREAD, name: "Architecture Thread", starter_message_id: aliceMsgId, observed_at_ms: 2011 },
		]);
		expect(Number(core2.db.query<{ state: bigint }, [bigint, bigint]>("SELECT state FROM messages WHERE channel_id = ? AND message_id = ?").get(BigInt(openCh), BigInt(aliceMsgId))?.state)).toBe(0);
		expect(Number(core2.db.query<{ state: bigint }, [bigint, bigint]>("SELECT state FROM messages WHERE channel_id = ? AND message_id = ?").get(BigInt(openCh), BigInt(bobMsgId))?.state)).toBe(2);
		expect(core2.db.query<{ name: string }, [bigint]>("SELECT name FROM channels WHERE channel_id = ?").get(BigInt(openThread))?.name).toBe("Architecture Thread");

		// 1e. Hourly runMaintenance ignores unjoined manifest guilds (no spurious server_left),
		// while still leaving guilds the bot had actually joined and later lost from botGuilds().
		const unjoinedId = "260000000000000004";
		const vanishedId = "260000000000000005";
		control2.ensureGuildControl({ guildId: unjoinedId, policy: policyForMode("open"), name: "Not Yet Invited" });
		control2.ensureGuildControl({ guildId: vanishedId, policy: policyForMode("open"), name: "PreviouslyJoined", ownerId: aliceId });
		const maintConsent = new BotConsentController(manifest, control2, rest, prov);
		const maintResult = await maintConsent.runMaintenance();
		expect(maintResult.removedGuilds).not.toContain(unjoinedId);
		expect(maintResult.removedGuilds).toContain(vanishedId);
		const unjoinedLeaves = core2.db.query<{ n: bigint }, [bigint]>("SELECT COUNT(*) AS n FROM change_log WHERE guild_id = ? AND kind = 'server_left'").get(BigInt(unjoinedId))!.n;
		expect(unjoinedLeaves).toBe(0n);
		const vanishedLeaves = core2.db.query<{ n: bigint }, [bigint]>("SELECT COUNT(*) AS n FROM change_log WHERE guild_id = ? AND kind = 'server_left'").get(BigInt(vanishedId))!.n;
		expect(vanishedLeaves).toBe(1n);

		// 2. Shared interaction claim persisted in SQLite across separate controller instances!
		const consentA = new BotConsentController(manifest, control2, rest, prov);
		const consentB = new BotConsentController(manifest, control2, rest, prov);
		expect(consentA.claimInteractionId("inter-shared-1")).toBe(true);
		expect(consentB.claimInteractionId("inter-shared-1")).toBe(false);

		// 3. Stale grant refusal: load guild ctrl, pause guild, then attempt shareMember with stale ctrl -> refused!
		control2.ensureGuildControl({ guildId, policy: policyForMode("shared"), name: "Shared", ownerId: aliceId });
		control2.activateGuild(guildId, aliceId, [ch1], null);
		const staleCtrl = control2.guildControl(guildId)!;
		control2.pauseGuild(guildId, "owner");
		expect(() => control2.shareMember(staleCtrl, bobId, [ch1], { test: "stale" })).toThrow();
		expect(control2.choiceOf(guildId, bobId)).toBeNull();

		// 4. Atomic commit: injected trigger error on core consent_grants rolls back bot_sharing too!
		control2.activateGuild(guildId, aliceId, [ch1], null);
		const activeCtrl = control2.guildControl(guildId)!;
		core2.db.exec("CREATE TEMP TRIGGER fail_core_grant BEFORE INSERT ON consent_grants BEGIN SELECT RAISE(ABORT, 'injected_grant_fail'); END;");
		expect(() => control2.shareMember(activeCtrl, bobId, [ch1], { test: "atomic" })).toThrow(/injected_grant_fail/);
		expect(control2.choiceOf(guildId, bobId)).toBeNull();
		core2.db.exec("DROP TRIGGER temp.fail_core_grant;");

		// Same atomic commit guarantee for activateGuild!
		control2.pauseGuild(guildId, "owner");
		core2.db.exec("CREATE TEMP TRIGGER fail_core_conf BEFORE INSERT ON guild_confirmed_channels BEGIN SELECT RAISE(ABORT, 'injected_activate_fail'); END;");
		expect(() => control2.activateGuild(guildId, aliceId, [ch1], null)).toThrow(/injected_activate_fail/);
		expect(control2.guildControl(guildId)!.state).toBe(PENDING);
		core2.db.exec("DROP TRIGGER temp.fail_core_conf;");

		// 5. leaveGuild clears old core consent_grants and guild_confirmed_channels too!
		control2.activateGuild(guildId, aliceId, [ch1], null);
		control2.shareMember(control2.guildControl(guildId)!, bobId, [ch1], { test: "ok" });
		expect(core2.db.query<{ n: bigint }, [bigint]>("SELECT COUNT(*) AS n FROM consent_grants WHERE guild_id = ?").get(parseSnowflake(guildId))!.n).toBe(1n);
		control2.leaveGuild(guildId);
		expect(core2.db.query<{ n: bigint }, [bigint]>("SELECT COUNT(*) AS n FROM consent_grants WHERE guild_id = ?").get(parseSnowflake(guildId))!.n).toBe(0n);
		expect(core2.db.query<{ n: bigint }, [bigint]>("SELECT COUNT(*) AS n FROM guild_confirmed_channels WHERE guild_id = ?").get(parseSnowflake(guildId))!.n).toBe(0n);

		// 6. Durable removal queue: failed erase() recovers automatically on reconstructing ControlStore!
		control2.ensureGuildControl({ guildId, policy: policyForMode("shared"), name: "Shared", ownerId: aliceId });
		control2.activateGuild(guildId, aliceId, [ch1], null);
		control2.shareMember(control2.guildControl(guildId)!, bobId, [ch1], { test: "rejoin" });
		const canary = "CANARY_DURABLE_RECOVERY_776655";
		control2.appendWireEvents({ id: "test:w", kind: "bot_gateway", mode: "live" }, [
			{ kind: "channel_upsert", id: ch1, guild_id: guildId, channel_type: ChannelType.GUILD_TEXT, name: "c1", observed_at_ms: Date.now() },
			{ kind: "message_upsert", id: fake.nextSnowflake(), channel_id: ch1, guild_id: guildId, author_id: bobId, message_type: 0, content: canary, observed_at_ms: Date.now() },
		]);
		core2.checkpoint();
		expect(scanDisk(dbPath, canary)).toBeGreaterThan(0);

		// Simulate crash during core scrub using a temp trigger on consent_withheld
		core2.db.exec("CREATE TEMP TRIGGER fail_core_withdraw BEFORE INSERT ON consent_withheld BEGIN SELECT RAISE(ABORT, 'simulated_crash'); END;");
		expect(() => control2.withdrawMember(guildId, bobId, { test: "crash" })).toThrow(/simulated_crash/);
		core2.db.exec("DROP TRIGGER temp.fail_core_withdraw;");
		// Reconstruct ControlStore -> pending erasure drains automatically and wipes canary to 0 bytes!
		const recoveredControl = new ControlStore(core2);
		expect(recoveredControl.choiceOf(guildId, bobId)).not.toBe(SHARE);
		expect(scanDisk(dbPath, canary)).toBe(0);
	});

	test("sign-in lifecycle: failed upstream revocation blocks local issuance, validates registration/PKCE/exact scope, single-use callback, and revoke-all/forget clear pending approvals", async () => {
		const { dbPath } = makeTempDb();
		const fake = new FakeDiscord();
		const pubHex = await fake.initKeys();
		const aliceId = "360000000000000020";
		fake.addUser({ id: aliceId, username: "alice", global_name: "Alice" });

		const manifest = parseManifestToml(
			renderManifestToml({ applicationId: fake.applicationId, storagePath: dbPath, publicUrl: "https://bot.example.test", guilds: [] }),
			{ env: { DISCORD_BOT_TOKEN: fake.botToken, DISCORD_PUBLIC_KEY: pubHex } },
		);

		let failRevoke = false;
		const wrappedFetch: typeof fetch = (async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (failRevoke && url.includes("/oauth2/token/revoke")) {
				return new Response(JSON.stringify({ message: "Upstream revoke failed" }), { status: 500 });
			}
			return fake.fetchImpl(input, init);
		}) as typeof fetch;

		const core = new DiscordStore(dbPath);
		cleanups.push(() => core.close());
		const control = new ControlStore(core);
		const rest = new DiscordRestClient({ apiBase: "https://discord.com/api/v10", botToken: fake.botToken, applicationId: fake.applicationId, fetchImpl: wrappedFetch });
		const prov = buildProvenance(process.cwd());
		const consent = new BotConsentController(manifest, control, rest, prov);
		const handler = createHttpHandler({ manifest, control, rest, consent, provenance: prov });

		// 1. Failed upstream revocation MUST prevent local key issuance on /signin/callback!
		failRevoke = true;
		const s1 = await handler(new Request("https://bot.example.test/signin"));
		const cookie1 = s1.headers.get("set-cookie")!.split(";")[0]!;
		const loc1 = new URL(s1.headers.get("location")!);
		fake.issueOAuthCode({ code: "code_fail_rev", userId: aliceId, redirectUri: "https://bot.example.test/signin/callback", codeChallenge: loc1.searchParams.get("code_challenge")!, clientId: fake.applicationId });
		const cbFail = await handler(new Request(`https://bot.example.test/signin/callback?code=code_fail_rev&state=${loc1.searchParams.get("state")}`, { headers: { cookie: cookie1 } }));
		expect(cbFail.status).toBe(502);
		expect(control.keysHeldCount(aliceId)).toBe(0);
		failRevoke = false;

		// 2. /oauth/register validates metadata (rejects bad grant_types, response_types, auth method, fragment redirect_uri)
		const badReg1 = await handler(new Request("https://bot.example.test/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: ["http://127.0.0.1:9999/cb#frag"] }) }));
		expect(badReg1.status).toBe(400);
		const badReg2 = await handler(new Request("https://bot.example.test/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: ["http://127.0.0.1:9999/cb"], grant_types: ["implicit"] }) }));
		expect(badReg2.status).toBe(400);
		const badReg3 = await handler(new Request("https://bot.example.test/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: ["http://127.0.0.1:9999/cb"], token_endpoint_auth_method: "client_secret_basic" }) }));
		expect(badReg3.status).toBe(400);

		const okReg = await handler(new Request("https://bot.example.test/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "Valid Client", redirect_uris: ["http://127.0.0.1:9999/cb"] }) }));
		expect(okReg.status).toBe(201);
		const { client_id } = (await okReg.json()) as { client_id: string };

		// 3. /authorize validates exact scope ("discord:read") and RFC 7636 S256 code_challenge format (43 base64url chars)
		const validVerifier = "a".repeat(48);
		const validChallenge = createHash("sha256").update(validVerifier).digest("base64url");
		const badScope = await handler(new Request(`https://bot.example.test/authorize?response_type=code&client_id=${client_id}&redirect_uri=${encodeURIComponent("http://127.0.0.1:9999/cb")}&code_challenge=${validChallenge}&code_challenge_method=S256&scope=admin`));
		expect(badScope.status).toBe(400);
		const badChallenge = await handler(new Request(`https://bot.example.test/authorize?response_type=code&client_id=${client_id}&redirect_uri=${encodeURIComponent("http://127.0.0.1:9999/cb")}&code_challenge=short&code_challenge_method=S256&scope=discord:read`));
		expect(badChallenge.status).toBe(400);

		// 4. Single-use callback + revoke-all clears pending verified approval state!
		const authRes = await handler(new Request(`https://bot.example.test/authorize?response_type=code&client_id=${client_id}&redirect_uri=${encodeURIComponent("http://127.0.0.1:9999/cb")}&code_challenge=${validChallenge}&code_challenge_method=S256&scope=discord:read`));
		expect(authRes.status).toBe(302);
		const oaCookie = authRes.headers.get("set-cookie")!.split(";")[0]!;
		const oaLoc = new URL(authRes.headers.get("location")!);
		fake.issueOAuthCode({ code: "code_oa_1", userId: aliceId, redirectUri: "https://bot.example.test/signin/callback", codeChallenge: oaLoc.searchParams.get("code_challenge")!, clientId: fake.applicationId });

		const cbUrl = `https://bot.example.test/signin/callback?code=code_oa_1&state=${oaLoc.searchParams.get("state")}`;
		const oaCb1 = await handler(new Request(cbUrl, { headers: { cookie: oaCookie } }));
		expect(oaCb1.status).toBe(200);
		// Replaying callback a second time MUST fail!
		const oaCbReplay = await handler(new Request(cbUrl, { headers: { cookie: oaCookie } }));
		expect(oaCbReplay.status).toBe(400);

		const consentCookie = oaCb1.headers.get("set-cookie")!.split(";")[0]!;
		const html = await oaCb1.text();
		const handle = /name="handle" value="([^"]+)"/.exec(html)![1]!;
		const csrf = /name="csrf" value="([^"]+)"/.exec(html)![1]!;

		// Revoke-all BEFORE approving MUST invalidate pending approval state!
		control.revokeUserCredentials(aliceId);
		const staleApprove = await handler(new Request("https://bot.example.test/authorize/approve", {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded", cookie: consentCookie },
			body: new URLSearchParams({ handle, csrf, decision: "approve" }),
		}));
		expect(staleApprove.status).toBe(400);
	});

	test("shared-server admission, history lifetime, and delivery lifetime: strict every-author opt-in, GUILD_DELETE permanent vs unavailable, failed backfill coverage, and live range permission recheck", async () => {
		const { dbPath } = makeTempDb();
		const fake = new FakeDiscord();
		const pubHex = await fake.initKeys();
		const guildId = "260000000000000050";
		const aliceId = "360000000000000050";
		const bobId = "360000000000000051";
		const ch1 = "460000000000000050";

		fake.addUser({ id: aliceId, username: "alice" });
		fake.addUser({ id: bobId, username: "bob" });
		fake.addGuild({ id: guildId, name: "Strict Guild", ownerId: aliceId });
		fake.addMember(guildId, aliceId, []);
		fake.addMember(guildId, bobId, []);
		fake.addChannel({
			id: ch1,
			guild_id: guildId,
			type: ChannelType.GUILD_TEXT,
			name: "general",
			permission_overwrites: [{ id: fake.botUser.id, type: 1, allow: (Perm.VIEW_CHANNEL | Perm.READ_MESSAGE_HISTORY).toString(), deny: "0" }],
		});
		const mAlice = fake.addMessage({ channel_id: ch1, author_id: aliceId, content: "Alice shared note" });
		const mBob = fake.addMessage({ channel_id: ch1, author_id: bobId, content: "BOB_UNSHARED_SELF_NOTE" });

		const manifest = parseManifestToml(
			renderManifestToml({ applicationId: fake.applicationId, storagePath: dbPath, guilds: [{ id: guildId, name: "Strict Guild", policy: "shared" }] }),
			{ env: { DISCORD_BOT_TOKEN: fake.botToken, DISCORD_PUBLIC_KEY: pubHex } },
		);

		const core = new DiscordStore(dbPath);
		cleanups.push(() => core.close());
		const control = new ControlStore(core);
		let failChannelRead = false;
		const wrappedFetch: typeof fetch = (async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (failChannelRead && url.includes(`/channels/${ch1}/messages`)) {
				return new Response(JSON.stringify({ message: "SENSITIVE_UPSTREAM_PROVIDER_DIAGNOSTIC" }), { status: 500 });
			}
			return fake.fetchImpl(input, init);
		}) as typeof fetch;
		const rest = new DiscordRestClient({ apiBase: "https://discord.com/api/v10", botToken: fake.botToken, applicationId: fake.applicationId, fetchImpl: wrappedFetch });
		const prov = buildProvenance(process.cwd());
		const consent = new BotConsentController(manifest, control, rest, prov);
		const gw = new DiscordGatewayClient({ manifest, control, rest, consent });
		const reader = new PrivacyReader(control, rest);

		await consent.handleGuildJoin(guildId, aliceId);
		control.activateGuild(guildId, aliceId, [ch1], null);
		control.shareMember(control.guildControl(guildId)!, aliceId, [ch1], { test: true });

		// 1. Failed backfill must NOT assert reaches_head=1 or record raw upstream error text!
		failChannelRead = true;
		await gw.reconcileGuild(guildId);
		const badSpan = core.db.query<{ reaches_head: bigint; complete: bigint; reason: string | null }, [bigint]>("SELECT reaches_head, complete, reason FROM coverage_spans WHERE channel_id = ?").get(parseSnowflake(ch1))!;
		expect(Number(badSpan.complete)).toBe(0);
		expect(Number(badSpan.reaches_head)).toBe(0);
		expect(badSpan.reason ?? "").not.toContain("SENSITIVE_UPSTREAM_PROVIDER_DIAGNOSTIC");
		failChannelRead = false;

		// 2. Normal backfill stores ONLY Alice's message; coverage bounds do NOT include Bob's unapproved message ID!
		await gw.reconcileGuild(guildId);
		const goodSpan = core.db.query<{ low_msg_id: bigint; high_msg_id: bigint }, [bigint]>("SELECT low_msg_id, high_msg_id FROM coverage_spans WHERE channel_id = ? AND complete = 1").get(parseSnowflake(ch1))!;
		expect(goodSpan.high_msg_id.toString()).toBe(mAlice.id);
		expect(goodSpan.high_msg_id.toString()).not.toBe(mBob.id);

		// 3. Shared-server every-author admission: unshared Bob CANNOT read his own unshared message through the shared API!
		const bobRead = await reader.readMessages({ userId: bobId, guildId }, ch1);
		expect(bobRead.messages.some((m) => m.id === mBob.id)).toBe(false);
		expect(bobRead.messages.some((m) => m.id === mAlice.id)).toBe(true);

		// 4. Reaction from unshared Bob is NOT persisted to reaction_users!
		await (gw as unknown as { handleDispatch: (t: string, d: Record<string, unknown>, gap: boolean) => Promise<void> }).handleDispatch(
			"MESSAGE_REACTION_ADD",
			{ guild_id: guildId, channel_id: ch1, message_id: mAlice.id, user_id: bobId, emoji: { name: "🎙️" } },
			false,
		);
		expect(core.db.query("SELECT 1 FROM reaction_users WHERE message_id = ?").get(parseSnowflake(mAlice.id))).toBeNull();

		// 5. Delivery lifetime: revoking Bob's channel access causes resolveRange(guild) to exclude ch1!
		fake.setChannelOverwrites(ch1, [
			{ id: fake.botUser.id, type: 1, allow: (Perm.VIEW_CHANNEL | Perm.READ_MESSAGE_HISTORY).toString(), deny: "0" },
			{ id: bobId, type: 1, allow: "0", deny: Perm.VIEW_CHANNEL.toString() },
		]);
		const rangeAfterRevoke = await reader.resolveRange({ userId: bobId, guildId }, `discord:guild:${guildId}`);
		expect(rangeAfterRevoke.messages).toHaveLength(0);

		// 6. GUILD_DELETE with unavailable=true preserves guild; permanent GUILD_DELETE retires & erases guild!
		await (gw as unknown as { handleDispatch: (t: string, d: Record<string, unknown>, gap: boolean) => Promise<void> }).handleDispatch(
			"GUILD_DELETE",
			{ id: guildId, unavailable: true },
			false,
		);
		expect(control.guildControl(guildId)?.state).toBe(ACTIVE);

		await (gw as unknown as { handleDispatch: (t: string, d: Record<string, unknown>, gap: boolean) => Promise<void> }).handleDispatch(
			"GUILD_DELETE",
			{ id: guildId },
			false,
		);
		expect(control.guildControl(guildId)).toBeNull();
	});

	test("range composition and wire propagation: chronological merge before limit, exact around limit, former-reader terminal rows not hidden by LIMIT or housekeeping, and full wire round-trip (reply, forward author, exact reactors, thread parent)", async () => {
		const { dbPath } = makeTempDb();
		const fake = new FakeDiscord();
		const pubHex = await fake.initKeys();
		const guildId = "260000000000000060";
		const aliceId = "360000000000000060";
		const bobId = "360000000000000061";
		const chA = "460000000000000060";
		const chB = "460000000000000061";
		const thA = "460000000000000062";

		fake.addUser({ id: aliceId, username: "alice", global_name: "Alice" });
		fake.addUser({ id: bobId, username: "bob", global_name: "Bob" });
		fake.addGuild({ id: guildId, name: "Wire Guild", ownerId: aliceId });
		fake.addMember(guildId, aliceId, []);
		fake.addMember(guildId, bobId, []);
		const botAllow = [{ id: fake.botUser.id, type: 1 as const, allow: (Perm.VIEW_CHANNEL | Perm.READ_MESSAGE_HISTORY).toString(), deny: "0" }];
		fake.addChannel({ id: chA, guild_id: guildId, type: ChannelType.GUILD_TEXT, name: "alpha", permission_overwrites: botAllow });
		fake.addChannel({ id: chB, guild_id: guildId, type: ChannelType.GUILD_TEXT, name: "beta", permission_overwrites: botAllow });
		fake.addChannel({ id: thA, guild_id: guildId, type: ChannelType.PUBLIC_THREAD, parent_id: chA, owner_id: aliceId, name: "alpha-thread", thread_metadata: { archived: false, locked: false } });

		// Chronologically interleaved: B1, B2 (older) then A1, A2, A3 (newer) — chA enumerates first!
		const b1 = fake.addMessage({ channel_id: chB, author_id: aliceId, content: "B1 earliest" });
		const b2 = fake.addMessage({ channel_id: chB, author_id: aliceId, content: "B2 second" });
		const a1 = fake.addMessage({ channel_id: chA, author_id: aliceId, content: "A1 third" });
		const a2 = fake.addMessage({ channel_id: chA, author_id: aliceId, content: "A2 fourth" });
		const a3 = fake.addMessage({ channel_id: chA, author_id: aliceId, content: "A3 fifth" });
		// Rich thread messages: reply to a1 with attachment + exact reaction from bob, and forward from b1!
		const thReply = fake.addMessage({
			channel_id: thA,
			author_id: aliceId,
			content: "Thread reply with attachment",
			message_reference: { type: 0, guild_id: guildId, channel_id: chA, message_id: a1.id },
			attachments: [{ id: "77001", filename: "spec.txt", content_type: "text/plain" }],
		});
		const thFwd = fake.addMessage({
			channel_id: thA,
			author_id: aliceId,
			content: "Forwarding B1 into thread",
			message_reference: { type: 1, guild_id: guildId, channel_id: chB, message_id: b1.id },
			message_snapshots: [{ message: { id: b1.id, channel_id: chB, guild_id: guildId, author: fake.users.get(aliceId), timestamp: b1.timestamp, content: "B1 earliest" } }],
		});

		const manifest = parseManifestToml(
			renderManifestToml({ applicationId: fake.applicationId, storagePath: dbPath, guilds: [{ id: guildId, name: "Wire Guild", policy: "shared" }] }),
			{ env: { DISCORD_BOT_TOKEN: fake.botToken, DISCORD_PUBLIC_KEY: pubHex } },
		);
		const core = new DiscordStore(dbPath);
		cleanups.push(() => core.close());
		const control = new ControlStore(core);
		const rest = new DiscordRestClient({ apiBase: "https://discord.com/api/v10", botToken: fake.botToken, applicationId: fake.applicationId, fetchImpl: fake.fetchImpl });
		const prov = buildProvenance(process.cwd());
		const consent = new BotConsentController(manifest, control, rest, prov);
		const gw = new DiscordGatewayClient({ manifest, control, rest, consent });
		const handler = createHttpHandler({ manifest, control, rest, consent, provenance: prov });

		await consent.handleGuildJoin(guildId, aliceId);
		control.activateGuild(guildId, aliceId, [chA, chB], null);
		control.shareMember(control.guildControl(guildId)!, aliceId, [chA, chB], { test: true });
		control.shareMember(control.guildControl(guildId)!, bobId, [chA, chB], { test: true });
		await gw.reconcileGuild(guildId);
		// Add exact reaction from bob on thReply
		await (gw as unknown as { handleDispatch: (t: string, d: Record<string, unknown>, gap: boolean) => Promise<void> }).handleDispatch(
			"MESSAGE_REACTION_ADD",
			{ guild_id: guildId, channel_id: thA, message_id: thReply.id, user_id: bobId, emoji: { name: "🔥" } },
			false,
		);

		const bobKey = control.issueKey(bobId, null, "bob");
		const aliceWireOnlyKey = control.issueKey(aliceId, null, "alice-wire-only");
		const headers = { authorization: `Bearer ${bobKey}` };
		const aliceWireHeaders = { authorization: `Bearer ${aliceWireOnlyKey}` };
		// Alice ONLY ever reads /v1/wire (never /v1/channels or /v1/ranges)
		expect((await handler(new Request(`https://bot.example.test/v1/wire?guild_id=${guildId}&limit=50`, { headers: aliceWireHeaders }))).status).toBe(200);

		// 1. Guild range with limit=2 MUST return earliest chronological messages [b1, b2], NOT [a1, a2] clipped by container order!
		const rangeRes = await handler(new Request(`https://bot.example.test/v1/ranges?spec=discord:guild:${guildId}&limit=2`, { headers }));
		const rangeBody = (await rangeRes.json()) as { messages: { id: string }[] };
		expect(rangeBody.messages.map((m) => m.id)).toEqual([b1.id, b2.id]);

		// 2. Around query with limit=2 MUST NEVER exceed limit (returns <= 2, never 3)!
		const aroundRes = await handler(new Request(`https://bot.example.test/v1/channels/${chA}/messages?around=${a2.id}&limit=2`, { headers }));
		const aroundBody = (await aroundRes.json()) as { messages: { id: string }[] };
		expect(aroundBody.messages.length).toBeLessThanOrEqual(2);
		expect(aroundBody.messages.some((m) => m.id === a2.id)).toBe(true);
		expect(a3.id).toBeTruthy();

		// 3. Full /v1/wire JSON round-trip into an isolated second DiscordStore preserves reply target, forwarded author, exact reactors, and thread parent!
		const wireRes = await handler(new Request(`https://bot.example.test/v1/wire?guild_id=${guildId}&limit=500`, { headers }));
		const wireText = await wireRes.text();
		const batches = parseNdjsonWire(wireText);
		const mirror = new DiscordStore(":memory:");
		cleanups.push(() => mirror.close());
		for (const batch of batches) mirror.ingestBatch(batch);

		const mirrorCtx = createManifestOwnerReadContext({
			grant: createManifestOwnerGrant("test:mirror"),
			principalUserId: parseSnowflake(bobId),
			allowedGuilds: new Set([parseSnowflake(guildId)]),
			allowDms: false,
			enforcePermissions: false,
		});
		const mirrored = openAround(mirror, mirrorCtx, parseSnowflake(thA), parseSnowflake(thReply.id));
		expect(mirrored?.message.content).toBe("Thread reply with attachment");
		expect(mirrored?.message.attachments[0]?.filename).toBe("spec.txt");
		expect(mirrored?.message.replyTo?.messageId.toString()).toBe(a1.id);
		expect(mirrored?.message.reactions[0]?.mode).toBe("exact");
		expect(mirrored?.message.reactions[0]?.reactors?.map((r) => r.userId.toString())).toEqual([bobId]);
		const mirroredFwd = openAround(mirror, mirrorCtx, parseSnowflake(thA), parseSnowflake(thFwd.id));
		expect(mirroredFwd?.message.forwarded[0]?.originAuthorId?.toString()).toBe(aliceId);
		const mirrorThreadRow = mirror.db.query<{ parent_id: bigint | null }, [bigint]>("SELECT parent_id FROM channels WHERE channel_id = ?").get(parseSnowflake(thA));
		expect(mirrorThreadRow?.parent_id?.toString()).toBe(chA);

		// 4. Former-reader changes & wire terminal rows are NOT hidden by LIMIT and survive purgeExpiredRecords!
		const seqBeforeChanges = control.lastChangeSeq(guildId);
		// Remove bob from guild, emit several non-terminal settings changes, then leaveGuild
		fake.removeMember(guildId, bobId);
		for (let i = 0; i < 4; i++) control.setGuildSetting(control.guildControl(guildId)!, "names", i % 2 === 0 ? "hidden" : "placeholder");
		control.leaveGuild(guildId);
		// Housekeeping runs right after guild leaves -> must NOT erase bot_readers before retention window!
		control.purgeExpiredRecords(60);

		const changesRes = await handler(new Request(`https://bot.example.test/v1/changes?after=${seqBeforeChanges}&limit=2`, { headers }));
		const changesBody = (await changesRes.json()) as { changes: Array<{ kind: string }> };
		expect(changesBody.changes.some((c) => c.kind === "server-left")).toBe(true);

		const wireAfterLeave = await (await handler(new Request(`https://bot.example.test/v1/wire?after=${seqBeforeChanges}&limit=2`, { headers }))).text();
		expect(wireAfterLeave).toContain("server_left");

		// Wire-only reader (Alice) also still receives terminal server_left after housekeeping!
		const aliceWireAfterLeave = await (await handler(new Request(`https://bot.example.test/v1/wire?after=${seqBeforeChanges}&limit=2`, { headers: aliceWireHeaders }))).text();
		expect(aliceWireAfterLeave).toContain("server_left");
	});
});
