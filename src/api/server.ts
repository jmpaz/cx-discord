import type { Server } from "bun";
import type { BotConsentController } from "../bot/consent.ts";
import { verifyDiscordSignature } from "../bot/consent.ts";
import type { ControlStore, KeyRecord } from "../bot/control-store.ts";
import type { BuildProvenance } from "../bot/digest.ts";
import type { DiscordRestClient } from "../bot/discord-rest.ts";
import type { Manifest } from "../bot/manifest.ts";
import { PRIVACY_NOTICE } from "../bot/notice.ts";
import type { HasMediaKind, SearchSortMode } from "../search-query.ts";
import { renderDocument } from "./documents.ts";
import { McpHandler } from "./mcp.ts";
import { CxImageCliDescriber, type ImageDescriber } from "./media.ts";
import { authenticateOAuthAccessToken, OAuthHandler } from "./oauth.ts";
import { ApiError, msTimestampRange, PrivacyReader } from "./reading.ts";

export interface ApiServerDeps {
	manifest: Manifest;
	control: ControlStore;
	rest: DiscordRestClient;
	consent: BotConsentController;
	provenance: BuildProvenance;
	describer?: ImageDescriber;
	onError?: (err: unknown, context: string) => void;
}

export function authenticateBearer(control: ControlStore, req: Request): KeyRecord | null {
	const header = req.headers.get("authorization") ?? "";
	const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
	if (!match) return null;
	const token = match[1]!;
	if (token.startsWith("dbo_")) return authenticateOAuthAccessToken(control.core.db, token);
	return control.authenticateKey(token) ?? authenticateOAuthAccessToken(control.core.db, token);
}

export function createHttpHandler(deps: ApiServerDeps): (req: Request) => Promise<Response> {
	const publicUrl = deps.manifest.server.publicUrl.replace(/\/+$/, "");
	const describer = deps.describer ?? CxImageCliDescriber.fromEnv();
	const reader = new PrivacyReader(deps.control, deps.rest, deps.consent, { publicUrl, describer });
	const oauth = new OAuthHandler(deps.manifest, deps.control, deps.rest);
	const mcp = new McpHandler(reader);

	return async (req: Request): Promise<Response> => {
		const url = new URL(req.url);
		const method = req.method.toUpperCase();
		const path = url.pathname;

		try {
			// Public operational & discovery routes (no private guild/channel snowflakes on /healthz)
			if (method === "GET" && path === "/healthz") {
				return Response.json({
					ok: true,
					version: deps.provenance.version,
					digest: deps.provenance.digest,
					commit: deps.provenance.commit,
					sync_refusals: { active_count: deps.control.activeSyncRefusals().length },
				});
			}
			if (method === "GET" && path === "/privacy") {
				return new Response(PRIVACY_NOTICE, { status: 200, headers: { "content-type": "text/plain; charset=utf-8" } });
			}
			if (method === "GET" && path === "/.well-known/oauth-protected-resource") return oauth.protectedResourceMetadata();
			if (method === "GET" && path === "/.well-known/oauth-authorization-server") return oauth.authorizationServerMetadata();

			// Sign in with Discord & OAuth 2.1 (with explicit consent approval)
			if (method === "GET" && path === "/signin") return oauth.handleSignInStart();
			if (method === "GET" && path === "/signin/callback") return await oauth.handleSignInCallback(req, url);
			if (method === "POST" && path === "/oauth/register") return await oauth.handleRegister(req);
			if (method === "GET" && path === "/authorize") return oauth.handleAuthorize(url);
			if (method === "POST" && path === "/authorize/approve") return await oauth.handleAuthorizeApprove(req);
			if (method === "POST" && path === "/oauth/token") return await oauth.handleToken(req);

			// Signed Discord webhooks (Ed25519 + timestamp freshness + interaction ID replay guard)
			if (method === "POST" && (path === "/discord/interactions" || path === "/discord/events")) {
				const rawBody = await req.text();
				const ok = await verifyDiscordSignature(
					deps.manifest.bot.publicKey,
					req.headers.get("x-signature-ed25519"),
					req.headers.get("x-signature-timestamp"),
					rawBody,
				);
				if (!ok) return new Response("Invalid signature", { status: 401 });
				const payload = JSON.parse(rawBody) as Record<string, unknown>;
				if (path === "/discord/events") return Response.json(await deps.consent.handleDiscordEvent(payload));
				if (Number(payload.type) !== 1 && (typeof payload.id !== "string" || !deps.consent.claimInteractionId(payload.id))) {
					return new Response("Replayed interaction", { status: 401 });
				}
				return Response.json(await deps.consent.handleInteraction(payload));
			}

			// Hosted MCP endpoint ("micro runtime") — passes full CallerScope including guildId
			if (path === "/mcp") {
				const caller = authenticateBearer(deps.control, req);
				if (!caller) {
					return new Response(JSON.stringify({ error: "unauthorized" }), {
						status: 401,
						headers: {
							"content-type": "application/json",
							"www-authenticate": `Bearer resource_metadata="${publicUrl}/.well-known/oauth-protected-resource"`,
						},
					});
				}
				if (method === "GET") return Response.json({ name: "cx-discord", version: deps.provenance.version, protocol: "mcp-jsonrpc-2.0" });
				if (method === "POST") {
					const res = await mcp.handle(caller, await req.json());
					return res.body === null ? new Response(null, { status: res.status }) : Response.json(res.body, { status: res.status });
				}
				return new Response("Method Not Allowed", { status: 405 });
			}

			// Authenticated /v1/* API — every route passes full CallerScope into PrivacyReader
			if (path.startsWith("/v1/")) {
				const caller = authenticateBearer(deps.control, req);
				if (!caller) return Response.json({ error: "unauthorized" }, { status: 401 });

				if (method === "GET" && path === "/v1/me") {
					return Response.json({ user_id: caller.userId, guild_id: caller.guildId, label: caller.label });
				}
				if (method === "GET" && path === "/v1/servers") {
					return Response.json({ servers: await reader.listServers(caller) });
				}
				if (method === "GET" && path === "/v1/refusals") {
					return Response.json({ refusals: await reader.listRefusals(caller) });
				}
				if (method === "GET" && path === "/v1/changes") {
					const after = Number(url.searchParams.get("after") ?? "0"), limit = Number(url.searchParams.get("limit") ?? "100");
					return Response.json(await reader.listChanges(caller, Number.isFinite(after) ? after : 0, Number.isFinite(limit) ? limit : 100));
				}
				if (method === "GET" && path === "/v1/wire") {
					const after = Number(url.searchParams.get("after") ?? "0"), limit = Number(url.searchParams.get("limit") ?? "200");
					const requestedGuild = url.searchParams.get("guild_id") ?? undefined;
					const format = url.searchParams.get("format") ?? "ndjson";
					const data = await reader.readWire(caller, {
						afterSeq: Number.isFinite(after) ? after : 0,
						limit: Number.isFinite(limit) ? limit : 200,
						guildId: requestedGuild,
					});
					if (format === "json") return Response.json(data);
					const ndjson = data.batches.map((b) => JSON.stringify(b)).join("\n") + (data.batches.length ? "\n" : "");
					return new Response(ndjson, {
						status: 200,
						headers: { "content-type": "application/x-ndjson; charset=utf-8", "x-next-seq": String(data.next_seq) },
					});
				}
				if ((method === "GET" || method === "POST") && path === "/v1/ranges") {
					let spec = url.searchParams.get("spec") ?? "", channelId = url.searchParams.get("channel_id") ?? undefined;
					let includeThreads = url.searchParams.get("include_threads") === "true";
					let after = url.searchParams.get("after") ?? undefined, before = url.searchParams.get("before") ?? undefined;
					let limit = Number(url.searchParams.get("limit") ?? "500"), format = url.searchParams.get("format") ?? "json";
					if (method === "POST") {
						const body = (await req.json()) as Record<string, unknown>;
						if (typeof body.spec === "string") spec = body.spec;
						if (typeof body.channel_id === "string") channelId = body.channel_id;
						if (typeof body.include_threads === "boolean") includeThreads = body.include_threads;
						if (typeof body.after === "string") after = body.after;
						if (typeof body.before === "string") before = body.before;
						if (typeof body.limit === "number") limit = body.limit;
						if (typeof body.format === "string") format = body.format;
					}
					if (!spec.trim()) throw new ApiError(400, "invalid_param", "spec is required");
					const { afterMs, beforeMs } = msTimestampRange(after, before);
					const res = await reader.resolveRange(caller, spec, { channelId, includeThreads, afterMs, beforeMs, limit });
					if (format === "document") {
						return new Response(renderDocument(res.messages, { title: `Range: ${spec}`, guildName: res.guildName }), { status: 200, headers: { "content-type": "text/markdown; charset=utf-8" } });
					}
					return Response.json(res);
				}

				let m: RegExpExecArray | null;
				if (method === "GET" && path === "/v1/connections") {
					const ref = url.searchParams.get("ref") ?? "";
					if (!ref.trim()) throw new ApiError(400, "invalid_param", "ref is required");
					return Response.json(await reader.readConnections(caller, ref, {
						limit: Number(url.searchParams.get("limit") ?? "25"),
					}));
				}
				if (method === "GET" && path === "/v1/search") {
					const query = url.searchParams.get("q") ?? url.searchParams.get("query") ?? "";
					const has = url.searchParams.getAll("has").flatMap((s) => s.split(",")).map((s) => s.trim()).filter(Boolean) as HasMediaKind[];
					const pinnedParam = url.searchParams.get("pinned");
					const pinned = pinnedParam === "true" ? true : pinnedParam === "false" ? false : null;
					const sortParam = url.searchParams.get("sort");
					const sort = sortParam === "relevance" || sortParam === "newest" || sortParam === "oldest" ? (sortParam as SearchSortMode) : undefined;
					const { afterMs, beforeMs } = msTimestampRange(url.searchParams.get("after") ?? undefined, url.searchParams.get("before") ?? undefined);
					if (!query.trim() && !has.length && pinned === null && !url.searchParams.get("channel_id") && !url.searchParams.get("author_id") && !url.searchParams.get("from") && !url.searchParams.get("in") && !url.searchParams.get("mentions") && afterMs === undefined && beforeMs === undefined) {
						throw new ApiError(400, "invalid_param", "q or at least one search filter is required");
					}
					return Response.json(await reader.searchAll(caller, {
						guildId: url.searchParams.get("guild_id") ?? undefined,
						query,
						channelId: url.searchParams.get("channel_id") ?? undefined,
						authorId: url.searchParams.get("author_id") ?? undefined,
						from: url.searchParams.getAll("from").filter(Boolean),
						inChannels: url.searchParams.getAll("in").filter(Boolean),
						mentions: url.searchParams.getAll("mentions").filter(Boolean),
						has: has.length ? has : undefined,
						pinned,
						afterMs,
						beforeMs,
						sort,
						offset: Number(url.searchParams.get("offset") ?? "0"),
						limit: Number(url.searchParams.get("limit") ?? "25"),
					}));
				}
				if ((m = /^\/v1\/servers\/([0-9]+)\/channels$/.exec(path)) && method === "GET") {
					return Response.json(await reader.listChannels(caller, m[1]!));
				}
				if ((m = /^\/v1\/servers\/([0-9]+)\/search$/.exec(path)) && method === "GET") {
					const query = url.searchParams.get("q") ?? url.searchParams.get("query") ?? "";
					const has = url.searchParams.getAll("has").flatMap((s) => s.split(",")).map((s) => s.trim()).filter(Boolean) as HasMediaKind[];
					const pinnedParam = url.searchParams.get("pinned");
					const pinned = pinnedParam === "true" ? true : pinnedParam === "false" ? false : null;
					const sortParam = url.searchParams.get("sort");
					const sort = sortParam === "relevance" || sortParam === "newest" || sortParam === "oldest" ? (sortParam as SearchSortMode) : undefined;
					const { afterMs, beforeMs } = msTimestampRange(url.searchParams.get("after") ?? undefined, url.searchParams.get("before") ?? undefined);
					if (!query.trim() && !has.length && pinned === null && !url.searchParams.get("channel_id") && !url.searchParams.get("author_id") && !url.searchParams.get("from") && !url.searchParams.get("in") && !url.searchParams.get("mentions") && afterMs === undefined && beforeMs === undefined) {
						throw new ApiError(400, "invalid_param", "q or at least one search filter is required");
					}
					return Response.json(await reader.searchGuild(caller, m[1]!, {
						query,
						channelId: url.searchParams.get("channel_id") ?? undefined,
						authorId: url.searchParams.get("author_id") ?? undefined,
						from: url.searchParams.getAll("from").filter(Boolean),
						inChannels: url.searchParams.getAll("in").filter(Boolean),
						mentions: url.searchParams.getAll("mentions").filter(Boolean),
						has: has.length ? has : undefined,
						pinned,
						afterMs,
						beforeMs,
						sort,
						offset: Number(url.searchParams.get("offset") ?? "0"),
						limit: Number(url.searchParams.get("limit") ?? "25"),
					}));
				}
				if ((m = /^\/v1\/channels\/([0-9]+)\/threads$/.exec(path)) && method === "GET") {
					return Response.json({ threads: await reader.listThreads(caller, m[1]!) });
				}
				if ((m = /^\/v1\/channels\/([0-9]+)\/messages$/.exec(path)) && method === "GET") {
					const format = url.searchParams.get("format") ?? "json";
					const res = await reader.readMessages(caller, m[1]!, {
						before: url.searchParams.get("before") ?? undefined, after: url.searchParams.get("after") ?? undefined,
						around: url.searchParams.get("around") ?? undefined, limit: Number(url.searchParams.get("limit") ?? "50"),
						includeEdits: url.searchParams.get("include_edits") === "true",
					});
					if (format === "document") {
						return new Response(
							renderDocument(res.messages, {
								title: res.channel.name,
								channelName: res.channel.name,
								place: res.channel.place,
								channelRef: res.channel.ref,
								topic: res.channel.rendered_topic ?? res.channel.topic,
								guildName: res.guildName,
								messageCount: res.channel.message_count,
								messageCountComplete: res.channel.message_count_complete,
								totalMessageCount: res.channel.total_message_count,
							}),
							{ status: 200, headers: { "content-type": "text/markdown; charset=utf-8" } },
						);
					}
					return Response.json(res);
				}
				if ((m = /^\/v1\/channels\/([0-9]+)\/deleted$/.exec(path)) && method === "GET") {
					return Response.json(await reader.readDeletedHistory(caller, m[1]!, Number(url.searchParams.get("limit") ?? "100")));
				}
				if ((m = /^\/v1\/channels\/([0-9]+)\/messages\/([0-9]+)$/.exec(path)) && method === "GET") {
					return Response.json(await reader.openMessage(caller, m[1]!, m[2]!));
				}
				if ((m = /^\/v1\/attachments\/([0-9]+)\/([0-9]+)\/([0-9]+)$/.exec(path)) && method === "GET") {
					const res = await reader.openAttachment(caller, m[1]!, m[2]!, m[3]!, {
						rangeHeader: req.headers.get("range"),
					});
					const media = res.media!;
					const safeName = res.attachment.filename.replace(/["\\\r\n]/g, "_");
					const headers: Record<string, string> = {
						"content-type": media.contentType,
						"content-disposition": `inline; filename="${safeName}"`,
						"cache-control": "private, no-store",
						"accept-ranges": "bytes",
					};
					if (media.contentRange) headers["content-range"] = media.contentRange;
					return new Response(new Uint8Array(media.bytes), { status: media.status, headers });
				}
				if ((m = /^\/v1\/messages\/([0-9]+)\/([0-9]+)\/embed-media\/([0-9]+)\/(image|thumbnail|video)$/.exec(path)) && method === "GET") {
					const res = await reader.openEmbedMedia(caller, m[1]!, m[2]!, Number(m[3]!), m[4] as "image" | "thumbnail" | "video");
					return new Response(new Uint8Array(res.media.bytes), {
						status: res.media.status,
						headers: { "content-type": res.media.contentType, "cache-control": "private, no-store" },
					});
				}
				if ((m = /^\/v1\/messages\/([0-9]+)\/([0-9]+)\/link-media\/([0-9]+)$/.exec(path)) && method === "GET") {
					const res = await reader.openLinkMedia(caller, m[1]!, m[2]!, Number(m[3]!));
					return new Response(new Uint8Array(res.media.bytes), {
						status: res.media.status,
						headers: { "content-type": res.media.contentType, "cache-control": "private, no-store" },
					});
				}
				return Response.json({ error: "not_found" }, { status: 404 });
			}

			return Response.json({ error: "not_found" }, { status: 404 });
		} catch (err) {
			if (err instanceof ApiError) return Response.json({ error: err.code, message: err.message }, { status: err.status });
			(deps.onError ?? ((e, c) => console.error(`[${c}]`, e)))(err, "http");
			return Response.json({ error: "internal_error" }, { status: 500 });
		}
	};
}

export function startApiServer(deps: ApiServerDeps): Server<undefined> {
	const [hostname, port] = parseListenAddress(deps.manifest.server.listen);
	return Bun.serve({ hostname, port, fetch: createHttpHandler(deps) });
}

export function parseListenAddress(listen: string): [string, number] {
	const lastColon = listen.lastIndexOf(":");
	if (lastColon === -1) return ["127.0.0.1", Number(listen) || 8787];
	const host = listen.slice(0, lastColon).replace(/^\[|\]$/g, "") || "127.0.0.1";
	const port = Number(listen.slice(lastColon + 1));
	if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`Invalid listen port: ${listen}`);
	return [host, port];
}
