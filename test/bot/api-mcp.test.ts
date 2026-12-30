import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Perm } from "../../src/permissions.ts";
import { ChannelType } from "../../src/snowflake.ts";
import { DiscordStore } from "../../src/store.ts";
import { parseNdjsonWire } from "../../src/wire.ts";
import { createHttpHandler } from "../../src/api/server.ts";
import { BotConsentController } from "../../src/bot/consent.ts";
import { ControlStore } from "../../src/bot/control-store.ts";
import { DiscordRestClient } from "../../src/bot/discord-rest.ts";
import { buildProvenance } from "../../src/bot/digest.ts";
import { DiscordGatewayClient } from "../../src/bot/gateway.ts";
import { parseManifestToml, renderManifestToml } from "../../src/bot/manifest.ts";
import { FakeDiscord } from "./fake-discord.ts";

const cleanups: Array<() => void> = [];

afterEach(() => {
	while (cleanups.length) cleanups.pop()!();
});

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

describe("Stage 3 — Read API (/v1/*, /v1/wire, /v1/ranges), Sign in with Discord (OAuth 2.1 PKCE), and Hosted /mcp", () => {
	test("end-to-end Sign in with Discord, OAuth 2.1 DCR + PKCE, /v1/*, /v1/wire, /v1/ranges, and /mcp tools", async () => {
		const dir = mkdtempSync(join(tmpdir(), "discord-bot-api-"));
		const dbPath = join(dir, "bot.db");
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

		const fake = new FakeDiscord();
		const pubHex = await fake.initKeys();
		const sharedGuild = "220000000000000001";
		const personalGuild = "220000000000000002";
		const aliceId = "320000000000000001";
		const bobId = "320000000000000002";
		const chShared = "420000000000000001";
		const chPersonal = "420000000000000002";

		fake.addUser({ id: aliceId, username: "alice", global_name: "Alice" });
		fake.addUser({ id: bobId, username: "bob", global_name: "Bob" });

		// Shared guild: Alice shares, Bob does NOT share yet
		fake.addGuild({ id: sharedGuild, name: "Shared Studio", ownerId: aliceId });
		fake.addMember(sharedGuild, aliceId, []);
		fake.addMember(sharedGuild, bobId, []);
		fake.addChannel({
			id: chShared,
			guild_id: sharedGuild,
			type: ChannelType.GUILD_TEXT,
			name: "design",
			permission_overwrites: [
				{ id: fake.botUser.id, type: 1, allow: (Perm.VIEW_CHANNEL | Perm.READ_MESSAGE_HISTORY | Perm.SEND_MESSAGES).toString(), deny: "0" },
			],
		});

		const m1 = fake.addMessage({ channel_id: chShared, author_id: aliceId, content: "First architecture note about lattice" });
		const m2 = fake.addMessage({ channel_id: chShared, author_id: bobId, content: "BOB_UNSHARED_PRIVATE_THOUGHT" });
		const m3 = fake.addMessage({ channel_id: chShared, author_id: aliceId, content: `Second note pinging <@${bobId}> about lattice` });

		// Personal guild: Alice inherent access including bot messages
		fake.addGuild({ id: personalGuild, name: "Alice Lab", ownerId: aliceId });
		fake.addMember(personalGuild, aliceId, []);
		fake.addChannel({ id: chPersonal, guild_id: personalGuild, type: ChannelType.GUILD_TEXT, name: "inbox" });
		const p1 = fake.addMessage({ channel_id: chPersonal, author_id: fake.botUser.id, content: "Automated transcript from bot" });

		const manifest = parseManifestToml(
			renderManifestToml({
				applicationId: fake.applicationId,
				storagePath: dbPath,
				publicUrl: "https://bot.example.test",
				guilds: [
					{ id: sharedGuild, name: "Shared Studio", policy: "shared" },
					{ id: personalGuild, name: "Alice Lab", policy: "personal" },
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
		const provenance = buildProvenance(process.cwd());
		const consent = new BotConsentController(manifest, control, rest, provenance);
		const gw = new DiscordGatewayClient({ manifest, control, rest, consent });

		await consent.handleGuildJoin(sharedGuild, aliceId);
		control.activateGuild(sharedGuild, aliceId, [chShared], null);
		control.shareMember(control.guildControl(sharedGuild)!, aliceId, [chShared], { test: true });
		await gw.reconcileGuild(sharedGuild);

		await consent.handleGuildJoin(personalGuild, aliceId);
		await gw.reconcileGuild(personalGuild);

		const handler = createHttpHandler({ manifest, control, rest, consent, provenance });

		// 1. Direct Sign in with Discord (/signin -> /signin/callback) requires HttpOnly state cookie, issues API key, and revokes Discord token!
		const signInRes = await handler(new Request("https://bot.example.test/signin"));
		expect(signInRes.status).toBe(302);
		const signInCookie = signInRes.headers.get("set-cookie")!.split(";")[0]!;
		const authLoc = new URL(signInRes.headers.get("location")!);
		expect(authLoc.searchParams.get("scope")).toBe("identify");
		expect(authLoc.searchParams.get("prompt")).toBeNull();
		const state = authLoc.searchParams.get("state")!;
		const challenge = authLoc.searchParams.get("code_challenge")!;
		fake.issueOAuthCode({
			code: "disc_code_alice",
			userId: aliceId,
			redirectUri: "https://bot.example.test/signin/callback",
			codeChallenge: challenge,
			clientId: fake.applicationId,
		});
		const cbRes = await handler(
			new Request(`https://bot.example.test/signin/callback?code=disc_code_alice&state=${state}`, {
				headers: { cookie: signInCookie },
			}),
		);
		expect(cbRes.status).toBe(200);
		const cbHtml = await cbRes.text();
		const keyMatch = /dbk_[A-Za-z0-9_-]+/.exec(cbHtml);
		expect(keyMatch).toBeTruthy();
		const aliceKey = keyMatch![0]!;
		expect(fake.audit.revokedOAuthTokens).toContain("fake_oauth_disc_code_alice");

		// 2. OAuth 2.1 DCR + PKCE + explicit consent approval flow for Bob (for MCP!)
		const unauthMcp = await handler(new Request("https://bot.example.test/mcp", { method: "POST", body: "{}" }));
		expect(unauthMcp.status).toBe(401);
		expect(unauthMcp.headers.get("www-authenticate")).toContain("/.well-known/oauth-protected-resource");

		const regRes = await handler(
			new Request("https://bot.example.test/oauth/register", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ client_name: "Test MCP", redirect_uris: ["http://127.0.0.1:9999/cb"] }),
			}),
		);
		expect(regRes.status).toBe(201);
		const { client_id } = (await regRes.json()) as { client_id: string };

		const clientVerifier = "client_pkce_verifier_secret_value_0123456789";
		const clientChallenge = createHash("sha256").update(clientVerifier).digest("base64url");
		const authorizeRes = await handler(
			new Request(
				`https://bot.example.test/authorize?response_type=code&client_id=${client_id}&redirect_uri=${encodeURIComponent("http://127.0.0.1:9999/cb")}&code_challenge=${clientChallenge}&code_challenge_method=S256&state=xyz`,
			),
		);
		expect(authorizeRes.status).toBe(302);
		const oaStateCookie = authorizeRes.headers.get("set-cookie")!.split(";")[0]!;
		const discOAuthUrl = new URL(authorizeRes.headers.get("location")!);
		expect(discOAuthUrl.searchParams.get("prompt")).toBeNull();
		fake.issueOAuthCode({
			code: "disc_code_bob",
			userId: bobId,
			redirectUri: "https://bot.example.test/signin/callback",
			codeChallenge: discOAuthUrl.searchParams.get("code_challenge")!,
			clientId: fake.applicationId,
		});
		const oaCbRes = await handler(
			new Request(`https://bot.example.test/signin/callback?code=disc_code_bob&state=${discOAuthUrl.searchParams.get("state")}`, {
				headers: { cookie: oaStateCookie },
			}),
		);
		expect(oaCbRes.status).toBe(200);
		expect(oaCbRes.headers.get("x-frame-options")).toBe("DENY");
		expect(oaCbRes.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
		const consentCookie = oaCbRes.headers.get("set-cookie")!.split(";")[0]!;
		const consentHtml = await oaCbRes.text();
		expect(consentHtml).toContain("Test MCP");
		expect(consentHtml).toContain("http://127.0.0.1:9999");
		const handleVal = /name="handle" value="([^"]+)"/.exec(consentHtml)![1]!;
		const csrfVal = /name="csrf" value="([^"]+)"/.exec(consentHtml)![1]!;

		const approveRes = await handler(
			new Request("https://bot.example.test/authorize/approve", {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded", cookie: consentCookie },
				body: new URLSearchParams({ handle: handleVal, csrf: csrfVal, decision: "approve" }),
			}),
		);
		expect(approveRes.status).toBe(302);
		const clientBack = new URL(approveRes.headers.get("location")!);
		const authCode = clientBack.searchParams.get("code")!;
		expect(clientBack.searchParams.get("state")).toBe("xyz");
		expect(fake.audit.revokedOAuthTokens).toContain("fake_oauth_disc_code_bob");

		const tokRes = await handler(
			new Request("https://bot.example.test/oauth/token", {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({
					grant_type: "authorization_code",
					client_id,
					code: authCode,
					redirect_uri: "http://127.0.0.1:9999/cb",
					code_verifier: clientVerifier,
				}),
			}),
		);
		expect(tokRes.status).toBe(200);
		const tokBody = (await tokRes.json()) as { access_token: string; refresh_token: string };
		const bobToken = tokBody.access_token;
		expect(bobToken.startsWith("dbo_")).toBe(true);

		// Refresh token rotation works
		const rotRes = await handler(
			new Request("https://bot.example.test/oauth/token", {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({ grant_type: "refresh_token", client_id, refresh_token: tokBody.refresh_token }),
			}),
		);
		expect(rotRes.status).toBe(200);
		const { access_token: bobFreshToken } = (await rotRes.json()) as { access_token: string };

		// 3. Alice reads /v1/servers (sees BOTH shared & personal!), Bob sees ONLY shared!
		const aliceServers = (await (await handler(new Request("https://bot.example.test/v1/servers", { headers: { authorization: `Bearer ${aliceKey}` } }))).json()) as { servers: { id: string }[] };
		expect(aliceServers.servers.map((s) => s.id).sort()).toEqual([sharedGuild, personalGuild]);

		const bobServers = (await (await handler(new Request("https://bot.example.test/v1/servers", { headers: { authorization: `Bearer ${bobFreshToken}` } }))).json()) as { servers: { id: string }[] };
		expect(bobServers.servers.map((s) => s.id)).toEqual([sharedGuild]);

		// 4. Alice reads chShared -> Bob's unshared message is NOT present & mention of Bob is rewritten to HMAC placeholder!
		const aliceMsgs = (await (await handler(new Request(`https://bot.example.test/v1/channels/${chShared}/messages`, { headers: { authorization: `Bearer ${aliceKey}` } }))).json()) as { messages: { id: string; content: string }[] };
		const aliceText = JSON.stringify(aliceMsgs);
		expect(aliceText).not.toContain("BOB_UNSHARED_PRIVATE_THOUGHT");
		expect(aliceText).not.toContain(`<@${bobId}>`);
		expect(aliceMsgs.messages.find((m) => m.id === m3.id)?.content).toMatch(/@member-[0-9a-f]{8}/);

		// 5. Bob reads chShared -> strict shared mode requires every author (including the caller) to opt in; ZERO bytes persisted on disk!
		const bobMsgs = (await (await handler(new Request(`https://bot.example.test/v1/channels/${chShared}/messages`, { headers: { authorization: `Bearer ${bobFreshToken}` } }))).json()) as { messages: { id: string; content: string }[] };
		expect(bobMsgs.messages.some((m) => m.id === m2.id)).toBe(false);
		expect(bobMsgs.messages.some((m) => m.id === m1.id)).toBe(true);
		core.checkpoint();
		expect(scanDisk(dbPath, "BOB_UNSHARED_PRIVATE_THOUGHT")).toBe(0);

		// 6. Alice reads personal guild -> bot message p1 is visible inherently!
		const personalMsgs = (await (await handler(new Request(`https://bot.example.test/v1/channels/${chPersonal}/messages`, { headers: { authorization: `Bearer ${aliceKey}` } }))).json()) as { messages: { id: string; content: string }[] };
		expect(personalMsgs.messages.some((m) => m.id === p1.id && m.content === "Automated transcript from bot")).toBe(true);

		// 7. /v1/wire emits strict Track-B-validated discord-shape/v1 NDJSON with zero leaks!
		const wireRes = await handler(new Request(`https://bot.example.test/v1/wire?guild_id=${sharedGuild}`, { headers: { authorization: `Bearer ${aliceKey}` } }));
		expect(wireRes.status).toBe(200);
		const wireText = await wireRes.text();
		expect(wireText).not.toContain("BOB_UNSHARED_PRIVATE_THOUGHT");
		expect(wireText).not.toContain(`<@${bobId}>`);
		const batches = parseNdjsonWire(wireText);
		expect(batches.length).toBeGreaterThan(0);

		// 8. /v1/ranges resolves url..url range cleanly
		const rangeSpec = `https://discord.com/channels/${sharedGuild}/${chShared}/${m1.id}..https://discord.com/channels/${sharedGuild}/${chShared}/${m3.id}`;
		const rangeRes = await handler(
			new Request(`https://bot.example.test/v1/ranges?spec=${encodeURIComponent(rangeSpec)}`, {
				headers: { authorization: `Bearer ${aliceKey}` },
			}),
		);
		expect(rangeRes.status).toBe(200);
		const rangeData = (await rangeRes.json()) as { messages: { id: string }[] };
		expect(rangeData.messages.map((m) => m.id)).toEqual([m1.id, m3.id]);

		// 9. Hosted /mcp works for initialize, tools/list, search, open, range, and list
		const mcpCall = async (token: string, method: string, params?: unknown) => {
			const r = await handler(
				new Request("https://bot.example.test/mcp", {
					method: "POST",
					headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
					body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
				}),
			);
			return (await r.json()) as { result: Record<string, unknown> };
		};

		const initRes = await mcpCall(aliceKey, "initialize");
		expect(initRes.result.protocolVersion).toBe("2025-03-26");

		const listTools = await mcpCall(aliceKey, "tools/list");
		const toolNames = (listTools.result.tools as { name: string }[]).map((t) => t.name);
		expect(toolNames).toEqual(["list", "open", "search", "range", "changes", "connections"]);

		const searchCall = await mcpCall(aliceKey, "tools/call", {
			name: "search",
			arguments: { guild_id: sharedGuild, query: "lattice" },
		});
		expect(JSON.stringify(searchCall)).toContain("First architecture note about lattice");
		expect(JSON.stringify(searchCall)).not.toContain("BOB_UNSHARED_PRIVATE_THOUGHT");

		const rangeCall = await mcpCall(aliceKey, "tools/call", {
			name: "range",
			arguments: { spec: rangeSpec },
		});
		expect(JSON.stringify(rangeCall)).toContain("First architecture note");
		expect(JSON.stringify(rangeCall)).not.toContain(`<@${bobId}>`);

		const changesCall = await mcpCall(aliceKey, "tools/call", {
			name: "changes",
			arguments: {},
		});
		const changesText = (changesCall.result.content as Array<{ text: string }>)[0]!.text;
		expect(changesText).not.toContain("1970-");
		expect(changesText).toContain(`[${new Date().getUTCFullYear()}-`);
	});
});
