import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { Perm } from "../../src/permissions.ts";
import { ChannelType } from "../../src/snowflake.ts";
import { DiscordStore } from "../../src/store.ts";
import { createHttpHandler } from "../../src/api/server.ts";
import { BotConsentController } from "../../src/bot/consent.ts";
import { ControlStore } from "../../src/bot/control-store.ts";
import { buildProvenance } from "../../src/bot/digest.ts";
import { DiscordRestClient } from "../../src/bot/discord-rest.ts";
import { DiscordGatewayClient } from "../../src/bot/gateway.ts";
import { parseManifestToml, renderManifestToml } from "../../src/bot/manifest.ts";
import { FakeDiscord } from "./fake-discord.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
	while (cleanups.length) cleanups.pop()!();
});

async function mcpCall(
	handler: (req: Request) => Promise<Response>,
	token: string,
	name: string,
	args: Record<string, unknown>,
) {
	const res = await handler(
		new Request("https://bot.example.test/mcp", {
			method: "POST",
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
		}),
	);
	expect(res.status).toBe(200);
	return (await res.json()) as {
		result: { isError?: boolean; content: Array<{ text: string }>; structuredContent?: Record<string, unknown> };
	};
}

async function signInViaOAuthMcp(
	handler: (req: Request) => Promise<Response>,
	fake: FakeDiscord,
	userId: string,
): Promise<string> {
	const regRes = await handler(
		new Request("https://bot.example.test/oauth/register", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ client_name: "Remote MCP Client", redirect_uris: ["http://127.0.0.1:9911/cb"] }),
		}),
	);
	expect(regRes.status).toBe(201);
	const { client_id } = (await regRes.json()) as { client_id: string };
	const verifier = "pkce_verifier_personal_member_test_0123456789";
	const challenge = createHash("sha256").update(verifier).digest("base64url");

	const authRes = await handler(
		new Request(
			`https://bot.example.test/authorize?response_type=code&client_id=${client_id}&redirect_uri=${encodeURIComponent("http://127.0.0.1:9911/cb")}&code_challenge=${challenge}&code_challenge_method=S256&state=s1`,
		),
	);
	expect(authRes.status).toBe(302);
	const stateCookie = authRes.headers.get("set-cookie")!.split(";")[0]!;
	const discUrl = new URL(authRes.headers.get("location")!);
	fake.issueOAuthCode({
		code: `disc_code_${userId}`,
		userId,
		redirectUri: "https://bot.example.test/signin/callback",
		codeChallenge: discUrl.searchParams.get("code_challenge")!,
		clientId: fake.applicationId,
	});
	const cbRes = await handler(
		new Request(`https://bot.example.test/signin/callback?code=disc_code_${userId}&state=${discUrl.searchParams.get("state")}`, {
			headers: { cookie: stateCookie },
		}),
	);
	expect(cbRes.status).toBe(200);
	const consentCookie = cbRes.headers.get("set-cookie")!.split(";")[0]!;
	const html = await cbRes.text();
	const handle = /name="handle" value="([^"]+)"/.exec(html)![1]!;
	const csrf = /name="csrf" value="([^"]+)"/.exec(html)![1]!;

	const approveRes = await handler(
		new Request("https://bot.example.test/authorize/approve", {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded", cookie: consentCookie },
			body: new URLSearchParams({ handle, csrf, decision: "approve" }),
		}),
	);
	expect(approveRes.status).toBe(302);
	const authCode = new URL(approveRes.headers.get("location")!).searchParams.get("code")!;

	const tokRes = await handler(
		new Request("https://bot.example.test/oauth/token", {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({
				grant_type: "authorization_code",
				client_id,
				code: authCode,
				redirect_uri: "http://127.0.0.1:9911/cb",
				code_verifier: verifier,
			}),
		}),
	);
	expect(tokRes.status).toBe(200);
	return ((await tokRes.json()) as { access_token: string }).access_token;
}

describe("Personal server — non-owner member permission isolation across all 6 surfaces + /mcp", () => {
	test("non-owner member sees ONLY Discord-permitted channels and private threads, never hidden channels, hidden thread titles, cross-channel quotes, or revoked access", async () => {
		const fake = new FakeDiscord();
		const pubHex = await fake.initKeys();

		const guildId = "290000000000000001";
		const ownerId = "390000000000000001";
		const guestId = "390000000000000002";
		const outsiderId = "390000000000000003";
		const memberRoleId = "590000000000000001";

		const chPublic = "490000000000000001";
		const chHiddenOverwrite = "490000000000000002";
		const chHiddenNoHistory = "490000000000000003";
		const chRevocable = "490000000000000004";
		const thPublic = "490000000000000010";
		const thInHidden = "490000000000000011";
		const thPrivMember = "490000000000000012";
		const thPrivExcluded = "490000000000000013";
		const thPrivRevocable = "490000000000000014";

		fake.addUser({ id: ownerId, username: "owner", global_name: "Owner" });
		fake.addUser({ id: guestId, username: "guest", global_name: "Guest" });
		fake.addUser({ id: outsiderId, username: "outsider", global_name: "Outsider" });

		fake.addGuild({
			id: guildId,
			name: "Personal Research Lab",
			ownerId,
			everyonePerms: Perm.VIEW_CHANNEL | Perm.READ_MESSAGE_HISTORY | Perm.SEND_MESSAGES,
		});
		fake.addRole(guildId, { id: memberRoleId, name: "guest-role", permissions: 0n });
		fake.addMember(guildId, ownerId, []);
		fake.addMember(guildId, guestId, [memberRoleId]);

		const botReadOverwrite = {
			id: fake.botUser.id,
			type: 1 as const,
			allow: (Perm.VIEW_CHANNEL | Perm.READ_MESSAGE_HISTORY | Perm.SEND_MESSAGES).toString(),
			deny: "0",
		};

		fake.addChannel({
			id: chPublic,
			guild_id: guildId,
			type: ChannelType.GUILD_TEXT,
			name: "general",
			permission_overwrites: [botReadOverwrite],
		});
		fake.addChannel({
			id: chHiddenOverwrite,
			guild_id: guildId,
			type: ChannelType.GUILD_TEXT,
			name: "HIDDEN_DIARY_CH_NAME",
			permission_overwrites: [
				{ id: guildId, type: 0, allow: "0", deny: Perm.VIEW_CHANNEL.toString() },
				botReadOverwrite,
			],
		});
		fake.addChannel({
			id: chHiddenNoHistory,
			guild_id: guildId,
			type: ChannelType.GUILD_TEXT,
			name: "NO_HISTORY_CH_NAME",
			permission_overwrites: [
				{ id: memberRoleId, type: 0, allow: "0", deny: Perm.READ_MESSAGE_HISTORY.toString() },
				botReadOverwrite,
			],
		});
		fake.addChannel({
			id: chRevocable,
			guild_id: guildId,
			type: ChannelType.GUILD_TEXT,
			name: "temp-shared",
			permission_overwrites: [botReadOverwrite],
		});

		fake.addChannel({
			id: thPublic,
			guild_id: guildId,
			type: ChannelType.PUBLIC_THREAD,
			parent_id: chPublic,
			owner_id: ownerId,
			name: "open-discussion-thread",
		});
		fake.addChannel({
			id: thInHidden,
			guild_id: guildId,
			type: ChannelType.PUBLIC_THREAD,
			parent_id: chHiddenOverwrite,
			owner_id: ownerId,
			name: "SECRET_THREAD_INSIDE_HIDDEN_CHANNEL_TITLE",
		});
		fake.addChannel({
			id: thPrivMember,
			guild_id: guildId,
			type: ChannelType.PRIVATE_THREAD,
			parent_id: chPublic,
			owner_id: ownerId,
			name: "guest-private-room",
		});
		fake.addThreadMember(thPrivMember, guestId);

		fake.addChannel({
			id: thPrivExcluded,
			guild_id: guildId,
			type: ChannelType.PRIVATE_THREAD,
			parent_id: chPublic,
			owner_id: ownerId,
			name: "SECRET_PRIVATE_THREAD_TITLE_EXCLUDED",
		});
		fake.addThreadMember(thPrivExcluded, ownerId);

		fake.addChannel({
			id: thPrivRevocable,
			guild_id: guildId,
			type: ChannelType.PRIVATE_THREAD,
			parent_id: chPublic,
			owner_id: ownerId,
			name: "REVOCABLE_PRIV_THREAD_TITLE",
		});
		fake.addThreadMember(thPrivRevocable, guestId);

		// Populate messages across every channel/thread
		const mPublic = fake.addMessage({ channel_id: chPublic, author_id: ownerId, content: "VISIBLE_PUBLIC_GREETING lattice" });
		const mDeletedInPublic = fake.addMessage({ channel_id: chPublic, author_id: ownerId, content: "PRIVATE_DELETED_OWNER_DRAFT" });
		const mHidden = fake.addMessage({ channel_id: chHiddenOverwrite, author_id: ownerId, content: "CANARY_HIDDEN_OVERWRITE_SECRET lattice" });
		const mNoHistory = fake.addMessage({ channel_id: chHiddenNoHistory, author_id: ownerId, content: "CANARY_NO_HISTORY_SECRET lattice" });
		const mInHiddenThread = fake.addMessage({ channel_id: thInHidden, author_id: ownerId, content: "CANARY_THREAD_IN_HIDDEN_SECRET lattice" });
		const mPrivMember = fake.addMessage({ channel_id: thPrivMember, author_id: ownerId, content: "VISIBLE_GUEST_PRIVATE_THREAD_NOTE lattice" });
		const mPrivExcluded = fake.addMessage({ channel_id: thPrivExcluded, author_id: ownerId, content: "CANARY_PRIVATE_THREAD_EXCLUDED_SECRET lattice" });
		const mRevocable = fake.addMessage({ channel_id: chRevocable, author_id: ownerId, content: "CANARY_REVOKED_AFTER_SIGNIN_SECRET lattice" });
		const mPrivRevocable = fake.addMessage({ channel_id: thPrivRevocable, author_id: ownerId, content: "CANARY_REVOKED_PRIV_THREAD_SECRET lattice" });
		const mPublicThread = fake.addMessage({ channel_id: thPublic, author_id: ownerId, content: "VISIBLE_PUBLIC_THREAD_NOTE" });

		// Reply & forward in public channel quoting hidden channel AND excluded private thread AND revocable private thread
		const mReplyToHidden = fake.addMessage({
			channel_id: chPublic,
			author_id: ownerId,
			content: "Reply container in public channel",
			message_reference: { type: 0, guild_id: guildId, channel_id: chHiddenOverwrite, message_id: mHidden.id },
		});
		const mForwardFromHidden = fake.addMessage({
			channel_id: chPublic,
			author_id: ownerId,
			content: "Forward container from hidden channel",
			message_reference: { type: 1, guild_id: guildId, channel_id: chHiddenOverwrite, message_id: mHidden.id },
			message_snapshots: [
				{
					message: {
						id: mHidden.id,
						channel_id: chHiddenOverwrite,
						author: { id: ownerId, username: "owner" },
						timestamp: mHidden.timestamp,
						content: "CANARY_FORWARDED_FROM_HIDDEN_CH",
					},
				},
			],
		});
		const mForwardFromPriv = fake.addMessage({
			channel_id: chPublic,
			author_id: ownerId,
			content: "Forward container from excluded private thread",
			message_reference: { type: 1, guild_id: guildId, channel_id: thPrivExcluded, message_id: mPrivExcluded.id },
			message_snapshots: [
				{
					message: {
						id: mPrivExcluded.id,
						channel_id: thPrivExcluded,
						author: { id: ownerId, username: "owner" },
						timestamp: mPrivExcluded.timestamp,
						content: "CANARY_FORWARDED_FROM_PRIV_THREAD",
					},
				},
			],
		});
		// Forward from revocable private thread (guest can see BEFORE removal, MUST NOT see AFTER removal even with stale permission_epochs!)
		const mForwardFromRevPriv = fake.addMessage({
			channel_id: chPublic,
			author_id: ownerId,
			content: "Forward container from revocable private thread",
			message_reference: { type: 1, guild_id: guildId, channel_id: thPrivRevocable, message_id: mPrivRevocable.id },
			message_snapshots: [
				{
					message: {
						id: mPrivRevocable.id,
						channel_id: thPrivRevocable,
						author: { id: ownerId, username: "owner" },
						timestamp: mPrivRevocable.timestamp,
						content: "CANARY_FORWARDED_FROM_REVOCABLE_PRIV",
					},
				},
			],
		});

		const manifest = parseManifestToml(
			renderManifestToml({
				applicationId: fake.applicationId,
				storagePath: ":memory:",
				publicUrl: "https://bot.example.test",
				guilds: [{ id: guildId, name: "Personal Research Lab", policy: "personal" }],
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
		const provenance = buildProvenance(process.cwd());
		const consent = new BotConsentController(manifest, control, rest, provenance);
		const gw = new DiscordGatewayClient({ manifest, control, rest, consent });

		await consent.handleGuildJoin(guildId, ownerId);
		await gw.reconcileGuild(guildId);
		// Delete mDeletedInPublic so hide-mode retains it privately for owner only
		await (gw as unknown as { handleDispatch: (t: string, d: Record<string, unknown>, gap: boolean) => Promise<void> }).handleDispatch(
			"MESSAGE_DELETE",
			{ id: mDeletedInPublic.id, channel_id: chPublic, guild_id: guildId },
			false,
		);

		const handler = createHttpHandler({ manifest, control, rest, consent, provenance });

		// Guest signs in via OAuth 2.1 + PKCE + consent (remote MCP flow)
		const guestToken = await signInViaOAuthMcp(handler, fake, guestId);
		const ownerKey = control.issueKey(ownerId, null, "owner");
		const outsiderKey = control.issueKey(outsiderId, null, "outsider");
		const guestH = { authorization: `Bearer ${guestToken}` };
		const ownerH = { authorization: `Bearer ${ownerKey}` };
		const outsiderH = { authorization: `Bearer ${outsiderKey}` };

		// Verify /mcp tools/list exposes ONLY the bot's 6 tools (zero external runtime tools)
		const toolsListRes = await handler(
			new Request("https://bot.example.test/mcp", {
				method: "POST",
				headers: { ...guestH, "content-type": "application/json" },
				body: JSON.stringify({ jsonrpc: "2.0", id: 0, method: "tools/list", params: {} }),
			}),
		);
		const toolsList = (await toolsListRes.json()) as { result: { tools: Array<{ name: string }> } };
		expect(toolsList.result.tools.map((t) => t.name).sort()).toEqual(["changes", "connections", "list", "open", "range", "search"]);

		// 1. Pre-revocation: guest CAN read chRevocable and thPrivRevocable (which populates SQLite permission_epochs!)
		expect((await handler(new Request(`https://bot.example.test/v1/channels/${chRevocable}/messages`, { headers: guestH }))).status).toBe(200);
		expect((await handler(new Request(`https://bot.example.test/v1/channels/${thPrivRevocable}/messages`, { headers: guestH }))).status).toBe(200);
		expect(await (await handler(new Request(`https://bot.example.test/v1/channels/${chRevocable}/messages`, { headers: guestH }))).text()).toContain("CANARY_REVOKED_AFTER_SIGNIN_SECRET");

		// 2. Revoke guest's access to chRevocable (overwrite deny VIEW_CHANNEL) AND remove guest from thPrivRevocable AFTER sign-in!
		fake.channels.get(chRevocable)!.permission_overwrites = [
			{ id: guildId, type: 0, allow: "0", deny: Perm.VIEW_CHANNEL.toString() },
			botReadOverwrite,
		];
		fake.threadMembers.get(thPrivRevocable)?.delete(guestId);

		// 3. Collect every forbidden canary that MUST NEVER appear in any guest response
		// Note: chHiddenNoHistory grants VIEW_CHANNEL without READ_MESSAGE_HISTORY, so Discord shows its channel name
		// in the sidebar and <#id> mentions while refusing all message history (CANARY_NO_HISTORY_SECRET stays forbidden!).
		const forbiddenCanaries = [
			"HIDDEN_DIARY_CH_NAME",
			"SECRET_THREAD_INSIDE_HIDDEN_CHANNEL_TITLE",
			"SECRET_PRIVATE_THREAD_TITLE_EXCLUDED",
			"REVOCABLE_PRIV_THREAD_TITLE",
			"CANARY_HIDDEN_OVERWRITE_SECRET",
			"CANARY_NO_HISTORY_SECRET",
			"CANARY_THREAD_IN_HIDDEN_SECRET",
			"CANARY_PRIVATE_THREAD_EXCLUDED_SECRET",
			"CANARY_REVOKED_AFTER_SIGNIN_SECRET",
			"CANARY_REVOKED_PRIV_THREAD_SECRET",
			"PRIVATE_DELETED_OWNER_DRAFT",
			chHiddenOverwrite,
			chRevocable,
			thInHidden,
			thPrivExcluded,
			thPrivRevocable,
		];
		const assertZeroLeaks = (label: string, payload: unknown) => {
			const text = typeof payload === "string" ? payload : JSON.stringify(payload);
			for (const needle of forbiddenCanaries) {
				expect(text, `${label} leaked ${needle}`).not.toContain(needle);
			}
		};

		// Surface 1: list (/v1/servers, /v1/servers/:id/channels, /v1/channels/:id/threads, MCP list)
		const serversBody = await (await handler(new Request("https://bot.example.test/v1/servers", { headers: guestH }))).json() as { servers: Array<{ id: string }> };
		expect(serversBody.servers.map((s) => s.id)).toEqual([guildId]);
		assertZeroLeaks("v1/servers", serversBody);

		const chListBody = await (await handler(new Request(`https://bot.example.test/v1/servers/${guildId}/channels`, { headers: guestH }))).json() as { channels: Array<{ id: string; name: string; message_count: number; last_message_id: string | null }> };
		expect(chListBody.channels.map((c) => c.id).sort()).toEqual([chHiddenNoHistory, chPublic, thPrivMember, thPublic].sort());
		const noHistEntry = chListBody.channels.find((c) => c.id === chHiddenNoHistory)!;
		expect(noHistEntry.name).toBe("NO_HISTORY_CH_NAME");
		expect(noHistEntry.message_count).toBe(0);
		expect(noHistEntry.last_message_id).toBeNull();
		assertZeroLeaks("v1/servers/:id/channels", chListBody);

		const pubThreads = await (await handler(new Request(`https://bot.example.test/v1/channels/${chPublic}/threads`, { headers: guestH }))).json() as { threads: Array<{ id: string }> };
		expect(pubThreads.threads.map((t) => t.id).sort()).toEqual([thPrivMember, thPublic].sort());
		assertZeroLeaks("v1/channels/:pub/threads", pubThreads);
		expect((await handler(new Request(`https://bot.example.test/v1/channels/${chHiddenOverwrite}/threads`, { headers: guestH }))).status).toBe(403);
		expect((await handler(new Request(`https://bot.example.test/v1/channels/${chRevocable}/threads`, { headers: guestH }))).status).toBe(403);

		const mcpListGuild = await mcpCall(handler, guestToken, "list", { guild_id: guildId });
		expect(mcpListGuild.result.isError).toBeUndefined();
		assertZeroLeaks("mcp list", mcpListGuild);
		expect(mcpListGuild.result.content[0]!.text).toContain("#general");
		expect(mcpListGuild.result.content[0]!.text).toContain("#general > guest-private-room");

		// Surface 2: open (/v1/channels/:id/messages, /v1/channels/:id/messages/:msgId, MCP open)
		for (const blockedCh of [chHiddenOverwrite, chHiddenNoHistory, chRevocable, thInHidden, thPrivExcluded, thPrivRevocable]) {
			const res = await handler(new Request(`https://bot.example.test/v1/channels/${blockedCh}/messages`, { headers: guestH }));
			expect(res.status).toBe(403);
			assertZeroLeaks(`v1/open blocked ${blockedCh}`, await res.text());
			const mcpRes = await mcpCall(handler, guestToken, "open", { channel_id: blockedCh });
			expect(mcpRes.result.isError).toBe(true);
			assertZeroLeaks(`mcp open blocked ${blockedCh}`, mcpRes);
		}
		expect((await handler(new Request(`https://bot.example.test/v1/channels/${chHiddenOverwrite}/messages/${mHidden.id}`, { headers: guestH }))).status).toBe(403);
		expect((await handler(new Request(`https://bot.example.test/v1/channels/${thPrivExcluded}/messages/${mPrivExcluded.id}`, { headers: guestH }))).status).toBe(403);
		expect((await handler(new Request(`https://bot.example.test/v1/channels/${chRevocable}/messages/${mRevocable.id}`, { headers: guestH }))).status).toBe(403);

		// Reading public channel hides replies to hidden channels, and shows forwarded copies without leaking origin metadata!
		const pubMsgs = await (await handler(new Request(`https://bot.example.test/v1/channels/${chPublic}/messages`, { headers: guestH }))).json() as {
			messages: Array<{
				id: string;
				reply_to?: unknown;
				forwards: Array<{
					redacted: boolean;
					content?: string;
					origin_channel_id: string | null;
					origin_message_id: string | null;
					origin_channel_name: string | null;
					origin_place: string | null;
					origin_ref: string | null;
				}>;
			}>;
		};
		assertZeroLeaks("v1/channels/:pub/messages", pubMsgs);
		expect(pubMsgs.messages.some((m) => m.id === mPublic.id)).toBe(true);
		const projReply = pubMsgs.messages.find((m) => m.id === mReplyToHidden.id)!;
		expect(projReply.reply_to).toBeUndefined();
		for (const [fwdId, expectedToken] of [
			[mForwardFromHidden.id, "CANARY_FORWARDED_FROM_HIDDEN_CH"],
			[mForwardFromPriv.id, "CANARY_FORWARDED_FROM_PRIV_THREAD"],
			[mForwardFromRevPriv.id, "CANARY_FORWARDED_FROM_REVOCABLE_PRIV"],
		] as const) {
			const projFwd = pubMsgs.messages.find((m) => m.id === fwdId)!;
			expect(projFwd.forwards).toHaveLength(1);
			expect(projFwd.forwards[0]!.redacted).toBe(false);
			expect(projFwd.forwards[0]!.content).toContain(expectedToken);
			expect(projFwd.forwards[0]!.origin_channel_id).toBeNull();
			expect(projFwd.forwards[0]!.origin_message_id).toBeNull();
			expect(projFwd.forwards[0]!.origin_channel_name).toBeNull();
			expect(projFwd.forwards[0]!.origin_place).toBeNull();
			expect(projFwd.forwards[0]!.origin_ref).toBeNull();
		}
		const mcpOpenPub = await mcpCall(handler, guestToken, "open", { channel_id: chPublic, format: "json" });
		assertZeroLeaks("mcp open public", mcpOpenPub);
		const mcpOpenPriv = await mcpCall(handler, guestToken, "open", { channel_id: thPrivMember });
		expect(mcpOpenPriv.result.content[0]!.text).toContain("VISIBLE_GUEST_PRIVATE_THREAD_NOTE");
		assertZeroLeaks("mcp open member priv thread", mcpOpenPriv);
		const mcpOpenMsg = await mcpCall(handler, guestToken, "open", { channel_id: chPublic, message_id: mReplyToHidden.id });
		assertZeroLeaks("mcp open reply msg", mcpOpenMsg);

		// Surface 3: search (/v1/servers/:id/search + MCP search — non-forwarded hidden canaries return 0; forwarded copies match in chPublic with zero origin leaks!)
		const expectedFwdCarrier = new Map<string, string>([
			["CANARY_FORWARDED_FROM_HIDDEN_CH", mForwardFromHidden.id],
			["CANARY_FORWARDED_FROM_PRIV_THREAD", mForwardFromPriv.id],
			["CANARY_FORWARDED_FROM_REVOCABLE_PRIV", mForwardFromRevPriv.id],
		]);
		for (const q of [
			"lattice",
			"CANARY_HIDDEN_OVERWRITE_SECRET",
			"CANARY_PRIVATE_THREAD_EXCLUDED_SECRET",
			"CANARY_REVOKED_AFTER_SIGNIN_SECRET",
			"CANARY_REVOKED_PRIV_THREAD_SECRET",
			"CANARY_FORWARDED_FROM_HIDDEN_CH",
			"CANARY_FORWARDED_FROM_PRIV_THREAD",
			"CANARY_FORWARDED_FROM_REVOCABLE_PRIV",
		]) {
			const sBody = await (await handler(new Request(`https://bot.example.test/v1/servers/${guildId}/search?q=${encodeURIComponent(q)}`, { headers: guestH }))).json() as { hits: Array<{ message: { id: string } }> };
			assertZeroLeaks(`v1/search ${q}`, sBody.hits);
			if (q === "lattice") {
				expect(sBody.hits.map((h) => h.message.id).sort()).toEqual([mPrivMember.id, mPublic.id].sort());
			} else if (expectedFwdCarrier.has(q)) {
				expect(sBody.hits.map((h) => h.message.id)).toEqual([expectedFwdCarrier.get(q)!]);
			} else {
				expect(sBody.hits).toHaveLength(0);
			}
			const mcpS = await mcpCall(handler, guestToken, "search", { guild_id: guildId, query: q, format: "json" });
			const mcpHits = (mcpS.result.structuredContent as { hits: Array<{ message: { id: string } }> }).hits;
			assertZeroLeaks(`mcp search ${q}`, mcpHits);
			if (expectedFwdCarrier.has(q)) {
				expect(mcpHits.map((h) => h.message.id)).toEqual([expectedFwdCarrier.get(q)!]);
			} else if (q !== "lattice") {
				expect(mcpHits).toHaveLength(0);
			}
		}
		// Searching with explicit hidden channel_id filter returns 0 hits
		const hiddenFilterSearch = await (await handler(new Request(`https://bot.example.test/v1/servers/${guildId}/search?q=lattice&channel_id=${chHiddenOverwrite}`, { headers: guestH }))).json() as { hits: unknown[] };
		expect(hiddenFilterSearch.hits).toHaveLength(0);

		// Surface 4: range (/v1/ranges + MCP range — guild-wide with include_threads=true AND direct hidden specs)
		const guildRange = await (await handler(new Request(`https://bot.example.test/v1/ranges?spec=${encodeURIComponent(`discord:guild:${guildId}`)}&include_threads=true`, { headers: guestH }))).json() as { messages: Array<{ id: string }> };
		assertZeroLeaks("v1/ranges guild", guildRange);
		expect(guildRange.messages.some((m) => m.id === mPublic.id)).toBe(true);
		expect(guildRange.messages.some((m) => m.id === mPublicThread.id)).toBe(true);
		expect(guildRange.messages.some((m) => m.id === mPrivMember.id)).toBe(true);
		for (const blockedCh of [chHiddenOverwrite, chRevocable, thInHidden, thPrivExcluded, thPrivRevocable]) {
			expect((await handler(new Request(`https://bot.example.test/v1/ranges?spec=${blockedCh}`, { headers: guestH }))).status).toBe(403);
			const mcpR = await mcpCall(handler, guestToken, "range", { spec: blockedCh });
			expect(mcpR.result.isError).toBe(true);
			assertZeroLeaks(`mcp range blocked ${blockedCh}`, mcpR);
		}
		const mcpGuildRange = await mcpCall(handler, guestToken, "range", { spec: `discord:guild:${guildId}`, include_threads: true });
		assertZeroLeaks("mcp range guild", mcpGuildRange);

		// Surface 5: changes (/v1/changes + MCP changes)
		const changesBody = await (await handler(new Request("https://bot.example.test/v1/changes?after=0", { headers: guestH }))).json();
		assertZeroLeaks("v1/changes", changesBody);
		const mcpChanges = await mcpCall(handler, guestToken, "changes", { after: 0 });
		assertZeroLeaks("mcp changes", mcpChanges);

		// Surface 6: wire (/v1/wire)
		const wireText = await (await handler(new Request(`https://bot.example.test/v1/wire?guild_id=${guildId}&after=0`, { headers: guestH }))).text();
		assertZeroLeaks("v1/wire", wireText);
		expect(wireText).toContain("VISIBLE_PUBLIC_GREETING");
		expect(wireText).toContain("VISIBLE_GUEST_PRIVATE_THREAD_NOTE");

		// Surface 7: connections (/v1/connections + MCP connections)
		const connPublicRes = await handler(new Request(`https://bot.example.test/v1/connections?ref=${encodeURIComponent(`discord:channel:${chPublic}`)}`, { headers: guestH }));
		expect(connPublicRes.status).toBe(200);
		assertZeroLeaks("v1/connections public channel", await connPublicRes.json());
		const connHiddenRes = await handler(new Request(`https://bot.example.test/v1/connections?ref=${encodeURIComponent(`discord:channel:${chHiddenOverwrite}`)}`, { headers: guestH }));
		expect(connHiddenRes.status).toBe(403);
		const mcpConnPublic = await mcpCall(handler, guestToken, "connections", { ref: `discord:channel:${chPublic}` });
		assertZeroLeaks("mcp connections public channel", mcpConnPublic);
		const mcpConnHidden = await mcpCall(handler, guestToken, "connections", { ref: `discord:channel:${chHiddenOverwrite}` });
		expect(mcpConnHidden.result.isError).toBe(true);
		assertZeroLeaks("mcp connections hidden channel", mcpConnHidden);

		// Manager-only endpoints remain blocked for non-manager guest, while owner keeps full access!
		expect((await handler(new Request(`https://bot.example.test/v1/channels/${chPublic}/deleted`, { headers: guestH }))).status).toBe(403);
		const ownerDeleted = await (await handler(new Request(`https://bot.example.test/v1/channels/${chPublic}/deleted`, { headers: ownerH }))).json() as { deleted: Array<{ content: string }> };
		expect(ownerDeleted.deleted.some((d) => d.content === "PRIVATE_DELETED_OWNER_DRAFT")).toBe(true);
		const ownerHidden = await (await handler(new Request(`https://bot.example.test/v1/channels/${chHiddenOverwrite}/messages`, { headers: ownerH }))).json() as { messages: Array<{ content: string }> };
		expect(ownerHidden.messages.some((m) => m.content.includes("CANARY_HIDDEN_OVERWRITE_SECRET"))).toBe(true);

		// Outsider (not a member of the personal server at all) is completely denied everywhere!
		const outsiderServers = await (await handler(new Request("https://bot.example.test/v1/servers", { headers: outsiderH }))).json() as { servers: unknown[] };
		expect(outsiderServers.servers).toHaveLength(0);
		expect((await handler(new Request(`https://bot.example.test/v1/servers/${guildId}/channels`, { headers: outsiderH }))).status).toBe(403);
		expect((await handler(new Request(`https://bot.example.test/v1/channels/${chPublic}/messages`, { headers: outsiderH }))).status).toBe(403);
		expect(await (await handler(new Request(`https://bot.example.test/v1/wire?guild_id=${guildId}`, { headers: outsiderH }))).text()).toBe("");
	});

	test("mid-read access revocation on a personal server aborts delivery (HTTP 403 / MCP error) with zero leaked text", async () => {
		const fake = new FakeDiscord();
		const pubHex = await fake.initKeys();
		const guildId = "290000000000000009";
		const ownerId = "390000000000000009";
		const guestId = "390000000000000010";
		const chMid = "490000000000000099";

		fake.addUser({ id: ownerId, username: "owner" });
		fake.addUser({ id: guestId, username: "guest" });
		fake.addGuild({ id: guildId, name: "Personal Lab", ownerId });
		fake.addMember(guildId, ownerId, []);
		fake.addMember(guildId, guestId, []);
		const botAllow = {
			id: fake.botUser.id,
			type: 1 as const,
			allow: (Perm.VIEW_CHANNEL | Perm.READ_MESSAGE_HISTORY | Perm.SEND_MESSAGES).toString(),
			deny: "0",
		};
		fake.addChannel({ id: chMid, guild_id: guildId, type: ChannelType.GUILD_TEXT, name: "flapping", permission_overwrites: [botAllow] });
		fake.addMessage({ channel_id: chMid, author_id: ownerId, content: "MID_READ_REVOCATION_CANARY" });

		// Wrap fake.fetchImpl so the second guildChannels check during a single read revokes VIEW_CHANNEL mid-flight!
		let armRevoke = false;
		let channelsCalls = 0;
		const wrappedFetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (armRevoke && url.endsWith(`/guilds/${guildId}/channels`)) {
				channelsCalls++;
				if (channelsCalls === 2) {
					fake.channels.get(chMid)!.permission_overwrites = [
						{ id: guildId, type: 0, allow: "0", deny: Perm.VIEW_CHANNEL.toString() },
						botAllow,
					];
				}
			}
			return fake.fetchImpl(input, init);
		}) as unknown as typeof fetch;

		const manifest = parseManifestToml(
			renderManifestToml({
				applicationId: fake.applicationId,
				storagePath: ":memory:",
				publicUrl: "https://bot.example.test",
				guilds: [{ id: guildId, name: "Personal Lab", policy: "personal" }],
			}),
			{ env: { DISCORD_BOT_TOKEN: fake.botToken, DISCORD_PUBLIC_KEY: pubHex } },
		);
		const core = new DiscordStore(":memory:");
		cleanups.push(() => core.close());
		const control = new ControlStore(core);
		const rest = new DiscordRestClient({ apiBase: "https://discord.com/api/v10", botToken: fake.botToken, applicationId: fake.applicationId, fetchImpl: wrappedFetch });
		const provenance = buildProvenance(process.cwd());
		const consent = new BotConsentController(manifest, control, rest, provenance);
		const gw = new DiscordGatewayClient({ manifest, control, rest, consent });
		await consent.handleGuildJoin(guildId, ownerId);
		await gw.reconcileGuild(guildId);

		const guestKey = control.issueKey(guestId, null, "guest");
		const handler = createHttpHandler({ manifest, control, rest, consent, provenance });

		armRevoke = true;
		channelsCalls = 0;
		const res = await handler(new Request(`https://bot.example.test/v1/channels/${chMid}/messages`, { headers: { authorization: `Bearer ${guestKey}` } }));
		expect(res.status).toBe(403);
		expect(await res.text()).not.toContain("MID_READ_REVOCATION_CANARY");

		// Reset channel permission and verify MCP open also aborts cleanly on mid-read revocation
		fake.channels.get(chMid)!.permission_overwrites = [botAllow];
		channelsCalls = 0;
		const mcpRes = await mcpCall(handler, guestKey, "open", { channel_id: chMid });
		expect(mcpRes.result.isError).toBe(true);
		expect(JSON.stringify(mcpRes)).not.toContain("MID_READ_REVOCATION_CANARY");
	});

	test("uniform all-members rule across all four policies (personal, open, opt-out, shared): member, non-member, member who left, cross-server query, hidden channel, private thread, and opt-out/delete rules", async () => {
		const fake = new FakeDiscord();
		const pubHex = await fake.initKeys();
		const ownerId = "391000000000000001";
		const memberA = "391000000000000002";
		const memberB = "391000000000000003";
		const optOutAuthor = "391000000000000004";

		fake.addUser({ id: ownerId, username: "owner", global_name: "Owner" });
		fake.addUser({ id: memberA, username: "memberA", global_name: "MemberA" });
		fake.addUser({ id: memberB, username: "memberB", global_name: "MemberB" });
		fake.addUser({ id: optOutAuthor, username: "optout", global_name: "OptOut" });

		const botAllow = {
			id: fake.botUser.id,
			type: 1 as const,
			allow: (Perm.VIEW_CHANNEL | Perm.READ_MESSAGE_HISTORY | Perm.SEND_MESSAGES).toString(),
			deny: "0",
		};

		const policies = ["personal", "open", "opt-out", "shared"] as const;
		const guilds = policies.map((policy, idx) => ({
			policy,
			id: `29100000000000000${idx + 1}`,
			chPub: `4910000000000000${idx + 1}1`,
			chHid: `4910000000000000${idx + 1}2`,
			thPriv: `4910000000000000${idx + 1}3`,
		}));

		for (const g of guilds) {
			fake.addGuild({ id: g.id, name: `Server-${g.policy}`, ownerId });
			fake.addMember(g.id, ownerId, []);
			// memberA is in every server; memberB is ONLY in Server-open (idx 1) to test cross-server isolation!
			fake.addMember(g.id, memberA, []);
			if (g.policy === "open") fake.addMember(g.id, memberB, []);
			fake.addMember(g.id, optOutAuthor, []);

			fake.addChannel({ id: g.chPub, guild_id: g.id, type: ChannelType.GUILD_TEXT, name: "public", permission_overwrites: [botAllow] });
			fake.addChannel({
				id: g.chHid,
				guild_id: g.id,
				type: ChannelType.GUILD_TEXT,
				name: `hidden-${g.policy}`,
				permission_overwrites: [{ id: g.id, type: 0, allow: "0", deny: Perm.VIEW_CHANNEL.toString() }, botAllow],
			});
			fake.addChannel({
				id: g.thPriv,
				guild_id: g.id,
				type: ChannelType.PRIVATE_THREAD,
				parent_id: g.chPub,
				owner_id: ownerId,
				name: `priv-excluded-${g.policy}`,
			});
			fake.addThreadMember(g.thPriv, ownerId);

			const mHid = fake.addMessage({ channel_id: g.chHid, author_id: ownerId, content: `HIDDEN_${g.policy}_SECRET` });
			fake.addMessage({ channel_id: g.thPriv, author_id: ownerId, content: `PRIV_${g.policy}_SECRET` });
			fake.addMessage({ channel_id: g.chPub, author_id: ownerId, content: `PUBLIC_${g.policy}_OK` });
			fake.addMessage({
				channel_id: g.chPub,
				author_id: ownerId,
				content: `REPLY_CONTAINER_${g.policy}`,
				message_reference: { type: 0, guild_id: g.id, channel_id: g.chHid, message_id: mHid.id },
			});
			fake.addMessage({ channel_id: g.chPub, author_id: optOutAuthor, content: `OPTOUT_AUTHOR_${g.policy}_SECRET` });
		}

		const manifest = parseManifestToml(
			renderManifestToml({
				applicationId: fake.applicationId,
				storagePath: ":memory:",
				publicUrl: "https://bot.example.test",
				guilds: guilds.map((g) => ({ id: g.id, name: `Server-${g.policy}`, policy: g.policy })),
			}),
			{ env: { DISCORD_BOT_TOKEN: fake.botToken, DISCORD_PUBLIC_KEY: pubHex } },
		);

		const core = new DiscordStore(":memory:");
		cleanups.push(() => core.close());
		const control = new ControlStore(core);
		const rest = new DiscordRestClient({ apiBase: "https://discord.com/api/v10", botToken: fake.botToken, applicationId: fake.applicationId, fetchImpl: fake.fetchImpl });
		const provenance = buildProvenance(process.cwd());
		const consent = new BotConsentController(manifest, control, rest, provenance);
		const gw = new DiscordGatewayClient({ manifest, control, rest, consent });

		for (const g of guilds) {
			await consent.handleGuildJoin(g.id, ownerId);
			if (g.policy === "shared") {
				control.activateGuild(g.id, ownerId, [g.chPub, g.chHid], null);
				control.shareMember(control.guildControl(g.id)!, ownerId, [g.chPub, g.chHid], {});
			}
			if (g.policy === "opt-out") {
				control.erase({ kind: "member", guildId: g.id, userId: optOutAuthor, setBy: optOutAuthor, evidence: { via: "opt-out" } });
			}
			await gw.reconcileGuild(g.id);
		}

		const handler = createHttpHandler({ manifest, control, rest, consent, provenance });
		const keyA = control.issueKey(memberA, null, "member-a");
		const keyB = control.issueKey(memberB, null, "member-b");
		const hA = { authorization: `Bearer ${keyA}` };
		const hB = { authorization: `Bearer ${keyB}` };

		// 1. memberA sees all 4 servers; memberB (only in open) sees ONLY open and gets 403 on every other server!
		const serversA = (await (await handler(new Request("https://bot.example.test/v1/servers", { headers: hA }))).json()) as { servers: Array<{ id: string }> };
		expect(serversA.servers.map((s) => s.id).sort()).toEqual(guilds.map((g) => g.id).sort());
		const serversB = (await (await handler(new Request("https://bot.example.test/v1/servers", { headers: hB }))).json()) as { servers: Array<{ id: string }> };
		expect(serversB.servers.map((s) => s.id)).toEqual([guilds[1]!.id]);

		for (const g of guilds) {
			// memberA reads public channel cleanly, NEVER sees hidden channel / excluded private thread / quoted hidden reply
			const pubRes = await handler(new Request(`https://bot.example.test/v1/channels/${g.chPub}/messages`, { headers: hA }));
			expect(pubRes.status).toBe(200);
			const pubText = await pubRes.text();
			expect(pubText).toContain(`PUBLIC_${g.policy}_OK`);
			expect(pubText).not.toContain(`HIDDEN_${g.policy}_SECRET`);
			expect(pubText).not.toContain(`PRIV_${g.policy}_SECRET`);
			expect(pubText).not.toContain(g.chHid);
			if (g.policy === "opt-out" || g.policy === "shared") {
				expect(pubText).not.toContain(`OPTOUT_AUTHOR_${g.policy}_SECRET`);
			}
			expect((await handler(new Request(`https://bot.example.test/v1/channels/${g.chHid}/messages`, { headers: hA }))).status).toBe(403);
			expect((await handler(new Request(`https://bot.example.test/v1/channels/${g.thPriv}/messages`, { headers: hA }))).status).toBe(403);

			// memberB asking about any server they are not in gets 403 / empty!
			if (g.policy !== "open") {
				expect((await handler(new Request(`https://bot.example.test/v1/servers/${g.id}/channels`, { headers: hB }))).status).toBe(403);
				expect((await handler(new Request(`https://bot.example.test/v1/channels/${g.chPub}/messages`, { headers: hB }))).status).toBe(403);
				const mcpB = await mcpCall(handler, keyB, "open", { channel_id: g.chPub });
				expect(mcpB.result.isError).toBe(true);
				expect(JSON.stringify(mcpB)).not.toContain(`PUBLIC_${g.policy}_OK`);
			}
		}

		// 2. memberA leaves ALL 4 servers -> access ends IMMEDIATELY across every policy and every surface!
		for (const g of guilds) {
			fake.removeMember(g.id, memberA);
			expect((await handler(new Request(`https://bot.example.test/v1/servers/${g.id}/channels`, { headers: hA }))).status).toBe(403);
			expect((await handler(new Request(`https://bot.example.test/v1/channels/${g.chPub}/messages`, { headers: hA }))).status).toBe(403);
			const mcpAfterLeave = await mcpCall(handler, keyA, "open", { channel_id: g.chPub });
			expect(mcpAfterLeave.result.isError).toBe(true);
			expect(JSON.stringify(mcpAfterLeave)).not.toContain(`PUBLIC_${g.policy}_OK`);
			const wireAfterLeave = await (await handler(new Request(`https://bot.example.test/v1/wire?guild_id=${g.id}`, { headers: hA }))).text();
			expect(wireAfterLeave).not.toContain(`PUBLIC_${g.policy}_OK`);
			expect(wireAfterLeave).not.toContain("message_upsert");
			expect(wireAfterLeave).not.toContain("channel_upsert");
		}
		const serversAfterLeave = (await (await handler(new Request("https://bot.example.test/v1/servers", { headers: hA }))).json()) as { servers: unknown[] };
		expect(serversAfterLeave.servers).toHaveLength(0);
	});
});
