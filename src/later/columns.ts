import {
	closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, renameSync,
	rmSync, statSync, writeFileSync, writeSync, type BigIntStats,
} from "node:fs";
import { hydrateMessages, ReadGate, type HydratedMessage, type ReadContext } from "../query.ts";
import { MessageFlags, snowflakeToMs } from "../snowflake.ts";
import { DiscordStore, MessageState } from "../store.ts";

export const COLUMN_RECORD_BYTES = 32;

export function packColumnFlags(input: {
	state: number;
	messageType: number;
	hasAttachment: boolean;
	hasUrl: boolean;
	hasForward: boolean;
	pinned: boolean;
	hasThread: boolean;
	isVoice: boolean;
	edited: boolean;
	mentionEveryone: boolean;
	wordCount: number;
}): number {
	const state = input.state & 0x3;
	const msgType = Math.min(63, Math.max(0, input.messageType)) & 0x3f;
	const bits =
		state
		| (msgType << 2)
		| (input.hasAttachment ? 1 << 8 : 0)
		| (input.hasUrl ? 1 << 9 : 0)
		| (input.hasForward ? 1 << 10 : 0)
		| (input.pinned ? 1 << 11 : 0)
		| (input.hasThread ? 1 << 12 : 0)
		| (input.isVoice ? 1 << 13 : 0)
		| (input.edited ? 1 << 14 : 0)
		| (input.mentionEveryone ? 1 << 15 : 0)
		| ((Math.min(65535, Math.max(0, input.wordCount)) & 0xffff) << 16);
	return bits >>> 0;
}

export function encodeColumnRecord(
	buf: Uint8Array,
	byteOffset: number,
	messageId: bigint,
	channelId: bigint,
	authorId: bigint,
	replyMarker: number,
	packedFlags: number,
): void {
	const view = new DataView(buf.buffer, buf.byteOffset + byteOffset, COLUMN_RECORD_BYTES);
	view.setBigUint64(0, messageId, true);
	view.setBigUint64(8, channelId, true);
	view.setBigUint64(16, authorId, true);
	view.setInt32(24, replyMarker, true);
	view.setUint32(28, packedFlags >>> 0, true);
}

function requireRebuild(): never {
	throw new Error("Projection changed or unavailable. Rebuild the column index from the current store.");
}

function storeRevision(store: DiscordStore): string {
	return store.db.query<{ value: string }, []>("SELECT value FROM meta WHERE key = 'store_revision'").get()?.value ?? requireRebuild();
}

function fileVersion(stat: BigIntStats): string {
	return [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join(":");
}

function checkChunkSize(size: number): void {
	if (!Number.isSafeInteger(size) || size < 1) throw new RangeError("Expected a positive column chunk size");
}

export class ColumnarIndex {
	readonly path: string | null;
	private slotCount = 0;
	private revision?: string;
	private fileVersion?: string;
	private memBuf: Uint8Array = new Uint8Array(0);

	constructor(path: string | null = null) {
		this.path = path;
		if (path && existsSync(path)) {
			this.slotCount = Math.floor(statSync(path).size / COLUMN_RECORD_BYTES);
			if (existsSync(path + ".meta")) {
				[this.revision, this.fileVersion] = readFileSync(path + ".meta", "utf8").split("\n");
			}
		}
	}

	assertCurrent(store: DiscordStore, expected = this.revision): string {
		if (!expected || this.revision !== expected || expected !== storeRevision(store)) requireRebuild();
		if (this.path && (!existsSync(this.path) || fileVersion(statSync(this.path, { bigint: true })) !== this.fileVersion)) requireRebuild();
		return expected;
	}

	get count(): number {
		return this.slotCount;
	}

	byteSize(): number {
		if (this.path) return existsSync(this.path) ? statSync(this.path).size : 0;
		return this.slotCount * COLUMN_RECORD_BYTES;
	}

	buildFromStore(store: DiscordStore, chunkRows = 32768): number {
		checkChunkSize(chunkRows);
		const revision = storeRevision(store);
		const buf = Buffer.allocUnsafe(chunkRows * COLUMN_RECORD_BYTES);
		const temp = this.path ? this.path + "." + crypto.randomUUID() + ".tmp" : null;
		const fd = temp ? openSync(temp, "wx", 0o600) : null;
		const memChunks: Buffer[] = [];
		let total = 0;
		let cursor = -1n;

		try {
			while (true) {
				const rows = store.db.query<{
					message_id: bigint;
					channel_id: bigint;
					author_id: bigint | null;
					webhook_id: bigint | null;
					reply_to_msg: bigint | null;
					forward_origin_msg: bigint | null;
					state: bigint;
					message_type: bigint;
					flags: bigint;
					pinned: bigint;
					mention_everyone: bigint;
					word_count: bigint;
					attachment_count: bigint;
					url_count: bigint;
					current_rev: bigint;
					edited_ms: bigint | null;
				}, [bigint, bigint]>(`
					SELECT message_id, channel_id, author_id, webhook_id, reply_to_msg, forward_origin_msg,
						state, message_type, flags, pinned, mention_everyone,
						word_count, attachment_count, url_count, current_rev, edited_ms
					FROM messages INDEXED BY idx_msg_id
					WHERE message_id > ?
					ORDER BY message_id ASC
					LIMIT ?
				`).all(cursor, BigInt(chunkRows));

				if (rows.length === 0) break;
				for (let i = 0; i < rows.length; i++) {
					const r = rows[i]!;
					if (Number(r.state) !== MessageState.LIVE) {
						encodeColumnRecord(buf, i * COLUMN_RECORD_BYTES, 0n, 0n, 0n, -1, Number(r.state));
						continue;
					}
					const flags = Number(r.flags);
					const packed = packColumnFlags({
						state: Number(r.state),
						messageType: Number(r.message_type),
						hasAttachment: Number(r.attachment_count) > 0,
						hasUrl: Number(r.url_count) > 0,
						hasForward: r.forward_origin_msg !== null || (flags & MessageFlags.HAS_SNAPSHOT) !== 0,
						pinned: Number(r.pinned) === 1,
						hasThread: (flags & MessageFlags.HAS_THREAD) !== 0,
						isVoice: (flags & MessageFlags.IS_VOICE_MESSAGE) !== 0,
						edited: r.edited_ms !== null || Number(r.current_rev) > 0,
						mentionEveryone: Number(r.mention_everyone) === 1,
						wordCount: Number(r.word_count),
					});
					const authorKind = r.webhook_id === null ? 1 : 2;
					const replyMarker = r.reply_to_msg === null ? -authorKind : authorKind;
					encodeColumnRecord(buf, i * COLUMN_RECORD_BYTES, r.message_id, r.channel_id, r.author_id ?? 0n, replyMarker, packed);
				}
				const bytes = rows.length * COLUMN_RECORD_BYTES;
				if (fd !== null) {
					if (writeSync(fd, buf, 0, bytes, total * COLUMN_RECORD_BYTES) !== bytes) requireRebuild();
				} else {
					memChunks.push(Buffer.from(buf.subarray(0, bytes)));
				}
				total += rows.length;
				cursor = rows[rows.length - 1]!.message_id;
				if (rows.length < chunkRows) break;
			}
			if (revision !== storeRevision(store)) requireRebuild();
			if (this.path && temp && fd !== null) {
				renameSync(temp, this.path);
				const version = fileVersion(fstatSync(fd, { bigint: true }));
				writeFileSync(temp + ".meta", revision + "\n" + version, { flag: "wx", mode: 0o600 });
				renameSync(temp + ".meta", this.path + ".meta");
				this.fileVersion = version;
			} else {
				this.memBuf = Buffer.concat(memChunks);
			}
			this.revision = revision;
			this.slotCount = total;
			return total;
		} finally {
			if (fd !== null) closeSync(fd);
			if (temp) {
				rmSync(temp, { force: true });
				rmSync(temp + ".meta", { force: true });
			}
		}
	}

	forEachChunk(fn: (chunk: Uint8Array, startSlot: number, count: number) => void, chunkSlots = 32768): void {
		checkChunkSize(chunkSlots);
		const fd = this.path ? openSync(this.path, "r") : null;
		try {
			if (fd !== null && fileVersion(fstatSync(fd, { bigint: true })) !== this.fileVersion) requireRebuild();
			const buf = fd === null ? this.memBuf : Buffer.allocUnsafe(chunkSlots * COLUMN_RECORD_BYTES);
			for (let slot = 0; slot < this.slotCount; slot += chunkSlots) {
				const count = Math.min(chunkSlots, this.slotCount - slot);
				const bytes = count * COLUMN_RECORD_BYTES;
				const offset = slot * COLUMN_RECORD_BYTES;
				if (fd !== null && readSync(fd, buf, 0, bytes, offset) !== bytes) requireRebuild();
				const start = fd === null ? offset : 0;
				fn(buf.subarray(start, start + bytes), slot, count);
			}
		} finally {
			if (fd !== null) closeSync(fd);
		}
	}
}

export type VisibilityBitset = {
	slotCount: number;
	visibleCount: number;
	bits: Uint32Array;
	has(slot: number): boolean;
};

export type ColumnRecordVisitor = (
	slot: number,
	messageId: bigint,
	channelId: bigint,
	authorId: bigint,
	hasReply: boolean,
	packedFlags: number,
	wordCount: number,
) => void;

export function buildVisibilityBitset(store: DiscordStore, columns: ColumnarIndex, ctx: ReadContext): VisibilityBitset {
	columns.assertCurrent(store);
	const gate = new ReadGate(store, ctx);
	const slotCount = columns.count;
	const bits = new Uint32Array((slotCount + 31) >>> 5);
	if (!gate.isValid) {
		return { slotCount, visibleCount: 0, bits, has: () => false };
	}
	let visibleCount = 0;

	const chGuild = new Map<bigint, bigint | null>();
	for (const r of store.db.query<{ channel_id: bigint; guild_id: bigint | null }, []>("SELECT channel_id, guild_id FROM channels").all()) {
		chGuild.set(r.channel_id, r.guild_id);
	}

	columns.forEachChunk((chunk, startSlot, count) => {
		const view = new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength);
		for (let i = 0; i < count; i++) {
			const off = i * COLUMN_RECORD_BYTES;
			const packed = view.getUint32(off + 28, true);
			if ((packed & 0x3) !== MessageState.LIVE) continue;

			const chId = view.getBigUint64(off + 8, true);
			const guildId = chGuild.get(chId);
			if (guildId === undefined) continue;
			const authId = view.getBigUint64(off + 16, true);
			const webhook = Math.abs(view.getInt32(off + 24, true)) === 2;
			const row = {
				channel_id: chId, guild_id: guildId, author_id: authId === 0n ? null : authId,
				webhook_id: webhook ? 0n : null, state: BigInt(MessageState.LIVE), body_zstd: null,
			};
			if (gate.messageDisposition(row) !== "full") continue;

			const slot = startSlot + i;
			bits[slot >>> 5]! |= 1 << (slot & 31);
			visibleCount++;
		}
	});

	columns.assertCurrent(store);
	return {
		slotCount,
		visibleCount,
		bits,
		has(slot: number): boolean {
			return slot >= 0 && slot < slotCount && ((bits[slot >>> 5]! >>> (slot & 31)) & 1) === 1;
		},
	};
}

/** Streams all visible live messages from the 32B packed columnar index in bounded memory. */
export function scanVisibleColumns(store: DiscordStore, columns: ColumnarIndex, ctx: ReadContext, visitor: ColumnRecordVisitor): number {
	const revision = columns.assertCurrent(store);
	const bitset = buildVisibilityBitset(store, columns, ctx);
	let visited = 0;
	columns.forEachChunk((chunk, startSlot, count) => {
		const view = new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength);
		for (let i = 0; i < count; i++) {
			const slot = startSlot + i;
			if (((bitset.bits[slot >>> 5]! >>> (slot & 31)) & 1) === 0) continue;
			const off = i * COLUMN_RECORD_BYTES;
			const msgId = view.getBigUint64(off, true);
			const chId = view.getBigUint64(off + 8, true);
			const authId = view.getBigUint64(off + 16, true);
			const hasReply = view.getInt32(off + 24, true) >= 0;
			const packed = view.getUint32(off + 28, true);
			const packedWords = packed >>> 16;
			const wordCount = packedWords === 65535
				? Number(store.db.query<{ word_count: bigint }, [bigint]>("SELECT word_count FROM messages WHERE message_id = ?").get(msgId)?.word_count ?? requireRebuild())
				: packedWords;
			visitor(slot, msgId, chId, authId, hasReply, packed, wordCount);
			visited++;
		}
	});
	columns.assertCurrent(store, revision);
	return visited;
}

export type DecisionFeature = {
	slot: number;
	messageId: bigint;
	channelId: bigint;
	authorId: bigint;
	sentAtMs: number;
	hasReply: boolean;
	hasAttachment: boolean;
	hasUrl: boolean;
	hasForward: boolean;
	pinned: boolean;
	hasThread: boolean;
	isVoice: boolean;
	edited: boolean;
	wordCount: number;
};

export type DecisionBatchResult = {
	scannedVisible: number;
	candidatesMatched: number;
	selected: Array<{ score: number; message: HydratedMessage }>;
	totalWords: number;
	budgetExhausted: boolean;
};

export function selectForDecisionModel(
	store: DiscordStore,
	columns: ColumnarIndex,
	ctx: ReadContext,
	scoreFn: (feat: DecisionFeature) => number,
	budget: { maxMessages: number; maxWords: number; minScore?: number },
): DecisionBatchResult {
	if (![budget.maxMessages, budget.maxWords].every(n => Number.isSafeInteger(n) && n >= 0)) {
		throw new RangeError("Message and word budgets must be nonnegative integers");
	}
	const minScore = budget.minScore ?? 0;
	const keepCap = Math.max(budget.maxMessages * 4, 256);
	type Candidate = { score: number; messageId: bigint; wordCount: number };
	let top: Candidate[] = [];
	let floorScore = minScore;
	let scannedVisible = 0;
	let candidatesMatched = 0;

	const compareDesc = (a: Candidate, b: Candidate) =>
		(b.score - a.score) || (a.messageId < b.messageId ? 1 : a.messageId > b.messageId ? -1 : 0);

	scanVisibleColumns(store, columns, ctx, (slot, messageId, channelId, authorId, hasReply, packed, wordCount) => {
		scannedVisible++;
		const score = scoreFn({
			slot,
			messageId,
			channelId,
			authorId,
			sentAtMs: snowflakeToMs(messageId),
			hasReply,
			hasAttachment: (packed & (1 << 8)) !== 0,
			hasUrl: (packed & (1 << 9)) !== 0,
			hasForward: (packed & (1 << 10)) !== 0,
			pinned: (packed & (1 << 11)) !== 0,
			hasThread: (packed & (1 << 12)) !== 0,
			isVoice: (packed & (1 << 13)) !== 0,
			edited: (packed & (1 << 14)) !== 0,
			wordCount,
		});
		if (!Number.isFinite(score) || score <= minScore) return;
		candidatesMatched++;
		if (!budget.maxMessages || !budget.maxWords || wordCount > budget.maxWords) return;
		if (top.length >= keepCap && score < floorScore) return;
		top.push({ score, messageId, wordCount });
		if (top.length >= keepCap * 2) {
			top.sort(compareDesc);
			top = top.slice(0, keepCap);
			floorScore = top[top.length - 1]!.score;
		}
	});

	top.sort(compareDesc);
	if (top.length > keepCap) top = top.slice(0, keepCap);

	const picked: Candidate[] = [];
	let totalWords = 0;
	for (const item of top) {
		if (picked.length >= budget.maxMessages) break;
		if (totalWords + item.wordCount > budget.maxWords) continue;
		picked.push(item);
		totalWords += item.wordCount;
	}
	if (!picked.length) {
		return { scannedVisible, candidatesMatched, selected: [], totalWords: 0, budgetExhausted: candidatesMatched > 0 };
	}

	const gate = new ReadGate(store, ctx);
	type Row = Parameters<typeof hydrateMessages>[2][number];
	const rows: Row[] = [];
	for (let i = 0; i < picked.length; i += 400) {
		const chunk = picked.slice(i, i + 400).map((p) => p.messageId);
		rows.push(...store.db.query<Row, bigint[]>(
			`SELECT * FROM messages WHERE message_id IN (${chunk.map(() => "?").join(",")})`,
		).all(...chunk));
	}
	const hydrated = hydrateMessages(store, gate, rows);
	columns.assertCurrent(store);
	const byId = new Map(hydrated.map((m) => [m.messageId, m]));
	const selected: Array<{ score: number; message: HydratedMessage }> = [];
	totalWords = 0;
	for (const p of picked) {
		const m = byId.get(p.messageId);
		if (!m || totalWords + m.wordCount > budget.maxWords) continue;
		selected.push({ score: p.score, message: m });
		totalWords += m.wordCount;
	}
	return { scannedVisible, candidatesMatched, selected, totalWords, budgetExhausted: candidatesMatched > selected.length };
}

export type ChannelPulseMetrics = {
	channelId: bigint;
	messages: number;
	totalWords: number;
	replyRate: number;
	urlRate: number;
	attachmentRate: number;
	editRate: number;
	threadSpawnRate: number;
	uniqueAuthors: number;
	firstMs: number;
	lastMs: number;
};

/** Pure structural feature extraction over the 32B columnar index — zero JSON, zero text reads. */
export function computeChannelPulse(store: DiscordStore, columns: ColumnarIndex, ctx: ReadContext): ChannelPulseMetrics[] {
	type Acc = {
		msgs: number; words: number; replies: number; urls: number; atts: number; edits: number; threads: number;
		authors: Set<bigint>; firstMs: number; lastMs: number;
	};
	const byChannel = new Map<bigint, Acc>();

	scanVisibleColumns(store, columns, ctx, (_slot, msgId, chId, authId, hasReply, packed, words) => {
		let acc = byChannel.get(chId);
		if (!acc) {
			acc = { msgs: 0, words: 0, replies: 0, urls: 0, atts: 0, edits: 0, threads: 0, authors: new Set(), firstMs: Number.POSITIVE_INFINITY, lastMs: 0 };
			byChannel.set(chId, acc);
		}
		acc.msgs++;
		acc.words += words;
		if (hasReply) acc.replies++;
		if ((packed & (1 << 8)) !== 0) acc.atts++;
		if ((packed & (1 << 9)) !== 0) acc.urls++;
		if ((packed & (1 << 12)) !== 0) acc.threads++;
		if ((packed & (1 << 14)) !== 0) acc.edits++;
		if (authId !== 0n) acc.authors.add(authId);
		const ms = snowflakeToMs(msgId);
		if (ms < acc.firstMs) acc.firstMs = ms;
		if (ms > acc.lastMs) acc.lastMs = ms;
	});

	return [...byChannel.entries()]
		.map(([channelId, a]): ChannelPulseMetrics => ({
			channelId,
			messages: a.msgs,
			totalWords: a.words,
			replyRate: a.replies / a.msgs,
			urlRate: a.urls / a.msgs,
			attachmentRate: a.atts / a.msgs,
			editRate: a.edits / a.msgs,
			threadSpawnRate: a.threads / a.msgs,
			uniqueAuthors: a.authors.size,
			firstMs: a.firstMs,
			lastMs: a.lastMs,
		}))
		.sort((a, b) => b.messages - a.messages);
}
