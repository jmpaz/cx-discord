import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	AttachmentMediaStore,
	buildVisibilityBitset,
	ColumnarIndex,
	computeChannelPulse,
	conversationForest,
	resolveContextSet,
	scanVisibleColumns,
	selectForDecisionModel,
} from "../src/later/index.ts";
import { createManifestOwnerGrant, createManifestOwnerReadContext } from "../src/query.ts";
import { ChannelType, makeSnowflake, MessageFlags, MessageType } from "../src/snowflake.ts";
import { DiscordStore } from "../src/store.ts";
import { WIRE_SCHEMA } from "../src/wire.ts";

describe("optional [LATER] extensions over core DiscordStore", () => {
	const testGrant = createManifestOwnerGrant("test-later");
	const testCtx = (excludedAccounts = new Set<bigint>()) => createManifestOwnerReadContext({
		grant: testGrant,
		principalUserId: 1n,
		allowedGuilds: new Set([100n]),
		allowDms: true,
		enforcePermissions: false,
		excludedAccounts,
	});

	test("resolveContextSet resolves ranges, thought packets, channels with/without threads, reply trees, and set subtraction", () => {
		const store = new DiscordStore(":memory:");
		const t0 = Date.UTC(2026, 6, 1, 10, 0, 0);
		const w = { id: "bot:100", kind: "bot_gateway" as const, mode: "live" as const };
		const id = (min: number, seq: number) => makeSnowflake(t0 + min * 60_000, seq).toString();

		const m1 = id(0, 1);
		const m2 = id(2, 2);
		const m3 = id(4, 3);
		const m4 = id(40, 4);
		const m5 = id(41, 5);
		const mt1 = id(10, 6);

		store.ingestBatch({
			schema: WIRE_SCHEMA,
			witness: w,
			events: [
				{ kind: "guild_upsert", id: "100", name: "Lab", owner_id: "1", observed_at_ms: t0 },
				{ kind: "channel_upsert", id: "200", guild_id: "100", channel_type: ChannelType.GUILD_TEXT, name: "main", observed_at_ms: t0 },
				{ kind: "channel_upsert", id: "201", guild_id: "100", channel_type: ChannelType.PUBLIC_THREAD, parent_id: "200", name: "deep-dive", starter_message_id: m2, observed_at_ms: t0 },
				{ kind: "message_upsert", id: m1, channel_id: "200", guild_id: "100", author_id: "1", message_type: 0, sent_at_ms: t0, content: "topic start", observed_at_ms: t0 },
				{ kind: "message_upsert", id: m2, channel_id: "200", guild_id: "100", author_id: "2", message_type: 0, flags: MessageFlags.HAS_THREAD, sent_at_ms: t0 + 120_000, content: "branching thread", observed_at_ms: t0 + 120_000 },
				{ kind: "message_upsert", id: m3, channel_id: "200", guild_id: "100", author_id: "1", message_type: MessageType.REPLY, sent_at_ms: t0 + 240_000, content: "reply one", reference: { kind: "reply", guild_id: "100", channel_id: "200", message_id: m1 }, observed_at_ms: t0 + 240_000 },
				{ kind: "message_upsert", id: m4, channel_id: "200", guild_id: "100", author_id: "3", message_type: 0, sent_at_ms: t0 + 40 * 60_000, content: "unrelated later note", observed_at_ms: t0 + 40 * 60_000 },
				{ kind: "message_upsert", id: m5, channel_id: "200", guild_id: "100", author_id: "2", message_type: MessageType.REPLY, sent_at_ms: t0 + 41 * 60_000, content: "late reply to reply one", reference: { kind: "reply", guild_id: "100", channel_id: "200", message_id: m3 }, observed_at_ms: t0 + 41 * 60_000 },
				{ kind: "message_upsert", id: mt1, channel_id: "201", guild_id: "100", author_id: "2", message_type: 0, sent_at_ms: t0 + 10 * 60_000, content: "inside thread", observed_at_ms: t0 + 10 * 60_000 },
			],
		});

		const ctx = testCtx();
		const range = resolveContextSet(store, ctx, [{
			kind: "range",
			from: `https://discord.com/channels/100/200/${m1}`,
			to: `https://discord.com/channels/100/200/${m3}`,
		}]);
		expect(range.messages.map((x) => x.messageId.toString())).toEqual([m1, m2, m3]);

		const packet = resolveContextSet(store, ctx, [{ kind: "around", ref: `discord:message:200:${m2}`, gapMinutes: 15 }]);
		expect(packet.messages.map((x) => x.messageId.toString())).toEqual([m1, m2, m3]);

		const tree = resolveContextSet(store, ctx, [{ kind: "reply_tree", channelId: 200n, messageId: BigInt(m5) }]);
		expect(tree.messages.map((x) => x.messageId.toString())).toEqual([m1, m3, m5]);

		const withThreads = resolveContextSet(store, ctx, [{ kind: "channel", channelId: 200n, threads: "include" }]);
		expect(withThreads.messages).toHaveLength(6);
		const withoutM4 = resolveContextSet(store, ctx, [{
			kind: "subtract",
			include: [{ kind: "channel", channelId: 200n, threads: "exclude" }],
			exclude: [{ kind: "message", ref: `discord:message:200:${m4}` }],
		}]);
		expect(withoutM4.messages.map((x) => x.messageId.toString())).toEqual([m1, m2, m3, m5]);
		store.close();
	});

	test("conversationForest untangles interleaved topics in a busy channel", () => {
		const store = new DiscordStore(":memory:");
		const t0 = Date.UTC(2026, 6, 2, 12, 0, 0);
		const w = { id: "bot:100", kind: "bot_gateway" as const, mode: "live" as const };
		const id = (sec: number) => makeSnowflake(t0 + sec * 1000, sec).toString();

		const a1 = id(10), b1 = id(20), b2 = id(40), a2 = id(50), b3 = id(70), a3 = id(90);

		store.ingestBatch({
			schema: WIRE_SCHEMA,
			witness: w,
			events: [
				{ kind: "channel_upsert", id: "200", guild_id: "100", channel_type: ChannelType.GUILD_TEXT, name: "busy", observed_at_ms: t0 },
				{ kind: "channel_upsert", id: "201", guild_id: "100", channel_type: ChannelType.PUBLIC_THREAD, parent_id: "200", name: "topic-a-thread", starter_message_id: a1, observed_at_ms: t0 },
				{ kind: "message_upsert", id: a1, channel_id: "200", guild_id: "100", author_id: "1", message_type: 0, sent_at_ms: t0 + 10_000, content: "Topic A: storage layout https://example.org/a", observed_at_ms: t0 + 10_000 },
				{ kind: "message_upsert", id: b1, channel_id: "200", guild_id: "100", author_id: "2", message_type: 0, sent_at_ms: t0 + 20_000, content: "Topic B: dinner tonight?", observed_at_ms: t0 + 20_000 },
				{ kind: "message_upsert", id: b2, channel_id: "200", guild_id: "100", author_id: "2", message_type: 0, sent_at_ms: t0 + 40_000, content: "maybe ramen at 7", observed_at_ms: t0 + 40_000 },
				{ kind: "message_upsert", id: a2, channel_id: "200", guild_id: "100", author_id: "3", message_type: MessageType.REPLY, sent_at_ms: t0 + 50_000, content: "WITHOUT ROWID wins", reference: { kind: "reply", guild_id: "100", channel_id: "200", message_id: a1 }, observed_at_ms: t0 + 50_000 },
				{ kind: "message_upsert", id: b3, channel_id: "200", guild_id: "100", author_id: "1", message_type: MessageType.REPLY, sent_at_ms: t0 + 70_000, content: "count me in", reference: { kind: "reply", guild_id: "100", channel_id: "200", message_id: b1 }, observed_at_ms: t0 + 70_000 },
				{ kind: "message_upsert", id: a3, channel_id: "200", guild_id: "100", author_id: "1", message_type: 0, sent_at_ms: t0 + 90_000, content: `building on https://discord.com/channels/100/200/${a1}`, observed_at_ms: t0 + 90_000 },
			],
		});

		const clusters = conversationForest(store, testCtx(), 200n);
		expect(clusters).toHaveLength(2);
		expect(clusters[0]!.messages.map((m) => m.messageId.toString())).toEqual([a1, a2, a3]);
		expect(clusters[0]!.spawnedThreads).toHaveLength(1);
		expect(clusters[0]!.spawnedThreads[0]!.name).toBe("topic-a-thread");
		expect(clusters[0]!.urls).toContain("https://example.org/a");
		expect(clusters[1]!.messages.map((m) => m.messageId.toString())).toEqual([b1, b2, b3]);
		store.close();
	});

	test("ColumnarIndex + VisibilityBitset + selectForDecisionModel respect exclusions, withdrawals, and cost bounds", () => {
		const dir = mkdtempSync(join(tmpdir(), "discord-shape-cols-"));
		try {
			const store = new DiscordStore(join(dir, "core.db"));
			const t0 = Date.UTC(2026, 6, 3, 12, 0, 0);
			const w = { id: "bot:100", kind: "bot_gateway" as const, mode: "live" as const };
			const events = [
				{ kind: "guild_upsert" as const, id: "100", name: "G", owner_id: "1", observed_at_ms: t0 },
				{ kind: "channel_upsert" as const, id: "200", guild_id: "100", channel_type: ChannelType.GUILD_TEXT, name: "c1", observed_at_ms: t0 },
				...Array.from({ length: 20 }, (_, i) => ({
					kind: "message_upsert" as const,
					id: makeSnowflake(t0 + i * 1000, i).toString(),
					channel_id: "200",
					guild_id: "100",
					author_id: String((i % 4) + 1),
					message_type: 0,
					sent_at_ms: t0 + i * 1000,
					content: i % 2 === 0 ? `note ${i} with link https://example.org/${i}` : `plain short message ${i}`,
					...(i === 0 ? { attachments: [{ id: "9001", filename: "btree.png", content_type: "image/png" }] } : {}),
					observed_at_ms: t0 + i * 1000,
				})),
			];
			store.ingestBatch({ schema: WIRE_SCHEMA, witness: w, events });

			// Withdraw author 4 (5 messages)
			store.withdrawAuthor(100n, 4n, t0 + 99_000);

			// Materialize standalone 32B columnar sidecar on disk
			const cols = new ColumnarIndex(join(dir, "core.cols"));
			expect(cols.buildFromStore(store)).toBe(20);
			expect(cols.byteSize()).toBe(20 * 32);

			// Exclude author 3 at read time (5 messages) -> 10 visible remain!
			const ctx = testCtx(new Set([3n]));
			const bs = buildVisibilityBitset(store, cols, ctx);
			expect(bs.slotCount).toBe(20);
			expect(bs.visibleCount).toBe(10);

			let seen = 0;
			scanVisibleColumns(store, cols, ctx, (_slot, _id, _ch, authId) => {
				expect(authId).not.toBe(3n);
				expect(authId).not.toBe(4n);
				seen++;
			});
			expect(seen).toBe(10);

			const pulse = computeChannelPulse(store, cols, ctx);
			expect(pulse).toHaveLength(1);
			expect(pulse[0]!.messages).toBe(10);
			expect(pulse[0]!.uniqueAuthors).toBe(2);

			// Decision model selector with strict word/message cost bound
			const batch = selectForDecisionModel(
				store,
				cols,
				ctx,
				(f) => (f.hasUrl ? 10 : 1) + f.wordCount * 0.1,
				{ maxMessages: 3, maxWords: 20 },
			);
			expect(batch.scannedVisible).toBe(10);
			expect(batch.selected).toHaveLength(3);
			expect(batch.totalWords).toBeLessThanOrEqual(20);
			expect(batch.budgetExhausted).toBe(true);
			// Every selected message should be one of the high-scoring URL messages from allowed authors (1 or 2)
			for (const s of batch.selected) {
				expect(s.score).toBeGreaterThan(10);
				expect(s.message.authorId === 1n || s.message.authorId === 2n).toBe(true);
			}

			// Optional additive AttachmentMediaStore stays outside core, gates on live attachments, and auto-cascades on delete
			const media = new AttachmentMediaStore(store);
			expect(media.upsert({
				kind: "attachment_media",
				channel_id: "200",
				message_id: makeSnowflake(t0, 0).toString(),
				attachment_id: "9002",
				state: "retained",
				description: "missing attachment should be rejected",
				observed_at_ms: t0,
			})).toBe(false);
			expect(media.upsert({
				kind: "attachment_media",
				channel_id: "200",
				message_id: makeSnowflake(t0, 0).toString(),
				attachment_id: "9001",
				state: "retained",
				description: "diagram of B-tree layout",
				observed_at_ms: t0,
			})).toBe(true);
			expect(media.getForMessage(200n, makeSnowflake(t0, 0))).toHaveLength(1);
			store.ingestBatch({
				schema: WIRE_SCHEMA,
				witness: w,
				events: [{ kind: "message_delete", channel_id: "200", guild_id: "100", message_ids: [makeSnowflake(t0, 0).toString()], observed_at_ms: t0 + 100_000 }],
			});
			expect(media.getForMessage(200n, makeSnowflake(t0, 0))).toHaveLength(0);
			expect(media.purgeOrphaned()).toBe(0);

			store.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
