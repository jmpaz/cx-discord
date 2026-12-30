import type { Snowflake } from "../snowflake.ts";

export interface DiscordUser {
	id: Snowflake;
	username?: string;
	global_name?: string | null;
	avatar?: string | null;
	bot?: boolean;
	system?: boolean;
}

export interface DiscordRole {
	id: Snowflake;
	name: string;
	permissions: string;
	position: number;
	managed?: boolean;
}

export interface DiscordOverwrite {
	id: Snowflake;
	type: 0 | 1;
	allow: string;
	deny: string;
}

export interface DiscordChannel {
	id: Snowflake;
	type: number;
	guild_id?: Snowflake;
	name?: string | null;
	topic?: string | null;
	parent_id?: Snowflake | null;
	position?: number;
	nsfw?: boolean;
	flags?: number;
	owner_id?: Snowflake | null;
	last_message_id?: Snowflake | null;
	message_count?: number;
	total_message_sent?: number;
	member_count?: number;
	available_tags?: { id: Snowflake; name: string; moderated?: boolean; emoji_name?: string | null }[];
	applied_tags?: Snowflake[];
	permission_overwrites?: DiscordOverwrite[];
	thread_metadata?: {
		archived?: boolean;
		locked?: boolean;
		auto_archive_duration?: number;
		archive_timestamp?: string | null;
		create_timestamp?: string | null;
	};
	recipients?: DiscordUser[];
}

export interface DiscordGuild {
	id: Snowflake;
	name: string;
	owner_id: Snowflake;
	icon?: string | null;
	roles?: DiscordRole[];
}

export interface DiscordMember {
	user?: DiscordUser;
	nick?: string | null;
	roles: Snowflake[];
	permissions?: string;
	joined_at?: string;
}

export interface DiscordMessage {
	id: Snowflake;
	channel_id: Snowflake;
	guild_id?: Snowflake;
	author?: DiscordUser;
	webhook_id?: Snowflake;
	type?: number;
	flags?: number;
	timestamp: string;
	edited_timestamp?: string | null;
	content?: string;
	pinned?: boolean;
	tts?: boolean;
	mention_everyone?: boolean;
	mentions?: DiscordUser[];
	mention_roles?: Snowflake[];
	mention_channels?: { id: Snowflake }[];
	attachments?: Record<string, unknown>[];
	embeds?: Record<string, unknown>[];
	sticker_items?: { id?: Snowflake; name: string }[];
	poll?: Record<string, unknown>;
	components?: Record<string, unknown>[];
	reactions?: {
		count: number;
		count_details?: { burst?: number; normal?: number };
		me?: boolean;
		emoji: { id?: Snowflake | null; name: string | null; animated?: boolean };
	}[];
	message_reference?: {
		type?: number;
		message_id?: Snowflake;
		channel_id?: Snowflake;
		guild_id?: Snowflake;
	};
	referenced_message?: DiscordMessage | null;
	message_snapshots?: { message: DiscordMessage }[];
	thread?: DiscordChannel;
}

export interface DiscordErrorBody {
	code?: number;
	message?: string;
	retry_after?: number;
}

export class DiscordHttpError extends Error {
	constructor(
		readonly status: number,
		readonly path: string,
		readonly code: number | null,
		message: string,
	) {
		super(`Discord ${status} on ${path}: ${message}`);
		this.name = "DiscordHttpError";
	}
}

export interface DiscordRestOptions {
	apiBase: string;
	botToken: string;
	applicationId: Snowflake;
	clientSecret?: string | null;
	fetchImpl?: typeof fetch;
}

export class DiscordRestClient {
	private readonly apiBase: string;
	private readonly botToken: string;
	private readonly applicationId: Snowflake;
	private readonly clientSecret: string | null;
	private readonly fetchImpl: typeof fetch;

	readonly hasCustomFetch: boolean;

	constructor(options: DiscordRestOptions) {
		this.apiBase = options.apiBase.replace(/\/+$/, "");
		this.botToken = options.botToken;
		this.applicationId = options.applicationId;
		this.clientSecret = options.clientSecret ?? null;
		this.hasCustomFetch = Boolean(options.fetchImpl);
		this.fetchImpl = options.fetchImpl ?? fetch;
	}

	fetchRaw(url: string, init?: RequestInit): Promise<Response> {
		return this.fetchImpl(url, init);
	}

	async request<T = unknown>(
		method: string,
		path: string,
		options: {
			body?: unknown;
			query?: Record<string, string | number | boolean | undefined>;
			auth?: "bot" | "none" | string;
			form?: FormData | URLSearchParams;
			maxRetries?: number;
		} = {},
	): Promise<T> {
		const url = new URL(`${this.apiBase}${path}`);
		if (options.query) {
			for (const [k, v] of Object.entries(options.query)) {
				if (v !== undefined) url.searchParams.set(k, String(v));
			}
		}

		const headers = new Headers();
		const auth = options.auth ?? "bot";
		if (auth === "bot") headers.set("Authorization", `Bot ${this.botToken}`);
		else if (auth !== "none") headers.set("Authorization", auth);

		let body: BodyInit | undefined;
		if (options.form instanceof FormData) {
			body = options.form;
		} else if (options.form instanceof URLSearchParams) {
			headers.set("Content-Type", "application/x-www-form-urlencoded");
			body = options.form.toString();
		} else if (options.body !== undefined) {
			headers.set("Content-Type", "application/json");
			body = JSON.stringify(options.body);
		}

		const maxRetries = options.maxRetries ?? 3;
		for (let attempt = 0; attempt <= maxRetries; attempt++) {
			const res = await this.fetchImpl(url.toString(), { method, headers, body });
			if (res.status === 429 && attempt < maxRetries) {
				let waitSec = 1;
				try {
					const data = (await res.json()) as DiscordErrorBody;
					if (typeof data.retry_after === "number" && Number.isFinite(data.retry_after)) {
						waitSec = Math.min(Math.max(data.retry_after, 0.05), 10);
					}
				} catch {}
				await Bun.sleep(Math.ceil(waitSec * 1000));
				continue;
			}
			if (res.status === 204) return undefined as T;
			const text = await res.text();
			const parsed = text ? safeJsonParse(text) : null;
			if (!res.ok) {
				const errObj = (parsed && typeof parsed === "object" ? parsed : {}) as DiscordErrorBody;
				throw new DiscordHttpError(res.status, path, errObj.code ?? null, errObj.message ?? (text || res.statusText));
			}
			return parsed as T;
		}
		throw new DiscordHttpError(429, path, null, "Rate limited after retries");
	}

	gatewayBot(): Promise<{ url: string; shards?: number }> {
		return this.request("GET", "/gateway/bot");
	}

	botUser(): Promise<DiscordUser> {
		return this.request("GET", "/users/@me");
	}

	botGuilds(): Promise<DiscordGuild[]> {
		return this.request("GET", "/users/@me/guilds");
	}

	guild(guildId: Snowflake): Promise<DiscordGuild> {
		return this.request("GET", `/guilds/${guildId}`);
	}

	guildRoles(guildId: Snowflake): Promise<DiscordRole[]> {
		return this.request("GET", `/guilds/${guildId}/roles`);
	}

	guildChannels(guildId: Snowflake): Promise<DiscordChannel[]> {
		return this.request("GET", `/guilds/${guildId}/channels`);
	}

	guildMembers(guildId: Snowflake, limit = 1000, after?: Snowflake): Promise<DiscordMember[]> {
		return this.request("GET", `/guilds/${guildId}/members`, { query: { limit, after } });
	}

	guildMember(guildId: Snowflake, userId: Snowflake): Promise<DiscordMember | null> {
		return this.request<DiscordMember>("GET", `/guilds/${guildId}/members/${userId}`).catch((err) => {
			if (err instanceof DiscordHttpError && err.status === 404) return null;
			throw err;
		});
	}

	leaveGuild(guildId: Snowflake): Promise<void> {
		return this.request("DELETE", `/users/@me/guilds/${guildId}`);
	}

	channel(channelId: Snowflake): Promise<DiscordChannel> {
		return this.request("GET", `/channels/${channelId}`);
	}

	editChannel(channelId: Snowflake, patch: Record<string, unknown>): Promise<DiscordChannel> {
		return this.request("PATCH", `/channels/${channelId}`, { body: patch });
	}

	channelMessages(
		channelId: Snowflake,
		opts: { limit?: number; before?: Snowflake; after?: Snowflake; around?: Snowflake } = {},
	): Promise<DiscordMessage[]> {
		return this.request("GET", `/channels/${channelId}/messages`, {
			query: { limit: opts.limit ?? 100, before: opts.before, after: opts.after, around: opts.around },
		});
	}

	channelMessage(channelId: Snowflake, messageId: Snowflake): Promise<DiscordMessage | null> {
		return this.request<DiscordMessage>("GET", `/channels/${channelId}/messages/${messageId}`).catch((err) => {
			if (err instanceof DiscordHttpError && err.status === 404) return null;
			throw err;
		});
	}

	async refreshAttachmentUrls(attachmentUrls: string[]): Promise<Map<string, string>> {
		const out = new Map<string, string>();
		const unique = [...new Set(attachmentUrls.filter(Boolean))];
		for (let i = 0; i < unique.length; i += 50) {
			const chunk = unique.slice(i, i + 50);
			const res = await this.request<{ refreshed_urls?: Array<{ original?: string; refreshed?: string }> }>(
				"POST",
				"/attachments/refresh-urls",
				{ body: { attachment_urls: chunk } },
			);
			for (const entry of res?.refreshed_urls ?? []) {
				if (entry.original && entry.refreshed) {
					out.set(entry.original, entry.refreshed);
				}
			}
		}
		return out;
	}

	channelPins(channelId: Snowflake): Promise<DiscordMessage[]> {
		return this.request("GET", `/channels/${channelId}/pins`);
	}

	activeThreads(guildId: Snowflake): Promise<{ threads: DiscordChannel[]; members?: { id: Snowflake; user_id: Snowflake }[] }> {
		return this.request("GET", `/guilds/${guildId}/threads/active`);
	}

	archivedPublicThreads(channelId: Snowflake, opts: { before?: string; limit?: number } = {}): Promise<{ threads: DiscordChannel[]; has_more?: boolean }> {
		return this.request("GET", `/channels/${channelId}/threads/archived/public`, { query: opts });
	}

	archivedPrivateThreads(channelId: Snowflake, opts: { before?: string; limit?: number } = {}): Promise<{ threads: DiscordChannel[]; has_more?: boolean }> {
		return this.request("GET", `/channels/${channelId}/threads/archived/private`, { query: opts });
	}

	threadMembers(threadId: Snowflake): Promise<{ id?: Snowflake; user_id: Snowflake }[]> {
		return this.request("GET", `/channels/${threadId}/thread-members`);
	}

	isThreadMember(threadId: Snowflake, userId: Snowflake): Promise<boolean> {
		return this.request("GET", `/channels/${threadId}/thread-members/${userId}`)
			.then(() => true)
			.catch((err) => {
				if (err instanceof DiscordHttpError && (err.status === 404 || err.status === 403)) return false;
				throw err;
			});
	}

	postMessage(channelId: Snowflake, payload: Record<string, unknown>): Promise<DiscordMessage> {
		return this.request("POST", `/channels/${channelId}/messages`, { body: payload });
	}

	editMessage(channelId: Snowflake, messageId: Snowflake, payload: Record<string, unknown>): Promise<DiscordMessage> {
		return this.request("PATCH", `/channels/${channelId}/messages/${messageId}`, { body: payload });
	}

	deleteMessage(channelId: Snowflake, messageId: Snowflake): Promise<void> {
		return this.request<void>("DELETE", `/channels/${channelId}/messages/${messageId}`).catch((err) => {
			if (err instanceof DiscordHttpError && err.status === 404) return;
			throw err;
		});
	}

	registerGlobalCommands(commands: Record<string, unknown>[]): Promise<unknown> {
		return this.request("PUT", `/applications/${this.applicationId}/commands`, { body: commands });
	}

	editOriginalInteraction(interactionToken: string, payload: Record<string, unknown>): Promise<DiscordMessage> {
		return this.request("PATCH", `/webhooks/${this.applicationId}/${interactionToken}/messages/@original`, {
			auth: "none",
			body: payload,
		});
	}

	exchangeOAuthCode(params: { code: string; redirectUri: string; codeVerifier: string }): Promise<{ access_token: string; token_type: string }> {
		const form = new URLSearchParams({
			grant_type: "authorization_code",
			code: params.code,
			redirect_uri: params.redirectUri,
			client_id: this.applicationId,
			code_verifier: params.codeVerifier,
		});
		if (this.clientSecret) form.set("client_secret", this.clientSecret);
		return this.request("POST", "/oauth2/token", { auth: "none", form });
	}

	oauthUser(accessToken: string): Promise<DiscordUser> {
		return this.request("GET", "/users/@me", { auth: `Bearer ${accessToken}` });
	}

	async revokeOAuthToken(accessToken: string): Promise<void> {
		const form = new URLSearchParams({ token: accessToken, client_id: this.applicationId });
		if (this.clientSecret) form.set("client_secret", this.clientSecret);
		await this.request("POST", "/oauth2/token/revoke", { auth: "none", form });
	}
}

function safeJsonParse(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return text;
	}
}
