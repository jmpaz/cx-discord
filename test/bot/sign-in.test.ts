import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { OAuthHandler } from "../../src/api/oauth.ts";
import { DiscordRestClient } from "../../src/bot/discord-rest.ts";
import { member, offlineBot } from "./offline.ts";

const base = "https://bot.example.test";
const redirect = "https://reader.example.test/return";
const challenge = createHash("sha256").update("v".repeat(48)).digest("base64url");

function registration(redirect_uris: unknown[]) {
	return new Request(base + "/oauth/register", { method: "POST", body: JSON.stringify({ redirect_uris }) });
}

async function newClient(oauth: OAuthHandler) {
	const response = await oauth.handleRegister(registration([redirect]));
	expect(response.status).toBe(201);
	const { client_id } = await response.json() as { client_id: string };
	const url = new URL("/authorize", base);
	url.search = new URLSearchParams({
		client_id, response_type: "code", redirect_uri: redirect, code_challenge: challenge, code_challenge_method: "S256",
	}).toString();
	return url;
}

test("sign-in ends without a local grant if the identity provider cannot confirm revocation", async () => {
	using bot = offlineBot();
	const rest = new DiscordRestClient({
		apiBase: "https://discord.com/api/v10", applicationId: bot.fake.applicationId, botToken: bot.fake.botToken,
		fetchImpl: (async (input, init) => String(input).endsWith("/revoke")
			? new Response(null, { status: 503 }) : bot.fake.fetchImpl(input, init)) as typeof fetch,
	});
	const oauth = new OAuthHandler(bot.manifest, bot.control, rest);
	const start = oauth.handleSignInStart();
	const params = new URL(start.headers.get("location")!).searchParams;
	const url = new URL("/signin/callback", base);
	bot.fake.issueOAuthCode({
		userId: member, code: "offline", redirectUri: url.href, codeChallenge: params.get("code_challenge")!, clientId: bot.fake.applicationId,
	});
	url.search = new URLSearchParams({ state: params.get("state")!, code: "offline" }).toString();
	const req = new Request(url, { headers: { cookie: start.headers.get("set-cookie")!.split(";")[0]! } });
	const response = await oauth.handleSignInCallback(req, url);
	expect([502,503].includes(response.status)).toBeTrue();
	expect(bot.control.keysHeldCount(member)).toBe(0);
});

test("a declared read-only client requests precisely the supported permission", async () => {
	using bot = offlineBot();
	const oauth = new OAuthHandler(bot.manifest, bot.control, bot.rest);
	const url = await newClient(oauth);
	url.searchParams.set("scope", "unavailable");
	expect(oauth.handleAuthorize(url).status).toBe(400);
	expect(bot.core.db.query("SELECT 1 FROM bot_oauth_handles").get()).toBeNull();
	url.searchParams.set("scope", "discord:read");
	expect(oauth.handleAuthorize(url).status).toBe(302);
});

test("registration validates complete callback lists and the S256 challenge format", async () => {
	using bot = offlineBot();
	const oauth = new OAuthHandler(bot.manifest, bot.control, bot.rest);
	for (const invalid of [null, redirect + "#section", "https://name@reader.example.test/return"]) {
		expect((await oauth.handleRegister(registration([redirect, invalid]))).status).toBe(400);
	}
	const url = await newClient(oauth);
	url.searchParams.set("code_challenge", "incomplete");
	expect(oauth.handleAuthorize(url).status).toBe(400);
});

for (const forget of [false, true]) {
	test(`${forget ? "forget" : "revoke"} removes pending approvals and unredeemed local grants`, () => {
		using bot = offlineBot();
		new OAuthHandler(bot.manifest, bot.control, bot.rest);
		const db = bot.core.db;
		db.query("INSERT INTO bot_oauth_approvals VALUES (?, ?, ?, ?, ?)").run("fixture", BigInt(member), "{}", "unused", BigInt(Date.now() + 10000));
		db.query("INSERT INTO bot_oauth_codes VALUES ('pending', 'app', ?, ?, ?, 'discord:read', ?)").run(BigInt(member), redirect, challenge, Date.now() + 10000);
		if (forget) bot.control.forgetMember(member);
		else bot.control.revokeUserCredentials(member);
		expect(db.query("SELECT 1 FROM bot_oauth_approvals").get()).toBeNull();
		expect(db.query("SELECT 1 FROM bot_oauth_codes").get()).toBeNull();
	});
}
