import type { Server, ServerWebSocket } from "bun";
import { createHash } from "node:crypto";
import { Perm } from "../../src/permissions.ts";
import { ChannelType, isThreadType, makeSnowflake, type Snowflake } from "../../src/snowflake.ts";
import type {
	DiscordChannel,
	DiscordGuild,
	DiscordMember,
	DiscordMessage,
	DiscordOverwrite,
	DiscordRole,
	DiscordUser,
} from "../../src/bot/discord-rest.ts";
import { COMPONENTS_V2_FLAG, ComponentType } from "../../src/bot/notice.ts";

export interface FakeOAuthCode {
	code: string;
	userId: Snowflake;
	redirectUri: string;
	codeChallenge: string;
	clientId: string;
}

export interface FakeDiscordAudit {
	messageReadsByGuild: Map<Snowflake, number>;
	requests: Array<{ method: string; path: string }>;
	revokedOAuthTokens: string[];
	leftGuilds: Snowflake[];
	reactionsAdded: Array<{ channelId: Snowflake; messageId: Snowflake; emoji: string }>;
	reactionsRemoved: Array<{ channelId: Snowflake; messageId: Snowflake; emoji: string }>;
}

/** Validates Discord's Components V2 constraints (<= 40 total components, <= 4000 text chars, valid container nesting). */
export function assertValidComponentsV2(payload: Record<string, unknown>): void {
	const flags = Number(payload.flags ?? 0);
	if ((flags & COMPONENTS_V2_FLAG) === 0) return;
	if (payload.content !== undefined && payload.content !== null && payload.content !== "") {
		throw new Error("Components V2 message must not set top-level content");
	}
	const components = payload.components;
	if (!Array.isArray(components)) throw new Error("Components V2 message must have components array");
	let totalCount = 0;
	let totalChars = 0;
	const walk = (nodes: unknown[]) => {
		for (const raw of nodes) {
			const node = raw as Record<string, unknown>;
			totalCount++;
			if (node.type === ComponentType.TEXT_DISPLAY) {
				if (typeof node.content !== "string" || !node.content.trim()) {
					throw new Error("TEXT_DISPLAY must have non-empty content");
				}
				totalChars += node.content.length;
			}
			if (node.type === ComponentType.BUTTON) {
				if (typeof node.label === "string" && node.label.length > 80) {
					throw new Error("BUTTON label exceeds 80 chars");
				}
			}
			if (Array.isArray(node.components)) walk(node.components);
		}
	};
	walk(components);
	if (totalCount > 40) throw new Error(`Components V2 exceeds 40 components (${totalCount})`);
	if (totalChars > 4000) throw new Error(`Components V2 exceeds 4000 text chars (${totalChars})`);
}

/** Independent 53-bit Discord permission oracle used by adversarial no-leak tests. */
export function oracleCanMemberReadChannel(params: {
	guild: DiscordGuild;
	roles: DiscordRole[];
	member: DiscordMember | null;
	userId: Snowflake;
	channel: DiscordChannel;
	parentChannel?: DiscordChannel | null;
	threadMembers?: Set<Snowflake>;
}): { canView: boolean; canReadHistory: boolean } {
	if (!params.member && params.guild.owner_id !== params.userId) {
		return { canView: false, canReadHistory: false };
	}
	let perms: bigint;
	if (params.guild.owner_id === params.userId) {
		perms = Perm.ALL;
	} else {
		const rolePerm = new Map(params.roles.map((r) => [r.id, BigInt(r.permissions)]));
		perms = rolePerm.get(params.guild.id) ?? 0n;
		for (const rid of params.member!.roles) perms |= rolePerm.get(rid) ?? 0n;
		if ((perms & Perm.ADMINISTRATOR) !== 0n) perms = Perm.ALL;
	}
	if ((perms & Perm.ADMINISTRATOR) === 0n) {
		const overwrites = (isThreadType(params.channel.type) ? params.parentChannel?.permission_overwrites : params.channel.permission_overwrites) ?? [];
		const everyoneOw = overwrites.find((o) => o.type === 0 && o.id === params.guild.id);
		if (everyoneOw) perms = (perms & ~BigInt(everyoneOw.deny)) | BigInt(everyoneOw.allow);
		const memberRoleSet = new Set(params.member?.roles ?? []);
		let allow = 0n;
		let deny = 0n;
		for (const o of overwrites) {
			if (o.type === 0 && o.id !== params.guild.id && memberRoleSet.has(o.id)) {
				allow |= BigInt(o.allow);
				deny |= BigInt(o.deny);
			}
		}
		perms = (perms & ~deny) | allow;
		const memberOw = overwrites.find((o) => o.type === 1 && o.id === params.userId);
		if (memberOw) perms = (perms & ~BigInt(memberOw.deny)) | BigInt(memberOw.allow);
	}
	let canView = (perms & Perm.VIEW_CHANNEL) !== 0n;
	if (canView && params.channel.type === ChannelType.PRIVATE_THREAD) {
		const isManager = (perms & (Perm.ADMINISTRATOR | Perm.MANAGE_THREADS)) !== 0n;
		if (!isManager && !params.threadMembers?.has(params.userId)) canView = false;
	}
	return { canView, canReadHistory: canView && (perms & Perm.READ_MESSAGE_HISTORY) !== 0n };
}

export class FakeDiscord {
	readonly botUser: DiscordUser;
	readonly applicationId: Snowflake;
	readonly botToken: string;
	readonly users = new Map<Snowflake, DiscordUser>();
	readonly guilds = new Map<Snowflake, DiscordGuild>();
	readonly roles = new Map<Snowflake, DiscordRole[]>();
	readonly channels = new Map<Snowflake, DiscordChannel>();
	readonly members = new Map<string, DiscordMember>(); // `${guildId}:${userId}`
	readonly threadMembers = new Map<Snowflake, Set<Snowflake>>();
	readonly messages = new Map<Snowflake, DiscordMessage[]>(); // channelId -> sorted asc
	readonly pins = new Map<Snowflake, Set<Snowflake>>();
	readonly oauthCodes = new Map<string, FakeOAuthCode>();
	readonly oauthTokens = new Map<string, Snowflake>();
	readonly audit: FakeDiscordAudit = {
		messageReadsByGuild: new Map(),
		requests: [],
		revokedOAuthTokens: [],
		leftGuilds: [],
		reactionsAdded: [],
		reactionsRemoved: [],
	};

	private seqCounter = 1;
	private gatewaySeq = 0;
	private gatewaySockets = new Set<ServerWebSocket<{ sessionId: string; identified: boolean }>>();
	private wsServer: Server<{ sessionId: string; identified: boolean }> | null = null;
	private signingKeyPair: CryptoKeyPair | null = null;
	publicKeyHex = "";
	failNextResume = false;

	constructor(opts: { botUserId?: Snowflake; applicationId?: Snowflake; botToken?: string } = {}) {
		this.applicationId = opts.applicationId ?? "900000000000000001";
		const botId = opts.botUserId ?? this.applicationId;
		this.botToken = opts.botToken ?? "fake-bot-token";
		this.botUser = { id: botId, username: "testbot", global_name: "Test Bot", bot: true };
		this.users.set(botId, this.botUser);
	}

	async initKeys(): Promise<string> {
		if (!this.signingKeyPair) {
			this.signingKeyPair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
			const rawPub = new Uint8Array(await crypto.subtle.exportKey("raw", this.signingKeyPair.publicKey));
			this.publicKeyHex = Buffer.from(rawPub).toString("hex");
		}
		return this.publicKeyHex;
	}

	async signRequest(body: string, timestamp = String(Math.floor(Date.now() / 1000))): Promise<Record<string, string>> {
		await this.initKeys();
		const sig = new Uint8Array(
			await crypto.subtle.sign("Ed25519", this.signingKeyPair!.privateKey, new TextEncoder().encode(timestamp + body)),
		);
		return {
			"x-signature-ed25519": Buffer.from(sig).toString("hex"),
			"x-signature-timestamp": timestamp,
			"content-type": "application/json",
		};
	}

	nextSnowflake(offsetMs = 0): Snowflake {
		const id = makeSnowflake(1_760_000_000_000 + offsetMs + this.seqCounter * 1000, this.seqCounter++);
		return id.toString();
	}

	addUser(user: DiscordUser): DiscordUser {
		this.users.set(user.id, user);
		return user;
	}

	addGuild(params: {
		id: Snowflake;
		name: string;
		ownerId: Snowflake;
		everyonePerms?: bigint;
		botRoles?: Snowflake[];
	}): DiscordGuild {
		const guild: DiscordGuild = { id: params.id, name: params.name, owner_id: params.ownerId };
		this.guilds.set(params.id, guild);
		const everyonePerms = params.everyonePerms ?? (Perm.VIEW_CHANNEL | Perm.READ_MESSAGE_HISTORY | Perm.SEND_MESSAGES);
		this.roles.set(params.id, [{ id: params.id, name: "@everyone", permissions: everyonePerms.toString(), position: 0 }]);
		this.addMember(params.id, this.botUser.id, params.botRoles ?? []);
		return guild;
	}

	addRole(guildId: Snowflake, role: { id: Snowflake; name: string; permissions: bigint; position?: number }): DiscordRole {
		const list = this.roles.get(guildId) ?? [];
		const entry: DiscordRole = {
			id: role.id,
			name: role.name,
			permissions: role.permissions.toString(),
			position: role.position ?? list.length,
		};
		list.push(entry);
		this.roles.set(guildId, list);
		return entry;
	}

	addMember(guildId: Snowflake, userId: Snowflake, roleIds: Snowflake[] = [], nick: string | null = null): DiscordMember {
		const user = this.users.get(userId) ?? { id: userId, username: `user_${userId.slice(-4)}` };
		this.users.set(userId, user);
		const member: DiscordMember = { user, nick, roles: roleIds, joined_at: new Date().toISOString() };
		this.members.set(`${guildId}:${userId}`, member);
		return member;
	}

	removeMember(guildId: Snowflake, userId: Snowflake): void {
		this.members.delete(`${guildId}:${userId}`);
		this.broadcastDispatch("GUILD_MEMBER_REMOVE", {
			guild_id: guildId,
			user: this.users.get(userId) ?? { id: userId },
		});
	}

	addChannel(ch: DiscordChannel): DiscordChannel {
		this.channels.set(ch.id, { permission_overwrites: [], ...ch });
		if (!this.messages.has(ch.id)) this.messages.set(ch.id, []);
		if (!this.pins.has(ch.id)) this.pins.set(ch.id, new Set());
		return this.channels.get(ch.id)!;
	}

	setChannelOverwrites(channelId: Snowflake, overwrites: DiscordOverwrite[]): void {
		const ch = this.channels.get(channelId);
		if (!ch) throw new Error(`Unknown channel ${channelId}`);
		ch.permission_overwrites = overwrites;
	}

	addThreadMember(threadId: Snowflake, userId: Snowflake): void {
		const set = this.threadMembers.get(threadId) ?? new Set<Snowflake>();
		set.add(userId);
		this.threadMembers.set(threadId, set);
	}

	addMessage(msg: Partial<DiscordMessage> & { channel_id: Snowflake; author_id?: Snowflake; content?: string }): DiscordMessage {
		const ch = this.channels.get(msg.channel_id);
		const id = msg.id ?? this.nextSnowflake();
		const authorId = msg.author?.id ?? msg.author_id ?? this.botUser.id;
		const author = msg.author ?? this.users.get(authorId) ?? { id: authorId, username: `user_${authorId.slice(-4)}` };
		const full: DiscordMessage = {
			id,
			channel_id: msg.channel_id,
			guild_id: msg.guild_id ?? ch?.guild_id,
			author,
			type: msg.type ?? 0,
			flags: msg.flags ?? 0,
			timestamp: msg.timestamp ?? new Date().toISOString(),
			edited_timestamp: msg.edited_timestamp ?? null,
			content: msg.content ?? "",
			pinned: msg.pinned ?? false,
			mention_everyone: msg.mention_everyone ?? false,
			mentions: msg.mentions ?? [],
			mention_roles: msg.mention_roles ?? [],
			mention_channels: msg.mention_channels ?? [],
			attachments: msg.attachments ?? [],
			embeds: msg.embeds ?? [],
			sticker_items: msg.sticker_items ?? [],
			components: msg.components ?? [],
			reactions: msg.reactions ?? [],
			...(msg.webhook_id ? { webhook_id: msg.webhook_id } : {}),
			...(msg.poll ? { poll: msg.poll } : {}),
			...(msg.message_reference ? { message_reference: msg.message_reference } : {}),
			...(msg.referenced_message ? { referenced_message: msg.referenced_message } : {}),
			...(msg.message_snapshots ? { message_snapshots: msg.message_snapshots } : {}),
			...(msg.thread ? { thread: msg.thread } : {}),
		};
		const list = this.messages.get(msg.channel_id) ?? [];
		list.push(full);
		list.sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
		this.messages.set(msg.channel_id, list);
		if (ch) ch.last_message_id = list.at(-1)!.id;
		if (full.pinned) this.pins.get(msg.channel_id)?.add(full.id);
		return full;
	}

	dispatchMessageCreate(msg: DiscordMessage): void {
		this.broadcastDispatch("MESSAGE_CREATE", msg);
	}

	editStoredMessage(channelId: Snowflake, messageId: Snowflake, content: string, dispatch = true): DiscordMessage {
		const list = this.messages.get(channelId) ?? [];
		const found = list.find((m) => m.id === messageId);
		if (!found) throw new Error(`Unknown message ${channelId}/${messageId}`);
		found.content = content;
		found.edited_timestamp = new Date().toISOString();
		if (dispatch) this.broadcastDispatch("MESSAGE_UPDATE", found);
		return found;
	}

	deleteStoredMessage(channelId: Snowflake, messageId: Snowflake, dispatch = true): void {
		const list = this.messages.get(channelId) ?? [];
		const idx = list.findIndex((m) => m.id === messageId);
		if (idx >= 0) list.splice(idx, 1);
		this.pins.get(channelId)?.delete(messageId);
		if (dispatch) {
			const ch = this.channels.get(channelId);
			this.broadcastDispatch("MESSAGE_DELETE", { id: messageId, channel_id: channelId, guild_id: ch?.guild_id });
		}
	}

	dispatchReaction(op: "add" | "remove", channelId: Snowflake, messageId: Snowflake, userId: Snowflake, emoji: { id?: Snowflake | null; name: string }): void {
		const ch = this.channels.get(channelId);
		this.broadcastDispatch(op === "add" ? "MESSAGE_REACTION_ADD" : "MESSAGE_REACTION_REMOVE", {
			user_id: userId,
			channel_id: channelId,
			message_id: messageId,
			guild_id: ch?.guild_id,
			emoji,
		});
	}

	issueOAuthCode(params: FakeOAuthCode): string {
		this.oauthCodes.set(params.code, params);
		return params.code;
	}

	startGatewayServer(): string {
		if (this.wsServer) return `ws://127.0.0.1:${this.wsServer.port}`;
		const self = this;
		this.wsServer = Bun.serve<{ sessionId: string; identified: boolean }>({
			port: 0,
			hostname: "127.0.0.1",
			fetch(req, server) {
				if (server.upgrade(req, { data: { sessionId: `sess_${Date.now()}`, identified: false } })) return undefined;
				return new Response("Upgrade required", { status: 426 });
			},
			websocket: {
				open(ws) {
					self.gatewaySockets.add(ws);
					ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 60_000 } }));
				},
				close(ws) {
					self.gatewaySockets.delete(ws);
				},
				message(ws, raw) {
					const pkt = JSON.parse(String(raw)) as { op: number; d?: Record<string, unknown> };
					if (pkt.op === 1) {
						ws.send(JSON.stringify({ op: 11 }));
					} else if (pkt.op === 2) {
						ws.data.identified = true;
						const resumeUrl = `ws://127.0.0.1:${self.wsServer!.port}`;
						ws.send(
							JSON.stringify({
								op: 0,
								s: ++self.gatewaySeq,
								t: "READY",
								d: {
									v: 10,
									user: self.botUser,
									session_id: ws.data.sessionId,
									resume_gateway_url: resumeUrl,
									guilds: [...self.guilds.values()].map((g) => ({ id: g.id, unavailable: true })),
								},
							}),
						);
						for (const g of self.guilds.values()) {
							const channels = [...self.channels.values()].filter((c) => c.guild_id === g.id && !isThreadType(c.type));
							const threads = [...self.channels.values()].filter((c) => c.guild_id === g.id && isThreadType(c.type));
							const members = [...self.members.entries()]
								.filter(([k]) => k.startsWith(`${g.id}:`))
								.map(([, m]) => m);
							ws.send(
								JSON.stringify({
									op: 0,
									s: ++self.gatewaySeq,
									t: "GUILD_CREATE",
									d: {
										...g,
										roles: self.roles.get(g.id) ?? [],
										channels,
										threads,
										members,
									},
								}),
							);
						}
					} else if (pkt.op === 6) {
						if (self.failNextResume) {
							self.failNextResume = false;
							ws.send(JSON.stringify({ op: 9, d: false }));
						} else {
							ws.data.identified = true;
							ws.send(JSON.stringify({ op: 0, s: ++self.gatewaySeq, t: "RESUMED", d: {} }));
						}
					}
				},
			},
		});
		return `ws://127.0.0.1:${this.wsServer.port}`;
	}

	stopGatewayServer(): void {
		for (const ws of this.gatewaySockets) ws.close();
		this.gatewaySockets.clear();
		this.wsServer?.stop(true);
		this.wsServer = null;
	}

	forceDisconnectGateway(code = 4000): void {
		for (const ws of this.gatewaySockets) ws.close(code, "simulated_drop");
	}

	broadcastDispatch(eventName: string, data: unknown): void {
		const payload = JSON.stringify({ op: 0, s: ++this.gatewaySeq, t: eventName, d: data });
		for (const ws of this.gatewaySockets) {
			if (ws.data.identified) ws.send(payload);
		}
	}

	readonly fetchImpl: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
		const method = (init?.method ?? "GET").toUpperCase();
		const path = url.pathname.replace(/^\/api\/v10/, "");
		this.audit.requests.push({ method, path });

		const headers = new Headers(init?.headers);
		const auth = headers.get("Authorization") ?? "";
		let bodyJson: Record<string, unknown> | null = null;
		let formParams: URLSearchParams | null = null;

		if (init?.body instanceof FormData) {
			const pj = init.body.get("payload_json");
			if (typeof pj === "string") bodyJson = JSON.parse(pj) as Record<string, unknown>;
		} else if (typeof init?.body === "string") {
			if (headers.get("Content-Type")?.includes("application/x-www-form-urlencoded")) {
				formParams = new URLSearchParams(init.body);
			} else if (init.body.trim()) {
				bodyJson = JSON.parse(init.body) as Record<string, unknown>;
			}
		}

		const json = (data: unknown, status = 200) =>
			new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

		if (method === "GET" && path === "/gateway/bot") {
			return json({ url: this.startGatewayServer(), shards: 1 });
		}

		if (method === "POST" && path === "/oauth2/token") {
			const code = formParams?.get("code") ?? "";
			const verifier = formParams?.get("code_verifier") ?? "";
			const redirectUri = formParams?.get("redirect_uri") ?? "";
			const rec = this.oauthCodes.get(code);
			if (!rec || rec.redirectUri !== redirectUri) return json({ error: "invalid_grant" }, 400);
			const expectedChallenge = createHash("sha256").update(verifier).digest("base64url");
			if (expectedChallenge !== rec.codeChallenge) return json({ error: "invalid_grant" }, 400);
			this.oauthCodes.delete(code);
			const token = `fake_oauth_${code}`;
			this.oauthTokens.set(token, rec.userId);
			return json({ access_token: token, token_type: "Bearer", scope: "identify" });
		}

		if (method === "POST" && path === "/oauth2/token/revoke") {
			const tok = formParams?.get("token") ?? "";
			this.oauthTokens.delete(tok);
			this.audit.revokedOAuthTokens.push(tok);
			return new Response(null, { status: 204 });
		}

		if (method === "GET" && path === "/users/@me") {
			if (auth.startsWith("Bearer ")) {
				const uid = this.oauthTokens.get(auth.slice(7));
				if (!uid) return json({ message: "Unauthorized" }, 401);
				return json(this.users.get(uid) ?? { id: uid, username: `user_${uid.slice(-4)}` });
			}
			return json(this.botUser);
		}

		if (method === "GET" && path === "/users/@me/guilds") {
			return json([...this.guilds.values()]);
		}

		let m: RegExpExecArray | null;
		if ((m = /^\/users\/@me\/guilds\/([0-9]+)$/.exec(path)) && method === "DELETE") {
			this.guilds.delete(m[1]!);
			this.audit.leftGuilds.push(m[1]!);
			return new Response(null, { status: 204 });
		}

		if ((m = /^\/guilds\/([0-9]+)$/.exec(path)) && method === "GET") {
			const g = this.guilds.get(m[1]!);
			if (!g) return json({ message: "Unknown Guild" }, 404);
			return json({ ...g, roles: this.roles.get(g.id) ?? [] });
		}

		if ((m = /^\/guilds\/([0-9]+)\/roles$/.exec(path)) && method === "GET") {
			return json(this.roles.get(m[1]!) ?? []);
		}

		if ((m = /^\/guilds\/([0-9]+)\/channels$/.exec(path)) && method === "GET") {
			return json([...this.channels.values()].filter((c) => c.guild_id === m![1] && !isThreadType(c.type)));
		}

		if ((m = /^\/guilds\/([0-9]+)\/members$/.exec(path)) && method === "GET") {
			const gid = m[1]!;
			const list = [...this.members.entries()]
				.filter(([k]) => k.startsWith(`${gid}:`))
				.map(([, mem]) => mem);
			return json(list);
		}

		if ((m = /^\/guilds\/([0-9]+)\/members\/([0-9]+)$/.exec(path)) && method === "GET") {
			const mem = this.members.get(`${m[1]}:${m[2]}`);
			if (!mem) return json({ message: "Unknown Member" }, 404);
			return json(mem);
		}

		if ((m = /^\/guilds\/([0-9]+)\/threads\/active$/.exec(path)) && method === "GET") {
			const threads = [...this.channels.values()].filter(
				(c) => c.guild_id === m![1] && isThreadType(c.type) && !c.thread_metadata?.archived,
			);
			return json({ threads });
		}

		if ((m = /^\/channels\/([0-9]+)$/.exec(path))) {
			const ch = this.channels.get(m[1]!);
			if (!ch) return json({ message: "Unknown Channel" }, 404);
			if (method === "GET") return json(ch);
			if (method === "PATCH" && bodyJson) {
				if (typeof bodyJson.name === "string") ch.name = bodyJson.name;
				if (typeof bodyJson.topic === "string") ch.topic = bodyJson.topic;
				return json(ch);
			}
		}

		if ((m = /^\/channels\/([0-9]+)\/threads\/archived\/(public|private)$/.exec(path)) && method === "GET") {
			const wantPrivate = m[2] === "private";
			const threads = [...this.channels.values()].filter(
				(c) =>
					c.parent_id === m![1] &&
					Boolean(c.thread_metadata?.archived) &&
					(wantPrivate ? c.type === ChannelType.PRIVATE_THREAD : c.type === ChannelType.PUBLIC_THREAD || c.type === ChannelType.ANNOUNCEMENT_THREAD),
			);
			return json({ threads, has_more: false });
		}

		if ((m = /^\/channels\/([0-9]+)\/thread-members$/.exec(path)) && method === "GET") {
			const set = this.threadMembers.get(m[1]!) ?? new Set();
			return json([...set].map((uid) => ({ id: m![1]!, user_id: uid })));
		}

		if ((m = /^\/channels\/([0-9]+)\/thread-members\/([0-9]+)$/.exec(path)) && method === "GET") {
			const has = this.threadMembers.get(m[1]!)?.has(m[2]!) ?? false;
			return has ? json({ id: m[1]!, user_id: m[2]! }) : json({ message: "Unknown Thread Member" }, 404);
		}

		if ((m = /^\/channels\/([0-9]+)\/pins$/.exec(path)) && method === "GET") {
			const chId = m[1]!;
			const pinSet = this.pins.get(chId) ?? new Set();
			const list = (this.messages.get(chId) ?? []).filter((msg) => pinSet.has(msg.id));
			return json(list);
		}

		if ((m = /^\/channels\/([0-9]+)\/messages$/.exec(path))) {
			const chId = m[1]!;
			const ch = this.channels.get(chId);
			if (!ch) return json({ message: "Unknown Channel" }, 404);
			if (method === "GET") {
				if (ch.guild_id) {
					this.audit.messageReadsByGuild.set(ch.guild_id, (this.audit.messageReadsByGuild.get(ch.guild_id) ?? 0) + 1);
				}
				const limit = Math.min(Number(url.searchParams.get("limit") ?? "50"), 100);
				const before = url.searchParams.get("before");
				const after = url.searchParams.get("after");
				const around = url.searchParams.get("around");
				let list = [...(this.messages.get(chId) ?? [])];
				if (before) list = list.filter((msg) => BigInt(msg.id) < BigInt(before)).slice(-limit).reverse();
				else if (after) list = list.filter((msg) => BigInt(msg.id) > BigInt(after)).slice(0, limit).reverse();
				else if (around) {
					const pivot = BigInt(around);
					const bef = list.filter((msg) => BigInt(msg.id) < pivot).slice(-Math.floor(limit / 2));
					const aft = list.filter((msg) => BigInt(msg.id) >= pivot).slice(0, limit - bef.length);
					list = [...bef, ...aft].reverse();
				} else {
					list = list.slice(-limit).reverse();
				}
				return json(list);
			}
			if (method === "POST" && bodyJson) {
				assertValidComponentsV2(bodyJson);
				const created = this.addMessage({
					channel_id: chId,
					author: this.botUser,
					content: typeof bodyJson.content === "string" ? bodyJson.content : "",
					flags: Number(bodyJson.flags ?? 0),
					components: Array.isArray(bodyJson.components) ? (bodyJson.components as Record<string, unknown>[]) : [],
				});
				return json(created);
			}
		}

		if ((m = /^\/channels\/([0-9]+)\/messages\/([0-9]+)$/.exec(path))) {
			const chId = m[1]!;
			const msgId = m[2]!;
			const ch = this.channels.get(chId);
			const list = this.messages.get(chId) ?? [];
			const found = list.find((msg) => msg.id === msgId);
			if (method === "GET") {
				if (ch?.guild_id) {
					this.audit.messageReadsByGuild.set(ch.guild_id, (this.audit.messageReadsByGuild.get(ch.guild_id) ?? 0) + 1);
				}
				return found ? json(found) : json({ message: "Unknown Message" }, 404);
			}
			if (method === "PATCH" && bodyJson) {
				assertValidComponentsV2(bodyJson);
				if (!found) return json({ message: "Unknown Message" }, 404);
				if (typeof bodyJson.content === "string") found.content = bodyJson.content;
				if (bodyJson.flags !== undefined) found.flags = Number(bodyJson.flags);
				if (Array.isArray(bodyJson.components)) found.components = bodyJson.components as Record<string, unknown>[];
				found.edited_timestamp = new Date().toISOString();
				return json(found);
			}
			if (method === "DELETE") {
				this.deleteStoredMessage(chId, msgId, false);
				return new Response(null, { status: 204 });
			}
		}

		if ((m = /^\/channels\/([0-9]+)\/messages\/([0-9]+)\/threads$/.exec(path)) && method === "POST" && bodyJson) {
			const parent = this.channels.get(m[1]!);
			if (!parent) return json({ message: "Unknown Channel" }, 404);
			const thread = this.addChannel({
				id: this.nextSnowflake(),
				type: ChannelType.PUBLIC_THREAD,
				guild_id: parent.guild_id,
				parent_id: parent.id,
				name: String(bodyJson.name ?? "Thread"),
				owner_id: this.botUser.id,
				thread_metadata: { archived: false, locked: false, create_timestamp: new Date().toISOString() },
			});
			return json(thread);
		}

		if ((m = /^\/channels\/([0-9]+)\/messages\/([0-9]+)\/reactions\/([^/]+)\/@me$/.exec(path))) {
			const emoji = decodeURIComponent(m[3]!);
			if (method === "PUT") {
				this.audit.reactionsAdded.push({ channelId: m[1]!, messageId: m[2]!, emoji });
				return new Response(null, { status: 204 });
			}
			if (method === "DELETE") {
				this.audit.reactionsRemoved.push({ channelId: m[1]!, messageId: m[2]!, emoji });
				return new Response(null, { status: 204 });
			}
		}

		if ((m = /^\/applications\/([0-9]+)\/commands$/.exec(path)) && method === "PUT") {
			return json(bodyJson ?? []);
		}

		return json({ message: `Unmocked route: ${method} ${path}` }, 404);
	}) as typeof fetch;
}
