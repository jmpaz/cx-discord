import {
	buildPlaceSummary,
	hydrateMessages,
	ReadGate,
	type HydratedMessage,
	type ReadContext,
} from "../query.ts";
import {
	msToMaxSnowflake,
	msToMinSnowflake,
	parseDiscordRef,
} from "../snowflake.ts";
import { DiscordStore, MessageState } from "../store.ts";

export type ContextSelector =
	| { kind: "message"; ref: string }
	| { kind: "range"; from: string; to: string }
	| { kind: "around"; ref: string; before?: number; after?: number; gapMinutes?: number }
	| { kind: "channel"; channelId: bigint; threads?: "include" | "exclude" | "only"; afterMs?: number; beforeMs?: number; limit?: number }
	| { kind: "reply_tree"; channelId: bigint; messageId: bigint; maxDepth?: number }
	| { kind: "guild"; guildId: bigint; excludeChannelIds?: readonly bigint[]; afterMs?: number; beforeMs?: number; limit?: number }
	| { kind: "subtract"; include: readonly ContextSelector[]; exclude: readonly ContextSelector[] };

export type ResolvedContextSet = {
	messages: HydratedMessage[];
	channelsTouched: bigint[];
	totalWords: number;
	truncated: boolean;
};

type MessageRow = Parameters<typeof hydrateMessages>[2][number];
type KeyRow = Pick<MessageRow, "channel_id" | "guild_id" | "message_id" | "author_id" | "webhook_id" | "state" | "sent_ms" | "body_zstd">;
type TimelineSelector = Extract<ContextSelector, { kind: "channel" | "guild" }>;

function* mergeIds(left: Iterable<bigint>, right: Iterable<bigint>, mode: "union" | "subtract"): Generator<bigint> {
	const cursor = right[Symbol.iterator]();
	try {
		let next = cursor.next();
		for (const id of left) {
			while (!next.done && next.value < id) {
				if (mode === "union") yield next.value;
				next = cursor.next();
			}
			if (!next.done && next.value === id) {
				next = cursor.next();
				if (mode === "subtract") continue;
			}
			yield id;
		}
		while (mode === "union" && !next.done) {
			yield next.value;
			next = cursor.next();
		}
	} finally {
		cursor.return?.();
	}
}

function numericOrder(a: bigint, b: bigint): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

class ContextSelection {
	constructor(private store: DiscordStore, private gate: ReadGate) {}

	union(selectors: readonly ContextSelector[]): Iterable<bigint> {
		if (!selectors.length) return [];
		if (selectors.length === 1) return this.select(selectors[0]!);
		const mid = Math.floor(selectors.length / 2);
		return mergeIds(this.union(selectors.slice(0, mid)), this.union(selectors.slice(mid)), "union");
	}

	private anchor(channel: bigint, id: bigint) {
		const row = this.store.db.query<MessageRow, [bigint, bigint]>(
			"SELECT * FROM messages WHERE channel_id = ? AND message_id = ?",
		).get(channel, id);
		return row && this.gate.messageDisposition(row) !== "omit" ? row : null;
	}

	private *rows(where: string, params: bigint[], direction: "ASC" | "DESC" = "ASC", fullOnly = false, from = "messages") {
		// A union may advance identical SQL on two independent cursors.
		const statement = this.store.db.prepare<KeyRow, bigint[]>(`
			SELECT channel_id, guild_id, message_id, author_id, webhook_id, state, sent_ms,
			       CASE WHEN state = ${MessageState.DELETED} THEN body_zstd END AS body_zstd
			FROM ${from} WHERE ${where} ORDER BY message_id ${direction}`);
		try {
			for (const row of statement.iterate(...params)) {
				const access = this.gate.messageDisposition(row);
				if (access === "full" || (!fullOnly && access === "stub")) yield row;
			}
		} finally {
			statement.finalize();
		}
	}

	private *timelineRows(selector: TimelineSelector, fullOnly: boolean) {
		let lo = selector.afterMs === undefined ? 0n : msToMinSnowflake(selector.afterMs);
		const hi = selector.beforeMs === undefined ? (1n << 63n) - 1n : msToMaxSnowflake(selector.beforeMs);
		const bounds = "message_id BETWEEN ? AND ?";
		const guild = selector.kind === "guild";
		const key = guild ? selector.guildId : selector.channelId;
		const filter = guild ? "guild_id = ? AND channel_type != 4 AND deleted = 0"
			: "parent_id = ? AND channel_type IN (10, 11, 12) AND deleted = 0";
		const include = !guild && selector.threads === "include";
		const multiple = guild || include || selector.threads === "only";
		if (!multiple || !this.store.db.query(`SELECT 1 FROM channels WHERE ${filter} LIMIT 1`).get(key)) {
			if (!multiple || include) yield* this.rows(`channel_id = ? AND ${bounds}`, [key, lo, hi], "ASC", fullOnly);
			return;
		}

		const exists = `EXISTS (SELECT 1 FROM channels c WHERE c.channel_id = messages.channel_id AND ${filter})`;
		const predicate = include ? `(channel_id = ? OR ${exists})` : exists;
		const params = include ? [key, key] : [key];
		const edge = this.store.db.query<{ message_id: bigint }, [bigint, bigint]>(
			`SELECT message_id FROM messages WHERE ${bounds} ORDER BY message_id LIMIT 1 OFFSET 255`,
		);
		while (lo <= hi) {
			const end = edge.get(lo, hi)?.message_id ?? hi;
			let matches = 0;
			for (const row of this.rows(`${predicate} AND ${bounds}`, [...params, lo, end], "ASC", fullOnly)) {
				yield row;
				matches++;
			}
			if (end === hi) return;
			lo = end + 1n;
			if (matches < 8) {
				const places = `${include ? "SELECT ? AS channel_id UNION " : ""}SELECT channel_id FROM channels WHERE ${filter}`;
				const byChannel = `(${places}) AS scope CROSS JOIN messages USING(channel_id)`;
				yield* this.rows(bounds, [...params, lo, hi], "ASC", fullOnly, byChannel);
				return;
			}
		}
	}

	*timeline(selector: TimelineSelector, fullOnly = false) {
		const { limit = Infinity } = selector;
		if (limit <= 0) return;
		const skipped = new Set(selector.kind === "guild" ? selector.excludeChannelIds : undefined);
		let count = 0;
		for (const row of this.timelineRows(selector, fullOnly)) {
			if (skipped.has(row.channel_id)) continue;
			yield row.message_id;
			if (++count >= limit) return;
		}
	}

	private *around(center: MessageRow, selector: Extract<ContextSelector, { kind: "around" }>) {
		const gap = selector.gapMinutes && selector.gapMinutes > 0 ? selector.gapMinutes * 60_000 : undefined;
		const side = (before: boolean, count: number) => {
			const ids: bigint[] = [];
			if (count <= 0) return ids;
			let last = center.sent_ms;
			for (const row of this.rows(`channel_id = ? AND message_id ${before ? "<" : ">"} ?`,
				[center.channel_id, center.message_id], before ? "DESC" : "ASC")) {
				if (gap !== undefined && Math.abs(Number(last - row.sent_ms)) > gap) break;
				ids.push(row.message_id);
				last = row.sent_ms;
				if (ids.length >= count) break;
			}
			return ids;
		};
		yield* side(true, selector.before ?? (gap ? 200 : 3)).reverse();
		yield center.message_id;
		yield* side(false, selector.after ?? (gap ? 200 : 3));
	}

	private *tree(start: MessageRow, depth: number) {
		let root = start;
		const ancestors = new Set([root.message_id]);
		while (ancestors.size <= depth && root.reply_to_msg && root.reply_to_channel && !ancestors.has(root.reply_to_msg)) {
			const parent = this.anchor(root.reply_to_channel, root.reply_to_msg);
			if (!parent) break;
			root = parent;
			ancestors.add(root.message_id);
		}
		const seen = new Set([root.message_id]);
		let frontier: KeyRow[] = [root];
		for (let level = 0; level < depth && frontier.length; level++) {
			const children: KeyRow[] = [];
			for (const node of frontier) {
				for (const child of this.rows("reply_to_msg = ? AND reply_to_channel = ?", [node.message_id, node.channel_id])) {
					if (seen.has(child.message_id)) continue;
					seen.add(child.message_id);
					children.push(child);
				}
			}
			frontier = children;
		}
		yield* [...seen].sort(numericOrder);
	}

	private *select(selector: ContextSelector): Generator<bigint> {
		switch (selector.kind) {
			case "message":
			case "around": {
				const ref = parseDiscordRef(selector.ref);
				if (ref?.kind !== "message") return;
				const center = this.anchor(ref.channelId, ref.messageId);
				if (!center) return;
				if (selector.kind === "message") yield center.message_id;
				else yield* this.around(center, selector);
				return;
			}
			case "range": {
				const a = parseDiscordRef(selector.from), b = parseDiscordRef(selector.to);
				if (a?.kind !== "message" || b?.kind !== "message") throw new Error("Range selector requires two Discord message refs or URLs");
				if (a.channelId !== b.channelId) throw new Error("Range endpoints must belong to the same Discord channel or thread");
				const bounds = [a.messageId, b.messageId].sort(numericOrder);
				for (const row of this.rows("channel_id = ? AND message_id BETWEEN ? AND ?", [a.channelId, ...bounds])) yield row.message_id;
				return;
			}
			case "channel":
			case "guild":
				yield* this.timeline(selector);
				return;
			case "reply_tree": {
				const root = this.anchor(selector.channelId, selector.messageId);
				if (root) yield* this.tree(root, selector.maxDepth ?? 32);
				return;
			}
			case "subtract":
				yield* mergeIds(this.union(selector.include), this.union(selector.exclude), "subtract");
		}
	}
}

function selectedMessages(store: DiscordStore, gate: ReadGate, ids: Iterable<bigint>, limit: number,
	options: { includeEdits?: boolean; includeLinks?: boolean }) {
	const selected: bigint[] = [];
	let truncated = false;
	for (const id of ids) {
		if (selected.length >= limit) { truncated = true; break; }
		selected.push(id);
	}
	const rows: MessageRow[] = [];
	for (let i = 0; i < selected.length; i += 400) {
		const chunk = selected.slice(i, i + 400);
		rows.push(...store.db.query<MessageRow, bigint[]>(
			`SELECT * FROM messages WHERE message_id IN (${chunk.map(() => "?").join(",")}) ORDER BY message_id`,
		).all(...chunk));
	}
	return { messages: hydrateMessages(store, gate, rows, options), truncated };
}

export function resolveContextSet(
	store: DiscordStore,
	ctx: ReadContext,
	selectors: readonly ContextSelector[],
	opts: { maxMessages?: number; includeEdits?: boolean; includeLinks?: boolean } = {},
): ResolvedContextSet {
	const gate = new ReadGate(store, ctx);
	const ordered = new ContextSelection(store, gate).union(selectors);
	const { messages, truncated } = selectedMessages(store, gate, ordered, opts.maxMessages ?? 1000, opts);
	const channelsTouched = [...new Set(messages.map(m => m.channelId))];
	const totalWords = messages.reduce((sum, m) => sum + m.wordCount, 0);
	return { messages, channelsTouched, totalWords, truncated };
}

export type ConversationCluster = {
	rootMessageId: bigint;
	startedAt: string;
	endedAt: string;
	messageCount: number;
	authorIds: bigint[];
	spawnedThreads: Array<{ threadId: bigint; name: string | null; messageCount: number }>;
	urls: string[];
	messages: HydratedMessage[];
};

export function conversationForest(
	store: DiscordStore,
	ctx: ReadContext,
	channelId: bigint,
	opts: { afterMs?: number; beforeMs?: number; limit?: number; sameAuthorBurstMs?: number } = {},
): ConversationCluster[] {
	const gate = new ReadGate(store, ctx);
	if (!gate.canReadChannel(channelId)) return [];

	const limit = opts.limit ?? 500;
	const burstMs = opts.sameAuthorBurstMs ?? 2 * 60_000;
	const idsInWindow = new ContextSelection(store, gate).timeline({ ...opts, kind: "channel", channelId }, true);
	const { messages } = selectedMessages(store, gate, idsInWindow, limit, { includeLinks: true });
	if (messages.length === 0) return [];

	const idxById = new Map<bigint, number>();
	messages.forEach((m, i) => idxById.set(m.messageId, i));

	const parent = messages.map((_, i) => i);
	const find = (x: number): number => (parent[x] === x ? x : (parent[x] = find(parent[x]!)));
	const union = (a: number, b: number) => {
		const ra = find(a), rb = find(b);
		if (ra !== rb) {
			if (ra < rb) parent[rb] = ra;
			else parent[ra] = rb;
		}
	};

	const explicitlyLinked = new Set<number>();

	for (let i = 0; i < messages.length; i++) {
		const m = messages[i]!;
		if (m.replyTo) {
			const targetIdx = idxById.get(m.replyTo.messageId);
			if (targetIdx !== undefined) {
				union(i, targetIdx);
				explicitlyLinked.add(i);
			}
		}
	}

	const ids = messages.map((m) => m.messageId);
	for (let k = 0; k < ids.length; k += 400) {
		const chunk = ids.slice(k, k + 400);
		const cites = store.db.query<{ source_message_id: bigint; target_message_id: bigint }, bigint[]>(
			`SELECT source_message_id, target_message_id FROM citations WHERE source_channel_id = ? AND source_message_id IN (${chunk.map(() => "?").join(",")})`,
		).all(channelId, ...chunk);
		for (const c of cites) {
			const si = idxById.get(c.source_message_id);
			const ti = idxById.get(c.target_message_id);
			if (si !== undefined && ti !== undefined) {
				union(si, ti);
				explicitlyLinked.add(si);
			}
		}
	}

	const lastByAuthor = new Map<bigint, { idx: number; sentMs: number }>();
	for (let i = 0; i < messages.length; i++) {
		const m = messages[i]!;
		if (m.authorId === null) continue;
		const prev = lastByAuthor.get(m.authorId);
		if (prev && !explicitlyLinked.has(i) && (m.sentAtMs - prev.sentMs) <= burstMs) {
			union(prev.idx, i);
		}
		lastByAuthor.set(m.authorId, { idx: i, sentMs: m.sentAtMs });
	}

	const spawnedByMsg = new Map<bigint, Array<{ threadId: bigint; name: string | null; messageCount: number }>>();
	const threadRows = store.db.query<Parameters<typeof buildPlaceSummary>[2], [bigint]>(
		"SELECT channel_id, guild_id, channel_type, parent_id, name, topic, owner_id, starter_message_id, starter_author_id, archived, create_ms, msg_count, deleted_count, thread_count, first_msg_id, last_msg_id FROM channels WHERE parent_id = ? AND starter_message_id IS NOT NULL AND deleted = 0",
	).iterate(channelId);
	for (const tr of threadRows) {
		if (tr.starter_message_id === null || !idxById.has(tr.starter_message_id) || !gate.canReadChannel(tr.channel_id, tr.guild_id)) continue;
		const summary = buildPlaceSummary(store, gate, tr);
		let list = spawnedByMsg.get(tr.starter_message_id);
		if (!list) spawnedByMsg.set(tr.starter_message_id, list = []);
		list.push({ threadId: summary.channelId, name: summary.name, messageCount: summary.messageCount });
	}

	const groups = new Map<number, HydratedMessage[]>();
	for (let i = 0; i < messages.length; i++) {
		const r = find(i);
		let list = groups.get(r);
		if (!list) groups.set(r, list = []);
		list.push(messages[i]!);
	}

	const clusters: ConversationCluster[] = [];
	for (const msgs of groups.values()) {
		const authors = [...new Set(msgs.map((m) => m.authorId).filter((a): a is bigint => a !== null))];
		const urls = [...new Set(msgs.flatMap((m) => (m.links ?? []).map((l) => l.urlKey)))];
		const spawned = msgs.flatMap((m) => spawnedByMsg.get(m.messageId) ?? []);
		clusters.push({
			rootMessageId: msgs[0]!.messageId,
			startedAt: msgs[0]!.sentAt,
			endedAt: msgs.at(-1)!.sentAt,
			messageCount: msgs.length,
			authorIds: authors,
			spawnedThreads: spawned,
			urls,
			messages: msgs,
		});
	}

	clusters.sort((a, b) => (a.rootMessageId < b.rootMessageId ? -1 : a.rootMessageId > b.rootMessageId ? 1 : 0));
	return clusters;
}
