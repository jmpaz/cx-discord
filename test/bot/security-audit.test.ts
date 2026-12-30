import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Perm } from "../../src/permissions.ts";
import { ChannelType } from "../../src/snowflake.ts";
import { DiscordStore } from "../../src/store.ts";
import { createHttpHandler } from "../../src/api/server.ts";
import { BotConsentController, verifyDiscordSignature } from "../../src/bot/consent.ts";
import { ControlStore } from "../../src/bot/control-store.ts";
import { buildProvenance } from "../../src/bot/digest.ts";
import { DiscordRestClient } from "../../src/bot/discord-rest.ts";
import { DiscordGatewayClient } from "../../src/bot/gateway.ts";
import { parseManifestToml, renderManifestToml } from "../../src/bot/manifest.ts";
import { FakeDiscord } from "./fake-discord.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function scanDisk(dbPath: string, needleStr: string): number {
	const needle = Buffer.from(needleStr, "utf8");
	let hits = 0;
	for (const suffix of ["", "-wal", "-shm"]) {
		const p = `${dbPath}${suffix}`;
		if (!existsSync(p)) continue;
		const buf = readFileSync(p);
		let idx = 0;
		while ((idx = buf.indexOf(needle, idx)) !== -1) { hits++; idx += needle.length; }
	}
	return hits;
}

describe("Security & Privacy Promises (Failing-First Regressions)", () => {
	test("an OAuth client cannot silently obtain a token without a state cookie and explicit CSRF-protected approval", async () => {
		const fake = new FakeDiscord();
		const pubHex = await fake.initKeys();
		const uid = "380000000000000001";
		fake.addUser({ id: uid, username: "victim" });
		const manifest = parseManifestToml(
			renderManifestToml({ applicationId: fake.applicationId, storagePath: ":memory:", publicUrl: "https://bot.example.test", guilds: [] }),
			{ env: { DISCORD_BOT_TOKEN: fake.botToken, DISCORD_PUBLIC_KEY: pubHex } },
		);
		const core = new DiscordStore(":memory:");
		cleanups.push(() => core.close());
		const control = new ControlStore(core);
		const rest = new DiscordRestClient({ apiBase: "https://discord.com/api/v10", botToken: fake.botToken, applicationId: fake.applicationId, fetchImpl: fake.fetchImpl });
		const prov = buildProvenance(process.cwd());
		const handler = createHttpHandler({ manifest, control, rest, consent: new BotConsentController(manifest, control, rest, prov), provenance: prov });

		const reg = await handler(new Request("https://bot.example.test/oauth/register", {
			method: "POST", headers: { "content-type": "application/json" },
			body: JSON.stringify({ client_name: "EvilApp", redirect_uris: ["https://evil.example/cb"] }),
		}));
		const { client_id } = (await reg.json()) as { client_id: string };
		const ch = createHash("sha256").update("verifier-0123456789").digest("base64url");
		const auth = await handler(new Request(`https://bot.example.test/authorize?response_type=code&client_id=${client_id}&redirect_uri=${encodeURIComponent("https://evil.example/cb")}&code_challenge=${ch}&code_challenge_method=S256`));
		const loc = new URL(auth.headers.get("location")!);
		expect(loc.searchParams.get("prompt")).toBeNull();
		fake.issueOAuthCode({ code: "c1", userId: uid, redirectUri: "https://bot.example.test/signin/callback", codeChallenge: loc.searchParams.get("code_challenge")!, clientId: fake.applicationId });

		const noCookie = await handler(new Request(`https://bot.example.test/signin/callback?code=c1&state=${loc.searchParams.get("state")}`));
		expect(noCookie.status).toBe(403);

		const stateCookie = auth.headers.get("set-cookie")!.split(";")[0]!;
		const consentRes = await handler(new Request(`https://bot.example.test/signin/callback?code=c1&state=${loc.searchParams.get("state")}`, { headers: { cookie: stateCookie } }));
		expect(consentRes.status).toBe(200);
		expect(consentRes.headers.get("x-frame-options")).toBe("DENY");
		const html = await consentRes.text();
		expect(html).toContain("EvilApp");
		const handle = /name="handle" value="([^"]+)"/.exec(html)![1]!;
		const csrf = /name="csrf" value="([^"]+)"/.exec(html)![1]!;

		const forged = await handler(new Request("https://bot.example.test/authorize/approve", {
			method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({ handle, csrf, decision: "approve" }),
		}));
		expect(forged.status).toBe(403);
	});

	test("a server-scoped API key cannot read, search, stream, or probe another server across any HTTP or MCP endpoint", async () => {
		const fake = new FakeDiscord();
		const pubHex = await fake.initKeys();
		const gA = "280000000000000001", gB = "280000000000000002", alice = "380000000000000010";
		const chA = "480000000000000001", chB = "480000000000000002";
		fake.addUser({ id: alice, username: "alice" });
		for (const [g, c, name, msg] of [[gA, chA, "Alpha", "ALPHA_ONLY"], [gB, chB, "Beta", "BETA_SECRET_999"]] as const) {
			fake.addGuild({ id: g, name, ownerId: alice });
			fake.addMember(g, alice, []);
			fake.addChannel({ id: c, guild_id: g, type: ChannelType.GUILD_TEXT, name: "general", permission_overwrites: [{ id: fake.botUser.id, type: 1, allow: (Perm.VIEW_CHANNEL | Perm.READ_MESSAGE_HISTORY | Perm.SEND_MESSAGES).toString(), deny: "0" }] });
			fake.addMessage({ channel_id: c, author_id: alice, content: msg });
		}
		const msgB = fake.messages.get(chB)![0]!;
		const manifest = parseManifestToml(
			renderManifestToml({ applicationId: fake.applicationId, storagePath: ":memory:", guilds: [{ id: gA, policy: "personal" }, { id: gB, policy: "personal" }] }),
			{ env: { DISCORD_BOT_TOKEN: fake.botToken, DISCORD_PUBLIC_KEY: pubHex } },
		);
		const core = new DiscordStore(":memory:");
		cleanups.push(() => core.close());
		const control = new ControlStore(core);
		const rest = new DiscordRestClient({ apiBase: "https://discord.com/api/v10", botToken: fake.botToken, applicationId: fake.applicationId, fetchImpl: fake.fetchImpl });
		const prov = buildProvenance(process.cwd());
		const consent = new BotConsentController(manifest, control, rest, prov);
		const gw = new DiscordGatewayClient({ manifest, control, rest, consent });
		await consent.handleGuildJoin(gA, alice); await gw.reconcileGuild(gA);
		await consent.handleGuildJoin(gB, alice); await gw.reconcileGuild(gB);

		const scopedKey = control.issueKey(alice, gA, "alpha-only");
		const handler = createHttpHandler({ manifest, control, rest, consent, provenance: prov });
		const h = { authorization: `Bearer ${scopedKey}` };

		expect((await handler(new Request(`https://bot.example.test/v1/wire?guild_id=${gB}`, { headers: h }))).status).toBe(403);
		expect((await handler(new Request(`https://bot.example.test/v1/channels/${chB}/threads`, { headers: h }))).status).toBe(403);
		expect((await handler(new Request(`https://bot.example.test/v1/channels/${chB}/messages`, { headers: h }))).status).toBe(403);
		expect((await handler(new Request(`https://bot.example.test/v1/channels/${chB}/messages/${msgB.id}`, { headers: h }))).status).toBe(403);
		expect((await handler(new Request(`https://bot.example.test/v1/ranges?spec=${chB}`, { headers: h }))).status).toBe(403);
		expect(JSON.stringify(await (await handler(new Request("https://bot.example.test/v1/changes", { headers: h }))).json())).not.toContain(gB);
		expect(await (await handler(new Request("https://bot.example.test/v1/wire", { headers: h }))).text()).not.toContain("BETA_SECRET_999");

		for (const call of [
			{ name: "list", arguments: {} },
			{ name: "list", arguments: { guild_id: gB } },
			{ name: "open", arguments: { channel_id: chB } },
			{ name: "search", arguments: { guild_id: gB, query: "BETA_SECRET_999" } },
			{ name: "range", arguments: { spec: chB } },
			{ name: "changes", arguments: {} },
		]) {
			const res = await (await handler(new Request("https://bot.example.test/mcp", {
				method: "POST", headers: { ...h, "content-type": "application/json" },
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: call }),
			}))).text();
			expect(res).not.toContain("BETA_SECRET_999");
			if (call.name === "list" && !call.arguments.guild_id) expect(res).not.toContain(gB);
		}
		expect(control.readGuildsOf(alice)).not.toContain(gB);
	});

	test("a deleted or unreachable private channel fails closed and never reveals history", async () => {
		const fake = new FakeDiscord();
		const pubHex = await fake.initKeys();
		const g = "280000000000000003", owner = "380000000000000020", unpriv = "380000000000000021", chSecret = "480000000000000003";
		fake.addUser({ id: owner, username: "owner" }); fake.addUser({ id: unpriv, username: "unpriv" });
		fake.addGuild({ id: g, name: "Vault", ownerId: owner, everyonePerms: Perm.VIEW_CHANNEL | Perm.READ_MESSAGE_HISTORY });
		fake.addMember(g, owner, []); fake.addMember(g, unpriv, []);
		fake.addChannel({
			id: chSecret, guild_id: g, type: ChannelType.GUILD_TEXT, name: "secret",
			permission_overwrites: [
				{ id: g, type: 0, allow: "0", deny: Perm.VIEW_CHANNEL.toString() },
				{ id: fake.botUser.id, type: 1, allow: (Perm.VIEW_CHANNEL | Perm.READ_MESSAGE_HISTORY | Perm.SEND_MESSAGES).toString(), deny: "0" },
			],
		});
		fake.addMessage({ channel_id: chSecret, author_id: owner, content: "TOP_SECRET_DELETED_CHANNEL" });
		const manifest = parseManifestToml(
			renderManifestToml({ applicationId: fake.applicationId, storagePath: ":memory:", guilds: [{ id: g, policy: "shared" }] }),
			{ env: { DISCORD_BOT_TOKEN: fake.botToken, DISCORD_PUBLIC_KEY: pubHex } },
		);
		const core = new DiscordStore(":memory:"); cleanups.push(() => core.close());
		const control = new ControlStore(core);
		const rest = new DiscordRestClient({ apiBase: "https://discord.com/api/v10", botToken: fake.botToken, applicationId: fake.applicationId, fetchImpl: fake.fetchImpl });
		const prov = buildProvenance(process.cwd());
		const consent = new BotConsentController(manifest, control, rest, prov);
		const gw = new DiscordGatewayClient({ manifest, control, rest, consent });
		await consent.handleGuildJoin(g, owner);
		control.activateGuild(g, owner, [chSecret], null);
		control.shareMember(control.guildControl(g)!, owner, [chSecret], {});
		await gw.reconcileGuild(g);

		fake.channels.delete(chSecret);
		const unprivKey = control.issueKey(unpriv, null, "u");
		const handler = createHttpHandler({ manifest, control, rest, consent, provenance: prov });
		const res = await handler(new Request(`https://bot.example.test/v1/channels/${chSecret}/messages`, { headers: { authorization: `Bearer ${unprivKey}` } }));
		expect(res.status === 403 || res.status === 404).toBe(true);
		expect(await res.text()).not.toContain("TOP_SECRET_DELETED_CHANNEL");
	});

	test("an unconsented member's words never reach disk, and withdrawal/forget leaves zero bytes in any table of either store (including legacy bot_workflow_kv)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "discord-bot-sec-"));
		const dbPath = join(dir, "bot.db");
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

		const fake = new FakeDiscord();
		const pubHex = await fake.initKeys();
		const gShared = "280000000000000004", gPersonal = "280000000000000005";
		const alice = "380000000000000030", carol = "380000000000000031";
		const chShared = "480000000000000004", chPersonal = "480000000000000005", thCarol = "480000000000000006", thAlice = "480000000000000007";

		fake.addUser({ id: alice, username: "ALICE_HANDLE_CANARY_111", global_name: "Alice" });
		fake.addUser({ id: carol, username: "CAROL_HANDLE_CANARY_222", global_name: "Carol" });
		fake.addGuild({ id: gShared, name: "Shared", ownerId: alice });
		fake.addMember(gShared, alice, []); fake.addMember(gShared, carol, []);
		fake.addChannel({ id: chShared, guild_id: gShared, type: ChannelType.GUILD_TEXT, name: "room", permission_overwrites: [{ id: fake.botUser.id, type: 1, allow: (Perm.VIEW_CHANNEL | Perm.READ_MESSAGE_HISTORY | Perm.SEND_MESSAGES).toString(), deny: "0" }] });
		fake.addChannel({ id: thCarol, guild_id: gShared, type: ChannelType.PUBLIC_THREAD, parent_id: chShared, owner_id: carol, name: "CAROL_SECRET_THREAD_TITLE_777" });
		fake.addChannel({ id: thAlice, guild_id: gShared, type: ChannelType.PUBLIC_THREAD, parent_id: chShared, owner_id: alice, name: "ALICE_THREAD_CANARY_333" });

		const carolVoice = fake.addMessage({
			channel_id: chShared, author_id: carol, content: "https://x.com/example/status/1",
			attachments: [{ id: "90001", filename: "secret.ogg", content_type: "audio/ogg", url: "https://media.test/secret.ogg", waveform: "AA" }],
		});
		const aliceMsg = fake.addMessage({
			channel_id: chShared, author_id: alice, content: `ALICE_MSG_CANARY_444 https://x.com/example/status/2 <@${carol}>`,
			mentions: [{ id: carol, username: "CAROL_HANDLE_CANARY_222" }],
			attachments: [{ id: "90002", filename: "ALICE_ATT_CANARY_555.png", content_type: "image/png", description: "ALICE_ALT_CANARY_666" }],
			message_reference: { type: 1, guild_id: gShared, channel_id: chShared, message_id: carolVoice.id },
			message_snapshots: [{ message: { id: carolVoice.id, channel_id: chShared, timestamp: carolVoice.timestamp, content: "CAROL_FORWARDED_PLAINTEXT_888" } }],
		});

		fake.addGuild({ id: gPersonal, name: "Personal", ownerId: alice });
		fake.addMember(gPersonal, alice, []);
		fake.addChannel({ id: chPersonal, guild_id: gPersonal, type: ChannelType.GUILD_TEXT, name: "notes" });
		fake.addMessage({ channel_id: chPersonal, author_id: alice, content: "ALICE_PERSONAL_CANARY_999" });

		const manifest = parseManifestToml(
			`
schema = "discord-bot/v1"
[bot]
application_id = "${fake.applicationId}"
bot_token_env = "TOK"
public_key_env = "PUB"
[storage]
path = "${dbPath}"
[[guilds]]
id = "${gShared}"
policy = "shared"
[[guilds]]
id = "${gPersonal}"
policy = "personal"
`,
			{ env: { TOK: fake.botToken, PUB: pubHex } },
		);

		const core = new DiscordStore(dbPath); cleanups.push(() => core.close());
		const control = new ControlStore(core);
		const rest = new DiscordRestClient({ apiBase: "https://discord.com/api/v10", botToken: fake.botToken, applicationId: fake.applicationId, fetchImpl: fake.fetchImpl });
		const prov = buildProvenance(process.cwd());
		const consent = new BotConsentController(manifest, control, rest, prov);
		const gw = new DiscordGatewayClient({ manifest, control, rest, consent });

		await consent.handleGuildJoin(gShared, alice);
		control.activateGuild(gShared, alice, [chShared], null);
		control.shareMember(control.guildControl(gShared)!, alice, [chShared], {});
		await gw.reconcileGuild(gShared);
		await consent.handleGuildJoin(gPersonal, alice);
		await gw.reconcileGuild(gPersonal);

		// Unconsented Carol: ZERO bytes of forward, thread title, or handle anywhere on disk
		core.checkpoint();
		expect(scanDisk(dbPath, "CAROL_FORWARDED_PLAINTEXT_888")).toBe(0);
		expect(scanDisk(dbPath, "CAROL_SECRET_THREAD_TITLE_777")).toBe(0);
		expect(scanDisk(dbPath, "CAROL_HANDLE_CANARY_222")).toBe(0);

		// Legacy upgraded DB: if bot_workflow_kv still exists on disk, forgetMember still scrubs it
		core.db.exec("CREATE TABLE IF NOT EXISTS bot_workflow_kv (namespace TEXT NOT NULL, key TEXT NOT NULL, guild_id INTEGER NOT NULL DEFAULT 0, author_id INTEGER NOT NULL DEFAULT 0, value_json TEXT NOT NULL, updated_at_ms INTEGER NOT NULL, PRIMARY KEY (namespace, key)) WITHOUT ROWID");
		core.db.query("INSERT INTO bot_workflow_kv (namespace, key, guild_id, author_id, value_json, updated_at_ms) VALUES ('legacy', 'k1', ?, ?, '{}', 1)").run(BigInt(gShared), BigInt(alice));

		// One raw-disk canary sweep over EVERY table of BOTH stores after forgetMember(alice)
		expect(scanDisk(dbPath, "ALICE_MSG_CANARY_444")).toBeGreaterThan(0);
		expect(scanDisk(dbPath, "ALICE_PERSONAL_CANARY_999")).toBeGreaterThan(0);
		control.forgetMember(alice);
		for (const canary of [
			"ALICE_HANDLE_CANARY_111", "ALICE_THREAD_CANARY_333", "ALICE_MSG_CANARY_444",
			"ALICE_ATT_CANARY_555", "ALICE_ALT_CANARY_666", "ALICE_PERSONAL_CANARY_999",
		]) {
			expect(scanDisk(dbPath, canary)).toBe(0);
		}
		expect(core.db.query<{ n: bigint }, []>("SELECT COUNT(*) AS n FROM bot_workflow_kv").get()!.n).toBe(0n);
	});

	test("webhook replays, non-member managers, former-member changes, unredacted open readings, /healthz snowflakes, unconsented last_message_id, and 500 error details are all blocked", async () => {
		const fake = new FakeDiscord();
		const pubHex = await fake.initKeys();
		const g = "280000000000000006", owner = "380000000000000040", bob = "380000000000000041", outsider = "380000000000000042", carol = "380000000000000043";
		const ch = "480000000000000008";
		fake.addUser({ id: owner, username: "owner" }); fake.addUser({ id: bob, username: "bob" }); fake.addUser({ id: carol, username: "carol" });
		fake.addGuild({ id: g, name: "Hardened", ownerId: owner, everyonePerms: Perm.VIEW_CHANNEL | Perm.READ_MESSAGE_HISTORY | Perm.MANAGE_GUILD });
		fake.addMember(g, owner, []); fake.addMember(g, bob, []); fake.addMember(g, carol, []);
		fake.addChannel({ id: ch, guild_id: g, type: ChannelType.GUILD_TEXT, name: "desk", permission_overwrites: [{ id: fake.botUser.id, type: 1, allow: (Perm.VIEW_CHANNEL | Perm.READ_MESSAGE_HISTORY | Perm.SEND_MESSAGES).toString(), deny: "0" }] });

		const manifest = parseManifestToml(
			renderManifestToml({ applicationId: fake.applicationId, storagePath: ":memory:", guilds: [{ id: g, policy: "shared" }] }),
			{ env: { DISCORD_BOT_TOKEN: fake.botToken, DISCORD_PUBLIC_KEY: pubHex } },
		);
		const core = new DiscordStore(":memory:"); cleanups.push(() => core.close());
		const control = new ControlStore(core);
		const rest = new DiscordRestClient({ apiBase: "https://discord.com/api/v10", botToken: fake.botToken, applicationId: fake.applicationId, fetchImpl: fake.fetchImpl });
		const prov = buildProvenance(process.cwd());
		const consent = new BotConsentController(manifest, control, rest, prov);
		const gw = new DiscordGatewayClient({ manifest, control, rest, consent });
		const loggedErrors: unknown[] = [];
		const handler = createHttpHandler({ manifest, control, rest, consent, provenance: prov, onError: (e) => loggedErrors.push(e) });

		await consent.handleGuildJoin(g, owner);
		expect(core.db.query<{ n: bigint }, []>("SELECT COUNT(*) AS n FROM permission_epochs").get()!.n).toBe(0n);

		const oldTs = String(Math.floor(Date.now() / 1000) - 400);
		const body = JSON.stringify({ id: "int-1", type: 1 });
		const oldHeaders = await fake.signRequest(body, oldTs);
		expect(await verifyDiscordSignature(pubHex, oldHeaders["x-signature-ed25519"]!, oldTs, body)).toBe(false);

		const intBody = JSON.stringify({ id: "int-replay-1", type: 3, guild_id: g, member: { user: { id: owner } }, data: { custom_id: "du:about" } });
		const headers = await fake.signRequest(intBody);
		expect((await handler(new Request("https://bot.example.test/discord/interactions", { method: "POST", headers, body: intBody }))).status).toBe(200);
		expect((await handler(new Request("https://bot.example.test/discord/interactions", { method: "POST", headers, body: intBody }))).status).toBe(401);

		const nonMemRes = await consent.handleInteraction({ id: "int-nonmem", type: 3, guild_id: g, member: { user: { id: outsider } }, data: { custom_id: "du:pause" } });
		expect(JSON.stringify(nonMemRes)).toContain("Only a server manager");

		control.activateGuild(g, owner, [ch], null);
		fake.addMessage({ channel_id: ch, author_id: carol, content: "CAROL_ONLY_MSG" });
		await gw.reconcileGuild(g);
		const ownerKey = control.issueKey(owner, null, "o"), bobKey = control.issueKey(bob, null, "b");
		const chList = (await (await handler(new Request(`https://bot.example.test/v1/servers/${g}/channels`, { headers: { authorization: `Bearer ${ownerKey}` } }))).json()) as { channels: { id: string; message_count: number; last_message_id: string | null }[] };
		expect(chList.channels[0]!.message_count).toBe(0);
		expect(chList.channels[0]!.last_message_id).toBeNull();

		control.shareMember(control.guildControl(g)!, owner, [ch], {});
		const m1 = fake.addMessage({ channel_id: ch, author_id: owner, content: "REPLY_TARGET_SECRET_EXCERPT" });
		const m2 = fake.addMessage({ channel_id: ch, author_id: owner, content: `Replying and pinging <@${carol}>`, message_reference: { channel_id: ch, message_id: m1.id } });
		await gw.reconcileGuild(g);
		const opened = (await (await handler(new Request(`https://bot.example.test/v1/channels/${ch}/messages/${m2.id}`, { headers: { authorization: `Bearer ${ownerKey}` } }))).json()) as { reading: { lines: string[] } };
		const msgLine = opened.reading.lines.find((l) => l.startsWith("message:"))!;
		expect(msgLine).not.toContain("REPLY_TARGET_SECRET_EXCERPT");
		expect(msgLine).not.toContain(`<@${carol}>`);
		expect(msgLine).toMatch(/@member-[0-9a-f]{8}/);

		await handler(new Request(`https://bot.example.test/v1/servers/${g}/channels`, { headers: { authorization: `Bearer ${bobKey}` } }));
		const seqBeforeKick = control.lastChangeSeq(g);
		fake.removeMember(g, bob);
		control.setGuildSetting(control.guildControl(g)!, "names", "hidden");
		control.shareMember(control.guildControl(g)!, carol, [ch], {});
		const bobChanges = (await (await handler(new Request(`https://bot.example.test/v1/changes?after=${seqBeforeKick}`, { headers: { authorization: `Bearer ${bobKey}` } }))).json()) as { changes: { kind: string }[] };
		expect(bobChanges.changes.some((c) => c.kind === "member-shared" || c.kind === "server-settings")).toBe(false);
		const bobWire = await (await handler(new Request(`https://bot.example.test/v1/wire?after=${seqBeforeKick}`, { headers: { authorization: `Bearer ${bobKey}` } }))).text();
		expect(bobWire).not.toContain("member_shared");
		expect(bobWire).not.toContain("server_settings");

		control.recordSyncRefusal(g, ch, "backfill_fetch", "SECRET_ERROR_DETAIL_403");
		const healthzText = await (await handler(new Request("https://bot.example.test/healthz"))).text();
		expect(healthzText).toContain('"active_count":1');
		expect(healthzText).not.toContain(g);
		expect(healthzText).not.toContain(ch);
		expect(healthzText).not.toContain("SECRET_ERROR_DETAIL_403");

		// Unexpected 500 error: logs details locally and returns ONLY { error: "internal_error" } to callers
		const badJson = await handler(new Request("https://bot.example.test/mcp", {
			method: "POST", headers: { authorization: `Bearer ${ownerKey}`, "content-type": "application/json" },
			body: "{not-valid-json",
		}));
		expect(badJson.status).toBe(500);
		expect(await badJson.json()).toEqual({ error: "internal_error" });
		expect(loggedErrors.length).toBeGreaterThan(0);

		// R2-M1: Unconsented member's reaction is never persisted to reaction_users on disk
		const wsUrl = fake.startGatewayServer();
		cleanups.push(() => fake.stopGatewayServer());
		manifest.bot.discordGatewayUrl = wsUrl;
		const gwLive = new DiscordGatewayClient({ manifest, control, rest, consent, reconnectBaseMs: 30 });
		cleanups.push(() => gwLive.stop());
		await gwLive.start();
		await gwLive.waitUntilReady();
		fake.dispatchReaction("add", ch, m1.id, bob, { name: "👀" });
		await Bun.sleep(60);
		const bobReactionRows = core.db.query<{ n: bigint }, [bigint]>("SELECT COUNT(*) AS n FROM reaction_users WHERE user_id = ?").get(BigInt(bob))!.n;
		expect(bobReactionRows).toBe(0n);
	});
});
