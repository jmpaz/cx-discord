import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createManifestOwnerGrant, createManifestOwnerReadContext, readContainer } from "../src/query.ts";
import { ChannelType, makeSnowflake, MessageFlags, MessageType } from "../src/snowflake.ts";
import { decompressBody, DiscordStore, MessageState, type StoredMessageBody } from "../src/store.ts";
import { WIRE_SCHEMA, type WireBatch } from "../src/wire.ts";

describe("DiscordStore core invariants", () => {
	test("merges bot and Vesktop witnesses into one message without duplicating revisions", () => {
		const store = new DiscordStore(":memory:");
		const t0 = Date.UTC(2026, 4, 10, 12, 0, 0);
		const msgId = makeSnowflake(t0, 1).toString();

		const botBatch: WireBatch = {
			schema: WIRE_SCHEMA,
			witness: { id: "bot:guild-100", kind: "bot_gateway", account_id: "900", mode: "live" },
			events: [
				{ kind: "guild_upsert", id: "100", name: "Atelier", owner_id: "7001", observed_at_ms: t0 },
				{ kind: "channel_upsert", id: "200", guild_id: "100", channel_type: ChannelType.GUILD_TEXT, name: "notes", observed_at_ms: t0 },
				{
					kind: "message_upsert",
					id: msgId,
					channel_id: "200",
					guild_id: "100",
					author_id: "7001",
					author: { id: "7001", username: "ada", global_name: "Ada" },
					message_type: MessageType.DEFAULT,
					sent_at_ms: t0,
					content: "Check https://example.org/spec?utm_source=chat",
					attachments: [{ id: "8001", filename: "diagram.png", content_type: "image/png", size: 4200, url: "https://cdn.discordapp.com/attachments/200/8001/diagram.png?ex=111&hm=aaa" }],
					observed_at_ms: t0 + 100,
				},
			],
		};

		const vesktopBatch: WireBatch = {
			schema: WIRE_SCHEMA,
			witness: { id: "vesktop:laptop:7001", kind: "client_vesktop", account_id: "7001", mode: "scroll" },
			events: [
				{
					kind: "message_upsert",
					id: msgId,
					channel_id: "200",
					guild_id: "100",
					author_id: "7001",
					message_type: MessageType.DEFAULT,
					sent_at_ms: t0,
					content: "Check https://example.org/spec?utm_source=chat",
					// Different expiring CDN signature — MUST deduplicate to same content_hash!
					attachments: [{ id: "8001", filename: "diagram.png", content_type: "image/png", size: 4200, url: "https://cdn.discordapp.com/attachments/200/8001/diagram.png?ex=999&hm=zzz" }],
					observed_at_ms: t0 + 5000,
				},
				{
					kind: "coverage_span",
					channel_id: "200",
					guild_id: "100",
					low_message_id: msgId,
					high_message_id: msgId,
					reaches_start: false,
					reaches_head: false,
					complete: true,
					reason: "scroll_window",
					observed_at_ms: t0 + 5000,
				},
			],
		};

		const r1 = store.ingestBatch(botBatch);
		const r2 = store.ingestBatch(vesktopBatch);
		expect(r1.messagesInserted).toBe(1);
		expect(r2.messagesDeduplicated).toBe(1);
		expect(r2.messagesEdited).toBe(0);

		const witnesses = store.db.query<{ n: bigint }, []>("SELECT COUNT(*) AS n FROM message_witnesses").get()!;
		expect(witnesses.n).toBe(2n);
		const revs = store.db.query<{ n: bigint }, []>("SELECT COUNT(*) AS n FROM message_revisions").get()!;
		expect(revs.n).toBe(0n); // single-revision message stored once in messages.body_zstd
		store.close();
	});

	test("preserves edit revision chain and merges partial message_patch embed unfurls without clobbering content", () => {
		const store = new DiscordStore(":memory:");
		const t0 = Date.UTC(2026, 4, 11, 12, 0, 0);
		const msgId = makeSnowflake(t0, 1).toString();
		const w = { id: "bot:100", kind: "bot_gateway" as const, mode: "live" as const };

		store.ingestBatch({
			schema: WIRE_SCHEMA,
			witness: w,
			events: [
				{
					kind: "message_upsert",
					id: msgId,
					channel_id: "200",
					guild_id: "100",
					author_id: "7001",
					message_type: MessageType.DEFAULT,
					sent_at_ms: t0,
					content: "first draft https://example.org/a",
					observed_at_ms: t0,
				},
				// Partial Gateway link-unfurl patch: ONLY embeds, NO content!
				{
					kind: "message_patch",
					id: msgId,
					channel_id: "200",
					guild_id: "100",
					embeds: [{ title: "Article A", url: "https://example.org/a" }],
					observed_at_ms: t0 + 2000,
				},
				// Author edit
				{
					kind: "message_patch",
					id: msgId,
					channel_id: "200",
					guild_id: "100",
					content: "revised draft https://example.org/a",
					edited_at_ms: t0 + 10_000,
					observed_at_ms: t0 + 10_050,
				},
			],
		});

		const row = store.db.query<{ current_rev: bigint; body_zstd: Uint8Array }, [bigint]>(
			"SELECT current_rev, body_zstd FROM messages WHERE message_id = ?",
		).get(BigInt(msgId))!;
		expect(row.current_rev).toBe(2n);
		const latest = decompressBody<StoredMessageBody>(row.body_zstd)!;
		expect(latest.content).toBe("revised draft https://example.org/a");
		expect(latest.embeds?.[0]?.title).toBe("Article A");

		const revRows = store.db.query<{ rev_seq: bigint; body_zstd: Uint8Array }, [bigint]>(
			"SELECT rev_seq, body_zstd FROM message_revisions WHERE message_id = ? ORDER BY rev_seq ASC",
		).all(BigInt(msgId));
		expect(revRows).toHaveLength(3);
		expect(decompressBody<StoredMessageBody>(revRows[0]!.body_zstd)!.content).toBe("first draft https://example.org/a");
		expect(decompressBody<StoredMessageBody>(revRows[1]!.body_zstd)!.embeds?.[0]?.title).toBe("Article A");
		expect(decompressBody<StoredMessageBody>(revRows[2]!.body_zstd)!.content).toBe("revised draft https://example.org/a");
		store.close();
	});

	test("hostile raw-disk canary scan proves 0 bytes survive anywhere on disk after withdrawal across multi-segment FTS5", () => {
		const dir = mkdtempSync(join(tmpdir(), "discord-shape-withdraw-"));
		try {
			const dbPath = join(dir, "discord.db");
			const store = new DiscordStore(dbPath);
			const t0 = Date.UTC(2026, 4, 12, 10, 0, 0);
			const w = { id: "bot:100", kind: "bot_gateway" as const, mode: "live" as const };

			const canaries = [
				"canaryorigtoken8811",
				"canaryedittoken8822",
				"canaryfwdsnaptoken8833",
				"canaryattfile8844.png",
				"canaryattalt8855",
				"canaryurlpass8866",
				"canarythreadtitle8877",
				"canaryinlinequote8888",
			];

			const msgWithdrawnId = makeSnowflake(t0, 1).toString();
			const msgReplyId = makeSnowflake(t0 + 10_000, 2).toString();
			const msgForwardId = makeSnowflake(t0 + 20_000, 3).toString();

			// Write initial batch with all 8 canaries for author 7007
			store.ingestBatch({
				schema: WIRE_SCHEMA,
				witness: w,
				events: [
					{ kind: "guild_upsert", id: "100", name: "Guild", owner_id: "7001", observed_at_ms: t0 },
					{ kind: "channel_upsert", id: "200", guild_id: "100", channel_type: ChannelType.GUILD_TEXT, name: "general", observed_at_ms: t0 },
					{
						kind: "channel_upsert",
						id: "201",
						guild_id: "100",
						channel_type: ChannelType.PUBLIC_THREAD,
						parent_id: "200",
						owner_id: "7007",
						name: canaries[6]!,
						observed_at_ms: t0,
					},
					{
						kind: "message_upsert",
						id: msgWithdrawnId,
						channel_id: "201",
						guild_id: "100",
						author_id: "7007",
						message_type: MessageType.DEFAULT,
						sent_at_ms: t0,
						content: `original ${canaries[0]} https://example.org/p7`,
						attachments: [{ id: "9001", filename: canaries[3]!, description: canaries[4]!, content_type: "image/png", size: 123 }],
						observed_at_ms: t0,
					},
					{
						kind: "message_patch",
						id: msgWithdrawnId,
						channel_id: "201",
						guild_id: "100",
						content: `edited ${canaries[1]} ${canaries[5]} https://example.org/p7`,
						edited_at_ms: t0 + 5000,
						observed_at_ms: t0 + 5000,
					},
					// Another user (7001) replies with an inline_quote fallback referencing 7007
					{
						kind: "message_upsert",
						id: msgReplyId,
						channel_id: "201",
						guild_id: "100",
						author_id: "7001",
						message_type: MessageType.REPLY,
						sent_at_ms: t0 + 10_000,
						content: "clean reply from ada",
						reference: { kind: "reply", guild_id: "100", channel_id: "201", message_id: msgWithdrawnId },
						inline_quote: {
							message_id: msgWithdrawnId,
							channel_id: "201",
							author_id: "7007",
							content: canaries[7]!,
							quoted: "whole",
						},
						observed_at_ms: t0 + 10_000,
					},
					// Another user (7001) forwards 7007's message
					{
						kind: "message_upsert",
						id: msgForwardId,
						channel_id: "200",
						guild_id: "100",
						author_id: "7001",
						message_type: MessageType.DEFAULT,
						flags: MessageFlags.HAS_SNAPSHOT,
						sent_at_ms: t0 + 20_000,
						content: "",
						reference: { kind: "forward", guild_id: "100", channel_id: "201", message_id: msgWithdrawnId },
						snapshots: [{
							index: 0,
							origin_guild_id: "100",
							origin_channel_id: "201",
							origin_message_id: msgWithdrawnId,
							origin_author_id: "7007",
							content: canaries[2]!,
						}],
						observed_at_ms: t0 + 20_000,
					},
				],
			});

			// Insert 10 additional batches (1000 filler msgs) to force multiple FTS5 B-tree segments!
			for (let b = 0; b < 10; b++) {
				const events = Array.from({ length: 100 }, (_, k) => {
					const idx = b * 100 + k + 1;
					const ts = t0 + 60_000 + idx * 1000;
					return {
						kind: "message_upsert" as const,
						id: makeSnowflake(ts, idx).toString(),
						channel_id: "200",
						guild_id: "100",
						author_id: "7001",
						message_type: MessageType.DEFAULT,
						sent_at_ms: ts,
						content: `filler discussion message ${idx} about storage architecture`,
						observed_at_ms: ts,
					};
				});
				store.ingestBatch({ schema: WIRE_SCHEMA, witness: w, events });
			}
			store.checkpoint();

			const scanAllFiles = () => {
				const hits: string[] = [];
				for (const f of readdirSync(dir)) {
					const raw = readFileSync(join(dir, f));
					for (const c of canaries) {
						if (raw.includes(c) || raw.includes(c.toLowerCase())) hits.push(`${f}:${c}`);
					}
				}
				return hits;
			};

			// First prove canaries are ACTUALLY present on disk before withdrawal!
			const before = scanAllFiles();
			expect(before.length).toBeGreaterThanOrEqual(5);

			// Now author 7007 withdraws via consent_change wire event!
			const receipt = store.ingestBatch({
				schema: WIRE_SCHEMA,
				witness: w,
				events: [{ kind: "consent_change", guild_id: "100", action: "member_withheld", user_id: "7007", observed_at_ms: t0 + 999_999 }],
			});
			expect(receipt.withdrawals).toBe(1);

			// Hostile raw-disk byte scan across EVERY file (.db, -wal, -shm, .cols) MUST find ZERO hits!
			const after = scanAllFiles();
			expect(after).toEqual([]);

			// Verify structural state: stub preserved, thread title redacted, forward snapshot redacted, Ada's reply preserved!
			const stub = store.db.query<{ state: bigint; body_zstd: Uint8Array | null }, [bigint]>(
				"SELECT state, body_zstd FROM messages WHERE message_id = ?",
			).get(BigInt(msgWithdrawnId))!;
			expect(Number(stub.state)).toBe(MessageState.WITHDRAWN);
			expect(stub.body_zstd).toBeNull();

			const thread = store.db.query<{ name: string }, []>("SELECT name FROM channels WHERE channel_id = 201").get()!;
			expect(thread.name).toBe("[redacted]");

			const snap = store.db.query<{ state: bigint; body_zstd: Uint8Array | null }, [bigint]>(
				"SELECT state, body_zstd FROM forward_snapshots WHERE message_id = ?",
			).get(BigInt(msgForwardId))!;
			expect(Number(snap.state)).toBe(MessageState.WITHDRAWN);
			expect(snap.body_zstd).toBeNull();

			// Ada's reply text is still intact
			const reply = store.db.query<{ state: bigint; body_zstd: Uint8Array }, [bigint]>(
				"SELECT state, body_zstd FROM messages WHERE message_id = ?",
			).get(BigInt(msgReplyId))!;
			expect(Number(reply.state)).toBe(MessageState.LIVE);
			expect(decompressBody<StoredMessageBody>(reply.body_zstd)!.content).toBe("clean reply from ada");

			// Hostile Gateway replay & clock skew after withdrawal MUST fail closed (no resurrection, no nick/user update)
			const replayId = makeSnowflake(t0 + 5_000_000, 99).toString();
			const replayReceipt = store.ingestBatch({
				schema: WIRE_SCHEMA,
				witness: w,
				events: [
					{
						kind: "message_upsert",
						id: replayId,
						channel_id: "200",
						guild_id: "100",
						author_id: "7007",
						author: { id: "7007", username: "withdrawn_replay_nick", nick: "CANARY_REPLAY_NICK_XYZ" },
						message_type: MessageType.DEFAULT,
						sent_at_ms: t0 + 5_000_000,
						content: "CANARY_REPLAY_TEXT_XYZ",
						observed_at_ms: t0 + 9_999_999,
					},
					{
						kind: "message_patch",
						id: msgWithdrawnId,
						channel_id: "201",
						guild_id: "100",
						content: "CANARY_PATCH_AFTER_WITHDRAW_XYZ",
						observed_at_ms: t0 + 9_999_999,
					},
				],
			});
			expect(replayReceipt.messagesInserted).toBe(0);
			expect(replayReceipt.messagesEdited).toBe(0);
			expect(store.db.query("SELECT 1 FROM messages WHERE message_id = ?").get(BigInt(replayId))).toBeNull();
			expect(store.db.query("SELECT 1 FROM guild_nicks WHERE guild_id = 100 AND user_id = 7007").get()).toBeNull();

			// B-M1: Re-sharing via consent_change(member_shared) clears WITHDRAWN tombstones so backfill succeeds cleanly
			const reshareMs = t0 + 12_000_000;
			store.ingestBatch({
				schema: WIRE_SCHEMA,
				witness: w,
				events: [
					{ kind: "consent_change", guild_id: "100", action: "member_shared", user_id: "7007", confirmed_channel_ids: ["200", "201"], observed_at_ms: reshareMs },
					{
						kind: "message_upsert",
						id: msgWithdrawnId,
						channel_id: "201",
						guild_id: "100",
						author_id: "7007",
						message_type: MessageType.DEFAULT,
						sent_at_ms: t0,
						content: "re-shared historical message restored",
						observed_at_ms: reshareMs + 1000,
					},
				],
			});
			const restored = store.db.query<{ state: bigint; body_zstd: Uint8Array | null }, [bigint]>(
				"SELECT state, body_zstd FROM messages WHERE message_id = ?",
			).get(BigInt(msgWithdrawnId))!;
			expect(Number(restored.state)).toBe(MessageState.LIVE);
			expect(decompressBody<StoredMessageBody>(restored.body_zstd)!.content).toBe("re-shared historical message restored");

			// B-H1: Null-author forward referencing origin_message_id + carrier-owned forward & URLs scrubbed on second withdrawal
			const nullAuthorFwdId = makeSnowflake(reshareMs + 2000, 1).toString();
			const carrierFwdId = makeSnowflake(reshareMs + 3000, 2).toString();
			store.ingestBatch({
				schema: WIRE_SCHEMA,
				witness: w,
				events: [
					{
						kind: "message_upsert",
						id: nullAuthorFwdId,
						channel_id: "200",
						guild_id: "100",
						author_id: "7001",
						message_type: MessageType.DEFAULT,
						flags: MessageFlags.HAS_SNAPSHOT,
						sent_at_ms: reshareMs + 2000,
						content: "",
						reference: { kind: "forward", guild_id: "100", channel_id: "201", message_id: msgWithdrawnId },
						snapshots: [{ index: 0, origin_guild_id: "100", origin_channel_id: "201", origin_message_id: msgWithdrawnId, origin_author_id: null, content: "NULL_AUTHOR_FWD_CANARY_99" }],
						observed_at_ms: reshareMs + 2000,
					},
					{
						kind: "message_upsert",
						id: carrierFwdId,
						channel_id: "200",
						guild_id: "100",
						author_id: "7007",
						message_type: MessageType.DEFAULT,
						flags: MessageFlags.HAS_SNAPSHOT,
						sent_at_ms: reshareMs + 3000,
						content: "",
						reference: { kind: "forward", guild_id: "100", channel_id: "200", message_id: msgReplyId },
						snapshots: [{ index: 0, origin_guild_id: "100", origin_channel_id: "200", origin_message_id: msgReplyId, origin_author_id: "7001", content: "CARRIER_FWD_CANARY_88 https://example.org/carrier88" }],
						observed_at_ms: reshareMs + 3000,
					},
				],
			});
			store.withdrawAuthor(100n, 7007n, reshareMs + 5000);
			const remainingUrls = store.db.query<{ n: bigint }, [bigint]>("SELECT COUNT(*) AS n FROM urls WHERE message_id = ?").get(BigInt(carrierFwdId))!;
			expect(Number(remainingUrls.n)).toBe(0);
			for (const f of readdirSync(dir)) {
				const raw = readFileSync(join(dir, f));
				expect(raw.includes("NULL_AUTHOR_FWD_CANARY_99")).toBeFalse();
				expect(raw.includes("CARRIER_FWD_CANARY_88")).toBeFalse();
			}
			store.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("preserves exact 64-bit snowflakes above 2^53 across SQLite round-trips and never fabricates count_only reactors", () => {
		const store = new DiscordStore(":memory:");
		const t0 = Date.UTC(2026, 6, 1, 12, 0, 0);
		// Adjacent snowflakes above Number.MAX_SAFE_INTEGER that collide when coerced to JS number
		const guildId = "1400000000000000011";
		const channelId = "1400000000000000012";
		const authorId = "1400000000000000013";
		const msgA = "1400000000000000014";
		const msgB = "1400000000000000015";
		expect(Number(BigInt(msgA))).toBe(Number(BigInt(msgB)));

		store.ingestBatch({
			schema: WIRE_SCHEMA,
			witness: { id: "bot:precision", kind: "bot_gateway", mode: "live" },
			events: [
				{ kind: "guild_upsert", id: guildId, name: "Precision", owner_id: authorId, observed_at_ms: t0 },
				{ kind: "channel_upsert", id: channelId, guild_id: guildId, channel_type: ChannelType.GUILD_TEXT, name: "ids", observed_at_ms: t0 },
				{ kind: "message_upsert", id: msgA, channel_id: channelId, guild_id: guildId, author_id: authorId, message_type: MessageType.DEFAULT, sent_at_ms: t0, content: "first", observed_at_ms: t0 },
				{ kind: "message_upsert", id: msgB, channel_id: channelId, guild_id: guildId, author_id: authorId, message_type: MessageType.DEFAULT, sent_at_ms: t0 + 1000, content: "second", observed_at_ms: t0 + 1000 },
				{
					kind: "reaction_snapshot",
					channel_id: channelId,
					message_id: msgA,
					guild_id: guildId,
					mode: "count_only",
					reactions: [{ emoji: { name: "🔥" }, count: 3 }],
					observed_at_ms: t0 + 2000,
				},
			],
		});

		const baseCtx = createManifestOwnerReadContext({
			grant: createManifestOwnerGrant("test-precision"),
			principalUserId: BigInt(authorId),
			allowedGuilds: new Set([BigInt(guildId)]),
			allowDms: false,
			enforcePermissions: false,
		});
		const page = readContainer(store, baseCtx, BigInt(channelId), { order: "oldest", limit: 10 })!;
		expect(page.messages.map((m) => m.messageId.toString())).toEqual([msgA, msgB]);
		expect(page.messages[0]!.guildId?.toString()).toBe(guildId);
		expect(page.messages[0]!.channelId.toString()).toBe(channelId);
		expect(page.messages[0]!.authorId?.toString()).toBe(authorId);
		expect(page.messages[0]!.reactions).toEqual([
			{ emojiKey: "unicode:🔥", emoji: { name: "🔥" }, count: 3, burstCount: 0, me: false, mode: "count_only", countExact: true },
		]);
		expect(page.messages[0]!.reactions[0]!.userIds).toBeUndefined();

		const excludedCtx = createManifestOwnerReadContext({
			grant: createManifestOwnerGrant("test-precision-excl"),
			principalUserId: BigInt(authorId),
			allowedGuilds: new Set([BigInt(guildId)]),
			allowDms: false,
			enforcePermissions: false,
			excludedAccounts: new Set([999999999999999999n]),
		});
		const exclPage = readContainer(store, excludedCtx, BigInt(channelId), { order: "oldest", limit: 10 })!;
		expect(exclPage.messages[0]!.reactions).toEqual([
			{ emojiKey: "unicode:🔥", emoji: { name: "🔥" }, count: 3, burstCount: 0, me: false, mode: "count_only", countExact: false },
		]);
		expect(exclPage.messages[0]!.reactions[0]!.userIds).toBeUndefined();
		store.close();
	});
});
