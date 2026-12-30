import { VERSION } from "../bot/digest.ts";
import type { HasMediaKind, SearchSortMode } from "../search-query.ts";
import { formatChannelCountLabel, renderDocument } from "./documents.ts";
import { isImageContentType, type McpImageContent } from "./media.ts";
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
		description: "Read messages and inline images in a channel/thread, open a specific message, or retrieve an attachment, embed image/video, or linked image directly by ref (discord:attachment:..., discord:embed-media:..., discord:link-media:..., discord:message:..., discord:channel:..., discord:thread:..., or Discord URL).",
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
				representation: { type: "string", enum: ["default", "image", "text"], description: "Use 'image' to include linked preview images (og:image) and up to 8 images, or 'text' to omit inline images." },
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
					if (representation === "text") return 0;
					if (explicitImages !== null) return explicitImages;
					if (representation === "image") return 8;
					return format === "json" ? 0 : defaultWhenDoc;
				};

				const finishOpenWithImages = async (
					text: string,
					structured: unknown,
					messages: ProjectedMessage[],
					defaultWhenDoc: number,
					newestFirst: boolean,
				) => {
					const maxImages = resolveImageCap(defaultWhenDoc);
					const { blocks, footer } = await this.attachInlineImages(messages, {
						maxImages,
						offset: imageCursor,
						includeLinked: representation === "image",
						newestFirst,
					});
					if (blocks.length > 0) {
						const outText = format === "json" ? text : (footer ? `${text}\n\n${footer}` : text);
						return { content: [{ type: "text", text: outText }, ...blocks] };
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
					});
					if (opened.kind === "attachment") {
						const { attachment, message, channel, guildName, media } = opened.data;
						const imgBlock = media && representation !== "text"
							? this.reader.media.toMcpImageBlock(media.bytes, media.contentType, attachment.filename)
							: null;
						const summaryLines = [
							`# Attachment: ${attachment.filename}`,
							`Ref: \`${attachment.ref ?? ref}\``,
							`Place: ${guildName} / ${channel.place ?? `#${channel.name}`} (\`${message.ref}\`)`,
							`Author: ${message.author?.display ?? message.author?.username ?? "unknown"} · ${message.timestamp}`,
							`Type: ${media?.contentType ?? attachment.content_type ?? "unknown"}${attachment.width && attachment.height ? ` (${attachment.width}×${attachment.height})` : ""}${media?.bytes ? ` · ${media.bytes.byteLength} bytes` : ""}`,
							...(attachment.description ? [`Alt text: ${attachment.description}`] : []),
							...(attachment.visual_description ? [`Visual description: ${attachment.visual_description}`] : []),
							...(attachment.visual_layout ? [`${attachment.visual_layout}`] : []),
							...(attachment.transcript ? [`Transcript: ${attachment.transcript}`] : []),
							...(attachment.url ? [`URL: ${attachment.url}`] : []),
							...(attachment.download_url ? [`Authenticated download: ${attachment.download_url}`] : []),
							...(media?.localPath ? [`Local cached file: ${media.localPath}`] : []),
						];
						const structured = {
							attachment,
							message_ref: message.ref,
							channel_ref: channel.ref,
							guild_name: guildName,
							content_type: media?.contentType ?? attachment.content_type ?? null,
							byte_size: media?.bytes.byteLength ?? attachment.size ?? null,
							url: attachment.url ?? null,
							download_url: attachment.download_url ?? null,
							local_path: media?.localPath ?? null,
							image_delivered: Boolean(imgBlock),
						};
						const text = format === "json" ? JSON.stringify(structured, null, 2) : summaryLines.join("\n");
						if (imgBlock) return { content: [{ type: "text", text }, imgBlock] };
						return { content: [{ type: "text", text }], structuredContent: structured };
					}
					if (opened.kind === "media") {
						const { ref: mediaRef, sourceUrl, message, channel, guildName, media } = opened.data;
						const imgBlock = representation !== "text"
							? this.reader.media.toMcpImageBlock(media.bytes, media.contentType)
							: null;
						const summaryLines = [
							`# Linked Media`,
							`Ref: \`${mediaRef}\``,
							`Place: ${guildName} / ${channel.place ?? `#${channel.name}`} (\`${message.ref}\`)`,
							`Source URL: ${sourceUrl}`,
							...(media.resolvedUrl !== sourceUrl ? [`Resolved image URL: ${media.resolvedUrl}`] : []),
							`Type: ${media.contentType} · ${media.bytes.byteLength} bytes`,
						];
						const structured = {
							ref: mediaRef,
							source_url: sourceUrl,
							resolved_url: media.resolvedUrl,
							content_type: media.contentType,
							byte_size: media.bytes.byteLength,
							message_ref: message.ref,
							image_delivered: Boolean(imgBlock),
						};
						const text = format === "json" ? JSON.stringify(structured, null, 2) : summaryLines.join("\n");
						if (imgBlock) return { content: [{ type: "text", text }, imgBlock] };
						return { content: [{ type: "text", text }], structuredContent: structured };
					}
					if (opened.kind === "message") {
						const text = format === "json" ? JSON.stringify(opened.data, null, 2) : opened.data.reading.lines.join("\n");
						return finishOpenWithImages(text, opened.data, [opened.data.message], 4, false);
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
					return finishOpenWithImages(text, res, res.messages, 4, true);
				}

				const channelId = String(args.channel_id ?? "");
				if (!channelId) throw new ApiError(400, "invalid_param", "channel_id or ref is required");
				const messageId = typeof args.message_id === "string" && args.message_id ? args.message_id : null;
				if (messageId) {
					const opened = await this.reader.openMessage(caller, channelId, messageId, { includeEdits });
					const text = format === "json" ? JSON.stringify(opened, null, 2) : opened.reading.lines.join("\n");
					return finishOpenWithImages(text, opened, [opened.message], 4, false);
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
				return finishOpenWithImages(text, res, res.messages, 4, true);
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
