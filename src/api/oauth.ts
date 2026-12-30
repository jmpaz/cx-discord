import { createHash } from "node:crypto";
import type { Database } from "bun:sqlite";
import { formatSnowflake, parseSnowflake, type Snowflake } from "../snowflake.ts";
import { randomToken, sha256Hex, type ControlStore, type KeyRecord } from "../bot/control-store.ts";
import type { DiscordRestClient } from "../bot/discord-rest.ts";
import type { Manifest } from "../bot/manifest.ts";

const OAUTH_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS bot_sign_ins (state TEXT PRIMARY KEY, verifier TEXT NOT NULL, created_at_ms INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS bot_oauth_clients (client_id TEXT PRIMARY KEY, client_name TEXT NOT NULL, redirect_uris_json TEXT NOT NULL, created_at_ms INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS bot_oauth_handles (handle TEXT PRIMARY KEY, payload_json TEXT NOT NULL, created_at_ms INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS bot_oauth_approvals (approval_id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, payload_json TEXT NOT NULL, csrf TEXT NOT NULL, expires_at_ms INTEGER NOT NULL) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_bot_oauth_approvals_user ON bot_oauth_approvals(user_id);
CREATE TABLE IF NOT EXISTS bot_oauth_codes (code TEXT PRIMARY KEY, client_id TEXT NOT NULL, user_id INTEGER NOT NULL, redirect_uri TEXT NOT NULL, code_challenge TEXT NOT NULL, scope TEXT NOT NULL, expires_at_ms INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS bot_oauth_grants (grant_id TEXT PRIMARY KEY, client_id TEXT NOT NULL, user_id INTEGER NOT NULL, scope TEXT NOT NULL, access_token_hash TEXT NOT NULL, refresh_token_hash TEXT NOT NULL, access_expires_at_ms INTEGER NOT NULL, created_at_ms INTEGER NOT NULL, revoked_at_ms INTEGER) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_bot_oauth_grants_access ON bot_oauth_grants(access_token_hash);
CREATE INDEX IF NOT EXISTS idx_bot_oauth_grants_refresh ON bot_oauth_grants(refresh_token_hash);
`;

const STATE_COOKIE = "du_oauth_state";
const CONSENT_COOKIE = "du_oauth_consent";
const ALLOWED_SCOPE = "discord:read";
const PKCE_CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;
const PKCE_VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;
const HTML_SEC_HEADERS = { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-frame-options": "DENY", "content-security-policy": "frame-ancestors 'none'" };
const pkceS256 = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

const sessionIsFresh = (created: bigint) => {
	const age = Date.now() - Number(created);
	return age >= 0 && age < 600_000;
};

function isAllowedRedirectUri(raw: unknown): raw is string {
	if (typeof raw !== "string" || raw.includes("#") || raw !== raw.trim()) return false;
	try {
		const u = new URL(raw);
		if (u.hash || u.username || u.password) return false;
		return u.protocol === "https:" || (u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "[::1]"));
	} catch { return false; }
}

function readCookie(req: Request, name: string): string | null {
	for (const part of (req.headers.get("cookie") ?? "").split(";")) {
		const idx = part.indexOf("=");
		if (idx !== -1 && part.slice(0, idx).trim() === name) {
			try { return decodeURIComponent(part.slice(idx + 1).trim()); } catch { return null; }
		}
	}
	return null;
}

interface PendingAuthorize {
	clientId: string; clientName: string; redirectUri: string; clientState: string;
	codeChallenge: string; scope: string; discordVerifier?: string;
	verifiedUserId?: Snowflake; verifiedUserDisplay?: string; consentCsrf?: string;
}

export function authenticateOAuthAccessToken(db: Database, accessToken: string): KeyRecord | null {
	try {
		const now = Date.now();
		const row = db.query<{ grant_id: string; user_id: bigint; access_expires_at_ms: bigint }, [string, bigint]>("SELECT grant_id, user_id, access_expires_at_ms FROM bot_oauth_grants WHERE access_token_hash = ? AND scope = 'discord:read' AND created_at_ms <= ? AND revoked_at_ms IS NULL").get(sha256Hex(accessToken), BigInt(now));
		if (!row || Number(row.access_expires_at_ms) <= now) return null;
		return { keyHash: `oauth:${row.grant_id}`, userId: formatSnowflake(row.user_id), guildId: null, label: "sign-in with Discord" };
	} catch { return null; }
}

/** Sign in with Discord (identify-only + immediate revocation) and OAuth 2.1 PKCE + explicit consent screen. */
export class OAuthHandler {
	private readonly db: Database;

	constructor(readonly manifest: Manifest, readonly control: ControlStore, readonly rest: DiscordRestClient) {
		this.db = control.core.db;
		this.db.exec(OAUTH_SCHEMA_SQL);
	}

	private get publicUrl() { return this.manifest.server.publicUrl.replace(/\/+$/, ""); }
	private get callbackUrl() { return `${this.publicUrl}/signin/callback`; }
	private cookieHeader(name: string, value: string, maxAge = 600): string {
		return `${name}=${encodeURIComponent(value)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${this.publicUrl.startsWith("https://") ? "; Secure" : ""}`;
	}

	private discordRedirect(state: string, verifier: string): Response {
		const u = new URL(this.manifest.bot.discordAuthorizeUrl);
		for (const [k, v] of [["response_type", "code"], ["client_id", this.manifest.bot.applicationId], ["scope", "identify"], ["state", state], ["redirect_uri", this.callbackUrl], ["code_challenge", pkceS256(verifier)], ["code_challenge_method", "S256"]] as const) u.searchParams.set(k, v);
		return new Response(null, { status: 302, headers: { location: u.toString(), "set-cookie": this.cookieHeader(STATE_COOKIE, state), "cache-control": "no-store" } });
	}

	protectedResourceMetadata(): Response { return Response.json({ resource: `${this.publicUrl}/mcp`, authorization_servers: [this.publicUrl], bearer_methods_supported: ["header"], scopes_supported: ["discord:read"] }); }
	authorizationServerMetadata(): Response {
		return Response.json({ issuer: this.publicUrl, authorization_endpoint: `${this.publicUrl}/authorize`, token_endpoint: `${this.publicUrl}/oauth/token`, registration_endpoint: `${this.publicUrl}/oauth/register`, response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"], code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"], scopes_supported: ["discord:read"] });
	}

	handleSignInStart(): Response {
		const state = randomToken(24), verifier = randomToken(48);
		this.db.query("DELETE FROM bot_sign_ins WHERE created_at_ms < ?").run(BigInt(Date.now() - 600_000));
		this.db.query("INSERT INTO bot_sign_ins (state, verifier, created_at_ms) VALUES (?, ?, ?)").run(state, verifier, BigInt(Date.now()));
		return this.discordRedirect(state, verifier);
	}

	async handleRegister(req: Request): Promise<Response> {
		let body: Record<string, unknown>;
		try { body = (await req.json()) as Record<string, unknown>; } catch { return Response.json({ error: "invalid_client_metadata" }, { status: 400 }); }
		const rawUris = Array.isArray(body?.redirect_uris) ? body.redirect_uris : [];
		if (!rawUris.length || !rawUris.every(isAllowedRedirectUri)) {
			return Response.json({ error: "invalid_redirect_uri" }, { status: 400 });
		}
		const redirectUris = rawUris as string[];
		if (body.token_endpoint_auth_method !== undefined && body.token_endpoint_auth_method !== "none") {
			return Response.json({ error: "invalid_client_metadata" }, { status: 400 });
		}
		if (body.response_types !== undefined && (!Array.isArray(body.response_types) || body.response_types.length !== 1 || body.response_types[0] !== "code")) {
			return Response.json({ error: "invalid_client_metadata" }, { status: 400 });
		}
		if (body.grant_types !== undefined) {
			const gts = Array.isArray(body.grant_types) ? body.grant_types : [];
			if (!gts.length || !gts.includes("authorization_code") || !gts.every((g) => g === "authorization_code" || g === "refresh_token")) {
				return Response.json({ error: "invalid_client_metadata" }, { status: 400 });
			}
		}
		if (body.scope !== undefined && body.scope !== ALLOWED_SCOPE) {
			return Response.json({ error: "invalid_client_metadata" }, { status: 400 });
		}
		const clientName = typeof body.client_name === "string" && body.client_name.trim() ? body.client_name.trim().slice(0, 120) : "MCP Client", clientId = `dbc_${randomToken(18)}`;
		this.db.query("INSERT INTO bot_oauth_clients (client_id, client_name, redirect_uris_json, created_at_ms) VALUES (?, ?, ?, ?)").run(clientId, clientName, JSON.stringify([...new Set(redirectUris)]), BigInt(Date.now()));
		return Response.json({ client_id: clientId, client_name: clientName, redirect_uris: [...new Set(redirectUris)], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none", scope: ALLOWED_SCOPE }, { status: 201 });
	}

	handleAuthorize(url: URL): Response {
		const clientId = url.searchParams.get("client_id") ?? "", redirectUri = url.searchParams.get("redirect_uri") ?? "", codeChallenge = url.searchParams.get("code_challenge") ?? "";
		const scope = url.searchParams.get("scope") ?? ALLOWED_SCOPE;
		const client = this.db.query<{ client_name: string; redirect_uris_json: string }, [string]>("SELECT client_name, redirect_uris_json FROM bot_oauth_clients WHERE client_id = ?").get(clientId);
		if (!client || !(JSON.parse(client.redirect_uris_json) as string[]).includes(redirectUri)) return Response.json({ error: "invalid_client" }, { status: 400 });
		if (scope !== ALLOWED_SCOPE) return Response.json({ error: "invalid_scope" }, { status: 400 });
		if (url.searchParams.get("response_type") !== "code" || url.searchParams.get("code_challenge_method") !== "S256" || !PKCE_CHALLENGE_RE.test(codeChallenge)) {
			return Response.json({ error: "invalid_request" }, { status: 400 });
		}
		const discordVerifier = randomToken(48), handle = randomToken(24);
		const payload: PendingAuthorize = { clientId, clientName: client.client_name, redirectUri, clientState: url.searchParams.get("state") ?? "", codeChallenge, scope, discordVerifier };
		this.db.query("INSERT INTO bot_oauth_handles (handle, payload_json, created_at_ms) VALUES (?, ?, ?)").run(handle, JSON.stringify(payload), BigInt(Date.now()));
		return this.discordRedirect(`oa_${handle}`, discordVerifier);
	}

	async handleSignInCallback(req: Request, url: URL): Promise<Response> {
		const error = url.searchParams.get("error");
		if (error) return new Response(`Sign-in cancelled: ${esc(error)}`, { status: 400 });
		const code = url.searchParams.get("code") ?? "", state = url.searchParams.get("state") ?? "";
		if (!code || !state) return new Response("Missing code or state", { status: 400 });
		if (readCookie(req, STATE_COOKIE) !== state) return new Response("Invalid or missing OAuth state cookie", { status: 403 });

		if (state.startsWith("oa_")) {
			const handle = state.slice(3);
			// Consume callback handle atomically ONCE before upstream exchange
			const row = this.db.query<{ payload_json: string; created_at_ms: bigint }, [string]>("DELETE FROM bot_oauth_handles WHERE handle = ? RETURNING payload_json, created_at_ms").get(handle);
			if (!row || !sessionIsFresh(row.created_at_ms)) return new Response("Authorization session expired or already used", { status: 400 });
			const pending = JSON.parse(row.payload_json) as PendingAuthorize;
			if (!pending.discordVerifier) return new Response("Authorization session already used", { status: 400 });
			let user: { id: Snowflake; username?: string; global_name?: string | null };
			try { user = await this.exchangeAndRevoke(code, pending.discordVerifier); }
			catch { return new Response("Upstream Discord verification or token revocation failed", { status: 502 }); }
			if (!sessionIsFresh(row.created_at_ms)) return new Response("Authorization session expired", { status: 400 });
			const approvalId = randomToken(24), csrf = randomToken(24);
			delete pending.discordVerifier;
			pending.verifiedUserId = user.id; pending.verifiedUserDisplay = user.global_name ?? user.username ?? user.id; pending.consentCsrf = csrf;
			this.db.query("INSERT INTO bot_oauth_approvals (approval_id, user_id, payload_json, csrf, expires_at_ms) VALUES (?, ?, ?, ?, ?)")
				.run(approvalId, parseSnowflake(user.id), JSON.stringify(pending), csrf, BigInt(Date.now() + 600_000));
			const html = `<!doctype html><meta charset="utf-8"><title>Approve Access</title><h1>Approve ${esc(pending.clientName)}</h1><p>Signed in as <strong>${esc(pending.verifiedUserDisplay)}</strong> (Discord token revoked). Redirect origin: <code>${esc(new URL(pending.redirectUri).origin)}</code> · Scope: <code>${esc(pending.scope)}</code>.</p><form method="POST" action="/authorize/approve"><input type="hidden" name="handle" value="${esc(approvalId)}"><input type="hidden" name="csrf" value="${esc(csrf)}"><button name="decision" value="approve">Approve</button> <button name="decision" value="deny">Deny</button></form>`;
			return new Response(html, { status: 200, headers: { ...HTML_SEC_HEADERS, "set-cookie": this.cookieHeader(CONSENT_COOKIE, `${approvalId}.${csrf}`) } });
		}

		const row = this.db.query<{ verifier: string; created_at_ms: bigint }, [string]>("DELETE FROM bot_sign_ins WHERE state = ? RETURNING verifier, created_at_ms").get(state);
		if (!row || !sessionIsFresh(row.created_at_ms)) return new Response("Sign-in session expired", { status: 400 });
		let user: { id: Snowflake; username?: string; global_name?: string | null };
		try { user = await this.exchangeAndRevoke(code, row.verifier); }
		catch { return new Response("Upstream Discord verification or token revocation failed", { status: 502 }); }
		if (!sessionIsFresh(row.created_at_ms)) return new Response("Sign-in session expired", { status: 400 });
		const rawKey = this.control.issueKey(user.id, null, "signin-web");
		const html = `<!doctype html><meta charset="utf-8"><title>API Key</title><h1>Signed in as ${esc(user.global_name ?? user.username ?? user.id)}</h1><p>Verified with <code>identify</code> only; Discord token immediately revoked.</p><pre><code>${esc(rawKey)}</code></pre><p>API: <code>${esc(this.publicUrl)}/v1</code> · MCP: <code>${esc(this.publicUrl)}/mcp</code></p>`;
		return new Response(html, { status: 200, headers: HTML_SEC_HEADERS });
	}

	async handleAuthorizeApprove(req: Request): Promise<Response> {
		const form = new URLSearchParams(await req.text());
		const approvalId = form.get("handle") ?? "", csrf = form.get("csrf") ?? "", decision = form.get("decision") ?? "deny";
		if (!approvalId || !csrf || readCookie(req, CONSENT_COOKIE) !== `${approvalId}.${csrf}`) return new Response("Invalid consent CSRF token", { status: 403 });
		const row = this.db.query<{ payload_json: string; csrf: string; expires_at_ms: bigint }, [string]>("DELETE FROM bot_oauth_approvals WHERE approval_id = ? RETURNING payload_json, csrf, expires_at_ms").get(approvalId);
		if (!row || Number(row.expires_at_ms) < Date.now()) return new Response("Authorization session expired or revoked", { status: 400 });
		const pending = JSON.parse(row.payload_json) as PendingAuthorize;
		if (!pending.verifiedUserId || row.csrf !== csrf) return new Response("Invalid consent state", { status: 403 });
		const back = new URL(pending.redirectUri);
		if (pending.clientState) back.searchParams.set("state", pending.clientState);
		if (decision !== "approve") { back.searchParams.set("error", "access_denied"); return new Response(null, { status: 302, headers: { location: back.toString(), "cache-control": "no-store" } }); }
		const authCode = randomToken(32);
		this.db.query("INSERT INTO bot_oauth_codes (code, client_id, user_id, redirect_uri, code_challenge, scope, expires_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?)").run(authCode, pending.clientId, parseSnowflake(pending.verifiedUserId), pending.redirectUri, pending.codeChallenge, pending.scope, BigInt(Date.now() + 300_000));
		back.searchParams.set("code", authCode);
		return new Response(null, { status: 302, headers: { location: back.toString(), "cache-control": "no-store" } });
	}

	private async exchangeAndRevoke(code: string, verifier: string) {
		const tok = await this.rest.exchangeOAuthCode({ code, redirectUri: this.callbackUrl, codeVerifier: verifier });
		let user: { id: Snowflake; username?: string; global_name?: string | null };
		try { user = await this.rest.oauthUser(tok.access_token); }
		catch (err) { await this.rest.revokeOAuthToken(tok.access_token).catch(() => {}); throw err; }
		await this.rest.revokeOAuthToken(tok.access_token);
		return user;
	}

	async handleToken(req: Request): Promise<Response> {
		const params = (req.headers.get("content-type") ?? "").includes("application/json") ? new URLSearchParams((await req.json()) as Record<string, string>) : new URLSearchParams(await req.text());
		const grantType = params.get("grant_type") ?? "", clientId = params.get("client_id") ?? "", ttl = 12 * 3600;
		if (grantType === "authorization_code") {
			const verifier = params.get("code_verifier") ?? "";
			const row = this.db.query<{ client_id: string; user_id: bigint; redirect_uri: string; code_challenge: string; scope: string; expires_at_ms: bigint }, [string]>("DELETE FROM bot_oauth_codes WHERE code = ? RETURNING client_id, user_id, redirect_uri, code_challenge, scope, expires_at_ms").get(params.get("code") ?? "");
			if (!row || Number(row.expires_at_ms) < Date.now() || row.client_id !== clientId || row.redirect_uri !== (params.get("redirect_uri") ?? "") || !PKCE_VERIFIER_RE.test(verifier) || pkceS256(verifier) !== row.code_challenge) {
				return Response.json({ error: "invalid_grant" }, { status: 400 });
			}
			const grantId = `dbg_${randomToken(18)}`, accessToken = `dbo_${randomToken(32)}`, refreshToken = `dbr_${randomToken(32)}`, nowMs = Date.now();
			this.db.query("INSERT INTO bot_oauth_grants (grant_id, client_id, user_id, scope, access_token_hash, refresh_token_hash, access_expires_at_ms, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(grantId, row.client_id, row.user_id, row.scope, sha256Hex(accessToken), sha256Hex(refreshToken), BigInt(nowMs + ttl * 1000), BigInt(nowMs));
			return Response.json({ access_token: accessToken, token_type: "Bearer", expires_in: ttl, refresh_token: refreshToken, scope: row.scope }, { headers: { "cache-control": "no-store" } });
		}
		if (grantType === "refresh_token") {
			const nextAccess = `dbo_${randomToken(32)}`, nextRefresh = `dbr_${randomToken(32)}`, nowMs = Date.now();
			const row = this.db.query<{ scope: string }, [string, string, bigint, string, string, bigint]>(
				`UPDATE bot_oauth_grants SET access_token_hash = ?, refresh_token_hash = ?, access_expires_at_ms = ?
				 WHERE refresh_token_hash = ? AND client_id = ? AND created_at_ms <= ? AND revoked_at_ms IS NULL AND scope = 'discord:read' RETURNING scope`,
			).get(sha256Hex(nextAccess), sha256Hex(nextRefresh), BigInt(nowMs + ttl * 1000), sha256Hex(params.get("refresh_token") ?? ""), clientId, BigInt(nowMs));
			if (!row) return Response.json({ error: "invalid_grant" }, { status: 400 });
			return Response.json({ access_token: nextAccess, token_type: "Bearer", expires_in: ttl, refresh_token: nextRefresh, scope: row.scope }, { headers: { "cache-control": "no-store" } });
		}
		return Response.json({ error: "unsupported_grant_type" }, { status: 400 });
	}
}

export type { Snowflake };
