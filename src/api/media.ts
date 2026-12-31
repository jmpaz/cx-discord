import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { DiscordMessage, DiscordRestClient } from "../bot/discord-rest.ts";
import { AttachmentMediaStore } from "../later/enrichment.ts";
import { formatEmbedMediaRef, formatLinkMediaRef, parseSnowflake, type Snowflake } from "../snowflake.ts";
import { defaultMediaCacheDirForDb, mediaCacheKey, type DiscordStore } from "../store.ts";
import { stripDiscordCdnQuery } from "../url.ts";
import type { ProjectedMessage } from "./gate.ts";

export interface ImageRepresentationInput {
	bytes: Uint8Array;
	contentType: string;
	filename?: string;
	context?: string;
}

export interface ImageDescriberProfile {
	model?: string | null;
	revision?: string | null;
	layout?: boolean;
}

export interface ImageRepresentationResult {
	description: string;
	searchText?: string;
	layout?: string | null;
	model?: string;
	promptVersion?: string;
	metadata?: Record<string, unknown>;
}

/** Pluggable alt-text / image-representation provider (shared interface for Discord & Are.na plugins). */
export interface ImageDescriber {
	profile?(): Promise<ImageDescriberProfile | null> | ImageDescriberProfile | null;
	describe(input: ImageRepresentationInput): Promise<ImageRepresentationResult>;
}

export interface CxImageCliDescriberOptions {
	bin?: string;
	model?: string | null;
	layout?: boolean;
}

/** Adapter invoking `cx-image describe - --json` over stdin bytes (zero-network library seam). */
export class CxImageCliDescriber implements ImageDescriber {
	private readonly bin: string;
	private readonly model: string | null;
	private readonly layout: boolean;
	private cachedProfile: ImageDescriberProfile | null = null;

	constructor(opts: string | CxImageCliDescriberOptions = "cx-image") {
		if (typeof opts === "string") {
			this.bin = opts;
			this.model = null;
			this.layout = false;
		} else {
			this.bin = opts.bin?.trim() || "cx-image";
			this.model = opts.model?.trim() || null;
			this.layout = Boolean(opts.layout);
		}
	}

	static fromEnv(env: Record<string, string | undefined> = process.env): CxImageCliDescriber | undefined {
		const bin = env.CONTEXTUALIZE_CX_IMAGE?.trim() || env.CX_IMAGE_BIN?.trim();
		if (!bin) return undefined;
		return new CxImageCliDescriber({
			bin,
			model: env.CX_IMAGE_MODEL?.trim() || null,
			layout: env.CX_IMAGE_LAYOUT === "1",
		});
	}

	private childEnv(): Record<string, string | undefined> {
		return {
			...process.env,
			...(this.model ? { CX_IMAGE_MODEL: this.model } : {}),
			...(this.layout ? { CX_IMAGE_LAYOUT: "1" } : {}),
		};
	}

	async profile(): Promise<ImageDescriberProfile> {
		if (this.cachedProfile) return this.cachedProfile;
		const args = [this.bin, "revision", "--json", ...(this.layout ? ["--layout"] : [])];
		try {
			const proc = Bun.spawn(args, { stdout: "pipe", stderr: "pipe", env: this.childEnv() });
			const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
			if (code === 0) {
				const parsed = JSON.parse(stdout) as { model?: string; revision?: string; layout?: boolean };
				this.cachedProfile = {
					model: parsed.model ?? this.model ?? null,
					revision: parsed.revision ?? null,
					layout: this.layout || Boolean(parsed.layout),
				};
				return this.cachedProfile;
			}
		} catch {}
		this.cachedProfile = { model: this.model, revision: null, layout: this.layout };
		return this.cachedProfile;
	}

	async describe(input: ImageRepresentationInput): Promise<ImageRepresentationResult> {
		const args = [this.bin, "describe", "-", "--json", ...(this.layout ? ["--layout"] : [])];
		const proc = Bun.spawn(args, {
			stdin: new Uint8Array(input.bytes),
			stdout: "pipe",
			stderr: "pipe",
			env: this.childEnv(),
		});
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		if (exitCode !== 0) {
			throw new Error(stderr.trim() || `cx-image exited with status ${exitCode}`);
		}
		const parsed = JSON.parse(stdout) as {
			version?: number;
			revision?: string;
			model?: string;
			sha256?: string;
			text?: string;
			searchText?: string;
			layout?: string | null;
			account?: string;
			regions?: Array<{ location: string; text: string }>;
			limits?: string | null;
		};
		if (typeof parsed.text !== "string" || !parsed.text.trim()) {
			throw new Error("cx-image returned empty text");
		}
		const layout = typeof parsed.layout === "string" && parsed.layout.trim() ? parsed.layout : null;
		return {
			description: parsed.text,
			searchText: parsed.searchText || parsed.text,
			layout,
			model: parsed.model,
			promptVersion: parsed.revision,
			metadata: {
				version: parsed.version ?? 1,
				...(parsed.sha256 ? { sha256: parsed.sha256 } : {}),
				...(parsed.searchText ? { searchText: parsed.searchText } : {}),
				...(layout ? { layout } : {}),
				...(parsed.account ? { account: parsed.account } : {}),
				...(parsed.regions ? { regions: parsed.regions } : {}),
				limits: parsed.limits ?? null,
			},
		};
	}
}

export interface McpImageContent {
	type: "image";
	data: string;
	mimeType: string;
}

export interface McpAudioContent {
	type: "audio";
	data: string;
	mimeType: string;
}

export interface McpEmbeddedResourceContent {
	type: "resource";
	resource: {
		uri: string;
		mimeType: string;
		blob: string;
	};
}

export interface McpResourceLinkContent {
	type: "resource_link";
	uri: string;
	name: string;
	mimeType?: string;
	description?: string;
}

export type McpMediaContent =
	| McpImageContent
	| McpAudioContent
	| McpEmbeddedResourceContent
	| McpResourceLinkContent;

export interface FetchedMediaBytes {
	bytes: Uint8Array;
	contentType: string;
	resolvedUrl: string;
	status: number;
	contentRange?: string | null;
	totalSize?: number | null;
	localPath?: string | null;
}

export interface MediaResolverOptions {
	rest: DiscordRestClient;
	db?: Database;
	store?: DiscordStore;
	publicUrl?: string | null;
	cacheDir?: string | null;
	maxCacheBytes?: number;
	readonly?: boolean;
	describer?: ImageDescriber;
}

const DISCORD_CDN_HOSTS = new Set([
	"cdn.discordapp.com",
	"media.discordapp.net",
	"cdn.discord.com",
	"media.discord.com",
]);

const DIRECT_IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|avif|bmp|tiff?|heic)(?:$|[?#])/i;
const DIRECT_VIDEO_EXT_RE = /\.(?:mp4|mov|webm|m4v|mkv)(?:$|[?#])/i;
const DIRECT_AUDIO_EXT_RE = /\.(?:mp3|m4a|ogg|opus|wav|flac|aac)(?:$|[?#])/i;
const URL_IN_TEXT_RE = /https?:\/\/[^\s<>()[\]"]+[^\s<>()[\]".,!?;:']/gi;
const DISCORD_JUMP_URL_RE = /^https?:\/\/(?:(?:www|canary|ptb)\.)?discord(?:app)?\.com\/channels\//i;

const MCP_SUPPORTED_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const MAX_INLINE_IMAGE_BYTES = 6 * 1024 * 1024;
export const MAX_INLINE_AUDIO_BYTES = 12 * 1024 * 1024;
export const MAX_INLINE_VIDEO_BYTES = 12 * 1024 * 1024;
export const MAX_INLINE_MESSAGE_MEDIA_BYTES = 16 * 1024 * 1024;
const MAX_DOWNLOAD_BYTES = 24 * 1024 * 1024;
const MAX_HTML_PROBE_BYTES = 512 * 1024;
const REFRESH_MARGIN_MS = 5 * 60 * 1000;
const MAX_URL_CACHE_ENTRIES = 5_000;
const FETCH_TIMEOUT_MS = 10_000;

export function isDiscordCdnUrl(rawUrl: string): boolean {
	try {
		const u = new URL(rawUrl);
		return DISCORD_CDN_HOSTS.has(u.hostname.toLowerCase());
	} catch {
		return false;
	}
}

export function isDiscordSignedCdnUrl(rawUrl: string): boolean {
	try {
		const u = new URL(rawUrl);
		if (!DISCORD_CDN_HOSTS.has(u.hostname.toLowerCase())) return false;
		return Boolean(u.searchParams.get("ex") && u.searchParams.get("hm"));
	} catch {
		return false;
	}
}

export function parseDiscordExpiryMs(rawUrl: string): number | null {
	try {
		const u = new URL(rawUrl);
		const ex = u.searchParams.get("ex");
		if (!ex || !/^[0-9a-f]+$/i.test(ex)) return null;
		const secs = parseInt(ex, 16);
		if (!Number.isFinite(secs) || secs <= 0) return null;
		return secs * 1000;
	} catch {
		return null;
	}
}

export function normalizeMimeType(raw: string | null | undefined, filename?: string): string {
	const base = (raw ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
	if (base && base !== "application/octet-stream") {
		if (base === "image/jpg") return "image/jpeg";
		return base;
	}
	const name = (filename ?? "").toLowerCase();
	if (name.endsWith(".png")) return "image/png";
	if (name.endsWith(".jpg") || name.endsWith(".jpeg")) return "image/jpeg";
	if (name.endsWith(".webp")) return "image/webp";
	if (name.endsWith(".gif")) return "image/gif";
	if (name.endsWith(".mp4") || name.endsWith(".m4v")) return "video/mp4";
	if (name.endsWith(".mov")) return "video/quicktime";
	if (name.endsWith(".webm")) return "video/webm";
	if (name.endsWith(".mkv")) return "video/x-matroska";
	if (name.endsWith(".mp3")) return "audio/mpeg";
	if (name.endsWith(".m4a")) return "audio/mp4";
	if (name.endsWith(".ogg") || name.endsWith(".opus")) return "audio/ogg";
	if (name.endsWith(".wav")) return "audio/wav";
	if (name.endsWith(".flac")) return "audio/flac";
	if (name.endsWith(".aac")) return "audio/aac";
	return base || "application/octet-stream";
}

export function isImageContentType(contentType: string | null | undefined, filename?: string): boolean {
	const mime = normalizeMimeType(contentType, filename);
	return mime.startsWith("image/");
}

export function isVideoContentType(contentType: string | null | undefined, filename?: string): boolean {
	const mime = normalizeMimeType(contentType, filename);
	return mime.startsWith("video/");
}

export function isAudioContentType(contentType: string | null | undefined, filename?: string): boolean {
	const mime = normalizeMimeType(contentType, filename);
	return mime.startsWith("audio/");
}

export function isLikelyDirectImageUrl(rawUrl: string): boolean {
	try {
		const u = new URL(rawUrl);
		if (DIRECT_IMAGE_EXT_RE.test(u.pathname)) return true;
		const format = u.searchParams.get("format")?.toLowerCase();
		if (format && ["png", "jpg", "jpeg", "webp", "gif"].includes(format)) return true;
		return false;
	} catch {
		return false;
	}
}

export function extractExternalUrls(text: string): string[] {
	if (!text || !text.includes("http")) return [];
	const out: string[] = [];
	const seen = new Set<string>();
	URL_IN_TEXT_RE.lastIndex = 0;
	for (const match of text.matchAll(URL_IN_TEXT_RE)) {
		const raw = match[0];
		if (!raw || DISCORD_JUMP_URL_RE.test(raw)) continue;
		try {
			const parsed = new URL(raw);
			if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
			const clean = parsed.toString();
			if (!seen.has(clean)) {
				seen.add(clean);
				out.push(clean);
			}
		} catch {}
	}
	return out;
}

export function isPrivateIpAddress(ip: string): boolean {
	const normalized = ip.toLowerCase().replace(/^::ffff:/, "");
	const ver = isIP(normalized);
	if (ver === 4) {
		const parts = normalized.split(".").map(Number);
		if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p))) return true;
		const [a, b] = parts as [number, number, number, number];
		if (a === 0 || a === 10 || a === 127) return true;
		if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
		if (a === 169 && b === 254) return true; // link-local / cloud metadata
		if (a === 172 && b >= 16 && b <= 31) return true;
		if (a === 192 && b === 168) return true;
		if (a === 198 && (b === 18 || b === 19)) return true;
		if (a >= 224) return true; // multicast / reserved
		return false;
	}
	if (ver === 6) {
		if (normalized === "::" || normalized === "::1") return true;
		if (normalized.startsWith("fc") || normalized.startsWith("fd")) return true; // ULA
		if (normalized.startsWith("fe8") || normalized.startsWith("fe9") || normalized.startsWith("fea") || normalized.startsWith("feb")) return true; // link-local
		if (normalized.startsWith("ff")) return true; // multicast
		return false;
	}
	return true;
}

function decodeHtmlEntities(s: string): string {
	return s
		.replace(/&amp;/gi, "&")
		.replace(/&quot;/gi, "\"")
		.replace(/&#39;/gi, "'")
		.replace(/&lt;/gi, "<")
		.replace(/&gt;/gi, ">");
}

export function extractPreviewImageFromHtml(html: string, baseUrl: string): string | null {
	const metaTags = html.match(/<(?:meta|link)\b[^>]*>/gi) ?? [];
	const candidates: Array<{ priority: number; url: string }> = [];

	for (const tag of metaTags) {
		const attrs = new Map<string, string>();
		for (const m of tag.matchAll(/([a-zA-Z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g)) {
			const k = m[1]!.toLowerCase();
			const v = decodeHtmlEntities((m[2] ?? m[3] ?? m[4] ?? "").trim());
			attrs.set(k, v);
		}
		const lowerTag = tag.toLowerCase();
		if (lowerTag.startsWith("<meta")) {
			const key = (attrs.get("property") ?? attrs.get("name") ?? "").toLowerCase();
			const content = attrs.get("content") ?? "";
			if (!content) continue;
			if (key === "og:image:secure_url") candidates.push({ priority: 1, url: content });
			else if (key === "og:image" || key === "og:image:url") candidates.push({ priority: 2, url: content });
			else if (key === "twitter:image" || key === "twitter:image:src") candidates.push({ priority: 3, url: content });
		} else if (lowerTag.startsWith("<link")) {
			const rel = (attrs.get("rel") ?? "").toLowerCase();
			const href = attrs.get("href") ?? "";
			if (rel === "image_src" && href) candidates.push({ priority: 4, url: href });
		}
	}

	candidates.sort((a, b) => a.priority - b.priority);
	for (const c of candidates) {
		try {
			const resolved = new URL(c.url, baseUrl);
			if (resolved.protocol === "http:" || resolved.protocol === "https:") {
				return resolved.toString();
			}
		} catch {}
	}
	return null;
}

async function readBoundedBytes(res: Response, maxBytes: number): Promise<Uint8Array> {
	const lenHeader = res.headers.get("content-length");
	if (lenHeader) {
		const declared = Number(lenHeader);
		if (Number.isFinite(declared) && declared > maxBytes) {
			throw new Error(`Media payload exceeds maximum size (${declared} > ${maxBytes} bytes)`);
		}
	}
	if (!res.body) {
		const arr = new Uint8Array(await res.arrayBuffer());
		if (arr.byteLength > maxBytes) throw new Error(`Media payload exceeds maximum size (${arr.byteLength} > ${maxBytes} bytes)`);
		return arr;
	}
	const reader = res.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value) continue;
			total += value.byteLength;
			if (total > maxBytes) {
				await reader.cancel().catch(() => {});
				throw new Error(`Media payload exceeds maximum size (${total} > ${maxBytes} bytes)`);
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
}

export class DiscordMediaResolver {
	private readonly rest: DiscordRestClient;
	private readonly db: Database | null;
	private readonly publicUrl: string | null;
	private readonly cacheDir: string | null;
	private readonly maxCacheBytes: number;
	private readonly readonlyMode: boolean;
	readonly describer?: ImageDescriber;
	private readonly urlCache = new Map<string, { url: string; expiresAtMs: number }>();
	private readingGeneration = 0;
	private readonly latestObservedReading = new Map<string, { gen: number; sha256: string; profileKey: string }>();
	private readonly inFlightReadings = new Map<string, Promise<{ description: string; layout: string | null; sha256: string; model: string | null; promptVersion: string | null } | null>>();

	constructor(opts: MediaResolverOptions) {
		this.rest = opts.rest;
		this.db = opts.db ?? null;
		this.publicUrl = opts.publicUrl ? opts.publicUrl.replace(/\/+$/, "") : null;
		this.readonlyMode = Boolean(opts.readonly);
		this.cacheDir = !this.readonlyMode && opts.cacheDir ? opts.cacheDir : null;
		this.maxCacheBytes = opts.maxCacheBytes ?? 128 * 1024 * 1024;
		this.describer = opts.describer;
		if (this.cacheDir && opts.store) opts.store.registerMediaCacheDir(this.cacheDir);
	}

	static defaultCacheDirForDb(dbPath: string): string | null {
		return defaultMediaCacheDirForDb(dbPath);
	}

	private getCachedSignedUrl(cleanKey: string): string | null {
		const hit = this.urlCache.get(cleanKey);
		if (!hit) return null;
		if (Date.now() + REFRESH_MARGIN_MS >= hit.expiresAtMs) {
			this.urlCache.delete(cleanKey);
			return null;
		}
		return hit.url;
	}

	private putCachedSignedUrl(cleanKey: string, signedUrl: string): void {
		const exp = parseDiscordExpiryMs(signedUrl) ?? (Date.now() + 60 * 60 * 1000);
		if (this.urlCache.size >= MAX_URL_CACHE_ENTRIES) {
			const first = this.urlCache.keys().next().value;
			if (first !== undefined) this.urlCache.delete(first);
		}
		this.urlCache.set(cleanKey, { url: signedUrl, expiresAtMs: exp });
	}

	invalidateSignedUrl(rawUrl: string): void {
		const clean = stripDiscordCdnQuery(rawUrl);
		this.urlCache.delete(clean);
		this.urlCache.delete(rawUrl);
	}

	/** Seeds the in-memory signed-URL cache from live Discord messages (Gateway or REST) with zero extra requests. */
	rememberSignedUrls(messages: readonly DiscordMessage[]): void {
		const record = (raw: unknown) => {
			if (typeof raw !== "string" || !isDiscordSignedCdnUrl(raw)) return;
			this.putCachedSignedUrl(stripDiscordCdnQuery(raw), raw);
		};
		for (const msg of messages) {
			for (const att of msg.attachments ?? []) {
				record(att.url);
				record(att.proxy_url);
			}
			for (const snap of msg.message_snapshots ?? []) {
				for (const att of snap.message?.attachments ?? []) {
					record(att.url);
					record(att.proxy_url);
				}
			}
		}
	}

	/**
	 * Batch-refreshes Discord CDN attachment URLs using Discord's official POST /attachments/refresh-urls
	 * endpoint, with an LRU expiry cache and per-message GET fallback when needed.
	 */
	async refreshUrls(
		urls: string[],
		fallbackTargets?: Map<string, { channelId: Snowflake; messageId: Snowflake; attachmentId?: Snowflake }>,
	): Promise<Map<string, string>> {
		const result = new Map<string, string>();
		const toRefresh: string[] = [];
		const seenClean = new Set<string>();

		for (const raw of urls) {
			if (!raw) continue;
			if (!isDiscordCdnUrl(raw)) {
				result.set(raw, raw);
				continue;
			}
			const clean = stripDiscordCdnQuery(raw);
			const cached = this.getCachedSignedUrl(clean);
			if (cached) {
				result.set(raw, cached);
				result.set(clean, cached);
				continue;
			}
			if (isDiscordSignedCdnUrl(raw)) {
				const exp = parseDiscordExpiryMs(raw);
				if (exp !== null && Date.now() + REFRESH_MARGIN_MS < exp) {
					this.putCachedSignedUrl(clean, raw);
					result.set(raw, raw);
					result.set(clean, raw);
					continue;
				}
			}
			if (!seenClean.has(clean)) {
				seenClean.add(clean);
				toRefresh.push(raw);
			}
		}

		if (toRefresh.length > 0) {
			const refreshed = await this.rest.refreshAttachmentUrls(toRefresh).catch(() => new Map<string, string>());
			for (const [orig, fresh] of refreshed.entries()) {
				if (!isDiscordSignedCdnUrl(fresh)) continue;
				const clean = stripDiscordCdnQuery(orig);
				this.putCachedSignedUrl(clean, fresh);
				result.set(orig, fresh);
				result.set(clean, fresh);
			}

			// Fallback: if any URL still lacks a fresh signature and we know its (channelId, messageId), fetch live message
			if (fallbackTargets && fallbackTargets.size > 0) {
				const missingMsgs = new Map<string, { channelId: Snowflake; messageId: Snowflake }>();
				for (const raw of toRefresh) {
					const clean = stripDiscordCdnQuery(raw);
					if (result.has(clean)) continue;
					const t = fallbackTargets.get(raw) ?? fallbackTargets.get(clean);
					if (t) missingMsgs.set(`${t.channelId}:${t.messageId}`, { channelId: t.channelId, messageId: t.messageId });
				}
				for (const target of missingMsgs.values()) {
					const liveMsg = await this.rest.channelMessage(target.channelId, target.messageId).catch(() => null);
					if (!liveMsg) continue;
					for (const att of liveMsg.attachments ?? []) {
						const u = typeof att.url === "string" ? att.url : null;
						if (u) {
							const clean = stripDiscordCdnQuery(u);
							this.putCachedSignedUrl(clean, u);
							result.set(clean, u);
							result.set(u, u);
						}
					}
					for (const snap of liveMsg.message_snapshots ?? []) {
						for (const att of snap.message?.attachments ?? []) {
							const u = typeof att.url === "string" ? att.url : null;
							if (u) {
								const clean = stripDiscordCdnQuery(u);
								this.putCachedSignedUrl(clean, u);
								result.set(clean, u);
								result.set(u, u);
							}
						}
					}
				}
			}
		}

		return result;
	}

	/**
	 * Refreshes all Discord CDN URLs across a list of projected messages in one batched call,
	 * attaches authenticated bot download URLs, and populates openable embed-media & link-media refs.
	 */
	async hydrateProjectedMessages(messages: ProjectedMessage[]): Promise<void> {
		const cdnUrls: string[] = [];
		const fallbacks = new Map<string, { channelId: Snowflake; messageId: Snowflake; attachmentId?: Snowflake }>();

		for (const msg of messages) {
			if (msg.redacted || msg.deleted) continue;
			for (const att of msg.attachments) {
				if (att.url && isDiscordCdnUrl(att.url)) {
					cdnUrls.push(att.url);
					const clean = stripDiscordCdnQuery(att.url);
					fallbacks.set(clean, { channelId: msg.channel_id, messageId: msg.id, attachmentId: att.id });
				}
			}
			for (const emb of msg.embeds) {
				for (const u of [emb.image_url, emb.thumbnail_url, emb.video_url]) {
					if (u && isDiscordCdnUrl(u)) {
						cdnUrls.push(u);
						fallbacks.set(stripDiscordCdnQuery(u), { channelId: msg.channel_id, messageId: msg.id });
					}
				}
			}
			for (const fwd of msg.forwards) {
				if (fwd.redacted) continue;
				for (const att of fwd.attachments ?? []) {
					if (att.url && isDiscordCdnUrl(att.url)) {
						cdnUrls.push(att.url);
						fallbacks.set(stripDiscordCdnQuery(att.url), { channelId: msg.channel_id, messageId: msg.id });
					}
				}
			}
		}

		const refreshed = cdnUrls.length > 0 ? await this.refreshUrls(cdnUrls, fallbacks) : new Map<string, string>();
		const resolveFresh = (raw?: string): string | undefined => {
			if (!raw) return undefined;
			return refreshed.get(raw) ?? refreshed.get(stripDiscordCdnQuery(raw)) ?? raw;
		};

		const resolvedEnrichments = this.loadAttachmentMediaDescriptions(messages);

		for (const msg of messages) {
			if (msg.redacted || msg.deleted) continue;
			const cid = parseSnowflake(msg.channel_id);
			const mid = parseSnowflake(msg.id);

			for (const att of msg.attachments) {
				if (att.url) att.url = resolveFresh(att.url);
				if (this.publicUrl) {
					att.download_url = `${this.publicUrl}/v1/attachments/${msg.channel_id}/${msg.id}/${att.id}`;
				}
				const extra = resolvedEnrichments.get(`${msg.channel_id}:${msg.id}:${att.id}`);
				if (extra?.description && !att.visual_description) att.visual_description = extra.description;
				if (extra?.layout && !att.visual_layout) att.visual_layout = extra.layout;
				if (extra?.transcript && !att.transcript) att.transcript = extra.transcript;
			}

			for (let idx = 0; idx < msg.embeds.length; idx++) {
				const emb = msg.embeds[idx]!;
				if (emb.image_url) {
					emb.image_url = resolveFresh(emb.image_url);
					emb.image_ref = formatEmbedMediaRef(cid, mid, idx, "image");
				}
				if (emb.thumbnail_url) {
					emb.thumbnail_url = resolveFresh(emb.thumbnail_url);
					emb.thumbnail_ref = formatEmbedMediaRef(cid, mid, idx, "thumbnail");
				}
				if (emb.video_url) {
					emb.video_url = resolveFresh(emb.video_url);
					emb.video_ref = formatEmbedMediaRef(cid, mid, idx, "video");
				}
			}

			for (const fwd of msg.forwards) {
				if (fwd.redacted) continue;
				for (const att of fwd.attachments ?? []) {
					if (att.url) att.url = resolveFresh(att.url);
				}
			}

			const extUrls = extractExternalUrls(msg.content);
			if (extUrls.length > 0) {
				msg.link_media = extUrls.map((u, idx) => ({
					ref: formatLinkMediaRef(cid, mid, idx),
					url: u,
					direct_image: isLikelyDirectImageUrl(u),
					direct_video: DIRECT_VIDEO_EXT_RE.test(u),
					direct_audio: DIRECT_AUDIO_EXT_RE.test(u),
				}));
			}
		}
	}

	private loadAttachmentMediaDescriptions(
		messages: readonly ProjectedMessage[],
	): Map<string, { description: string | null; layout: string | null; transcript: string | null }> {
		const out = new Map<string, { description: string | null; layout: string | null; transcript: string | null }>();
		if (!this.db) return out;
		const byChannel = new Map<bigint, Set<bigint>>();
		for (const msg of messages) {
			if (msg.redacted || msg.deleted || msg.attachments.length === 0) continue;
			const cid = parseSnowflake(msg.channel_id);
			let set = byChannel.get(cid);
			if (!set) byChannel.set(cid, set = new Set());
			set.add(parseSnowflake(msg.id));
		}
		if (byChannel.size === 0) return out;
		const hasTable = this.db.query<{ name: string }, []>(
			"SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'attachment_media'",
		).get() !== null;
		if (!hasTable) return out;
		for (const [cid, mids] of byChannel.entries()) {
			const ids = [...mids];
			for (let i = 0; i < ids.length; i += 400) {
				const chunk = ids.slice(i, i + 400);
				const marks = chunk.map(() => "?").join(",");
				const rows = this.db.query<{
					channel_id: bigint; message_id: bigint; attachment_id: bigint;
					description: string | null; transcript: string | null; metadata_json?: string | null;
				}, bigint[]>(
					`SELECT channel_id, message_id, attachment_id, description, transcript, metadata_json FROM attachment_media WHERE channel_id = ? AND message_id IN (${marks})`,
				).all(cid, ...chunk);
				for (const r of rows) {
					let layout: string | null = null;
					if (r.metadata_json) {
						try {
							const meta = JSON.parse(r.metadata_json) as { layout?: unknown };
							if (typeof meta.layout === "string" && meta.layout.trim()) layout = meta.layout;
						} catch {}
					}
					out.set(`${r.channel_id}:${r.message_id}:${r.attachment_id}`, {
						description: r.description?.trim() || null,
						layout,
						transcript: r.transcript?.trim() || null,
					});
				}
			}
		}
		return out;
	}

	private describerProfileKey(profile: ImageDescriberProfile | null | undefined): string {
		if (!profile) return "default";
		return `${profile.model ?? ""}|${profile.revision ?? ""}|${profile.layout ? "1" : "0"}`;
	}

	/**
	 * Ensures an image attachment has a fresh visual reading matching the input byte digest and active describer
	 * profile (model/revision/layout), coalescing identical in-flight work, fencing late writes from superseded bytes,
	 * and evicting stale readings + FTS hits immediately when source bytes change.
	 */
	async ensureAttachmentReading(params: {
		store: DiscordStore;
		channelId: Snowflake;
		messageId: Snowflake;
		attachmentId: Snowflake;
		bytes: Uint8Array;
		contentType: string;
		filename?: string;
		context?: string;
	}): Promise<{ description: string; layout: string | null; sha256: string; model: string | null; promptVersion: string | null } | null> {
		if (!isImageContentType(params.contentType, params.filename)) return null;
		const inputSha256 = createHash("sha256").update(params.bytes).digest("hex");
		const cid = parseSnowflake(params.channelId);
		const mid = parseSnowflake(params.messageId);
		const aid = parseSnowflake(params.attachmentId);

		const mediaStore = !params.store.readonly && !this.readonlyMode ? new AttachmentMediaStore(params.store) : null;
		const profile = this.describer?.profile ? await this.describer.profile() : null;
		const pKey = this.describerProfileKey(profile);
		const itemKey = `${params.channelId}:${params.messageId}:${params.attachmentId}`;
		const workKey = `${itemKey}:${inputSha256}:${pKey}`;

		const prevObs = this.latestObservedReading.get(itemKey);
		const obs = prevObs && prevObs.sha256 === inputSha256 && prevObs.profileKey === pKey
			? prevObs
			: { gen: ++this.readingGeneration, sha256: inputSha256, profileKey: pKey };
		this.latestObservedReading.set(itemKey, obs);

		const readStored = () => {
			const rec = mediaStore ? mediaStore.getForMessage(cid, mid).find((r) => r.attachmentId === aid) ?? null : null;
			if (!rec || rec.state !== "retained" || !rec.description?.trim()) return null;
			const layout = typeof rec.metadata?.layout === "string" && rec.metadata.layout.trim() ? rec.metadata.layout : null;
			return {
				description: rec.description,
				layout,
				sha256: rec.sha256 ?? "",
				model: rec.model,
				promptVersion: rec.promptVersion,
			};
		};

		const existing = mediaStore ? mediaStore.getForMessage(cid, mid).find((r) => r.attachmentId === aid) ?? null : null;
		const existingLayout = typeof existing?.metadata?.layout === "string" && existing.metadata.layout.trim()
			? existing.metadata.layout
			: null;

		const matches = Boolean(
			existing
			&& existing.state === "retained"
			&& existing.description?.trim()
			&& existing.sha256 === inputSha256
			&& (!profile?.revision || existing.promptVersion === profile.revision)
			&& (!profile?.model || existing.model === profile.model)
			&& (profile?.layout === undefined || Boolean(existingLayout) === Boolean(profile.layout)),
		);
		if (matches && existing) {
			return {
				description: existing.description!,
				layout: existingLayout,
				sha256: existing.sha256!,
				model: existing.model,
				promptVersion: existing.promptVersion,
			};
		}

		// Evict stale reading & FTS entries immediately whenever the attachment's bytes changed
		if (existing && existing.sha256 !== inputSha256 && mediaStore) {
			mediaStore.delete(params.channelId, params.messageId, params.attachmentId);
		}
		if (!this.describer || !mediaStore) {
			return existing && existing.sha256 === inputSha256 && existing.description
				? {
					description: existing.description,
					layout: existingLayout,
					sha256: existing.sha256,
					model: existing.model,
					promptVersion: existing.promptVersion,
				}
				: null;
		}

		// Coalesce identical overlapping opens for the same item + digest + profile
		const pending = this.inFlightReadings.get(workKey);
		if (pending) return pending;

		const run = (async () => {
			const reading = await this.describer!.describe({
				bytes: params.bytes,
				contentType: params.contentType,
				filename: params.filename,
				context: params.context,
			});
			const current = this.latestObservedReading.get(itemKey);
			if (current && (current.gen !== obs.gen || current.sha256 !== inputSha256 || current.profileKey !== pKey)) {
				// Superseded while in flight -> fence late write so it never clobbers newer bytes or FTS
				return readStored();
			}
			const layout = typeof reading.layout === "string" && reading.layout.trim()
				? reading.layout
				: (typeof reading.metadata?.layout === "string" && reading.metadata.layout.trim() ? reading.metadata.layout : null);
			const searchText = reading.searchText?.trim()
				|| (typeof reading.metadata?.searchText === "string" && reading.metadata.searchText.trim() ? reading.metadata.searchText.trim() : reading.description);
			const metadata: Record<string, unknown> = {
				...(reading.metadata ?? {}),
				searchText,
				...(layout ? { layout } : {}),
			};
			if (!layout && "layout" in metadata) delete metadata.layout;

			mediaStore.upsert({
				kind: "attachment_media",
				channel_id: params.channelId,
				message_id: params.messageId,
				attachment_id: params.attachmentId,
				state: "retained",
				sha256: inputSha256,
				content_type: params.contentType,
				byte_size: params.bytes.byteLength,
				description: reading.description,
				model: reading.model ?? profile?.model ?? undefined,
				prompt_version: reading.promptVersion ?? profile?.revision ?? undefined,
				metadata,
				observed_at_ms: Date.now(),
			});
			return {
				description: reading.description,
				layout,
				sha256: inputSha256,
				model: reading.model ?? profile?.model ?? null,
				promptVersion: reading.promptVersion ?? profile?.revision ?? null,
			};
		})();

		const tracked = run.finally(() => {
			if (this.inFlightReadings.get(workKey) === tracked) {
				this.inFlightReadings.delete(workKey);
			}
		});
		this.inFlightReadings.set(workKey, tracked);
		return tracked;
	}

	private async assertSafeExternalUrl(rawUrl: string): Promise<URL> {
		let parsed: URL;
		try {
			parsed = new URL(rawUrl);
		} catch {
			throw new Error("Invalid media URL");
		}
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
			throw new Error(`Unsupported media URL scheme: ${parsed.protocol}`);
		}
		if (parsed.username || parsed.password) {
			throw new Error("Credentials in media URL are not allowed");
		}
		const host = parsed.hostname.toLowerCase();
		if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
			throw new Error("Private or local media host is blocked");
		}
		const cleanHost = host.replace(/^\[|\]$/g, "");
		if (isIP(cleanHost)) {
			if (isPrivateIpAddress(cleanHost)) throw new Error("Private IP media target is blocked");
			return parsed;
		}
		// In live network mode, verify all DNS answers resolve strictly to public IPs
		if (!this.rest.hasCustomFetch) {
			const addrs = await lookup(cleanHost, { all: true });
			if (!addrs.length) throw new Error("Unable to resolve media host");
			for (const a of addrs) {
				if (isPrivateIpAddress(a.address)) throw new Error("Media host resolved to a private IP address");
			}
		}
		return parsed;
	}

	private async fetchWithRedirects(
		rawUrl: string,
		opts: { maxBytes: number; rangeHeader?: string | null; accept?: string },
	): Promise<{ response: Response; finalUrl: string }> {
		let currentUrl = rawUrl;
		for (let hops = 0; hops <= 3; hops++) {
			await this.assertSafeExternalUrl(currentUrl);
			const headers = new Headers();
			if (opts.accept) headers.set("Accept", opts.accept);
			if (opts.rangeHeader) headers.set("Range", opts.rangeHeader);
			const controller = new AbortController();
			const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
			let res: Response;
			try {
				res = await this.rest.fetchRaw(currentUrl, {
					method: "GET",
					headers,
					redirect: "manual",
					signal: controller.signal,
				});
			} finally {
				clearTimeout(timer);
			}
			if (res.status >= 300 && res.status < 400) {
				const loc = res.headers.get("location");
				if (!loc) throw new Error(`Redirect (${res.status}) without Location header`);
				currentUrl = new URL(loc, currentUrl).toString();
				continue;
			}
			return { response: res, finalUrl: currentUrl };
		}
		throw new Error("Too many redirects fetching media");
	}

	private cachePaths(channelId: Snowflake, messageId: Snowflake, attachmentId: Snowflake): { dataPath: string; metaPath: string } | null {
		if (!this.cacheDir) return null;
		const key = mediaCacheKey(channelId, messageId, attachmentId);
		return {
			dataPath: join(this.cacheDir, `${key}.bin`),
			metaPath: join(this.cacheDir, `${key}.json`),
		};
	}

	private readCachedAttachment(channelId: Snowflake, messageId: Snowflake, attachmentId: Snowflake): { bytes: Uint8Array; contentType: string; localPath: string } | null {
		const paths = this.cachePaths(channelId, messageId, attachmentId);
		if (!paths || !existsSync(paths.dataPath) || !existsSync(paths.metaPath)) return null;
		try {
			const meta = JSON.parse(readFileSync(paths.metaPath, "utf8")) as { contentType?: string };
			const bytes = new Uint8Array(readFileSync(paths.dataPath));
			return { bytes, contentType: meta.contentType ?? "application/octet-stream", localPath: paths.dataPath };
		} catch {
			return null;
		}
	}

	private writeCachedAttachment(channelId: Snowflake, messageId: Snowflake, attachmentId: Snowflake, bytes: Uint8Array, contentType: string): string | null {
		const paths = this.cachePaths(channelId, messageId, attachmentId);
		if (!paths || !this.cacheDir) return null;
		if (bytes.byteLength > this.maxCacheBytes / 4) return null;
		try {
			mkdirSync(this.cacheDir, { recursive: true, mode: 0o700 });
			const tmpData = `${paths.dataPath}.tmp.${process.pid}`;
			const tmpMeta = `${paths.metaPath}.tmp.${process.pid}`;
			writeFileSync(tmpData, bytes, { mode: 0o600 });
			writeFileSync(tmpMeta, JSON.stringify({ channelId, messageId, attachmentId, contentType, size: bytes.byteLength, cachedAtMs: Date.now() }), { mode: 0o600 });
			renameSync(tmpData, paths.dataPath);
			renameSync(tmpMeta, paths.metaPath);
			this.evictCacheIfNeeded();
			return paths.dataPath;
		} catch {
			return null;
		}
	}

	purgeCachedAttachment(channelId: Snowflake, messageId: Snowflake, attachmentId: Snowflake): void {
		const paths = this.cachePaths(channelId, messageId, attachmentId);
		if (!paths) return;
		rmSync(paths.dataPath, { force: true });
		rmSync(paths.metaPath, { force: true });
	}

	private evictCacheIfNeeded(): void {
		if (!this.cacheDir || !existsSync(this.cacheDir)) return;
		try {
			const entries: Array<{ path: string; metaPath: string; size: number; mtimeMs: number }> = [];
			let total = 0;
			for (const name of readdirSync(this.cacheDir)) {
				if (!name.endsWith(".bin")) continue;
				const full = join(this.cacheDir, name);
				const st = statSync(full);
				total += st.size;
				entries.push({ path: full, metaPath: full.replace(/\.bin$/, ".json"), size: st.size, mtimeMs: st.mtimeMs });
			}
			if (total <= this.maxCacheBytes) return;
			entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
			for (const e of entries) {
				if (total <= this.maxCacheBytes * 0.85) break;
				rmSync(e.path, { force: true });
				rmSync(e.metaPath, { force: true });
				total -= e.size;
			}
		} catch {}
	}

	/** Downloads an authorized Discord attachment, refreshing its signed CDN URL automatically and serving Range requests cleanly. */
	async fetchAttachmentBytes(params: {
		channelId: Snowflake;
		messageId: Snowflake;
		attachmentId: Snowflake;
		filename?: string;
		contentType?: string | null;
		rawUrl: string;
		rangeHeader?: string | null;
		maxBytes?: number;
		refresh?: boolean;
		canCache?: () => boolean;
	}): Promise<FetchedMediaBytes> {
		const maxBytes = params.maxBytes ?? MAX_DOWNLOAD_BYTES;

		// Full-file disk cache hit (only when not a Range request or forced refresh)
		if (!params.rangeHeader && !params.refresh) {
			const cached = this.readCachedAttachment(params.channelId, params.messageId, params.attachmentId);
			if (cached && cached.bytes.byteLength <= maxBytes) {
				return {
					bytes: cached.bytes,
					contentType: normalizeMimeType(cached.contentType || params.contentType, params.filename),
					resolvedUrl: params.rawUrl,
					status: 200,
					totalSize: cached.bytes.byteLength,
					localPath: cached.localPath,
				};
			}
		}

		const fallback = new Map([[stripDiscordCdnQuery(params.rawUrl), {
			channelId: params.channelId,
			messageId: params.messageId,
			attachmentId: params.attachmentId,
		}]]);

		for (let attempt = 0; attempt < 2; attempt++) {
			const refreshedMap = await this.refreshUrls([params.rawUrl], fallback);
			const targetUrl = refreshedMap.get(params.rawUrl) ?? refreshedMap.get(stripDiscordCdnQuery(params.rawUrl)) ?? params.rawUrl;
			const { response, finalUrl } = await this.fetchWithRedirects(targetUrl, {
				maxBytes,
				rangeHeader: params.rangeHeader,
			});

			if ((response.status === 403 || response.status === 404 || response.status === 410) && attempt === 0 && isDiscordCdnUrl(params.rawUrl)) {
				this.invalidateSignedUrl(params.rawUrl);
				continue;
			}
			if (!response.ok && response.status !== 206) {
				throw new Error(`Attachment download failed with HTTP ${response.status}`);
			}

			const bytes = await readBoundedBytes(response, maxBytes);
			const contentType = normalizeMimeType(response.headers.get("content-type") ?? params.contentType, params.filename);
			let localPath: string | null = null;
			if (response.status === 200 && !params.rangeHeader && (!params.canCache || params.canCache())) {
				localPath = this.writeCachedAttachment(params.channelId, params.messageId, params.attachmentId, bytes, contentType);
				if (localPath && params.canCache && !params.canCache()) {
					this.purgeCachedAttachment(params.channelId, params.messageId, params.attachmentId);
					localPath = null;
				}
			}
			const contentRange = response.headers.get("content-range");
			const totalHeader = response.headers.get("content-length");
			return {
				bytes,
				contentType,
				resolvedUrl: finalUrl,
				status: response.status,
				contentRange,
				totalSize: totalHeader ? Number(totalHeader) : bytes.byteLength,
				localPath,
			};
		}

		throw new Error("Attachment URL could not be refreshed");
	}

	/**
	 * Fetches an image or video from an embed or message link.
	 * If the target URL returns HTML, extracts og:image / twitter:image and fetches that image safely.
	 */
	async fetchLinkedMediaBytes(params: {
		url: string;
		channelId?: Snowflake;
		messageId?: Snowflake;
		preferImage?: boolean;
		maxBytes?: number;
	}): Promise<FetchedMediaBytes> {
		const maxBytes = params.maxBytes ?? MAX_DOWNLOAD_BYTES;
		let targetUrl = params.url;
		if (isDiscordCdnUrl(targetUrl)) {
			const fb = params.channelId && params.messageId
				? new Map([[stripDiscordCdnQuery(targetUrl), { channelId: params.channelId, messageId: params.messageId }]])
				: undefined;
			const map = await this.refreshUrls([targetUrl], fb);
			targetUrl = map.get(targetUrl) ?? map.get(stripDiscordCdnQuery(targetUrl)) ?? targetUrl;
		}

		const { response, finalUrl } = await this.fetchWithRedirects(targetUrl, {
			maxBytes,
			accept: params.preferImage ? "image/avif,image/webp,image/png,image/jpeg,image/gif,text/html;q=0.8,*/*;q=0.5" : "*/*",
		});
		if (!response.ok) {
			throw new Error(`Linked media fetch failed with HTTP ${response.status}`);
		}
		const contentType = normalizeMimeType(response.headers.get("content-type"), finalUrl);

		if (contentType.startsWith("text/html") || contentType === "application/xhtml+xml") {
			const htmlBytes = await readBoundedBytes(response, MAX_HTML_PROBE_BYTES);
			const html = new TextDecoder().decode(htmlBytes);
			const previewUrl = extractPreviewImageFromHtml(html, finalUrl);
			if (!previewUrl) {
				throw new Error(`No preview image (og:image / twitter:image) found at ${finalUrl}`);
			}
			const imgRes = await this.fetchWithRedirects(previewUrl, {
				maxBytes,
				accept: "image/png,image/jpeg,image/webp,image/gif,*/*;q=0.5",
			});
			if (!imgRes.response.ok) {
				throw new Error(`Linked preview image fetch failed with HTTP ${imgRes.response.status}`);
			}
			const imgBytes = await readBoundedBytes(imgRes.response, maxBytes);
			const imgMime = normalizeMimeType(imgRes.response.headers.get("content-type"), imgRes.finalUrl);
			if (!imgMime.startsWith("image/")) {
				throw new Error(`Linked preview URL did not return an image (${imgMime})`);
			}
			return {
				bytes: imgBytes,
				contentType: imgMime,
				resolvedUrl: imgRes.finalUrl,
				status: imgRes.response.status,
				totalSize: imgBytes.byteLength,
			};
		}

		const bytes = await readBoundedBytes(response, maxBytes);
		return {
			bytes,
			contentType,
			resolvedUrl: finalUrl,
			status: response.status,
			totalSize: bytes.byteLength,
		};
	}

	/**
	 * Converts fetched image bytes into an MCP ImageContent block without cropping, preserving crisp text legibility.
	 * Passes supported formats <= 6 MiB through losslessly; falls back to aspect-preserving ffmpeg transcoding for
	 * oversized or exotic formats (e.g. HEIC/AVIF/TIFF) when ffmpeg is available.
	 */
	toMcpImageBlock(bytes: Uint8Array, contentType: string, filename?: string): McpImageContent | null {
		if (bytes.byteLength === 0) return null;
		const mime = normalizeMimeType(contentType, filename);
		if (MCP_SUPPORTED_IMAGE_MIMES.has(mime) && bytes.byteLength <= MAX_INLINE_IMAGE_BYTES) {
			return {
				type: "image",
				data: Buffer.from(bytes).toString("base64"),
				mimeType: mime,
			};
		}
		if (!mime.startsWith("image/")) return null;
		const transcoded = transcodeImageForMcp(bytes, filename);
		if (!transcoded || transcoded.byteLength === 0 || transcoded.byteLength > MAX_INLINE_IMAGE_BYTES) return null;
		return {
			type: "image",
			data: Buffer.from(transcoded).toString("base64"),
			mimeType: "image/jpeg",
		};
	}

	/** Converts fetched audio bytes into a native MCP AudioContent block losslessly (no transcription). */
	toMcpAudioBlock(bytes: Uint8Array, contentType: string, filename?: string): McpAudioContent | null {
		if (bytes.byteLength === 0 || bytes.byteLength > MAX_INLINE_AUDIO_BYTES) return null;
		const mime = normalizeMimeType(contentType, filename);
		if (!mime.startsWith("audio/")) return null;
		return {
			type: "audio",
			data: Buffer.from(bytes).toString("base64"),
			mimeType: mime,
		};
	}

	/** Converts fetched video bytes into a native MCP binary EmbeddedResource block losslessly (no description). */
	toMcpVideoResourceBlock(uri: string, bytes: Uint8Array, contentType: string, filename?: string): McpEmbeddedResourceContent | null {
		if (bytes.byteLength === 0 || bytes.byteLength > MAX_INLINE_VIDEO_BYTES) return null;
		const mime = normalizeMimeType(contentType, filename);
		if (!mime.startsWith("video/")) return null;
		return {
			type: "resource",
			resource: {
				uri,
				mimeType: mime,
				blob: Buffer.from(bytes).toString("base64"),
			},
		};
	}

	toMcpResourceLink(opts: { uri: string; name: string; mimeType?: string; description?: string }): McpResourceLinkContent {
		return {
			type: "resource_link",
			uri: opts.uri,
			name: opts.name,
			...(opts.mimeType ? { mimeType: opts.mimeType } : {}),
			...(opts.description ? { description: opts.description } : {}),
		};
	}
}

function transcodeImageForMcp(bytes: Uint8Array, filename?: string): Uint8Array | null {
	let dir: string | null = null;
	try {
		dir = mkdtempSync(join(tmpdir(), "discord-bot-img-"));
		const ext = filename && /\.[a-z0-9]{2,5}$/i.test(filename) ? filename.slice(filename.lastIndexOf(".")) : ".img";
		const inPath = join(dir, `in${ext}`);
		const outPath = join(dir, "out.jpg");
		writeFileSync(inPath, bytes, { mode: 0o600 });
		const proc = Bun.spawnSync(
			[
				"ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
				"-i", inPath,
				"-vf", "scale='min(2560,iw)':'min(2560,ih)':force_original_aspect_ratio=decrease",
				"-q:v", "3",
				"-frames:v", "1",
				outPath,
			],
			{ stdout: "ignore", stderr: "ignore", timeout: 5_000 },
		);
		if (proc.exitCode !== 0 || !existsSync(outPath)) return null;
		return new Uint8Array(readFileSync(outPath));
	} catch {
		return null;
	} finally {
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
}
