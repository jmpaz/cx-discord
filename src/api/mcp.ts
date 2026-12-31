import { VERSION } from "../bot/digest.ts";
import type { HasMediaKind, SearchSortMode } from "../search-query.ts";
import { formatChannelCountLabel, renderDocument } from "./documents.ts";
import {
	isAudioContentType,
	isImageContentType,
	isVideoContentType,
	MAX_INLINE_AUDIO_BYTES,
	MAX_INLINE_MESSAGE_MEDIA_BYTES,
	MAX_INLINE_VIDEO_BYTES,
	normalizeMimeType,
	type McpImageContent,
	type McpMediaContent,
} from "./media.ts";
import { ApiError, msTimestampRange, type CallerScope, type PrivacyReader, type ProjectedChannel, type ProjectedMessage } from "./reading.ts";

export const MCP_TOOLS = [
	{
		name: "list",
		description: "List active Discord servers you can access, or list accessible channels and threads inside a server with resolved topics, categories, tags, and honest history counts.",
		inputSchema: {
			type: "object",
			properties: {
				format: { type: "string", enum: ["document", "json"], description: "Pass json to get the data as JSON instead of readable text." },
				guild_id: { type: "string", description: "Server snowflake ID. Omit to list accessible servers." },
			},
		},
	},
	{
		name: "open",
		description: "Read messages in a channel/thread, open a specific message (with inline images, audio, and video), or retrieve an attachment, embed media, or linked media directly by ref (discord:attachment:..., discord:embed-media:..., discord:link-media:..., discord:message:..., discord:channel:..., discord:thread:..., or Discord URL). Audio is returned as MCP audio content and video as a binary MCP resource up to 12 MB; larger files return a resource_link and download URL.",
		inputSchema: {
			type: "object",
			properties: {
				ref: { type: "string", description: "Openable ref (discord:attachment:ch:msg:att, discord:embed-media:ch:msg:idx:slot, discord:link-media:ch:msg:idx, discord:message:ch:msg, discord:channel:id, discord:thread:id, or Discord jump URL)." },
				channel_id: { type: "string", description: "Channel or thread snowflake ID (alternative to ref)." },
				message_id: { type: "string", description: "Optional message ID to open with surrounding context." },
				before: { type: "string", description: "Cursor snowflake ID (messages before this ID)." },
				after: { type: "string", description: "Cursor snowflake ID (messages after this ID)." },
				around: { type: "string", description: "Pivot message snowflake ID." },
				limit: { type: "number", description: "Maximum messages to return (1-200, default 50)." },
				include_edits: { type: "boolean", description: "Include recorded edit history on messages." },
				representation: { type: "string", enum: ["default", "image", "audio", "video", "text"], description: "Use 'image' to include linked preview images (og:image) and up to 8 images, 'audio' or 'video' to attach only that media kind on a message, or 'text' to omit inline media." },
				images: { type: "number", description: "Maximum inline images to attach (0-8; defaults to 4 for document/message opens, 0 for json unless set)." },
				image_cursor: { type: "string", description: "Continuation offset returned when a page carries more images than delivered." },
				format: { type: "string", enum: ["document", "json"], description: "Return formatted transcript or structured JSON." },
			},
		},
	},
	{
		name: "search",
		description: "Full-featured Discord search across one or all accessible servers. Supports Discord operators inline in query (from:, in:, mentions:, has:image|video|audio|file|link|embed|poll|forward|sticker, before:, after:, during:, pinned:true|false, \"exact phrase\", -exclude, OR, prefix*) as well as structured filter parameters, BM25 relevance or newest/oldest sorting, and offset pagination.",
		inputSchema: {
			type: "object",
			properties: {
				format: { type: "string", enum: ["document", "json"], description: "Pass json to get the data as JSON instead of readable text." },
				guild_id: { type: "string", description: "Optional server snowflake ID. Omit to search across all accessible servers." },
				query: { type: "string", description: "Search text and/or Discord operators (e.g. 'from:alice has:image \"dark mode\" during:2026-12-27'). May be omitted when structured filters are provided." },
				channel_id: { type: "string", description: "Optional channel/thread snowflake filter." },
				author_id: { type: "string", description: "Optional author snowflake filter." },
				from: { type: "string", description: "Optional author username, display name, or ID." },
				in: { type: "string", description: "Optional channel/thread name or ID." },
				mentions: { type: "string", description: "Optional mentioned user name/ID or 'everyone'." },
				has: { type: "array", items: { type: "string", enum: ["image", "video", "audio", "sound", "file", "attachment", "link", "embed", "poll", "forward", "sticker"] }, description: "Require media/structure kinds." },
				pinned: { type: "boolean", description: "Filter by pinned status." },
				after: { type: "string", description: "ISO-8601 date/timestamp lower bound." },
				before: { type: "string", description: "ISO-8601 date/timestamp upper bound." },
				sort: { type: "string", enum: ["relevance", "newest", "oldest"], description: "Sort order (default: relevance for text queries, newest for filter-only queries)." },
				offset: { type: "number", description: "Pagination offset (default 0)." },
				limit: { type: "number", description: "Maximum hits (1-100, default 25)." },
			},
		},
	},
	{
		name: "range",
		description: "Resolve a declarative Discord range (url..url, id..id, channel, thread, or server) into a transcript or message list.",
		inputSchema: {
			type: "object",
			properties: {
				spec: { type: "string", description: "Discord URL..URL, ID..ID, discord:... ref, or channel/thread ID." },
				channel_id: { type: "string", description: "Default channel ID when spec uses bare message IDs." },
				include_threads: { type: "boolean", description: "Include child threads when spec is a channel or server." },
				after: { type: "string", description: "Optional ISO-8601 lower bound." },
				before: { type: "string", description: "Optional ISO-8601 upper bound." },
				limit: { type: "number", description: "Maximum messages (default 500)." },
				format: { type: "string", enum: ["document", "json"] },
			},
			required: ["spec"],
		},
	},
	{
		name: "changes",
		description: "Read monotonic sharing, pause, and withdrawal changes since a sequence number.",
		inputSchema: {
			type: "object",
			properties: {
				format: { type: "string", enum: ["document", "json"], description: "Pass json to get the data as JSON instead of readable text." },
				after: { type: "number", description: "Last seen sequence number (default 0)." },
				limit: { type: "number", description: "Maximum changes to return (default 100)." },
			},
		},
	},
	{
		name: "connections",
		description: "Inspect the rich connection graph of a Discord message, channel, or thread: replies, forwards (origin and forwarded-by), jump-URL citations (cites and cited-by), spawned threads, and canonical URL siblings.",
		inputSchema: {
			type: "object",
			properties: {
				format: { type: "string", enum: ["document", "json"], description: "Pass json to get the data as JSON instead of readable text." },
				ref: { type: "string", description: "Discord message, channel, or thread ref (discord:message:..., discord:channel:..., discord:thread:..., or Discord jump URL)." },
				limit: { type: "number", description: "Maximum connected items per section (default 25)." },
			},
			required: ["ref"],
		},
	},
];

interface JsonRpcRequest {
	jsonrpc?: string;
	id?: string | number | null;
	method?: string;
	params?: Record<string, unknown>;
}

function renderChannelListLine(c: ProjectedChannel): string {
	const place = c.place ?? `#${c.name}`;
	const countLabel = formatChannelCountLabel({
		messageCount: c.message_count,
		complete: c.message_count_complete,
		totalMessageCount: c.total_message_count,
	});
	const flags: string[] = [countLabel];
	if (c.thread_count && c.thread_count > 0) flags.push(`${c.thread_count} thread${c.thread_count === 1 ? "" : "s"}`);
	if (c.owner_display) flags.push(`by ${c.owner_display}`);
	if (c.applied_tags?.length) flags.push(`tags: ${c.applied_tags.map((t) => t.name).join(", ")}`);
	if (c.available_tags?.length) flags.push(`forum tags: ${c.available_tags.map((t) => t.name).join(", ")}`);
	if (c.archived) flags.push("archived");
	if (c.locked) flags.push("locked");
	const topicStr = (c.rendered_topic ?? c.topic)?.trim() ? ` — topic: ${(c.rendered_topic ?? c.topic)!.trim()}` : "";
	return `- ${place} (\`${c.ref}\`, ${flags.join(", ")})${topicStr}`;
}

type ImageCandidate =
	| {
		kind: "attachment";
		ref: string;
		label: string;
		channelId: string;
		messageId: string;
		attachmentId: string;
		filename: string;
		contentType?: string;
		url: string;
	}
	| {
		kind: "linked";
		ref: string;
		label: string;
		channelId: string;
		messageId: string;
		url: string;
	};

const MAX_INLINE_PAGE_IMAGE_BYTES = 10 * 1024 * 1024;
const INLINE_MEDIA_LIMIT_LABEL = `${Math.round(MAX_INLINE_VIDEO_BYTES / (1024 * 1024))} MB`;

function formatSizeMb(bytes: number): string {
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function parseImageCursor(raw: unknown): number {
	if (typeof raw === "number" && Number.isInteger(raw) && raw >= 0) return raw;
	if (typeof raw === "string" && /^[0-9]+$/.test(raw.trim())) return Number(raw.trim());
	return 0;
}

export class McpHandler {
	constructor(readonly reader: PrivacyReader) {}

	private async attachInlineImages(
		messages: ProjectedMessage[],
		opts: { maxImages: number; offset: number; includeLinked: boolean; newestFirst: boolean },
	): Promise<{ blocks: McpImageContent[]; footer: string | null }> {
		if (opts.maxImages <= 0) return { blocks: [], footer: null };
		const ordered = opts.newestFirst ? [...messages].reverse() : messages;
		const candidates: ImageCandidate[] = [];

		for (const msg of ordered) {
			if (msg.redacted || msg.deleted) continue;
			const who = msg.author?.display ?? msg.author?.username ?? "member";
			for (const att of msg.attachments) {
				if (!att.url || !isImageContentType(att.content_type, att.filename)) continue;
				candidates.push({
					kind: "attachment",
					ref: att.ref ?? `discord:attachment:${msg.channel_id}:${msg.id}:${att.id}`,
					label: `${att.filename} (${who})`,
					channelId: msg.channel_id,
					messageId: msg.id,
					attachmentId: att.id,
					filename: att.filename,
					contentType: att.content_type,
					url: att.url,
				});
			}
			for (const emb of msg.embeds) {
				if (emb.image_url && emb.image_ref) {
					candidates.push({
						kind: "linked",
						ref: emb.image_ref,
						label: `${emb.title ?? "embed image"} (${who})`,
						channelId: msg.channel_id,
						messageId: msg.id,
						url: emb.image_url,
					});
				} else if (emb.thumbnail_url && emb.thumbnail_ref) {
					candidates.push({
						kind: "linked",
						ref: emb.thumbnail_ref,
						label: `${emb.title ?? "embed thumbnail"} (${who})`,
						channelId: msg.channel_id,
						messageId: msg.id,
						url: emb.thumbnail_url,
					});
				}
			}
			if (msg.link_media?.length) {
				for (const lm of msg.link_media) {
					if (!lm.direct_image && !opts.includeLinked) continue;
					candidates.push({
						kind: "linked",
						ref: lm.ref,
						label: `linked image from ${who}`,
						channelId: msg.channel_id,
						messageId: msg.id,
						url: lm.url,
					});
				}
			}
		}

		if (candidates.length === 0 || opts.offset >= candidates.length) {
			return { blocks: [], footer: null };
		}

		const blocks: McpImageContent[] = [];
		const delivered: string[] = [];
		let totalBytes = 0;
		let nextIdx = opts.offset;

		while (nextIdx < candidates.length && blocks.length < opts.maxImages) {
			const c = candidates[nextIdx]!;
			nextIdx++;
			try {
				const fetched = c.kind === "attachment"
					? await this.reader.media.fetchAttachmentBytes({
						channelId: c.channelId,
						messageId: c.messageId,
						attachmentId: c.attachmentId,
						filename: c.filename,
						contentType: c.contentType,
						rawUrl: c.url,
					})
					: await this.reader.media.fetchLinkedMediaBytes({
						url: c.url,
						channelId: c.channelId,
						messageId: c.messageId,
						preferImage: true,
					});
				if (totalBytes + fetched.bytes.byteLength > MAX_INLINE_PAGE_IMAGE_BYTES && blocks.length > 0) {
					nextIdx--;
					break;
				}
				if (c.kind === "attachment" && this.reader.media.describer && !this.reader.control.core.readonly) {
					try {
						await this.reader.media.ensureAttachmentReading({
							store: this.reader.control.core,
							channelId: c.channelId,
							messageId: c.messageId,
							attachmentId: c.attachmentId,
							bytes: fetched.bytes,
							contentType: fetched.contentType,
							filename: c.filename,
						});
					} catch {}
				}
				const imgBlock = this.reader.media.toMcpImageBlock(fetched.bytes, fetched.contentType, c.kind === "attachment" ? c.filename : undefined);
				if (!imgBlock) continue;
				totalBytes += fetched.bytes.byteLength;
				blocks.push(imgBlock);
				delivered.push(`${blocks.length}. ${c.label} (\`${c.ref}\`)`);
			} catch {
				// Best-effort inline image delivery on multi-message pages; explicit open(ref) surfaces full error
			}
		}

		if (!blocks.length) return { blocks: [], footer: null };
		const remaining = candidates.length - nextIdx;
		const lines = [
			`[Attached images (${blocks.length} of ${candidates.length}): ${delivered.join("; ")}]`,
			...(remaining > 0 ? [`[More images on this page (${remaining} remaining): pass image_cursor: "${nextIdx}"]`] : []),
		];
		return { blocks, footer: lines.join("\n") };
	}

	private async attachInlineMessageAudioVideo(
		caller: CallerScope,
		message: ProjectedMessage,
		representation: string,
	): Promise<{ blocks: McpMediaContent[]; notes: string[] }> {
		if (representation === "text" || representation === "image" || message.redacted || message.deleted) {
			return { blocks: [], notes: [] };
		}
		const wantAudio = representation === "default" || representation === "audio";
		const wantVideo = representation === "default" || representation === "video";
		const blocks: McpMediaContent[] = [];
		const notes: string[] = [];
		let totalBytes = 0;

		for (const att of message.attachments) {
			const isAudio = isAudioContentType(att.content_type, att.filename);
			const isVideo = !isAudio && isVideoContentType(att.content_type, att.filename);
			if ((isAudio && !wantAudio) || (isVideo && !wantVideo) || (!isAudio && !isVideo)) continue;
			const attRef = att.ref ?? `discord:attachment:${message.channel_id}:${message.id}:${att.id}`;
			const limit = isAudio ? MAX_INLINE_AUDIO_BYTES : MAX_INLINE_VIDEO_BYTES;
			const remainingBudget = Math.max(0, MAX_INLINE_MESSAGE_MEDIA_BYTES - totalBytes);
			const effectiveLimit = Math.min(limit, remainingBudget);

			if (effectiveLimit <= 0 || (att.size !== undefined && att.size > effectiveLimit)) {
				const sizeText = att.size !== undefined ? formatSizeMb(att.size) : "unknown size";
				const dl = att.download_url ?? att.url;
				const reason = att.size !== undefined && att.size > limit
					? `exceeds the ${INLINE_MEDIA_LIMIT_LABEL} inline MCP limit`
					: `exceeds this message's remaining inline MCP budget`;
				notes.push(`[${isAudio ? "Audio" : "Video"} \`${att.filename}\` (\`${attRef}\`, ${sizeText}) not inlined: ${reason}.${dl ? ` Download: ${dl}` : ""}]`);
				if (dl) {
					blocks.push(this.reader.media.toMcpResourceLink({
						uri: dl,
						name: att.filename,
						mimeType: normalizeMimeType(att.content_type, att.filename),
						description: `${isAudio ? "Audio" : "Video"} attachment (${sizeText}); ${reason}`,
					}));
				}
				continue;
			}

			const opened = await this.reader.openAttachment(caller, message.channel_id, message.id, att.id, {
				fetchBytes: true,
				skipIfLargerThanBytes: effectiveLimit,
			});
			if (opened.tooLargeBytes !== undefined || !opened.media) {
				const sizeText = formatSizeMb(opened.tooLargeBytes ?? att.size ?? effectiveLimit + 1);
				const dl = opened.attachment.download_url ?? opened.attachment.url;
				notes.push(`[${isAudio ? "Audio" : "Video"} \`${att.filename}\` (\`${attRef}\`, ${sizeText}) not inlined: exceeds the ${INLINE_MEDIA_LIMIT_LABEL} inline MCP limit.${dl ? ` Download: ${dl}` : ""}]`);
				if (dl) {
					blocks.push(this.reader.media.toMcpResourceLink({
						uri: dl,
						name: att.filename,
						mimeType: normalizeMimeType(att.content_type, att.filename),
						description: `${isAudio ? "Audio" : "Video"} attachment (${sizeText}); exceeds ${INLINE_MEDIA_LIMIT_LABEL} inline MCP limit`,
					}));
				}
				continue;
			}

			const mediaBlock = isAudio
				? this.reader.media.toMcpAudioBlock(opened.media.bytes, opened.media.contentType, att.filename)
				: this.reader.media.toMcpVideoResourceBlock(attRef, opened.media.bytes, opened.media.contentType, att.filename);
			if (mediaBlock) {
				totalBytes += opened.media.bytes.byteLength;
				blocks.push(mediaBlock);
				notes.push(`[Attached ${isAudio ? "audio" : "video"}: ${att.filename} (\`${attRef}\`, ${opened.media.contentType}, ${opened.media.bytes.byteLength} bytes)]`);
			}
		}

		return { blocks, notes };
	}

	async handle(caller: CallerScope, body: unknown): Promise<{ status: number; body: Record<string, unknown> | null }> {
		if (!body || typeof body !== "object") {
			return { status: 400, body: { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request" } } };
		}
		const req = body as JsonRpcRequest;
		const id = req.id ?? null;
		const method = req.method ?? "";

		if (method === "notifications/initialized") {
			return { status: 202, body: null };
		}
		if (method === "ping") {
			return { status: 200, body: { jsonrpc: "2.0", id, result: {} } };
		}
		if (method === "initialize") {
			return {
				status: 200,
				body: {
					jsonrpc: "2.0",
					id,
					result: {
						protocolVersion: "2025-03-26",
						capabilities: { tools: {} },
						serverInfo: { name: "cx-discord", version: VERSION },
					},
				},
			};
		}
		if (method === "tools/list") {
			return { status: 200, body: { jsonrpc: "2.0", id, result: { tools: MCP_TOOLS } } };
		}
		if (method === "tools/call") {
			const params = (req.params ?? {}) as { name?: string; arguments?: Record<string, unknown> };
			const toolName = String(params.name ?? "");
			const args = (params.arguments ?? {}) as Record<string, unknown>;
			try {
				const result = await this.toolResult(caller, toolName, args);
				return { status: 200, body: { jsonrpc: "2.0", id, result } };
			} catch (err) {
				const message = err instanceof ApiError || err instanceof Error ? err.message : String(err);
				return {
					status: 200,
					body: {
						jsonrpc: "2.0",
						id,
						result: { isError: true, content: [{ type: "text", text: message }] },
					},
				};
			}
		}

		return {
			status: 200,
			body: { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } },
		};
	}

	private async toolResult(caller: CallerScope, name: string, args: Record<string, unknown>) {
		const result = await this.callTool(caller, name, args);
		if (!("structuredContent" in result)) return result;
		const { structuredContent, ...readable } = result;
		if (args.format !== "json") return readable;
		const [, ...rest] = result.content;
		return { content: [{ type: "text", text: JSON.stringify(structuredContent, null, 2) }, ...rest], structuredContent };
	}

	private async callTool(caller: CallerScope, name: string, args: Record<string, unknown>) {
		switch (name) {
			case "list": {
				const guildId = typeof args.guild_id === "string" && args.guild_id ? args.guild_id : null;
				if (!guildId) {
					const servers = await this.reader.listServers(caller);
					const lines = servers.length
						? servers.map((s) => `- **${s.name}** (\`discord:guild:${s.id}\`, policy=\`${s.policy}\`, confirmed=${s.channels_confirmed}, sharing=${s.sharing})`)
						: ["No active Discord servers available."];
					return {
						content: [{ type: "text", text: lines.join("\n") }],
						structuredContent: { servers },
					};
				}
				const data = await this.reader.listChannels(caller, guildId);
				const lines = [
					`# ${data.server.name} (\`discord:guild:${data.server.id}\`)`,
					...data.channels.map(renderChannelListLine),
				];
				return {
					content: [{ type: "text", text: lines.join("\n") }],
					structuredContent: data,
				};
			}
			case "open": {
				const ref = typeof args.ref === "string" && args.ref.trim() ? args.ref.trim() : null;
				const format = args.format === "json" ? "json" : "document";
				const includeEdits = Boolean(args.include_edits);
				const representation = typeof args.representation === "string" ? args.representation : "default";
				const explicitImages = typeof args.images === "number" && Number.isFinite(args.images)
					? Math.min(Math.max(Math.trunc(args.images), 0), 8)
					: null;
				const imageCursor = parseImageCursor(args.image_cursor);

				const resolveImageCap = (defaultWhenDoc: number): number => {
					if (representation === "text" || representation === "audio" || representation === "video") return 0;
					if (explicitImages !== null) return explicitImages;
					if (representation === "image") return 8;
					return format === "json" ? 0 : defaultWhenDoc;
				};

				const finishOpenWithMedia = async (
					text: string,
					structured: unknown,
					messages: ProjectedMessage[],
					defaultWhenDoc: number,
					newestFirst: boolean,
					singleMessage?: ProjectedMessage,
				) => {
					const maxImages = resolveImageCap(defaultWhenDoc);
					const { blocks: imageBlocks, footer: imageFooter } = await this.attachInlineImages(messages, {
						maxImages,
						offset: imageCursor,
						includeLinked: representation === "image",
						newestFirst,
					});
					const av = singleMessage
						? await this.attachInlineMessageAudioVideo(caller, singleMessage, representation)
						: { blocks: [] as McpMediaContent[], notes: [] as string[] };
					const allBlocks: McpMediaContent[] = [...imageBlocks, ...av.blocks];
					const footers = [imageFooter, ...av.notes].filter((s): s is string => Boolean(s));
					if (allBlocks.length > 0 || footers.length > 0) {
						const outText = format === "json" ? text : (footers.length ? `${text}\n\n${footers.join("\n")}` : text);
						return allBlocks.length > 0
							? { content: [{ type: "text", text: outText }, ...allBlocks] }
							: { content: [{ type: "text", text: outText }], structuredContent: structured };
					}
					return { content: [{ type: "text", text }], structuredContent: structured };
				};

				if (ref) {
					const opened = await this.reader.openRef(caller, ref, {
						before: typeof args.before === "string" ? args.before : undefined,
						after: typeof args.after === "string" ? args.after : undefined,
						around: typeof args.around === "string" ? args.around : undefined,
						limit: typeof args.limit === "number" ? args.limit : undefined,
						includeEdits,
						fetchBytes: representation !== "text",
						skipIfLargerThanBytes: Math.max(MAX_INLINE_AUDIO_BYTES, MAX_INLINE_VIDEO_BYTES),
					});
					if (opened.kind === "attachment") {
						const { attachment, message, channel, guildName, media, tooLargeBytes } = opened.data;
						const attRef = attachment.ref ?? ref;
						const mime = normalizeMimeType(media?.contentType ?? attachment.content_type, attachment.filename);
						const isImage = isImageContentType(mime, attachment.filename);
						const isAudio = !isImage && isAudioContentType(mime, attachment.filename);
						const isVideo = !isImage && !isAudio && isVideoContentType(mime, attachment.filename);
						let mediaBlock: McpMediaContent | null = null;
						let deliveredKind: "image" | "audio" | "video" | null = null;
						let inlineSkippedReason: "too_large" | "text_only" | null = representation === "text" ? "text_only" : null;
						const inlineLimit = isAudio ? MAX_INLINE_AUDIO_BYTES : isVideo ? MAX_INLINE_VIDEO_BYTES : null;

						if (representation !== "text" && media) {
							if (isImage) {
								mediaBlock = this.reader.media.toMcpImageBlock(media.bytes, media.contentType, attachment.filename);
								if (mediaBlock) deliveredKind = "image";
							} else if (isAudio) {
								mediaBlock = this.reader.media.toMcpAudioBlock(media.bytes, media.contentType, attachment.filename);
								if (mediaBlock) deliveredKind = "audio";
								else if (media.bytes.byteLength > MAX_INLINE_AUDIO_BYTES) inlineSkippedReason = "too_large";
							} else if (isVideo) {
								mediaBlock = this.reader.media.toMcpVideoResourceBlock(attRef, media.bytes, media.contentType, attachment.filename);
								if (mediaBlock) deliveredKind = "video";
								else if (media.bytes.byteLength > MAX_INLINE_VIDEO_BYTES) inlineSkippedReason = "too_large";
							}
						} else if (representation !== "text" && tooLargeBytes !== undefined) {
							inlineSkippedReason = "too_large";
						}

						const downloadTarget = attachment.download_url ?? attachment.url ?? null;
						let fallbackLink: McpMediaContent | null = null;
						if (inlineSkippedReason === "too_large" && downloadTarget) {
							const sizeLabel = formatSizeMb(tooLargeBytes ?? media?.bytes.byteLength ?? attachment.size ?? (inlineLimit ?? MAX_INLINE_VIDEO_BYTES) + 1);
							fallbackLink = this.reader.media.toMcpResourceLink({
								uri: downloadTarget,
								name: attachment.filename,
								mimeType: mime,
								description: `${isAudio ? "Audio" : isVideo ? "Video" : "Media"} attachment (${sizeLabel}); exceeds ${INLINE_MEDIA_LIMIT_LABEL} inline MCP limit`,
							});
						}

						const byteSize = media?.bytes.byteLength ?? tooLargeBytes ?? attachment.size ?? null;
						const summaryLines = [
							`# Attachment: ${attachment.filename}`,
							`Ref: \`${attRef}\``,
							`Place: ${guildName} / ${channel.place ?? `#${channel.name}`} (\`${message.ref}\`)`,
							`Author: ${message.author?.display ?? message.author?.username ?? "unknown"} · ${message.timestamp}`,
							`Type: ${mime}${attachment.width && attachment.height ? ` (${attachment.width}×${attachment.height})` : ""}${byteSize !== null ? ` · ${byteSize} bytes` : ""}`,
							...(inlineSkippedReason === "too_large"
								? [`Inline delivery skipped: file is ${formatSizeMb(byteSize ?? 0)}, which exceeds the ${INLINE_MEDIA_LIMIT_LABEL} inline MCP limit.${downloadTarget ? ` Fetch directly via ${downloadTarget} (Range supported).` : ""}`]
								: []),
							...(attachment.description ? [`Alt text: ${attachment.description}`] : []),
							...(attachment.visual_description ? [`Visual description: ${attachment.visual_description}`] : []),
							...(attachment.visual_layout ? [`${attachment.visual_layout}`] : []),
							...(attachment.transcript ? [`Transcript: ${attachment.transcript}`] : []),
							...(attachment.url ? [`URL: ${attachment.url}`] : []),
							...(attachment.download_url ? [`Authenticated download: ${attachment.download_url}`] : []),
						];
						const structured = {
							attachment,
							message_ref: message.ref,
							channel_ref: channel.ref,
							guild_name: guildName,
							content_type: mime,
							byte_size: byteSize,
							url: attachment.url ?? null,
							download_url: attachment.download_url ?? null,
							delivered_media_kind: deliveredKind,
							image_delivered: deliveredKind === "image",
							audio_delivered: deliveredKind === "audio",
							video_delivered: deliveredKind === "video",
							...(inlineSkippedReason ? { inline_skipped_reason: inlineSkippedReason } : {}),
							...(inlineSkippedReason === "too_large" && inlineLimit ? { inline_limit_bytes: inlineLimit } : {}),
						};
						const text = format === "json" ? JSON.stringify(structured, null, 2) : summaryLines.join("\n");
						if (mediaBlock) return { content: [{ type: "text", text }, mediaBlock] };
						if (fallbackLink) return { content: [{ type: "text", text }, fallbackLink] };
						return { content: [{ type: "text", text }], structuredContent: structured };
					}
					if (opened.kind === "media") {
						const { ref: mediaRef, sourceUrl, message, channel, guildName, media } = opened.data;
						const mime = normalizeMimeType(media.contentType);
						let mediaBlock: McpMediaContent | null = null;
						let deliveredKind: "image" | "audio" | "video" | null = null;
						let inlineSkippedReason: "too_large" | "text_only" | null = representation === "text" ? "text_only" : null;
						if (representation !== "text") {
							if (isImageContentType(mime)) {
								mediaBlock = this.reader.media.toMcpImageBlock(media.bytes, media.contentType);
								if (mediaBlock) deliveredKind = "image";
							} else if (isAudioContentType(mime)) {
								mediaBlock = this.reader.media.toMcpAudioBlock(media.bytes, media.contentType);
								if (mediaBlock) deliveredKind = "audio";
								else if (media.bytes.byteLength > MAX_INLINE_AUDIO_BYTES) inlineSkippedReason = "too_large";
							} else if (isVideoContentType(mime)) {
								mediaBlock = this.reader.media.toMcpVideoResourceBlock(mediaRef, media.bytes, media.contentType);
								if (mediaBlock) deliveredKind = "video";
								else if (media.bytes.byteLength > MAX_INLINE_VIDEO_BYTES) inlineSkippedReason = "too_large";
							}
						}
						const fallbackLink = inlineSkippedReason === "too_large"
							? this.reader.media.toMcpResourceLink({
								uri: media.resolvedUrl || sourceUrl,
								name: mediaRef,
								mimeType: mime,
								description: `Linked media (${formatSizeMb(media.bytes.byteLength)}); exceeds ${INLINE_MEDIA_LIMIT_LABEL} inline MCP limit`,
							})
							: null;
						const summaryLines = [
							`# Linked Media`,
							`Ref: \`${mediaRef}\``,
							`Place: ${guildName} / ${channel.place ?? `#${channel.name}`} (\`${message.ref}\`)`,
							`Source URL: ${sourceUrl}`,
							...(media.resolvedUrl !== sourceUrl ? [`Resolved URL: ${media.resolvedUrl}`] : []),
							`Type: ${mime} · ${media.bytes.byteLength} bytes`,
							...(inlineSkippedReason === "too_large"
								? [`Inline delivery skipped: file is ${formatSizeMb(media.bytes.byteLength)}, which exceeds the ${INLINE_MEDIA_LIMIT_LABEL} inline MCP limit.`]
								: []),
						];
						const structured = {
							ref: mediaRef,
							source_url: sourceUrl,
							resolved_url: media.resolvedUrl,
							content_type: mime,
							byte_size: media.bytes.byteLength,
							message_ref: message.ref,
							delivered_media_kind: deliveredKind,
							image_delivered: deliveredKind === "image",
							audio_delivered: deliveredKind === "audio",
							video_delivered: deliveredKind === "video",
							...(inlineSkippedReason ? { inline_skipped_reason: inlineSkippedReason } : {}),
						};
						const text = format === "json" ? JSON.stringify(structured, null, 2) : summaryLines.join("\n");
						if (mediaBlock) return { content: [{ type: "text", text }, mediaBlock] };
						if (fallbackLink) return { content: [{ type: "text", text }, fallbackLink] };
						return { content: [{ type: "text", text }], structuredContent: structured };
					}
					if (opened.kind === "message") {
						const text = format === "json" ? JSON.stringify(opened.data, null, 2) : opened.data.reading.lines.join("\n");
						return finishOpenWithMedia(text, opened.data, [opened.data.message], 4, false, opened.data.message);
					}
					if (opened.kind === "guild") {
						const lines = [
							`# ${opened.data.server.name} (\`discord:guild:${opened.data.server.id}\`)`,
							...opened.data.channels.map(renderChannelListLine),
						];
						return { content: [{ type: "text", text: format === "json" ? JSON.stringify(opened.data, null, 2) : lines.join("\n") }], structuredContent: opened.data };
					}
					const res = opened.data;
					const text =
						format === "json"
							? JSON.stringify(res, null, 2)
							: renderDocument(res.messages, {
									title: res.channel.name,
									channelName: res.channel.name,
									place: res.channel.place,
									channelRef: res.channel.ref,
									topic: res.channel.rendered_topic ?? res.channel.topic,
									guildName: res.guildName,
									messageCount: res.channel.message_count,
									messageCountComplete: res.channel.message_count_complete,
									totalMessageCount: res.channel.total_message_count,
								});
					return finishOpenWithMedia(text, res, res.messages, 4, true);
				}

				const channelId = String(args.channel_id ?? "");
				if (!channelId) throw new ApiError(400, "invalid_param", "channel_id or ref is required");
				const messageId = typeof args.message_id === "string" && args.message_id ? args.message_id : null;
				if (messageId) {
					const opened = await this.reader.openMessage(caller, channelId, messageId, { includeEdits });
					const text = format === "json" ? JSON.stringify(opened, null, 2) : opened.reading.lines.join("\n");
					return finishOpenWithMedia(text, opened, [opened.message], 4, false, opened.message);
				}
				const res = await this.reader.readMessages(caller, channelId, {
					before: typeof args.before === "string" ? args.before : undefined,
					after: typeof args.after === "string" ? args.after : undefined,
					around: typeof args.around === "string" ? args.around : undefined,
					limit: typeof args.limit === "number" ? args.limit : undefined,
					includeEdits,
				});
				const text =
					format === "json"
						? JSON.stringify(res, null, 2)
						: renderDocument(res.messages, {
								title: res.channel.name,
								channelName: res.channel.name,
								place: res.channel.place,
								channelRef: res.channel.ref,
								topic: res.channel.rendered_topic ?? res.channel.topic,
								guildName: res.guildName,
								messageCount: res.channel.message_count,
								messageCountComplete: res.channel.message_count_complete,
								totalMessageCount: res.channel.total_message_count,
							});
				return finishOpenWithMedia(text, res, res.messages, 4, true);
			}
			case "search": {
				const guildId = typeof args.guild_id === "string" && args.guild_id.trim() ? args.guild_id.trim() : undefined;
				const query = typeof args.query === "string" ? args.query : "";
				const has = Array.isArray(args.has) ? args.has.filter((v): v is HasMediaKind => typeof v === "string") : undefined;
				const from = typeof args.from === "string" && args.from.trim() ? [args.from.trim()] : undefined;
				const inChannels = typeof args.in === "string" && args.in.trim() ? [args.in.trim()] : undefined;
				const mentions = typeof args.mentions === "string" && args.mentions.trim() ? [args.mentions.trim()] : undefined;
				const pinned = typeof args.pinned === "boolean" ? args.pinned : null;
				const { afterMs, beforeMs } = msTimestampRange(
					typeof args.after === "string" ? args.after : undefined,
					typeof args.before === "string" ? args.before : undefined,
				);
				const sort = args.sort === "relevance" || args.sort === "newest" || args.sort === "oldest" ? (args.sort as SearchSortMode) : undefined;
				if (!query.trim() && !has?.length && !from?.length && !inChannels?.length && !mentions?.length && pinned === null && !args.channel_id && !args.author_id && afterMs === undefined && beforeMs === undefined) {
					throw new ApiError(400, "invalid_param", "Provide a search query or at least one filter");
				}
				const res = await this.reader.searchAll(caller, {
					guildId,
					query,
					channelId: typeof args.channel_id === "string" ? args.channel_id : undefined,
					authorId: typeof args.author_id === "string" ? args.author_id : undefined,
					from,
					inChannels,
					mentions,
					has,
					pinned,
					afterMs,
					beforeMs,
					sort,
					offset: typeof args.offset === "number" ? args.offset : undefined,
					limit: typeof args.limit === "number" ? args.limit : undefined,
				});
				const header = `_Search (${res.sort}, ${res.hits.length}${res.total_hits && res.total_hits > res.hits.length ? ` of ${res.total_hits}` : ""} hits${res.hasMore ? `, next offset=${(res.offset ?? 0) + res.hits.length}` : ""})_`;
				const lines = res.hits.length
					? [
							header,
							...res.hits.map((h) => {
								const where = h.place ?? (h.channel_name ? `#${h.channel_name}` : h.message.channel_id);
								const srvPrefix = !guildId && h.guild_name ? `${h.guild_name} / ` : "";
								const ts = h.message.timestamp.slice(0, 16).replace("T", " ") + "Z";
								const who = h.message.author?.display ?? "member";
								const badges = [
									h.message.pinned ? "[pinned]" : "",
									h.message.edited_timestamp ? "(edited)" : "",
									h.matched_in === "forward" ? "[forward]" : "",
									h.message.attachments.length ? `[${h.message.attachments.length} attachment${h.message.attachments.length === 1 ? "" : "s"}]` : "",
								].filter(Boolean).join(" ");
								const body = h.message.rendered_content ?? h.message.content;
								const shown = body.trim() || h.snippet || "(media)";
								return `- [${ts}] ${srvPrefix}${where} **${who}**${badges ? ` ${badges}` : ""}: ${shown} (\`${h.message.ref}\`)`;
							}),
						]
					: [`No accessible matches for "${query || "(filter search)"}".`];
				return { content: [{ type: "text", text: lines.join("\n") }], structuredContent: res };
			}
			case "range": {
				const spec = String(args.spec ?? "");
				if (!spec.trim()) throw new ApiError(400, "invalid_param", "spec is required");
				const { afterMs, beforeMs } = msTimestampRange(
					typeof args.after === "string" ? args.after : undefined,
					typeof args.before === "string" ? args.before : undefined,
				);
				const res = await this.reader.resolveRange(caller, spec, {
					channelId: typeof args.channel_id === "string" ? args.channel_id : undefined,
					includeThreads: Boolean(args.include_threads),
					afterMs,
					beforeMs,
					limit: typeof args.limit === "number" ? args.limit : undefined,
				});
				const format = args.format === "json" ? "json" : "document";
				const text =
					format === "json"
						? JSON.stringify(res, null, 2)
						: renderDocument(res.messages, { title: `Range: ${spec}`, guildName: res.guildName });
				return { content: [{ type: "text", text }], structuredContent: res };
			}
			case "changes": {
				const after = typeof args.after === "number" ? args.after : 0;
				const limit = typeof args.limit === "number" ? args.limit : 100;
				const res = await this.reader.listChanges(caller, after, limit);
				const lines = res.changes.length
					? res.changes.map((c) => {
							const atMs = c.at < 1e12 ? Math.round(c.at * 1000) : c.at;
							const ts = new Date(atMs).toISOString().slice(0, 19).replace("T", " ") + "Z";
							const target = [c.guild_id ? `discord:guild:${c.guild_id}` : null, c.user_id ? `discord:user:${c.user_id}` : null].filter(Boolean).join(" ");
							return `- #${c.seq} [${ts}] \`${c.kind}\`${target ? ` (${target})` : ""}`;
						})
					: [`No changes after seq ${after}.`];
				return { content: [{ type: "text", text: `${lines.join("\n")}\n\n_next_seq: ${res.next_seq}_` }], structuredContent: res };
			}
			case "connections": {
				const ref = String(args.ref ?? "").trim();
				if (!ref) throw new ApiError(400, "invalid_param", "ref is required");
				const res = await this.reader.readConnections(caller, ref, {
					limit: typeof args.limit === "number" ? args.limit : undefined,
				});
				const lines: string[] = [];
				if (res.kind === "message") {
					lines.push(`# Connections for \`${res.ref}\` (${res.guild_name} / ${res.channel.place ?? `#${res.channel.name}`})`);
					if (res.in_reply_to) {
						const preview = res.in_reply_to.rendered_excerpt ?? res.in_reply_to.excerpt ?? "";
						lines.push("", "## In reply to", `- **${res.in_reply_to.author_display ?? "member"}** (\`${res.in_reply_to.ref}\`)${preview ? `: ${preview}` : ""}`);
					}
					if (res.replies.length) {
						lines.push("", `## Replies (${res.replies.length})`);
						for (const r of res.replies) lines.push(`- [${r.timestamp.slice(0, 16).replace("T", " ")}Z] ${r.place} **${r.author_display ?? "member"}** (\`${r.ref}\`): ${r.excerpt}`);
					}
					if (res.forwarded_from.length) {
						lines.push("", `## Forwarded from (${res.forwarded_from.length})`);
						for (const f of res.forwarded_from) {
							const where = f.origin_place ?? f.origin_channel_name ?? "forwarded";
							const refTag = f.origin_ref ? ` (\`${f.origin_ref}\`)` : "";
							lines.push(`- ${where} · ${f.origin_author_display ?? "member"}${refTag}: ${f.rendered_content ?? f.content ?? ""}`);
						}
					}
					if (res.forwarded_by.length) {
						lines.push("", `## Forwarded in (${res.forwarded_by.length})`);
						for (const f of res.forwarded_by) lines.push(`- [${f.timestamp.slice(0, 16).replace("T", " ")}Z] ${f.place} **${f.author_display ?? "member"}** (\`${f.ref}\`): ${f.excerpt}`);
					}
					if (res.cited_by.length) {
						lines.push("", `## Cited by (${res.cited_by.length})`);
						for (const c of res.cited_by) lines.push(`- [${c.timestamp.slice(0, 16).replace("T", " ")}Z] ${c.place} **${c.author_display ?? "member"}** (\`${c.ref}\`): ${c.excerpt}`);
					}
					if (res.spawned_threads.length) {
						lines.push("", `## Spawned threads (${res.spawned_threads.length})`);
						for (const t of res.spawned_threads) lines.push(renderChannelListLine(t));
					}
					if (res.url_siblings.length) {
						lines.push("", "## Shared URL siblings");
						for (const u of res.url_siblings) {
							lines.push(`- ${u.url}: ${u.holders.map((h) => `${h.place} (\`${h.ref}\`)`).join(", ")}`);
						}
					}
					if (lines.length === 1) lines.push("", "No accessible connections recorded for this message.");
				} else {
					lines.push(`# Connections for ${res.guild_name} / ${res.channel.place ?? `#${res.channel.name}`} (\`${res.ref}\`)`);
					if (res.topic_references.length) {
						lines.push("", "## Topic references");
						for (const r of res.topic_references) {
							const label = r.kind === "user"
								? (r.display ?? r.username ?? r.raw)
								: r.kind === "channel" || r.kind === "channel_link"
									? (r.place ?? r.name ?? r.raw)
									: r.kind === "message_link"
										? `${r.place ?? r.channel_name ?? r.channel_id}${r.excerpt ? `: ${r.excerpt}` : ""}`
										: r.kind === "role" || r.kind === "emoji" || r.kind === "command"
											? r.name
											: r.kind === "timestamp"
												? r.rendered
												: r.raw;
							const refId = "ref" in r && r.ref ? r.ref : r.raw;
							lines.push(`- ${label} (\`${refId}\`)`);
						}
					}
					if (res.threads.length) {
						lines.push("", `## Threads (${res.threads.length})`);
						for (const t of res.threads) lines.push(renderChannelListLine(t));
					}
					if (res.cited_by.length) {
						lines.push("", `## Cited by (${res.cited_by.length})`);
						for (const c of res.cited_by) lines.push(`- [${c.timestamp.slice(0, 16).replace("T", " ")}Z] ${c.place} **${c.author_display ?? "member"}** (\`${c.ref}\`): ${c.excerpt}`);
					}
					if (lines.length === 1) lines.push("", "No accessible connections recorded for this channel.");
				}
				return { content: [{ type: "text", text: lines.join("\n") }], structuredContent: res };
			}
			default:
				throw new ApiError(400, "unknown_tool", `Unknown tool: ${name}`);
		}
	}
}
