import type { ProjectedMessage } from "./gate.ts";
import { isAudioContentType, isVideoContentType } from "./media.ts";

export interface DocumentRenderOptions {
	title: string;
	channelName?: string | null;
	place?: string | null;
	channelRef?: string | null;
	topic?: string | null;
	guildName?: string | null;
	messageCount?: number;
	messageCountComplete?: boolean;
	totalMessageCount?: number | null;
	includePermalinks?: boolean;
}

function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDuration(secs: number): string {
	const total = Math.max(0, Math.round(secs));
	const m = Math.floor(total / 60);
	const s = total % 60;
	return `${m}:${String(s).padStart(2, "0")}`;
}

export function formatChannelCountLabel(opts: {
	messageCount: number;
	complete?: boolean;
	totalMessageCount?: number | null;
}): string {
	if (opts.totalMessageCount != null && opts.totalMessageCount > opts.messageCount) {
		return `${opts.messageCount} stored of ~${opts.totalMessageCount} messages`;
	}
	if (opts.complete === false) {
		return `${opts.messageCount}+ stored (partial history)`;
	}
	return `${opts.messageCount} message${opts.messageCount === 1 ? "" : "s"}`;
}

export function messageBody(msg: ProjectedMessage): string[] {
	if (msg.redacted || msg.deleted) return [];
	const lines: string[] = [];

	if (msg.reply_to) {
		if (msg.reply_to.redacted) {
			const where = msg.reply_to.place && msg.reply_to.channel_id !== msg.channel_id ? ` in ${msg.reply_to.place}` : "";
			lines.push(`> ↩ reply to _[unavailable]_${where}`);
		} else {
			const who = msg.reply_to.author_display ?? "reply";
			const when = msg.reply_to.timestamp ? msg.reply_to.timestamp.slice(0, 16).replace("T", " ") + " UTC" : null;
			const where = msg.reply_to.place && msg.reply_to.channel_id !== msg.channel_id ? msg.reply_to.place : null;
			const ref = msg.reply_to.ref ?? `discord:message:${msg.reply_to.channel_id}:${msg.reply_to.message_id}`;
			const meta = [where, when, `\`${ref}\``].filter(Boolean).join(", ");
			const excerpt = msg.reply_to.rendered_excerpt ?? msg.reply_to.excerpt;
			if (excerpt) lines.push(`> ↩ **${who}** (${meta}): ${excerpt}`);
			else lines.push(`> ↩ reply to **${who}** (${meta})`);
		}
	}

	if (msg.system_event) {
		lines.push(`_${msg.system_event.summary}_`);
	}

	const text = (msg.rendered_content ?? msg.content).trim();
	if (text && (!msg.system_event || (msg.message_type !== 4 && msg.message_type !== 18))) {
		lines.push(text);
	}

	for (const fwd of msg.forwards) {
		if (fwd.redacted) {
			lines.push(`> ↪ _[forwarded message unavailable]_`);
			continue;
		}
		const fromParts = [
			fwd.origin_place ?? (fwd.origin_channel_name ? `#${fwd.origin_channel_name}` : fwd.origin_channel_id ? `channel ${fwd.origin_channel_id}` : null),
			fwd.origin_author_display,
			fwd.origin_timestamp ? fwd.origin_timestamp.slice(0, 16).replace("T", " ") + " UTC" : null,
		].filter(Boolean);
		const refTag = fwd.origin_ref ? ` (\`${fwd.origin_ref}\`)` : "";
		const fwdText = (fwd.rendered_content ?? fwd.content ?? "").trim();
		const head = fromParts.length ? `> ↪ **Forwarded** from ${fromParts.join(" · ")}${refTag}` : `> ↪ **Forwarded**${refTag}`;
		lines.push(fwdText ? `${head}: ${fwdText}` : head);
		for (const att of fwd.attachments ?? []) {
			const meta = [att.content_type, att.size !== undefined ? formatBytes(att.size) : null, att.voice ? "voice" : null].filter(Boolean).join(", ");
			lines.push(`>   - Attachment: \`${att.filename}\`${meta ? ` (${meta})` : ""}${att.description ? ` — "${att.description}"` : ""}`);
		}
		for (const emb of fwd.embeds ?? []) {
			const parts = [emb.site_name, emb.author?.name, emb.title, emb.description, emb.url].filter(Boolean);
			if (parts.length) lines.push(`>   - Embed: ${parts.join(" · ")}`);
		}
		for (const st of fwd.stickers ?? []) {
			lines.push(`>   - Sticker: :${st.name}:`);
		}
	}

	for (const att of msg.attachments) {
		const meta: string[] = [];
		if (att.content_type) meta.push(att.content_type);
		if (att.width !== undefined && att.height !== undefined) meta.push(`${att.width}×${att.height}`);
		if (att.size !== undefined) meta.push(formatBytes(att.size));
		if (att.voice) meta.push(att.duration_secs !== undefined ? `voice note ${formatDuration(att.duration_secs)}` : "voice note");
		else if (att.duration_secs !== undefined) meta.push(formatDuration(att.duration_secs));
		const metaStr = meta.length ? ` (${meta.join(", ")})` : "";
		const isAudio = isAudioContentType(att.content_type, att.filename);
		const isVideo = !isAudio && isVideoContentType(att.content_type, att.filename);
		const desc = att.description ? ` — alt: "${att.description}"` : "";
		const vis = att.visual_description ? ` — visual: ${att.visual_description}` : "";
		const tr = att.transcript ? ` — transcript: "${att.transcript}"` : "";
		if (isAudio || isVideo) {
			const label = isAudio ? "Audio" : "Video";
			const openHint = att.ref ? ` — open \`${att.ref}\`` : "";
			const dlStr = att.download_url ? ` ([download](${att.download_url}))` : att.url ? ` ([file](${att.url}))` : "";
			lines.push(`- ${label}: \`${att.filename}\`${metaStr}${openHint}${dlStr}${desc}${tr}`);
		} else {
			const refStr = att.ref ? ` [\`${att.ref}\`]` : "";
			const urlStr = att.url ? ` — [file](${att.url})` : att.download_url ? ` — [file](${att.download_url})` : "";
			lines.push(`- Attachment: \`${att.filename}\`${metaStr}${refStr}${urlStr}${desc}${vis}${tr}`);
		}
	}

	for (const emb of msg.embeds) {
		const headParts = [emb.site_name, emb.author?.name, emb.title].filter(Boolean);
		const bodyParts = [emb.description, emb.url].filter(Boolean);
		const summary = [...headParts, ...bodyParts].join(" · ");
		const mediaTags = [
			emb.image_ref ? `image \`${emb.image_ref}\`` : null,
			!emb.image_ref && emb.thumbnail_ref ? `thumbnail \`${emb.thumbnail_ref}\`` : null,
			emb.video_ref ? `video \`${emb.video_ref}\`` : null,
		].filter(Boolean);
		const mediaSuffix = mediaTags.length ? ` [${mediaTags.join(", ")}]` : "";
		if (summary || mediaSuffix) lines.push(`- Embed: ${summary || "media"}${mediaSuffix}`);
		for (const f of emb.fields ?? []) {
			if (f.name || f.value) lines.push(`  - ${f.name}: ${f.value}`);
		}
		if (emb.footer?.text) lines.push(`  - _${emb.footer.text}_`);
	}

	if (msg.link_media?.length) {
		const mediaLinks = msg.link_media.map((lm) => {
			const tag = lm.direct_image ? "image link" : lm.direct_video ? "video link" : lm.direct_audio ? "audio link" : "link media";
			return `${tag} \`${lm.ref}\``;
		});
		lines.push(`- Linked media: ${mediaLinks.join(", ")}`);
	}

	if (msg.poll) {
		const status = msg.poll.finalized ? "finalized" : msg.poll.expires_at_ms ? `ends ${new Date(msg.poll.expires_at_ms).toISOString().slice(0, 16).replace("T", " ")} UTC` : "open";
		lines.push(`- Poll (${status}${msg.poll.multiple ? ", multi-select" : ""}): **${msg.poll.question}**`);
		for (const opt of msg.poll.options) {
			const votes = opt.votes !== undefined ? ` — ${opt.votes} vote${opt.votes === 1 ? "" : "s"}` : "";
			lines.push(`  - ${opt.text}${votes}`);
		}
	}

	for (const st of msg.stickers ?? []) {
		lines.push(`- Sticker: :${st.name}:`);
	}

	for (const comp of msg.components ?? []) {
		if (comp.kind === "text" && comp.text?.trim()) lines.push(`- Component: ${comp.text.trim()}`);
		else if (comp.kind === "button" && (comp.label || comp.url)) lines.push(`- Button: ${comp.label ?? "link"}${comp.url ? ` (${comp.url})` : ""}`);
	}

	if (msg.reactions.length) {
		const rx = msg.reactions
			.map((r) => {
				const names = r.reactors?.length ? ` (${r.reactors.map((u) => u.display).join(", ")})` : "";
				return `${r.emoji.name}×${r.count}${names}`;
			})
			.join("  ");
		lines.push(`_Reactions: ${rx}_`);
	}

	if (msg.edits && msg.edits.length > 1) {
		lines.push(`_Edit history (${msg.edits.length} versions):_`);
		for (const ed of msg.edits) {
			const when = ed.edited_at ? ed.edited_at.slice(0, 19).replace("T", " ") + "Z" : "original";
			lines.push(`  - [v${ed.rev_seq} ${when}] ${ed.rendered_content ?? ed.content}`);
		}
	}

	return lines;
}

export function renderDocument(messages: ProjectedMessage[], opts: DocumentRenderOptions): string {
	const header: string[] = [`# ${opts.title}`];
	const place = opts.place ?? (opts.channelName ? `#${opts.channelName}` : null);
	if (opts.guildName || place) {
		const source = [opts.guildName, place].filter(Boolean).join(" / ");
		const refTag = opts.channelRef ? ` (\`${opts.channelRef}\`)` : "";
		header.push(`_Source: ${source}${refTag}_`);
	}
	if (opts.topic?.trim()) {
		header.push(`_Topic: ${opts.topic.trim()}_`);
	}
	if (opts.messageCount !== undefined) {
		header.push(`_History: ${formatChannelCountLabel({ messageCount: opts.messageCount, complete: opts.messageCountComplete, totalMessageCount: opts.totalMessageCount })}_`);
	}
	const lines: string[] = [header.join("\n"), ""];

	let redactedRun = 0;
	const flushRedacted = () => {
		if (redactedRun <= 0) return;
		lines.push(redactedRun === 1 ? "_[1 message omitted — author not sharing]_" : `_[${redactedRun} messages omitted — authors not sharing]_`);
		lines.push("");
		redactedRun = 0;
	};

	for (const msg of messages) {
		if (msg.deleted) {
			flushRedacted();
			lines.push("_[deleted]_", "");
			continue;
		}
		if (msg.redacted) {
			if (msg.author?.placeholder || msg.word_count !== undefined) {
				flushRedacted();
				const who = msg.author?.display ?? msg.author?.placeholder ?? "member";
				const words = msg.word_count !== undefined ? ` (${msg.word_count} words)` : "";
				lines.push(`**${who}** [${msg.timestamp.slice(0, 19).replace("T", " ")}Z] — _[not shared${words}]_`);
				lines.push("");
			} else {
				redactedRun++;
			}
			continue;
		}
		flushRedacted();

		const who = msg.author?.display ?? msg.author?.username ?? msg.author?.id ?? "unknown";
		const ts = msg.timestamp.slice(0, 19).replace("T", " ") + "Z";
		const badges = [
			msg.pinned ? "[pinned]" : "",
			msg.edited_timestamp ? `_(edited ${msg.edited_timestamp.slice(0, 16).replace("T", " ")}Z)_` : "",
		].filter(Boolean).join(" ");
		const badgeStr = badges ? ` ${badges}` : "";
		const refStr = ` \`${msg.ref}\``;
		const link = opts.includePermalinks !== false ? ` ([link](${msg.jump_url}))` : "";
		lines.push(`**${who}** [${ts}]${badgeStr}${refStr}${link}`);

		lines.push(...messageBody(msg));
		lines.push("");
	}

	flushRedacted();
	return `${lines.join("\n").trimEnd()}\n`;
}
