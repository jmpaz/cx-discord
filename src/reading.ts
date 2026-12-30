import { ChannelType, isDmType, isForumType } from "./snowflake.ts";
import type { HydratedMessage, OpenAroundResult, PlaceSummary, ReadContext } from "./query.ts";

const PREVIEW_LIMIT = 100;
const MAX_ATTACHMENTS = 5;
const MAX_EMBEDS = 5;
const LEAD_MS = 60_000;

function joinParts(parts: readonly (string | undefined | null | false)[]): string {
	return parts.filter((p): p is string => Boolean(p)).join(" · ");
}

function clip(text: string, max = PREVIEW_LIMIT): string {
	const flat = text.replace(/\s+/g, " ").trim();
	if (flat.length <= max) return flat;
	return `${flat.slice(0, max - 1).trimEnd()}…`;
}

function quoted(text: string | undefined): string | undefined {
	if (!text) return undefined;
	const c = clip(text);
	return c ? `"${c}"` : undefined;
}

function day(iso: string): string {
	return iso.slice(0, 10);
}

function humanSize(bytes: number | undefined): string | undefined {
	if (bytes === undefined || !Number.isFinite(bytes) || bytes <= 0) return undefined;
	return bytes >= 1_000_000 ? `${(bytes / 1_000_000).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1000))} KB`;
}

function handleOpen(ref: string): string {
	return `open ${JSON.stringify({ ref })}`;
}

function handleList(input: Record<string, unknown>): string {
	return `list ${JSON.stringify(input)}`;
}

function handleAround(urlKey: string): string {
	return `around ${JSON.stringify({ ref: urlKey })}`;
}

function messagePreview(msg: HydratedMessage): string | undefined {
	if (msg.redacted) return msg.state === "deleted" ? "(deleted)" : "(redacted)";
	if (msg.content.trim()) return quoted(msg.content);
	if (msg.forwarded.length > 0) {
		const snap = msg.forwarded[0]!;
		return snap.redacted ? "[forwarded] (redacted)" : quoted(snap.content) ? `[forwarded] ${quoted(snap.content)}` : "[forwarded message]";
	}
	if (msg.attachments.length > 0) {
		const a = msg.attachments[0]!;
		return a.voice ? `[voice note] ${a.filename}` : `[attachment] ${a.filename}`;
	}
	if (msg.embeds.length > 0) {
		const e = msg.embeds[0]!;
		return quoted(e.title ?? e.description) ?? e.url;
	}
	if (msg.poll) return `[poll] ${clip(msg.poll.question)}`;
	return undefined;
}

function named(noun: string, name: string | null | undefined): string {
	return name ? `${noun} "${name}"` : noun;
}

/** Formats the container placement header matching cx-runtime's Discord + Chat-family reading mechanics. */
export function formatPlaceLine(place: PlaceSummary, subject: string | null, ctx: ReadContext): string {
	if (isDmType(place.channelType)) {
		const label = place.channelType === ChannelType.DM
			? (place.name ? `DM with ${place.name}` : "DM")
			: (place.name ? `group DM "${place.name}"` : `group DM (${place.recipients.length} people)`);
		return joinParts([
			subject ? `${subject} in ${label}` : label,
			handleOpen(place.ref),
		]);
	}
	const parentNoun = place.parentType !== null && isForumType(place.parentType) ? "forum" : "channel";
	const inside = place.parentName || place.parentRef ? `in ${named(parentNoun, place.parentName)}` : undefined;
	const serverTag = place.guildRef
		? `${place.guildName ? `server "${place.guildName}"` : `server ${place.guildRef}`} · ${ctx.mineGuilds?.has(place.guildId!) ? "yours" : "another server you are in, private to you"}`
		: undefined;
	return joinParts([
		subject ? `${subject} in ${named(place.noun, place.name)}` : named(place.noun, place.name),
		inside,
		serverTag,
		handleOpen(place.ref),
	]);
}

function formatNeighbour(label: "before" | "after", msg: HydratedMessage): string {
	const who = msg.redacted ? (msg.authorPlaceholder ?? msg.authorName ?? "redacted") : (msg.authorName ?? msg.authorRef ?? "unknown");
	return `  ${joinParts([label, who, day(msg.sentAt), messagePreview(msg), handleOpen(msg.ref)])}`;
}

/** Renders an OpenAroundResult in cx-runtime's unified Discord + iMessage/WhatsApp reading layout. */
export function renderOpenReading(result: OpenAroundResult, ctx: ReadContext): { lines: string[]; coverage: string[] } {
	const { place, message, before, after, repliesTotal, replies, links, incomingCitations, coverage } = result;
	const lines: string[] = [];

	// 1. Container placement
	lines.push(formatPlaceLine(place, "message", ctx));

	// 2. Surrounding neighbours + from here / earlier handles
	for (const b of before) lines.push(formatNeighbour("before", b));
	for (const a of after) lines.push(formatNeighbour("after", a));
	const fromHere = handleList({
		ref: place.ref,
		relation: "contents",
		order: "oldest",
		after: new Date(message.sentAtMs - LEAD_MS).toISOString(),
		limit: 7,
	});
	const earlier = handleList({
		ref: place.ref,
		relation: "contents",
		order: "newest",
		before: message.sentAt,
		limit: 7,
	});
	lines.push(`  ${joinParts(["from here", fromHere, "earlier", earlier])}`);

	// 3. Reply lineage (parent + replies)
	if (message.replyTo) {
		if (message.replyTo.redacted) {
			lines.push("reply to · a message outside what you can read");
		} else {
			lines.push(joinParts([
				"reply to",
				message.replyTo.authorName,
				message.replyTo.sentAt ? day(message.replyTo.sentAt) : undefined,
				message.replyTo.excerpt,
				handleOpen(message.replyTo.ref),
			]));
		}
	}
	if (repliesTotal > 0) {
		lines.push(joinParts(["replies", String(repliesTotal)]));
		for (const r of replies) {
			lines.push(`  ${joinParts([r.authorName ?? r.authorRef, day(r.sentAt), messagePreview(r), handleOpen(r.ref)])}`);
		}
		if (repliesTotal > replies.length) {
			lines.push(`  + ${repliesTotal - replies.length} more`);
		}
	}

	// 4. Forwards
	if (message.forwarded.length > 0) {
		lines.push(joinParts(["forwarded", String(message.forwarded.length)]));
		for (const snap of message.forwarded) {
			if (snap.redacted) {
				lines.push(`  (redacted forward: ${snap.redactedReason ?? "unavailable"})`);
			} else {
				lines.push(`  ${joinParts([snap.originAuthorName, snap.sentAt ? day(snap.sentAt) : undefined, quoted(snap.content), snap.originRef ? handleOpen(snap.originRef) : undefined])}`);
			}
		}
	}

	// 5. Mentions
	const mentionNames = message.mentions.map((m) =>
		m.kind === "user"
			? (m.name === "you" ? "you" : `@${m.name ?? m.id.toString()}`)
			: m.kind === "channel"
				? `#${m.name ?? m.id.toString()}`
				: `@&${m.name ?? m.id.toString()}`,
	);
	if (message.mentionEveryone) mentionNames.push("@everyone");
	if (mentionNames.length > 0) {
		const shown = mentionNames.slice(0, 8).join(", ");
		lines.push(joinParts(["mentions", mentionNames.length > 8 ? `${shown}, + ${mentionNames.length - 8} more` : shown]));
	}

	// 6. Attachments (matching iMessage/WhatsApp & Discord attachment states)
	if (message.attachments.length > 0) {
		lines.push(joinParts(["attachments", String(message.attachments.length)]));
		for (const a of message.attachments.slice(0, MAX_ATTACHMENTS)) {
			const meta = [
				a.voice ? "voice note" : a.contentType,
				humanSize(a.size),
				a.durationSecs !== undefined ? `${Math.round(a.durationSecs)} s` : undefined,
				a.retained ? "retained" : a.mediaState,
			].filter(Boolean).join(", ");
			lines.push(`  ${joinParts([`${a.filename}${meta ? ` (${meta})` : ""}`, a.description ? quoted(a.description) : undefined, a.transcript ? `transcript: ${quoted(a.transcript)}` : undefined, handleOpen(a.ref)])}`);
		}
		if (message.attachments.length > MAX_ATTACHMENTS) {
			lines.push(`  + ${message.attachments.length - MAX_ATTACHMENTS} more`);
		}
	}

	// 7. Embeds
	if (message.embeds.length > 0) {
		lines.push(joinParts(["embeds", String(message.embeds.length)]));
		for (const e of message.embeds.slice(0, MAX_EMBEDS)) {
			lines.push(`  ${joinParts([quoted(e.title ?? e.description), e.url])}`);
		}
		if (message.embeds.length > MAX_EMBEDS) {
			lines.push(`  + ${message.embeds.length - MAX_EMBEDS} more`);
		}
	}

	// 8. Reactions (matching chat/reading.ts exact-reactor style + count fallback)
	if (message.reactions.length > 0) {
		const parts = message.reactions.map((r) => {
			const sym = r.emoji.id ? `:${r.emoji.name}:` : r.emoji.name;
			if (r.mode === "exact" && r.reactors?.length) {
				const names = r.reactors.slice(0, 5).map((u) => u.name ?? u.userId.toString()).join(", ");
				const extra = r.reactors.length > 5 ? ` +${r.reactors.length - 5}` : "";
				return `${sym} ${names}${extra}`;
			}
			return `${sym} ${r.count}${r.countExact ? "" : "?"}`;
		});
		lines.push(joinParts(["reactions", ...parts]));
	}

	// 9. Revisions (edits)
	if (message.edits && message.edits.length > 1) {
		lines.push(joinParts(["edits", `${message.edits.length - 1} prior revision${message.edits.length - 1 === 1 ? "" : "s"}`, message.editedAt ? `last edited ${day(message.editedAt)}` : undefined]));
	}

	// 10. Links (with cross-message holder counts)
	if (links.length > 0) {
		lines.push(joinParts(["links", String(links.length)]));
		for (const l of links) {
			const holderNote = l.otherHolderCount > 0
				? `${l.otherHolderCount} other ${l.otherHolderCount === 1 ? "item holds" : "items hold"} it`
				: "no other item holds it";
			lines.push(`  ${joinParts([l.urlKey, l.subfield || undefined, holderNote, l.otherHolderCount > 0 ? handleAround(l.urlKey) : undefined])}`);
		}
	}

	// 11. Incoming intra-Discord citations
	if (incomingCitations.length > 0) {
		lines.push(joinParts(["cited by", `${incomingCitations.length} Discord ${incomingCitations.length === 1 ? "message" : "messages"}`, handleOpen(incomingCitations[0]!.ref)]));
	}

	const covLines: string[] = [];
	if (coverage.witnesses.length > 0) {
		covLines.push(`witnesses: ${coverage.witnesses.join(", ")}`);
	}
	for (const g of coverage.gaps) covLines.push(g);

	return { lines, coverage: covLines };
}
