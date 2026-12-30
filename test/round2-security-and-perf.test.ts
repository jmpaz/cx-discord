import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AttachmentMediaStore } from "../src/later/enrichment.ts";
import { Perm } from "../src/permissions.ts";
import {
	createDeletedHistoryGrant,
	createManifestOwnerGrant,
	createManifestOwnerReadContext,
	createStrictReadContext,
	listPlaces,
	openAround,
	readContainer,
	readTimeline,
	whatChangedSince,
	whatHoldsLink,
} from "../src/query.ts";
import { ChannelType, makeSnowflake, MessageFlags, MessageType } from "../src/snowflake.ts";
import { DiscordStore, MessageState } from "../src/store.ts";
import { WIRE_SCHEMA, type DeletedMessagePolicy, type MembershipMode, type Witness } from "../src/wire.ts";

const W: Witness = { id: "bot:r2-audit", kind: "bot_gateway", mode: "live" };

function scanDirForCanary(dir: string, canary: string): string[] {
	const hits: string[] = [];
	const lower = canary.toLowerCase();
	for (const f of readdirSync(dir)) {
		const raw = readFileSync(join(dir, f));
		if (raw.includes(canary) || raw.includes(lower)) hits.push(f);
	}
	return hits;
}

function readProcIoRchar(): number {
	try {
		const txt = readFileSync("/proc/self/io", "utf8");
		for (const line of txt.split("\n")) {
			if (line.startsWith("rchar:")) return Number(line.slice(6).trim());
		}
	} catch {}
	return 0;
}

describe("Round 2 adversarial regressions (R2-H1..R2-H6, R2-M1)", () => {
	test("R2-H1: closes every remaining raw-disk erasure leak across urls, inline_quotes, and out-of-order thread titles", () => {
		const dir = mkdtempSync(join(tmpdir(), "discord-r2-h1-"));
		try {
			const dbPath = join(dir, "r2-h1.db");
			const store = new DiscordStore(dbPath);
			const t0 = Date.UTC(2026, 6, 1, 12, 0, 0);

			const cFwdUrlNullAuth = "CANARY_FWD_URL_NULL_AUTH_9101";
			const cFwdUrlOriginDel = "CANARY_FWD_URL_ORIGIN_DEL_9102";
			const cCrossGuildUrl = "CANARY_CROSS_GUILD_URL_9103";
			const cIqNullTarget = "CANARY_IQ_NULL_TARGET_9104";
			const cIqCarrierDel = "CANARY_IQ_CARRIER_DEL_9105";
			const cOooThreadTitle = "CANARY_OOO_THREAD_TITLE_9106";
			const cSurvivingLink = "https://example.org/carrier-own-unrelated-link";

			const mOriginNull = makeSnowflake(t0, 1).toString();
			const mCarrierNull = makeSnowflake(t0 + 1000, 2).toString();
			const mOriginDel = makeSnowflake(t0 + 2000, 3).toString();
			const mCarrierDel = makeSnowflake(t0 + 3000, 4).toString();
			const mCrossOrigin = makeSnowflake(t0 + 4000, 5).toString();
			const mCrossCarrier = makeSnowflake(t0 + 5000, 6).toString();
			const mIqTarget = makeSnowflake(t0 + 6000, 7).toString();
			const mIqQuoter1 = makeSnowflake(t0 + 7000, 8).toString();
			const mIqQuoterDel = makeSnowflake(t0 + 8000, 9).toString();
			const mThreadStarter = makeSnowflake(t0 + 9000, 10).toString();

			store.ingestBatch({
				schema: WIRE_SCHEMA,
				witness: W,
				events: [
					{ kind: "guild_upsert", id: "100", name: "G1", owner_id: "7001", observed_at_ms: t0 },
					{ kind: "guild_upsert", id: "200", name: "G2", owner_id: "7001", observed_at_ms: t0 },
					{ kind: "channel_upsert", id: "1001", guild_id: "100", channel_type: ChannelType.GUILD_TEXT, name: "g1-ch", observed_at_ms: t0 },
					{ kind: "channel_upsert", id: "2001", guild_id: "200", channel_type: ChannelType.GUILD_TEXT, name: "g2-ch", observed_at_ms: t0 },
					// 5) Out-of-order thread arrives BEFORE starter message (owner_id & starter_author_id omitted)
					{
						kind: "channel_upsert",
						id: "1002",
						guild_id: "100",
						channel_type: ChannelType.PUBLIC_THREAD,
						parent_id: "1001",
						starter_message_id: mThreadStarter,
						name: cOooThreadTitle,
						observed_at_ms: t0,
					},
					// 1) Forward with NULL origin_author_id arrives BEFORE origin message; carrier also has its own unrelated link
					{
						kind: "message_upsert",
						id: mCarrierNull,
						channel_id: "1001",
						guild_id: "100",
						author_id: "7001",
						message_type: MessageType.DEFAULT,
						flags: MessageFlags.HAS_SNAPSHOT,
						sent_at_ms: t0 + 1000,
						content: `carrier keeps ${cSurvivingLink}`,
						reference: { kind: "forward", guild_id: "100", channel_id: "1001", message_id: mOriginNull },
						snapshots: [{
							index: 0,
							origin_guild_id: "100",
							origin_channel_id: "1001",
							origin_message_id: mOriginNull,
							origin_author_id: null,
							content: `${cFwdUrlNullAuth} https://example.org/null-auth-fwd`,
						}],
						observed_at_ms: t0 + 1000,
					},
					// 4a) Inline quote with NULL target_author_id arrives BEFORE target message
					{
						kind: "message_upsert",
						id: mIqQuoter1,
						channel_id: "1001",
						guild_id: "100",
						author_id: "7001",
						message_type: MessageType.REPLY,
						sent_at_ms: t0 + 7000,
						content: "quoting before target arrives",
						reference: { kind: "reply", guild_id: "100", channel_id: "1001", message_id: mIqTarget },
						inline_quote: { channel_id: "1001", message_id: mIqTarget, author_id: null, content: cIqNullTarget },
						observed_at_ms: t0 + 7000,
					},
					// Now origin messages arrive (authored by 7007)
					{
						kind: "message_upsert",
						id: mOriginNull,
						channel_id: "1001",
						guild_id: "100",
						author_id: "7007",
						message_type: MessageType.DEFAULT,
						sent_at_ms: t0,
						content: "origin authored by 7007",
						observed_at_ms: t0 + 1500,
					},
					{
						kind: "message_upsert",
						id: mIqTarget,
						channel_id: "1001",
						guild_id: "100",
						author_id: "7007",
						message_type: MessageType.DEFAULT,
						sent_at_ms: t0 + 6000,
						content: "target authored by 7007",
						observed_at_ms: t0 + 7500,
					},
					{
						kind: "message_upsert",
						id: mThreadStarter,
						channel_id: "1001",
						guild_id: "100",
						author_id: "7007",
						message_type: MessageType.DEFAULT,
						sent_at_ms: t0 + 9000,
						content: "starter message by 7007",
						observed_at_ms: t0 + 9500,
					},
					// 2) Origin message by 7002 forwarded by 7001; origin will be deleted via message_delete
					{
						kind: "message_upsert",
						id: mOriginDel,
						channel_id: "1001",
						guild_id: "100",
						author_id: "7002",
						message_type: MessageType.DEFAULT,
						sent_at_ms: t0 + 2000,
						content: "to be deleted origin",
						observed_at_ms: t0 + 2000,
					},
					{
						kind: "message_upsert",
						id: mCarrierDel,
						channel_id: "1001",
						guild_id: "100",
						author_id: "7001",
						message_type: MessageType.DEFAULT,
						flags: MessageFlags.HAS_SNAPSHOT,
						sent_at_ms: t0 + 3000,
						content: `carrier2 keeps ${cSurvivingLink}`,
						reference: { kind: "forward", guild_id: "100", channel_id: "1001", message_id: mOriginDel },
						snapshots: [{
							index: 0,
							origin_guild_id: "100",
							origin_channel_id: "1001",
							origin_message_id: mOriginDel,
							origin_author_id: "7002",
							content: `${cFwdUrlOriginDel} https://example.org/origin-del-fwd`,
						}],
						observed_at_ms: t0 + 3000,
					},
					// 4b) Quoting message itself deleted via message_delete
					{
						kind: "message_upsert",
						id: mIqQuoterDel,
						channel_id: "1001",
						guild_id: "100",
						author_id: "7001",
						message_type: MessageType.REPLY,
						sent_at_ms: t0 + 8000,
						content: "quoter to be deleted",
						reference: { kind: "reply", guild_id: "100", channel_id: "1001", message_id: mOriginDel },
						inline_quote: { channel_id: "1001", message_id: mOriginDel, author_id: "7002", content: cIqCarrierDel },
						observed_at_ms: t0 + 8000,
					},
					// 3) Cross-guild forward: G1 carrier forwards G2 origin containing URL
					{
						kind: "message_upsert",
						id: mCrossOrigin,
						channel_id: "2001",
						guild_id: "200",
						author_id: "7003",
						message_type: MessageType.DEFAULT,
						sent_at_ms: t0 + 4000,
						content: "origin in guild 2",
						observed_at_ms: t0 + 4000,
					},
					{
						kind: "message_upsert",
						id: mCrossCarrier,
						channel_id: "1001",
						guild_id: "100",
						author_id: "7001",
						message_type: MessageType.DEFAULT,
						flags: MessageFlags.HAS_SNAPSHOT,
						sent_at_ms: t0 + 5000,
						content: "",
						reference: { kind: "forward", guild_id: "200", channel_id: "2001", message_id: mCrossOrigin },
						snapshots: [{
							index: 0,
							origin_guild_id: "200",
							origin_channel_id: "2001",
							origin_message_id: mCrossOrigin,
							origin_author_id: "7003",
							content: `${cCrossGuildUrl} https://example.org/cross-guild-url`,
						}],
						observed_at_ms: t0 + 5000,
					},
				],
			});
			store.checkpoint();

			// Positive assertions BEFORE erasure
			expect(scanDirForCanary(dir, cFwdUrlNullAuth).length).toBeGreaterThan(0);
			expect(scanDirForCanary(dir, cFwdUrlOriginDel).length).toBeGreaterThan(0);
			expect(scanDirForCanary(dir, cCrossGuildUrl).length).toBeGreaterThan(0);
			expect(scanDirForCanary(dir, cOooThreadTitle).length).toBeGreaterThan(0);
			expect(store.db.query("SELECT 1 FROM inline_quotes WHERE message_id = ?").get(BigInt(mIqQuoter1))).not.toBeNull();
			expect(store.db.query("SELECT 1 FROM inline_quotes WHERE message_id = ?").get(BigInt(mIqQuoterDel))).not.toBeNull();

			// Action A: withdrawAuthor(100, 7007)
			store.withdrawAuthor(100n, 7007n, t0 + 20_000);
			expect(scanDirForCanary(dir, cFwdUrlNullAuth)).toEqual([]);
			expect(scanDirForCanary(dir, cIqNullTarget)).toEqual([]);
			expect(scanDirForCanary(dir, cOooThreadTitle)).toEqual([]);
			expect(store.db.query("SELECT 1 FROM inline_quotes WHERE message_id = ?").get(BigInt(mIqQuoter1))).toBeNull();
			expect(store.db.query<{ name: string }, []>("SELECT name FROM channels WHERE channel_id = 1002").get()?.name).toBe("[redacted]");
			// Surviving carrier's own unrelated link MUST remain intact!
			const carrierOwnUrls = store.db.query<{ n: bigint }, [bigint]>(
				"SELECT COUNT(*) AS n FROM urls WHERE message_id = ? AND subfield = ''",
			).get(BigInt(mCarrierNull))!;
			expect(Number(carrierOwnUrls.n)).toBe(1);

			// Action B: message_delete of origin mOriginDel and carrier mIqQuoterDel
			store.ingestBatch({
				schema: WIRE_SCHEMA,
				witness: W,
				events: [
					{ kind: "message_delete", channel_id: "1001", guild_id: "100", message_ids: [mOriginDel, mIqQuoterDel], observed_at_ms: t0 + 25_000 },
				],
			});
			expect(store.db.query("SELECT 1 FROM urls WHERE message_id = ? AND subfield = 'forward'").get(BigInt(mCarrierDel))).toBeNull();
			expect(store.db.query("SELECT 1 FROM inline_quotes WHERE message_id = ?").get(BigInt(mIqQuoterDel))).toBeNull();
			// Surviving carrier2's own unrelated link MUST remain intact!
			expect(Number(store.db.query<{ n: bigint }, [bigint]>("SELECT COUNT(*) AS n FROM urls WHERE message_id = ? AND subfield = ''").get(BigInt(mCarrierDel))!.n)).toBe(1);
			store.finalizePhysicalErasure();
			expect(scanDirForCanary(dir, cFwdUrlOriginDel)).toEqual([]);
			expect(scanDirForCanary(dir, cIqCarrierDel)).toEqual([]);

			// Action C: withdrawGuild(100, "server_left") wipes cross-guild carrier urls in G1
			store.withdrawGuild(100n, "server_left", t0 + 30_000);
			expect(store.db.query("SELECT 1 FROM urls WHERE channel_id = 1001").get()).toBeNull();
			expect(scanDirForCanary(dir, cCrossGuildUrl)).toEqual([]);

			store.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("R2-H2: blocks consent_withheld and deleted/withdrawn origin replay via forward_snapshots and inline_quotes", () => {
		const dir = mkdtempSync(join(tmpdir(), "discord-r2-h2-"));
		try {
			const dbPath = join(dir, "r2-h2.db");
			const store = new DiscordStore(dbPath);
			const t0 = Date.UTC(2026, 6, 2, 12, 0, 0);

			const mDeletedOrigin = makeSnowflake(t0, 1).toString();
			const mReplayCarrier = makeSnowflake(t0 + 5000, 2).toString();
			const mReplayDeletedOrigin = makeSnowflake(t0 + 6000, 3).toString();

			store.ingestBatch({
				schema: WIRE_SCHEMA,
				witness: W,
				events: [
					{ kind: "guild_upsert", id: "100", name: "G", owner_id: "7001", observed_at_ms: t0 },
					{ kind: "channel_upsert", id: "1001", guild_id: "100", channel_type: ChannelType.GUILD_TEXT, name: "ch", observed_at_ms: t0 },
					{ kind: "consent_change", guild_id: "100", action: "member_withheld", user_id: "7007", observed_at_ms: t0 + 100 },
					{ kind: "message_upsert", id: mDeletedOrigin, channel_id: "1001", guild_id: "100", author_id: "7002", message_type: MessageType.DEFAULT, sent_at_ms: t0, content: "ephemeral", observed_at_ms: t0 + 200 },
					{ kind: "message_delete", channel_id: "1001", guild_id: "100", message_ids: [mDeletedOrigin], observed_at_ms: t0 + 300 },
				],
			});

			// Now author 7001 attempts to ingest a forward & inline_quote of withheld author 7007 and deleted mDeletedOrigin
			store.ingestBatch({
				schema: WIRE_SCHEMA,
				witness: W,
				events: [
					{
						kind: "message_upsert",
						id: mReplayCarrier,
						channel_id: "1001",
						guild_id: "100",
						author_id: "7001",
						message_type: MessageType.REPLY,
						flags: MessageFlags.HAS_SNAPSHOT,
						sent_at_ms: t0 + 5000,
						content: "clean carrier",
						reference: { kind: "reply", guild_id: "100", channel_id: "1001", message_id: makeSnowflake(t0, 99).toString() },
						inline_quote: { channel_id: "1001", message_id: makeSnowflake(t0, 99).toString(), author_id: "7007", content: "CANARY_WITHHELD_IQ_REPLAY" },
						snapshots: [{
							index: 0,
							origin_guild_id: "100",
							origin_channel_id: "1001",
							origin_message_id: makeSnowflake(t0, 98).toString(),
							origin_author_id: "7007",
							content: "CANARY_WITHHELD_FWD_REPLAY https://example.org/withheld-replay",
						}],
						observed_at_ms: t0 + 5000,
					},
					{
						kind: "message_upsert",
						id: mReplayDeletedOrigin,
						channel_id: "1001",
						guild_id: "100",
						author_id: "7001",
						message_type: MessageType.REPLY,
						flags: MessageFlags.HAS_SNAPSHOT,
						sent_at_ms: t0 + 6000,
						content: "carrier for deleted origin",
						reference: { kind: "reply", guild_id: "100", channel_id: "1001", message_id: mDeletedOrigin },
						inline_quote: { channel_id: "1001", message_id: mDeletedOrigin, author_id: null, content: "CANARY_DELETED_IQ_REPLAY" },
						snapshots: [{
							index: 0,
							origin_guild_id: "100",
							origin_channel_id: "1001",
							origin_message_id: mDeletedOrigin,
							origin_author_id: null,
							content: "CANARY_DELETED_FWD_REPLAY https://example.org/deleted-replay",
						}],
						observed_at_ms: t0 + 6000,
					},
				],
			});
			store.checkpoint();

			const snap1 = store.db.query<{ state: bigint; body_zstd: Uint8Array | null }, [bigint]>(
				"SELECT state, body_zstd FROM forward_snapshots WHERE message_id = ?",
			).get(BigInt(mReplayCarrier))!;
			expect(Number(snap1.state)).toBe(MessageState.WITHDRAWN);
			expect(snap1.body_zstd).toBeNull();

			const snap2 = store.db.query<{ state: bigint; body_zstd: Uint8Array | null }, [bigint]>(
				"SELECT state, body_zstd FROM forward_snapshots WHERE message_id = ?",
			).get(BigInt(mReplayDeletedOrigin))!;
			expect(Number(snap2.state)).toBe(MessageState.WITHDRAWN);
			expect(snap2.body_zstd).toBeNull();

			expect(store.db.query("SELECT 1 FROM inline_quotes WHERE message_id IN (?, ?)").get(BigInt(mReplayCarrier), BigInt(mReplayDeletedOrigin))).toBeNull();
			expect(store.db.query("SELECT 1 FROM urls WHERE subfield = 'forward'").get()).toBeNull();
			expect(scanDirForCanary(dir, "CANARY_WITHHELD_FWD_REPLAY")).toEqual([]);
			expect(scanDirForCanary(dir, "CANARY_WITHHELD_IQ_REPLAY")).toEqual([]);
			expect(scanDirForCanary(dir, "CANARY_DELETED_FWD_REPLAY")).toEqual([]);
			expect(scanDirForCanary(dir, "CANARY_DELETED_IQ_REPLAY")).toEqual([]);

			store.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("R2-H3: detects busy WAL checkpoint under concurrent reader, recovers across restart, and auto-cascades AttachmentMediaStore", () => {
		const dir = mkdtempSync(join(tmpdir(), "discord-r2-h3-"));
		try {
			const dbPath = join(dir, "r2-h3.db");
			const store = new DiscordStore(dbPath);
			const media = new AttachmentMediaStore(store);
			const t0 = Date.UTC(2026, 6, 3, 12, 0, 0);
			const m1 = makeSnowflake(t0, 1).toString();
			const cWal = "CANARY_BUSY_WAL_9301";
			const cTranscript = "CANARY_MEDIA_TRANSCRIPT_9302";

			store.ingestBatch({
				schema: WIRE_SCHEMA,
				witness: W,
				events: [
					{ kind: "guild_upsert", id: "100", name: "G", owner_id: "7001", observed_at_ms: t0 },
					{ kind: "channel_upsert", id: "1001", guild_id: "100", channel_type: ChannelType.GUILD_TEXT, name: "ch", observed_at_ms: t0 },
					{
						kind: "message_upsert",
						id: m1,
						channel_id: "1001",
						guild_id: "100",
						author_id: "7007",
						message_type: MessageType.DEFAULT,
						sent_at_ms: t0,
						content: cWal,
						attachments: [{ id: "9001", filename: "voice.ogg", content_type: "audio/ogg", voice: true }],
						observed_at_ms: t0,
					},
				],
			});
			const storedMedia = media.upsert({
				kind: "attachment_media",
				channel_id: "1001",
				message_id: m1,
				attachment_id: "9001",
				state: "retained",
				transcript: cTranscript,
				observed_at_ms: t0 + 50,
			});
			expect(storedMedia).toBe(true);
			expect(media.getForMessage(1001n, BigInt(m1))).toHaveLength(1);
			expect(scanDirForCanary(dir, cWal).length).toBeGreaterThan(0);

			// Hold an active snapshot on a second read-only connection to block WAL TRUNCATE!
			const reader = new DiscordStore(dbPath, { readonly: true });
			reader.db.exec("BEGIN");
			reader.db.query("SELECT COUNT(*) FROM messages").get();

			store.withdrawAuthor(100n, 7007n, t0 + 1000);
			// AttachmentMediaStore MUST have been automatically cascaded by SQLite trigger (no manual purgeOrphaned()!)
			expect(media.getForMessage(1001n, BigInt(m1))).toEqual([]);
			// Late upsert for withdrawn/absent attachment MUST be refused
			const lateUpsert = media.upsert({
				kind: "attachment_media",
				channel_id: "1001",
				message_id: m1,
				attachment_id: "9001",
				state: "retained",
				transcript: "CANARY_LATE_MEDIA_SHOULD_REJECT",
				observed_at_ms: t0 + 2000,
			});
			expect(lateUpsert).toBe(false);
			expect(media.getForMessage(1001n, BigInt(m1))).toEqual([]);

			// Busy WAL checkpoint MUST be explicitly recorded as pending recovery
			expect(store.hasPendingErasureCheckpoint()).toBe(true);
			const busyReceipt = store.finalizePhysicalErasure();
			expect(busyReceipt.ok).toBe(false);
			expect(busyReceipt.busy).toBe(true);
			expect(busyReceipt.pendingRecovery).toBe(true);

			// Simulate process exit & restart AFTER reader releases its snapshot
			store.close();
			reader.db.exec("COMMIT");
			reader.close();

			const reopened = new DiscordStore(dbPath);
			// Startup MUST automatically recover the pending checkpoint and clear the flag!
			expect(reopened.hasPendingErasureCheckpoint()).toBe(false);
			expect(scanDirForCanary(dir, cWal)).toEqual([]);
			expect(scanDirForCanary(dir, cTranscript)).toEqual([]);
			reopened.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("R2-H4: ordinary single message_delete (real & no-op) stays sub-2ms without O(corpus) FTS5 optimize", () => {
		const dir = mkdtempSync(join(tmpdir(), "discord-r2-h4-"));
		try {
			const dbPath = join(dir, "r2-h4.db");
			const store = new DiscordStore(dbPath, { cacheSizeKb: 32768 });
			const t0 = Date.UTC(2026, 6, 4, 12, 0, 0);
			store.ingestBatch({
				schema: WIRE_SCHEMA,
				witness: W,
				events: [
					{ kind: "guild_upsert", id: "100", name: "G", owner_id: "7001", observed_at_ms: t0 },
					{ kind: "channel_upsert", id: "1001", guild_id: "100", channel_type: ChannelType.GUILD_TEXT, name: "ch", observed_at_ms: t0 },
				],
			}, { skipValidation: true });

			// Populate 20,000 messages across 20 batches so FTS5 has multiple real segments
			let targetId = "";
			for (let b = 0; b < 20; b++) {
				const events = Array.from({ length: 1000 }, (_, i) => {
					const idx = b * 1000 + i + 1;
					const ts = t0 + idx * 100;
					const id = makeSnowflake(ts, idx & 0xfff).toString();
					if (idx === 10_000) targetId = id;
					return {
						kind: "message_upsert" as const,
						id,
						channel_id: "1001",
						guild_id: "100",
						author_id: "7001",
						message_type: MessageType.DEFAULT,
						sent_at_ms: ts,
						content: `discussion message number ${idx} exploring architecture snowflake query performance`,
						observed_at_ms: ts,
					};
				});
				store.ingestBatch({ schema: WIRE_SCHEMA, witness: W, events }, { skipValidation: true });
			}
			// Flush bulk-ingest WAL so we measure steady-state single delete behavior
			store.checkpoint();
			store.lastErasureReceipt = null;
			const currentReceipt = () => store.lastErasureReceipt;

			// Measure no-op delete of unknown ID (records durable anonymous marker, must NOT trigger FTS5 optimize or WAL checkpoint!)
			const noopRec = store.ingestBatch({
				schema: WIRE_SCHEMA,
				witness: W,
				events: [{ kind: "message_delete", channel_id: "1001", guild_id: "100", message_ids: [makeSnowflake(t0 + 99_999_999, 9).toString()], observed_at_ms: t0 + 99_999_999 }],
			});
			expect(noopRec.messagesDeleted).toBe(0);
			expect(currentReceipt()).toBeNull();

			// Measure single real message_delete (must erase content, FTS row, and WAL immediately via bounded merge, NEVER full-corpus FTS5 optimize!)
			const realRec = store.ingestBatch({
				schema: WIRE_SCHEMA,
				witness: W,
				events: [{ kind: "message_delete", channel_id: "1001", guild_id: "100", message_ids: [targetId], observed_at_ms: t0 + 99_999_999 }],
			});
			expect(realRec.messagesDeleted).toBe(1);
			expect(currentReceipt()?.ok).toBe(true);
			expect(currentReceipt()?.ftsOptimized).toBe(false);
			expect(store.hasPendingErasureCheckpoint()).toBe(false);
			expect(store.diskFootprintBytes().wal).toBe(0);

			// Verify logical + FTS visibility is gone immediately
			const ftsHit = store.db.query("SELECT rowid FROM msg_fts WHERE rowid = ?").get(BigInt(targetId));
			expect(ftsHit).toBeNull();
			const msgRow = store.db.query<{ state: bigint; body_zstd: Uint8Array | null }, [bigint]>(
				"SELECT state, body_zstd FROM messages WHERE message_id = ?",
			).get(BigInt(targetId))!;
			expect(Number(msgRow.state)).toBe(MessageState.DELETED);
			expect(msgRow.body_zstd).toBeNull();

			store.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("R2-H5: strict-mode listPlaces/readContainer/openAround stay O(authors) instead of full-channel message scans", () => {
		const dir = mkdtempSync(join(tmpdir(), "discord-r2-h5-"));
		try {
			const dbPath = join(dir, "r2-h5.db");
			const store = new DiscordStore(dbPath);
			const t0 = Date.UTC(2026, 6, 5, 12, 0, 0);
			const gid = 100n;
			const chId = 1001n;
			const alice = 7001n;
			const bob = 7002n;
			const carol = 7003n;

			store.ingestBatch({
				schema: WIRE_SCHEMA,
				witness: W,
				events: [
					{ kind: "guild_upsert", id: "100", name: "Shared", owner_id: "7001", observed_at_ms: t0 },
					{ kind: "channel_upsert", id: "1001", guild_id: "100", channel_type: ChannelType.GUILD_TEXT, name: "busy", observed_at_ms: t0 },
					{
						kind: "permission_epoch",
						guild_id: "100",
						effective_at_ms: t0,
						complete: true,
						roles: [{ id: "100", name: "@everyone", permissions: (Perm.VIEW_CHANNEL | Perm.READ_MESSAGE_HISTORY).toString(), position: 0 }],
						member_roles: [
							{ user_id: "7001", role_ids: [], present: true },
							{ user_id: "7002", role_ids: [], present: true },
						],
						observed_at_ms: t0,
					},
					{ kind: "consent_change", guild_id: "100", action: "server_activated", confirmed_channel_ids: ["1001"], observed_at_ms: t0 },
					{ kind: "consent_change", guild_id: "100", action: "member_shared", user_id: "7001", confirmed_channel_ids: ["1001"], observed_at_ms: t0 },
					// Bob (7002) shares; Carol (7003) does NOT share
					{ kind: "consent_change", guild_id: "100", action: "member_shared", user_id: "7002", confirmed_channel_ids: ["1001"], observed_at_ms: t0 },
				],
			});

			// Insert 5,000 messages in one channel (approx 1,667 each by alice, bob, carol + 1 webhook)
			let firstSharedId = 0n;
			let lastSharedId = 0n;
			let midAliceId = 0n;
			const events = [];
			for (let i = 1; i <= 5000; i++) {
				const ts = t0 + i * 1000;
				const id = makeSnowflake(ts, i & 0xfff);
				const author = i % 3 === 1 ? alice : i % 3 === 2 ? bob : carol;
				const isWebhook = i === 1; // make first message a webhook so strict mode must exclude it from firstMessageId!
				if (!isWebhook && (author === alice || author === bob)) {
					if (firstSharedId === 0n) firstSharedId = id;
					lastSharedId = id;
				}
				if (i === 2500) midAliceId = id;
				events.push({
					kind: "message_upsert" as const,
					id: id.toString(),
					channel_id: "1001",
					guild_id: "100",
					author_id: author.toString(),
					...(isWebhook ? { webhook_id: "9999" } : {}),
					message_type: MessageType.DEFAULT,
					sent_at_ms: ts,
					content: `channel message ${i} with enough payload padding to span many sqlite 4kb pages in the messages btree ${"x".repeat(120)}`,
					observed_at_ms: ts,
				});
			}
			store.ingestBatch({ schema: WIRE_SCHEMA, witness: W, events }, { skipValidation: true });
			store.checkpoint();
			store.close();

			const strictCtx = createStrictReadContext({
				principalUserId: alice,
				allowedGuilds: new Set([gid]),
				allowDms: false,
				atMs: t0 + 10_000_000,
			});

			// Fresh readonly connection: measure exact 4KB pages read by strict listPlaces!
			const ro = new DiscordStore(dbPath, { readonly: true, cacheSizeKb: 16384 });
			const io0 = readProcIoRchar();
			const places = listPlaces(ro, strictCtx, { limit: 50 });
			const io1 = readProcIoRchar();
			const strictPages = (io1 - io0) / 4096;

			expect(places).toHaveLength(1);
			// Exact visible count: 5000 - 1666 (carol) - 1 (webhook on i=1) = 3333
			expect(places[0]!.messageCount).toBe(3333);
			expect(places[0]!.firstMessageId).toBe(firstSharedId);
			expect(places[0]!.lastMessageId).toBe(lastSharedId);
			// Without channel_author_stats, this scans ~250+ 4KB message pages; with channel_author_stats it must read < 45 pages!
			expect(strictPages).toBeLessThan(45);

			// Also verify openAround in strict mode stays compact (< 60 pages) and matches exact counts
			ro.close();
			const ro2 = new DiscordStore(dbPath, { readonly: true, cacheSizeKb: 16384 });
			const io2 = readProcIoRchar();
			const opened = openAround(ro2, strictCtx, chId, midAliceId, { before: 2, after: 2 })!;
			const io3 = readProcIoRchar();
			const openPages = (io3 - io2) / 4096;
			expect(opened).not.toBeNull();
			expect(opened.place.messageCount).toBe(3333);
			expect(openPages).toBeLessThan(60);
			ro2.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("R2-H6: whatChangedSince paginates without dropping seq = limit+1, redacts non-sharing delete authorId, suppresses excluded author_withdraw, gates guild events, and avoids oversample starvation", () => {
		const store = new DiscordStore(":memory:");
		const t0 = Date.UTC(2026, 6, 6, 12, 0, 0);
		const alice = 7001n;
		const bob = 7002n;
		const carol = 7003n;

		store.ingestBatch({
			schema: WIRE_SCHEMA,
			witness: W,
			events: [
				{ kind: "guild_upsert", id: "100", name: "ActiveShared", owner_id: "7001", observed_at_ms: t0 },
				{ kind: "guild_upsert", id: "200", name: "PendingShared", owner_id: "7001", observed_at_ms: t0 },
				{ kind: "channel_upsert", id: "1001", guild_id: "100", channel_type: ChannelType.GUILD_TEXT, name: "public", observed_at_ms: t0 },
				{ kind: "channel_upsert", id: "1002", guild_id: "100", channel_type: ChannelType.GUILD_TEXT, name: "unconfirmed-private", observed_at_ms: t0 },
				{
					kind: "permission_epoch",
					guild_id: "100",
					effective_at_ms: t0,
					complete: true,
					roles: [{ id: "100", name: "@everyone", permissions: (Perm.VIEW_CHANNEL | Perm.READ_MESSAGE_HISTORY).toString(), position: 0 }],
					member_roles: [{ user_id: "7001", role_ids: [], present: true }],
					observed_at_ms: t0,
				},
				{ kind: "consent_change", guild_id: "100", action: "server_activated", confirmed_channel_ids: ["1001"], observed_at_ms: t0 + 1 },
				{ kind: "consent_change", guild_id: "100", action: "member_shared", user_id: "7001", confirmed_channel_ids: ["1001"], observed_at_ms: t0 + 2 },
				// Pending guild 200 emits guild-level settings event — strict reader MUST NOT see it
				{ kind: "consent_change", guild_id: "200", action: "server_settings", settings: { names: "hidden" }, observed_at_ms: t0 + 3 },
				// 3 visible messages by Alice -> seqs A, B, C
				{ kind: "message_upsert", id: makeSnowflake(t0 + 10, 1).toString(), channel_id: "1001", guild_id: "100", author_id: "7001", message_type: MessageType.DEFAULT, sent_at_ms: t0 + 10, content: "m1", observed_at_ms: t0 + 10 },
				{ kind: "message_upsert", id: makeSnowflake(t0 + 20, 2).toString(), channel_id: "1001", guild_id: "100", author_id: "7001", message_type: MessageType.DEFAULT, sent_at_ms: t0 + 20, content: "m2", observed_at_ms: t0 + 20 },
				{ kind: "message_upsert", id: makeSnowflake(t0 + 30, 3).toString(), channel_id: "1001", guild_id: "100", author_id: "7001", message_type: MessageType.DEFAULT, sent_at_ms: t0 + 30, content: "m3", observed_at_ms: t0 + 30 },
				// Non-sharing Bob posts & deletes in confirmed channel 1001
				{ kind: "message_upsert", id: makeSnowflake(t0 + 40, 4).toString(), channel_id: "1001", guild_id: "100", author_id: "7002", message_type: MessageType.DEFAULT, sent_at_ms: t0 + 40, content: "bob msg", observed_at_ms: t0 + 40 },
				{ kind: "message_delete", channel_id: "1001", guild_id: "100", message_ids: [makeSnowflake(t0 + 40, 4).toString()], observed_at_ms: t0 + 50 },
				// Excluded Carol withdraws in guild 100
				{ kind: "consent_change", guild_id: "100", action: "member_withheld", user_id: "7003", observed_at_ms: t0 + 60 },
				// 20 invisible events in unconfirmed channel 1002 to test oversample starvation (limit = 2 -> old limit*2+1 = 5 starves!)
				...Array.from({ length: 20 }, (_, i) => ({
					kind: "message_upsert" as const,
					id: makeSnowflake(t0 + 100 + i, i + 1).toString(),
					channel_id: "1002",
					guild_id: "100",
					author_id: "7001",
					message_type: MessageType.DEFAULT,
					sent_at_ms: t0 + 100 + i,
					content: `hidden ${i}`,
					observed_at_ms: t0 + 100 + i,
				})),
				// 1 final visible message by Alice AFTER the 20 hidden ones
				{ kind: "message_upsert", id: makeSnowflake(t0 + 500, 1).toString(), channel_id: "1001", guild_id: "100", author_id: "7001", message_type: MessageType.DEFAULT, sent_at_ms: t0 + 500, content: "m4 after hidden", observed_at_ms: t0 + 500 },
			],
		});

		const strictCtx = createStrictReadContext({
			principalUserId: alice,
			allowedGuilds: new Set([100n, 200n]),
			allowDms: false,
			excludedAccounts: new Set([carol]),
			atMs: t0 + 1000,
		});

		// Paginate with limit = 2 and collect ALL visible entries
		const all: Array<{ seq: bigint; kind: string; guildId: bigint | null; authorId: bigint | null; messageId: bigint | null }> = [];
		let cursor = 0n;
		for (let pageIdx = 0; pageIdx < 20; pageIdx++) {
			const page = whatChangedSince(store, strictCtx, { seq: cursor }, { limit: 2 });
			all.push(...page.entries);
			if (!page.hasMore) break;
			expect(page.nextSeq).toBeGreaterThan(cursor);
			cursor = page.nextSeq;
		}

		// Must see all 4 visible Alice message_upserts (no off-by-one drop, no oversample starvation!)
		const aliceMsgUpserts = all.filter((e) => e.kind === "message_upsert" && e.authorId === alice);
		expect(aliceMsgUpserts).toHaveLength(4);

		// Pending guild 200's server_settings MUST NOT leak
		expect(all.filter((e) => e.guildId === 200n)).toEqual([]);

		// Excluded Carol's author_withdraw MUST NOT leak
		expect(all.filter((e) => e.kind === "author_withdraw")).toEqual([]);

		// Bob's message_delete MUST redact authorId (Bob is non-sharing and names != "shown")
		const bobDeletes = all.filter((e) => e.kind === "message_delete");
		expect(bobDeletes).toHaveLength(1);
		expect(bobDeletes[0]!.authorId).toBeNull();

		store.close();
	});

	test("R2-M1: sanitizes excluded & non-sharing mentions across components[], forwarded[].embeds[], forwarded[].attachments[].description, and forwarded[].components[]", () => {
		const store = new DiscordStore(":memory:");
		const t0 = Date.UTC(2026, 6, 7, 12, 0, 0);
		const alice = 7001n;
		const bob = 7002n;
		const carol = 7003n;
		const m1 = makeSnowflake(t0, 1).toString();
		const m2 = makeSnowflake(t0 + 1000, 2).toString();

		store.ingestBatch({
			schema: WIRE_SCHEMA,
			witness: W,
			events: [
				{ kind: "guild_upsert", id: "100", name: "G", owner_id: "7001", observed_at_ms: t0 },
				{ kind: "channel_upsert", id: "1001", guild_id: "100", channel_type: ChannelType.GUILD_TEXT, name: "ch", observed_at_ms: t0 },
				{
					kind: "permission_epoch",
					guild_id: "100",
					effective_at_ms: t0,
					complete: true,
					roles: [{ id: "100", name: "@everyone", permissions: (Perm.VIEW_CHANNEL | Perm.READ_MESSAGE_HISTORY).toString(), position: 0 }],
					member_roles: [{ user_id: "7001", role_ids: [], present: true }],
					observed_at_ms: t0,
				},
				{ kind: "consent_change", guild_id: "100", action: "server_activated", confirmed_channel_ids: ["1001"], observed_at_ms: t0 },
				{ kind: "consent_change", guild_id: "100", action: "member_shared", user_id: "7001", confirmed_channel_ids: ["1001"], observed_at_ms: t0 },
				{ kind: "message_upsert", id: m1, channel_id: "1001", guild_id: "100", author_id: "7001", message_type: MessageType.DEFAULT, sent_at_ms: t0, content: "origin by alice", observed_at_ms: t0 },
				{
					kind: "message_upsert",
					id: m2,
					channel_id: "1001",
					guild_id: "100",
					author_id: "7001",
					message_type: MessageType.DEFAULT,
					flags: MessageFlags.HAS_SNAPSHOT,
					sent_at_ms: t0 + 1000,
					content: "message with components and forward",
					components: [
						{ kind: "text_display", text: `Top text ping <@${bob}> and <@${carol}>`, label: `Btn <@${carol}>`, placeholder: `Pick <@${bob}>`, options: [`Opt <@${carol}>`], media: [{ description: `Media <@${bob}>` }] },
					],
					reference: { kind: "forward", guild_id: "100", channel_id: "1001", message_id: m1 },
					snapshots: [{
						index: 0,
						origin_guild_id: "100",
						origin_channel_id: "1001",
						origin_message_id: m1,
						origin_author_id: "7001",
						content: `Fwd ping <@${bob}>`,
						embeds: [{
							title: `FwdTitle <@${carol}>`,
							description: `FwdDesc <@${bob}>`,
							author: { name: `FwdAuthor <@${carol}>` },
							fields: [{ name: `FN <@${bob}>`, value: `FV <@${carol}>` }],
							footer: { text: `FF <@${bob}>` },
						}],
						attachments: [{ id: "8001", filename: "a.png", description: `FwdAlt <@${carol}> <@${bob}>` }],
						components: [{ kind: "text_display", text: `FwdCompText <@${carol}>`, label: `FwdCompLbl <@${bob}>` }],
					}],
					observed_at_ms: t0 + 1000,
				},
			],
		});

		const strictCtx = createStrictReadContext({
			principalUserId: alice,
			allowedGuilds: new Set([100n]),
			allowDms: false,
			excludedAccounts: new Set([carol]),
			atMs: t0 + 2000,
		});
		const page = readContainer(store, strictCtx, 1001n, { order: "oldest", limit: 10 })!;
		const msg = page.messages.find((m) => m.messageId === BigInt(m2))!;
		const serialized = JSON.stringify(
			{
				components: msg.components,
				forwarded: msg.forwarded,
			},
			(_k, v) => (typeof v === "bigint" ? v.toString() : v),
		);
		expect(serialized).not.toContain(bob.toString());
		expect(serialized).not.toContain(carol.toString());
		store.close();
	});

	test("server policy alignment: 3-way deleted_messages policy, open zero-delay server, and opt_out with admin-settable opt-out", () => {
		const dir = mkdtempSync(join(tmpdir(), "discord-policy-modes-"));
		try {
			const dbPath = join(dir, "policy.db");
			const store = new DiscordStore(dbPath);
			const t0 = Date.UTC(2026, 11, 26, 10, 50, 0);
			const alice = 7001n;
			const bob = 7002n;
			const carol = 7003n;
			const admin = 7099n;

			const mOpen1 = makeSnowflake(t0, 1).toString();
			const mOpenDel = makeSnowflake(t0 + 1000, 2).toString();
			const mMarkedDel = makeSnowflake(t0 + 2000, 3).toString();
			const mOptOutAlice = makeSnowflake(t0 + 3000, 4).toString();
			const mOptOutBob = makeSnowflake(t0 + 4000, 5).toString();
			const mOptOutDel = makeSnowflake(t0 + 5000, 6).toString();

			store.ingestBatch({
				schema: WIRE_SCHEMA,
				witness: W,
				events: [
					// Guild 100: permissive open server (default retain_hidden deleted policy, zero-delay all visible channels)
					{ kind: "guild_upsert", id: "100", name: "OpenShared", owner_id: "7001", observed_at_ms: t0 },
					{ kind: "channel_upsert", id: "1001", guild_id: "100", channel_type: ChannelType.GUILD_TEXT, name: "general", observed_at_ms: t0 },
					{
						kind: "permission_epoch",
						guild_id: "100",
						effective_at_ms: t0,
						complete: true,
						roles: [{ id: "100", name: "@everyone", permissions: (Perm.VIEW_CHANNEL | Perm.READ_MESSAGE_HISTORY).toString(), position: 0 }],
						member_roles: [
							{ user_id: "7001", role_ids: [], present: true },
							{ user_id: "7002", role_ids: [], present: true },
						],
						observed_at_ms: t0,
					},
					{ kind: "consent_change", guild_id: "100", action: "server_activated", observed_at_ms: t0 },
					{ kind: "consent_change", guild_id: "100", action: "server_settings", settings: { membership_mode: "open" }, observed_at_ms: t0 },
					{ kind: "message_upsert", id: mOpen1, channel_id: "1001", guild_id: "100", author_id: "7002", message_type: MessageType.DEFAULT, sent_at_ms: t0, content: "live from peer zero delay", observed_at_ms: t0 },
					{ kind: "message_upsert", id: mOpenDel, channel_id: "1001", guild_id: "100", author_id: "7002", message_type: MessageType.DEFAULT, sent_at_ms: t0 + 1000, content: "CANARY_RETAIN_HIDDEN_8101 https://example.org/del-hidden", observed_at_ms: t0 + 1000 },
					{ kind: "message_patch", id: mOpenDel, channel_id: "1001", guild_id: "100", content: "CANARY_RETAIN_HIDDEN_EDITED_8101 https://example.org/del-hidden", edited_at_ms: t0 + 1200, observed_at_ms: t0 + 1200 },
					{ kind: "message_delete", channel_id: "1001", guild_id: "100", message_ids: [mOpenDel], observed_at_ms: t0 + 1500 },

					// Guild 200: retain_marked server (emits [deleted] stub marker in context representation, preserves private history)
					{ kind: "guild_upsert", id: "200", name: "MarkedServer", owner_id: "7001", observed_at_ms: t0 },
					{ kind: "channel_upsert", id: "2001", guild_id: "200", channel_type: ChannelType.GUILD_TEXT, name: "notes", observed_at_ms: t0 },
					{ kind: "consent_change", guild_id: "200", action: "server_activated", reason: "personal_manifest", observed_at_ms: t0 },
					{ kind: "consent_change", guild_id: "200", action: "server_settings", settings: { deleted_messages: "retain_marked" }, observed_at_ms: t0 },
					{ kind: "message_upsert", id: mMarkedDel, channel_id: "2001", guild_id: "200", author_id: "7001", message_type: MessageType.DEFAULT, sent_at_ms: t0 + 2000, content: "CANARY_RETAIN_MARKED_8202", observed_at_ms: t0 + 2000 },
					{ kind: "message_delete", channel_id: "2001", guild_id: "200", message_ids: [mMarkedDel], observed_at_ms: t0 + 2500 },

					// Guild 300: opt_out server with physical_erase on delete and admin-settable opt-out
					{ kind: "guild_upsert", id: "300", name: "OptOutServer", owner_id: "7099", observed_at_ms: t0 },
					{ kind: "channel_upsert", id: "3001", guild_id: "300", channel_type: ChannelType.GUILD_TEXT, name: "shared", observed_at_ms: t0 },
					{
						kind: "permission_epoch",
						guild_id: "300",
						effective_at_ms: t0,
						complete: true,
						roles: [{ id: "300", name: "@everyone", permissions: (Perm.VIEW_CHANNEL | Perm.READ_MESSAGE_HISTORY).toString(), position: 0 }],
						member_roles: [
							{ user_id: "7001", role_ids: [], present: true },
							{ user_id: "7002", role_ids: [], present: true },
							{ user_id: "7003", role_ids: [], present: true },
						],
						observed_at_ms: t0,
					},
					{ kind: "consent_change", guild_id: "300", action: "server_activated", confirmed_channel_ids: ["3001"], observed_at_ms: t0 },
					{ kind: "consent_change", guild_id: "300", action: "server_settings", settings: { membership_mode: "opt_out", deleted_messages: "physical_erase" }, observed_at_ms: t0 },
					{ kind: "message_upsert", id: mOptOutAlice, channel_id: "3001", guild_id: "300", author_id: "7001", message_type: MessageType.DEFAULT, sent_at_ms: t0 + 3000, content: "alice in opt-out server", observed_at_ms: t0 + 3000 },
					{ kind: "message_upsert", id: mOptOutBob, channel_id: "3001", guild_id: "300", author_id: "7002", message_type: MessageType.DEFAULT, sent_at_ms: t0 + 4000, content: "CANARY_OPTOUT_ADMIN_8303", observed_at_ms: t0 + 4000 },
					{ kind: "message_upsert", id: mOptOutDel, channel_id: "3001", guild_id: "300", author_id: "7003", message_type: MessageType.DEFAULT, sent_at_ms: t0 + 5000, content: "CANARY_OPTOUT_PHYS_DELETE_8304", observed_at_ms: t0 + 5000 },
					{ kind: "message_delete", channel_id: "3001", guild_id: "300", message_ids: [mOptOutDel], observed_at_ms: t0 + 5500 },
				],
			});

			// 1) Open server (Guild 100): zero-delay strict reads work WITHOUT confirmed_channel_ids or consent_grants; retain_hidden omits deleted message from context representation & links/FTS
			const strictOpen = createStrictReadContext({ principalUserId: alice, allowedGuilds: new Set([100n]), atMs: t0 + 10_000 });
			const openPage = readContainer(store, strictOpen, 1001n)!;
			expect(openPage.messages.map((m) => m.content)).toEqual(["live from peer zero delay"]);
			expect(whatHoldsLink(store, strictOpen, "https://example.org/del-hidden").total).toBe(0);

			// Private owner history inspection reveals preserved deleted content + edit history + deletedAt
			const grant = createManifestOwnerGrant("personal.toml");
			const ownerDefault = createManifestOwnerReadContext({ grant, principalUserId: alice, allowedGuilds: new Set([100n, 200n, 300n]), enforcePermissions: false });
			const ownerHistory = createManifestOwnerReadContext({ grant, principalUserId: alice, allowedGuilds: new Set([100n, 200n, 300n]), enforcePermissions: false, includeDeletedHistory: true });
			expect(readContainer(store, ownerDefault, 1001n)!.messages).toHaveLength(1);
			const histPage = readContainer(store, ownerHistory, 1001n, { includeEdits: true })!;
			expect(histPage.messages).toHaveLength(2);
			const delMsg = histPage.messages.find((m) => m.messageId === BigInt(mOpenDel))!;
			expect(delMsg.state).toBe("deleted");
			expect(delMsg.deletedAt).toBe(new Date(t0 + 1500).toISOString());
			expect(delMsg.content).toContain("CANARY_RETAIN_HIDDEN_EDITED_8101");
			expect(delMsg.edits).toHaveLength(2);

			// Switching Guild 100 to physical_erase retroactively scrubs retained deleted bodies to 0 raw-disk bytes!
			store.ingestBatch({
				schema: WIRE_SCHEMA,
				witness: W,
				events: [{ kind: "consent_change", guild_id: "100", action: "server_settings", settings: { deleted_messages: "physical_erase" }, observed_at_ms: t0 + 20_000 }],
			});
			expect(scanDirForCanary(dir, "CANARY_RETAIN_HIDDEN_8101")).toEqual([]);
			expect(scanDirForCanary(dir, "CANARY_RETAIN_HIDDEN_EDITED_8101")).toEqual([]);

			// 2) Marked server (Guild 200): normal read automatically emits [deleted] stub WITHOUT leaking deleted text
			const markedPage = readContainer(store, ownerDefault, 2001n)!;
			expect(markedPage.messages).toHaveLength(1);
			expect(markedPage.messages[0]!.state).toBe("deleted");
			expect(markedPage.messages[0]!.redacted).toBe(true);
			expect(markedPage.messages[0]!.content).toBe("[deleted]");
			// Private history inspection still sees preserved body
			expect(readContainer(store, ownerHistory, 2001n)!.messages[0]!.content).toBe("CANARY_RETAIN_MARKED_8202");

			// 3) Opt-out server (Guild 300): includes everyone by default, physical_erase immediately wiped mOptOutDel, and admin can opt out Bob with audit trail + 0-byte erasure!
			const strictOptOut = createStrictReadContext({ principalUserId: alice, allowedGuilds: new Set([300n]), atMs: t0 + 10_000 });
			const optOutBefore = readContainer(store, strictOptOut, 3001n)!;
			expect(optOutBefore.messages.map((m) => m.authorId)).toEqual([alice, bob]);
			// Deleted message in physical_erase guild has body_zstd = NULL even in ownerHistory!
			expect(readContainer(store, ownerHistory, 3001n)!.messages.find((m) => m.messageId === BigInt(mOptOutDel))).toBeUndefined();
			store.finalizePhysicalErasure();
			expect(scanDirForCanary(dir, "CANARY_OPTOUT_PHYS_DELETE_8304")).toEqual([]);

			// Admin (7099) opts out Bob (7002) -> 0-byte physical erasure + set_by audit trail
			store.ingestBatch({
				schema: WIRE_SCHEMA,
				witness: W,
				events: [{ kind: "consent_change", guild_id: "300", action: "member_withheld", user_id: "7002", actor_user_id: admin.toString(), observed_at_ms: t0 + 30_000 }],
			});
			expect(scanDirForCanary(dir, "CANARY_OPTOUT_ADMIN_8303")).toEqual([]);
			const optOutAfter = readContainer(store, strictOptOut, 3001n)!;
			expect(optOutAfter.messages.filter((m) => !m.redacted).map((m) => m.authorId)).toEqual([alice]);
			const changes = whatChangedSince(store, strictOptOut, { seq: 0n }, { guildId: 300n, kinds: ["author_withdraw"] });
			expect(changes.entries).toHaveLength(1);
			expect(changes.entries[0]!.detail).toMatchObject({ set_by: admin.toString() });

			store.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("edit-enrichment: content-only edit preserves unchanged attachment_media enrichment while removal/delete still cascades", () => {
		const dir = mkdtempSync(join(tmpdir(), "discord-edit-media-"));
		try {
			const dbPath = join(dir, "edit-media.db");
			const store = new DiscordStore(dbPath);
			const media = new AttachmentMediaStore(store);
			const t0 = Date.UTC(2026, 6, 9, 12, 0, 0);
			const m1 = makeSnowflake(t0, 1).toString();

			store.ingestBatch({
				schema: WIRE_SCHEMA,
				witness: W,
				events: [
					{ kind: "guild_upsert", id: "100", name: "G", owner_id: "7001", observed_at_ms: t0 },
					{ kind: "channel_upsert", id: "1001", guild_id: "100", channel_type: ChannelType.GUILD_TEXT, name: "general", observed_at_ms: t0 },
					{
						kind: "message_upsert",
						id: m1,
						channel_id: "1001",
						guild_id: "100",
						author_id: "7001",
						message_type: MessageType.DEFAULT,
						sent_at_ms: t0,
						content: "original caption",
						attachments: [
							{ id: "9001", filename: "keep.ogg", content_type: "audio/ogg", voice: true },
							{ id: "9002", filename: "drop.png", content_type: "image/png" },
						],
						observed_at_ms: t0,
					},
				],
			});

			expect(media.upsert({
				kind: "attachment_media",
				channel_id: "1001",
				message_id: m1,
				attachment_id: "9001",
				state: "retained",
				transcript: "KEEP_TRANSCRIPT_9001",
				observed_at_ms: t0 + 100,
			})).toBe(true);
			expect(media.upsert({
				kind: "attachment_media",
				channel_id: "1001",
				message_id: m1,
				attachment_id: "9002",
				state: "retained",
				description: "DROP_DESC_9002",
				observed_at_ms: t0 + 100,
			})).toBe(true);

			// Content-only edit via message_patch (unchanged attachments MUST keep attachment_media!)
			store.ingestBatch({
				schema: WIRE_SCHEMA,
				witness: W,
				events: [
					{
						kind: "message_patch",
						id: m1,
						channel_id: "1001",
						guild_id: "100",
						content: "edited caption only",
						edited_at_ms: t0 + 200,
						observed_at_ms: t0 + 200,
					},
				],
			});
			const afterContentEdit = media.getForMessage(1001n, BigInt(m1));
			expect(afterContentEdit.map((r) => r.attachmentId)).toEqual([9001n, 9002n]);
			expect(afterContentEdit[0]!.transcript).toBe("KEEP_TRANSCRIPT_9001");

			// Edit that removes attachment 9002 while keeping 9001 MUST cascade-delete ONLY 9002
			store.ingestBatch({
				schema: WIRE_SCHEMA,
				witness: W,
				events: [
					{
						kind: "message_upsert",
						id: m1,
						channel_id: "1001",
						guild_id: "100",
						author_id: "7001",
						message_type: MessageType.DEFAULT,
						sent_at_ms: t0,
						edited_at_ms: t0 + 300,
						content: "edited removing second attachment",
						attachments: [{ id: "9001", filename: "keep.ogg", content_type: "audio/ogg", voice: true }],
						observed_at_ms: t0 + 300,
					},
				],
			});
			const afterPartialRemove = media.getForMessage(1001n, BigInt(m1));
			expect(afterPartialRemove.map((r) => r.attachmentId)).toEqual([9001n]);
			expect(afterPartialRemove[0]!.transcript).toBe("KEEP_TRANSCRIPT_9001");

			// Physical message_delete MUST cascade-delete remaining 9001
			store.ingestBatch({
				schema: WIRE_SCHEMA,
				witness: W,
				events: [
					{ kind: "message_delete", channel_id: "1001", guild_id: "100", message_ids: [m1], observed_at_ms: t0 + 400 },
				],
			});
			expect(media.getForMessage(1001n, BigInt(m1))).toEqual([]);
			store.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("visible-pagination: strict visible pagination fills across omitted rows in both directions, openAround fills neighbors, listPlaces orders by visible activity", () => {
		const dir = mkdtempSync(join(tmpdir(), "discord-vis-page-"));
		try {
			const dbPath = join(dir, "vis-page.db");
			const store = new DiscordStore(dbPath);
			const t0 = Date.UTC(2026, 6, 10, 12, 0, 0);
			const alice = 7001n;
			const bob = 7002n; // shares
			const unshared = 7003n; // does NOT share

			store.ingestBatch({
				schema: WIRE_SCHEMA,
				witness: W,
				events: [
					{ kind: "guild_upsert", id: "100", name: "Shared", owner_id: "7001", observed_at_ms: t0 },
					{ kind: "channel_upsert", id: "1001", guild_id: "100", channel_type: ChannelType.GUILD_TEXT, name: "ch-main", observed_at_ms: t0 },
					{ kind: "channel_upsert", id: "1002", guild_id: "100", channel_type: ChannelType.GUILD_TEXT, name: "ch-unshared-head", observed_at_ms: t0 },
					{ kind: "channel_upsert", id: "1003", guild_id: "100", channel_type: ChannelType.GUILD_TEXT, name: "ch-visible-head", observed_at_ms: t0 },
					{
						kind: "permission_epoch",
						guild_id: "100",
						effective_at_ms: t0,
						complete: true,
						roles: [{ id: "100", name: "@everyone", permissions: (Perm.VIEW_CHANNEL | Perm.READ_MESSAGE_HISTORY).toString(), position: 0 }],
						member_roles: [{ user_id: "7001", role_ids: [], present: true }],
						observed_at_ms: t0,
					},
					{ kind: "consent_change", guild_id: "100", action: "server_activated", confirmed_channel_ids: ["1001", "1002", "1003"], observed_at_ms: t0 },
					{ kind: "consent_change", guild_id: "100", action: "member_shared", user_id: "7001", confirmed_channel_ids: ["1001", "1002", "1003"], observed_at_ms: t0 },
					{ kind: "consent_change", guild_id: "100", action: "member_shared", user_id: "7002", confirmed_channel_ids: ["1001", "1002", "1003"], observed_at_ms: t0 },
				],
			});

			// ch 1001: 100 messages (60 visible from alice/bob interleaved with runs of unshared messages)
			const mainEvents = [];
			const visibleIds: bigint[] = [];
			for (let i = 1; i <= 100; i++) {
				const ts = t0 + i * 1000;
				const id = makeSnowflake(ts, i);
				// Create a 12-message gap of unshared messages right around message 50 so openAround must skip across omitted rows
				const isUnshared = (i >= 44 && i <= 49) || (i >= 51 && i <= 56) || (i % 5 === 0 && i !== 50);
				const author = isUnshared ? unshared : (i % 2 === 0 ? alice : bob);
				if (!isUnshared) visibleIds.push(id);
				mainEvents.push({
					kind: "message_upsert" as const,
					id: id.toString(),
					channel_id: "1001",
					guild_id: "100",
					author_id: author.toString(),
					message_type: MessageType.DEFAULT,
					sent_at_ms: ts,
					content: `msg ${i}`,
					observed_at_ms: ts,
				});
			}

			// ch 1002 has an OLD visible message (t0 + 10s) and the NEWEST RAW message (t0 + 999s) by UNSHARED user!
			// ch 1003 has a NEWER visible message (t0 + 500s) by Alice!
			const m1002Vis = makeSnowflake(t0 + 10_000, 1).toString();
			const m1002Unshared = makeSnowflake(t0 + 999_000, 2).toString();
			const m1003Vis = makeSnowflake(t0 + 500_000, 3).toString();
			store.ingestBatch({
				schema: WIRE_SCHEMA,
				witness: W,
				events: [
					...mainEvents,
					{ kind: "message_upsert", id: m1002Vis, channel_id: "1002", guild_id: "100", author_id: "7001", message_type: MessageType.DEFAULT, sent_at_ms: t0 + 10_000, content: "old visible", observed_at_ms: t0 + 10_000 },
					{ kind: "message_upsert", id: m1002Unshared, channel_id: "1002", guild_id: "100", author_id: "7003", message_type: MessageType.DEFAULT, sent_at_ms: t0 + 999_000, content: "unshared head", observed_at_ms: t0 + 999_000 },
					{ kind: "message_upsert", id: m1003Vis, channel_id: "1003", guild_id: "100", author_id: "7001", message_type: MessageType.DEFAULT, sent_at_ms: t0 + 500_000, content: "newest visible", observed_at_ms: t0 + 500_000 },
				],
			});

			const strictNoStubs = createStrictReadContext({
				principalUserId: alice,
				allowedGuilds: new Set([100n]),
				atMs: t0 + 2_000_000,
				includeWithheldStubs: false,
			});

			// 1) readContainer(oldest) MUST fill full limit=20 across omitted rows and paginate completely through ALL visibleIds
			const walkedAsc: bigint[] = [];
			let cursorAsc: bigint | undefined;
			while (true) {
				const p = readContainer(store, strictNoStubs, 1001n, { order: "oldest", limit: 20, afterId: cursorAsc })!;
				walkedAsc.push(...p.messages.map((m) => m.messageId));
				if (!p.hasMore) break;
				expect(p.messages).toHaveLength(20);
				expect(p.nextCursorId).not.toBeNull();
				cursorAsc = p.nextCursorId!;
			}
			expect(walkedAsc).toEqual(visibleIds);

			// 2) readContainer(newest) MUST also fill full limit=20 across omitted rows in reverse order
			const walkedDesc: bigint[] = [];
			let cursorDesc: bigint | undefined;
			while (true) {
				const p = readContainer(store, strictNoStubs, 1001n, { order: "newest", limit: 20, beforeId: cursorDesc })!;
				walkedDesc.push(...p.messages.map((m) => m.messageId));
				if (!p.hasMore) break;
				expect(p.messages).toHaveLength(20);
				expect(p.nextCursorId).not.toBeNull();
				cursorDesc = p.nextCursorId!;
			}
			expect(walkedDesc).toEqual([...visibleIds].reverse());

			// 3) openAround message 50 MUST skip the 6-message unshared gaps on both sides and return full before=3 and after=3
			const target50 = makeSnowflake(t0 + 50 * 1000, 50);
			const around = openAround(store, strictNoStubs, 1001n, target50, { before: 3, after: 3 })!;
			expect(around.before).toHaveLength(3);
			expect(around.after).toHaveLength(3);
			const idx50 = visibleIds.indexOf(target50);
			expect(around.before.map((m) => m.messageId)).toEqual(visibleIds.slice(idx50 - 3, idx50));
			expect(around.after.map((m) => m.messageId)).toEqual(visibleIds.slice(idx50 + 1, idx50 + 4));

			// 4) listPlaces(limit: 2) MUST order by VISIBLE lastMessageId BEFORE offset/limit:
			//    ch 1003 (visible t0+500s) > ch 1001 (visible t0+99s) > ch 1002 (visible t0+10s, even though raw head is t0+999s!)
			const top2 = listPlaces(store, strictNoStubs, { limit: 2 });
			expect(top2.map((p) => p.channelId)).toEqual([1003n, 1001n]);
			const page2 = listPlaces(store, strictNoStubs, { limit: 2, offset: 2 });
			expect(page2.map((p) => p.channelId)).toEqual([1002n]);

			store.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("early-delete: early deletion is durable across reopen, blocks later originals/forwards/quotes, prevents double-count, and survives withdraw+re-share", () => {
		const dir = mkdtempSync(join(tmpdir(), "discord-early-del-"));
		try {
			const dbPath = join(dir, "early-del.db");
			const t0 = Date.UTC(2026, 6, 11, 12, 0, 0);
			const mEarly = makeSnowflake(t0 + 1000, 1).toString();
			const mPresentCopy = makeSnowflake(t0 + 2000, 2).toString();
			const mLaterCopy = makeSnowflake(t0 + 3000, 3).toString();
			const mDelBeforeWithdraw = makeSnowflake(t0 + 4000, 4).toString();
			const mKeepBeforeWithdraw = makeSnowflake(t0 + 5000, 5).toString();

			const store = new DiscordStore(dbPath);
			store.ingestBatch({
				schema: WIRE_SCHEMA,
				witness: W,
				events: [
					{ kind: "guild_upsert", id: "100", name: "G", owner_id: "7001", observed_at_ms: t0 },
					{ kind: "channel_upsert", id: "1001", guild_id: "100", channel_type: ChannelType.GUILD_TEXT, name: "ch", observed_at_ms: t0 },
					{ kind: "consent_change", guild_id: "100", action: "server_activated", confirmed_channel_ids: ["1001"], observed_at_ms: t0 },
					{ kind: "consent_change", guild_id: "100", action: "member_shared", user_id: "7001", confirmed_channel_ids: ["1001"], observed_at_ms: t0 },
					{ kind: "consent_change", guild_id: "100", action: "member_shared", user_id: "7002", confirmed_channel_ids: ["1001"], observed_at_ms: t0 },
					// Present forward & inline quote of mEarly BEFORE mEarly itself is ever seen
					{
						kind: "message_upsert",
						id: mPresentCopy,
						channel_id: "1001",
						guild_id: "100",
						author_id: "7002",
						message_type: MessageType.DEFAULT,
						sent_at_ms: t0 + 2000,
						content: "carrier before early delete",
						reference: { kind: "forward", guild_id: "100", channel_id: "1001", message_id: mEarly },
						snapshots: [{ index: 0, origin_guild_id: "100", origin_channel_id: "1001", origin_message_id: mEarly, content: "CANARY_EARLY_PRESENT_9101 https://example.org/early-copy" }],
						inline_quote: { channel_id: "1001", message_id: mEarly, content: "CANARY_EARLY_IQ_9102" },
						observed_at_ms: t0 + 2000,
					},
					// Two ordinary messages from Alice: one deleted separately, one live
					{ kind: "message_upsert", id: mDelBeforeWithdraw, channel_id: "1001", guild_id: "100", author_id: "7001", message_type: MessageType.DEFAULT, sent_at_ms: t0 + 4000, content: "CANARY_DELETED_BEFORE_WITHDRAW_9103", observed_at_ms: t0 + 4000 },
					{ kind: "message_upsert", id: mKeepBeforeWithdraw, channel_id: "1001", guild_id: "100", author_id: "7001", message_type: MessageType.DEFAULT, sent_at_ms: t0 + 5000, content: "alive before withdraw", observed_at_ms: t0 + 5000 },
				],
			});

			// Early deletion of mEarly (no local original exists yet!) MUST scrub present copies AND record durable marker
			const rEarly1 = store.ingestBatch({
				schema: WIRE_SCHEMA,
				witness: W,
				events: [{ kind: "message_delete", channel_id: "1001", guild_id: "100", message_ids: [mEarly], observed_at_ms: t0 + 6000 }],
			});
			expect(rEarly1.messagesDeleted).toBe(1);
			// Repeated deletion MUST NOT report a second removal
			const rEarly2 = store.ingestBatch({
				schema: WIRE_SCHEMA,
				witness: W,
				events: [{ kind: "message_delete", channel_id: "1001", guild_id: "100", message_ids: [mEarly], observed_at_ms: t0 + 6100 }],
			});
			expect(rEarly2.messagesDeleted).toBe(0);
			expect(scanDirForCanary(dir, "CANARY_EARLY_PRESENT_9101")).toEqual([]);
			expect(scanDirForCanary(dir, "CANARY_EARLY_IQ_9102")).toEqual([]);

			// Delete mDelBeforeWithdraw separately, then withdraw Alice, then re-share Alice
			const rDel1 = store.ingestBatch({
				schema: WIRE_SCHEMA,
				witness: W,
				events: [{ kind: "message_delete", channel_id: "1001", guild_id: "100", message_ids: [mDelBeforeWithdraw], observed_at_ms: t0 + 6200 }],
			});
			expect(rDel1.messagesDeleted).toBe(1);
			const rDel2 = store.ingestBatch({
				schema: WIRE_SCHEMA,
				witness: W,
				events: [{ kind: "message_delete", channel_id: "1001", guild_id: "100", message_ids: [mDelBeforeWithdraw], observed_at_ms: t0 + 6300 }],
			});
			expect(rDel2.messagesDeleted).toBe(0);

			store.withdrawAuthor(100n, 7001n, t0 + 7000);
			store.ingestBatch({
				schema: WIRE_SCHEMA,
				witness: W,
				events: [{ kind: "consent_change", guild_id: "100", action: "member_shared", user_id: "7001", confirmed_channel_ids: ["1001"], observed_at_ms: t0 + 8000 }],
			});
			store.close();

			// Reopen store to prove anonymous deletion marker survives restart
			const reopened = new DiscordStore(dbPath);
			reopened.ingestBatch({
				schema: WIRE_SCHEMA,
				witness: W,
				events: [
					// Late arrival of mEarly original MUST be rejected
					{ kind: "message_upsert", id: mEarly, channel_id: "1001", guild_id: "100", author_id: "7001", message_type: MessageType.DEFAULT, sent_at_ms: t0 + 1000, content: "CANARY_EARLY_ORIGINAL_LATE_9104", observed_at_ms: t0 + 9000 },
					// Late forward/quote of mEarly MUST be refused/redacted
					{
						kind: "message_upsert",
						id: mLaterCopy,
						channel_id: "1001",
						guild_id: "100",
						author_id: "7002",
						message_type: MessageType.DEFAULT,
						sent_at_ms: t0 + 3000,
						content: "carrier after reopen",
						reference: { kind: "forward", guild_id: "100", channel_id: "1001", message_id: mEarly },
						snapshots: [{ index: 0, origin_guild_id: "100", origin_channel_id: "1001", origin_message_id: mEarly, content: "CANARY_EARLY_LATER_FWD_9105" }],
						inline_quote: { channel_id: "1001", message_id: mEarly, content: "CANARY_EARLY_LATER_IQ_9106" },
						observed_at_ms: t0 + 9000,
					},
					// Re-backfill after re-share: mDelBeforeWithdraw MUST NOT return, while mKeepBeforeWithdraw MUST cleanly return!
					{ kind: "message_upsert", id: mDelBeforeWithdraw, channel_id: "1001", guild_id: "100", author_id: "7001", message_type: MessageType.DEFAULT, sent_at_ms: t0 + 4000, content: "CANARY_DELETED_BEFORE_WITHDRAW_9103", observed_at_ms: t0 + 9000 },
					{ kind: "message_upsert", id: mKeepBeforeWithdraw, channel_id: "1001", guild_id: "100", author_id: "7001", message_type: MessageType.DEFAULT, sent_at_ms: t0 + 5000, content: "alive before withdraw", observed_at_ms: t0 + 9000 },
				],
			});

			const grant = createManifestOwnerGrant("personal.toml");
			const ownerCtx = createManifestOwnerReadContext({ grant, principalUserId: 7001n, allowedGuilds: new Set([100n]), enforcePermissions: false });
			const page = readContainer(reopened, ownerCtx, 1001n)!;
			expect(page.messages.find((m) => m.messageId === BigInt(mEarly))).toBeUndefined();
			expect(page.messages.find((m) => m.messageId === BigInt(mDelBeforeWithdraw))).toBeUndefined();
			expect(page.messages.find((m) => m.messageId === BigInt(mKeepBeforeWithdraw))?.content).toBe("alive before withdraw");

			expect(scanDirForCanary(dir, "CANARY_EARLY_ORIGINAL_LATE_9104")).toEqual([]);
			expect(scanDirForCanary(dir, "CANARY_EARLY_LATER_FWD_9105")).toEqual([]);
			expect(scanDirForCanary(dir, "CANARY_EARLY_LATER_IQ_9106")).toEqual([]);
			expect(scanDirForCanary(dir, "CANARY_DELETED_BEFORE_WITHDRAW_9103")).toEqual([]);
			reopened.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("physical-delete-wal: physical_erase message_delete immediately truncates WAL (0 raw bytes) and stamps pending marker transactionally if reader blocks", () => {
		const dir = mkdtempSync(join(tmpdir(), "discord-phys-wal-"));
		try {
			const dbPath = join(dir, "phys-wal.db");
			const t0 = Date.UTC(2026, 6, 12, 12, 0, 0);
			const m1 = makeSnowflake(t0 + 1000, 1).toString();
			const m2 = makeSnowflake(t0 + 2000, 2).toString();
			const store = new DiscordStore(dbPath);
			store.ingestBatch({
				schema: WIRE_SCHEMA,
				witness: W,
				events: [
					{ kind: "guild_upsert", id: "100", name: "EraseGuild", owner_id: "7001", observed_at_ms: t0 },
					{ kind: "channel_upsert", id: "1001", guild_id: "100", channel_type: ChannelType.GUILD_TEXT, name: "ch", observed_at_ms: t0 },
					{ kind: "consent_change", guild_id: "100", action: "server_activated", confirmed_channel_ids: ["1001"], observed_at_ms: t0 },
					{ kind: "consent_change", guild_id: "100", action: "server_settings", settings: { deleted_messages: "physical_erase" }, observed_at_ms: t0 },
					{ kind: "message_upsert", id: m1, channel_id: "1001", guild_id: "100", author_id: "7001", message_type: MessageType.DEFAULT, sent_at_ms: t0 + 1000, content: "CANARY_IMMEDIATE_DEL_9201", observed_at_ms: t0 + 1000 },
					{ kind: "message_upsert", id: m2, channel_id: "1001", guild_id: "100", author_id: "7001", message_type: MessageType.DEFAULT, sent_at_ms: t0 + 2000, content: "CANARY_BUSY_DEL_9202", observed_at_ms: t0 + 2000 },
				],
			});

			// 1) Normal physical_erase single delete MUST leave 0 raw bytes in .db AND -wal immediately (no manual finalize call!)
			store.ingestBatch({
				schema: WIRE_SCHEMA,
				witness: W,
				events: [{ kind: "message_delete", channel_id: "1001", guild_id: "100", message_ids: [m1], observed_at_ms: t0 + 3000 }],
			});
			expect(store.hasPendingErasureCheckpoint()).toBe(false);
			expect(scanDirForCanary(dir, "CANARY_IMMEDIATE_DEL_9201")).toEqual([]);

			// 2) With a concurrent reader snapshot open, physical_erase single delete MUST persist pending recovery flag and auto-recover on restart
			const reader = new DiscordStore(dbPath, { readonly: true });
			reader.db.exec("BEGIN");
			reader.db.query("SELECT COUNT(*) FROM messages").get();

			store.ingestBatch({
				schema: WIRE_SCHEMA,
				witness: W,
				events: [{ kind: "message_delete", channel_id: "1001", guild_id: "100", message_ids: [m2], observed_at_ms: t0 + 4000 }],
			});
			expect(store.hasPendingErasureCheckpoint()).toBe(true);
			store.close();
			reader.db.exec("COMMIT");
			reader.close();

			const reopened = new DiscordStore(dbPath);
			expect(reopened.hasPendingErasureCheckpoint()).toBe(false);
			expect(scanDirForCanary(dir, "CANARY_BUSY_DEL_9202")).toEqual([]);
			reopened.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("reconciled-core: PK-only batch-coalesced stats, departed-guild deleted_messages cleanup, 2-level UUID erasure recovery, 9-mode policy matrix with DeletedHistoryGrant, and readTimeline", () => {
		const dir = mkdtempSync(join(tmpdir(), "discord-reconciled-"));
		try {
			const dbPath = join(dir, "reconciled.db");
			const store = new DiscordStore(dbPath);
			const t0 = Date.UTC(2026, 6, 14, 12, 0, 0);
			const alice = 7001n;
			const bob = 7002n;
			const unshared = 7003n;

			// 1) channel_author_stats MUST be PK-only (zero secondary indexes!)
			const casIndexes = store.db.query<{ name: string; origin: string }, []>("PRAGMA index_list('channel_author_stats')").all();
			expect(casIndexes.filter((idx) => idx.origin !== "pk")).toEqual([]);

			// 2) Full 9-combination policy matrix: (opt_in | opt_out | open) x (retain_hidden | retain_marked | physical_erase)
			const modes: MembershipMode[] = ["opt_in", "opt_out", "open"];
			const policies: DeletedMessagePolicy[] = ["retain_hidden", "retain_marked", "physical_erase"];
			let seq = 0;
			for (const mode of modes) {
				for (const pol of policies) {
					seq++;
					const gid = BigInt(1000 + seq);
					const chId = BigInt(20000 + seq);
					const mShare = makeSnowflake(t0 + seq * 10_000 + 1000, 1).toString();
					const mUnshare = makeSnowflake(t0 + seq * 10_000 + 2000, 2).toString();
					const canary = `CANARY_MATRIX_${mode}_${pol}_${seq}`;

					store.ingestBatch({
						schema: WIRE_SCHEMA,
						witness: W,
						events: [
							{ kind: "guild_upsert", id: gid.toString(), name: `G_${mode}_${pol}`, owner_id: alice.toString(), observed_at_ms: t0 },
							{ kind: "channel_upsert", id: chId.toString(), guild_id: gid.toString(), channel_type: ChannelType.GUILD_TEXT, name: "room", observed_at_ms: t0 },
							{
								kind: "permission_epoch",
								guild_id: gid.toString(),
								effective_at_ms: t0,
								complete: true,
								roles: [{ id: gid.toString(), name: "@everyone", permissions: (Perm.VIEW_CHANNEL | Perm.READ_MESSAGE_HISTORY).toString(), position: 0 }],
								member_roles: [
									{ user_id: alice.toString(), role_ids: [], present: true },
									{ user_id: bob.toString(), role_ids: [], present: true },
									{ user_id: unshared.toString(), role_ids: [], present: true },
								],
								observed_at_ms: t0,
							},
							{
								kind: "consent_change",
								guild_id: gid.toString(),
								action: "server_activated",
								...(mode !== "open" ? { confirmed_channel_ids: [chId.toString()] } : {}),
								observed_at_ms: t0,
							},
							{
								kind: "consent_change",
								guild_id: gid.toString(),
								action: "server_settings",
								settings: { membership_mode: mode, deleted_messages: pol },
								observed_at_ms: t0,
							},
							...(mode === "opt_in"
								? [
									{ kind: "consent_change" as const, guild_id: gid.toString(), action: "member_shared" as const, user_id: alice.toString(), confirmed_channel_ids: [chId.toString()], observed_at_ms: t0 },
									{ kind: "consent_change" as const, guild_id: gid.toString(), action: "member_shared" as const, user_id: bob.toString(), confirmed_channel_ids: [chId.toString()], observed_at_ms: t0 },
								]
								: []),
							{ kind: "message_upsert", id: mShare, channel_id: chId.toString(), guild_id: gid.toString(), author_id: bob.toString(), message_type: MessageType.DEFAULT, sent_at_ms: t0 + seq * 10_000 + 1000, content: `${canary}_v1`, observed_at_ms: t0 + seq * 10_000 + 1000 },
							{ kind: "message_patch", id: mShare, channel_id: chId.toString(), guild_id: gid.toString(), content: `${canary}_v2`, edited_at_ms: t0 + seq * 10_000 + 1500, observed_at_ms: t0 + seq * 10_000 + 1500 },
							{ kind: "message_upsert", id: mUnshare, channel_id: chId.toString(), guild_id: gid.toString(), author_id: unshared.toString(), message_type: MessageType.DEFAULT, sent_at_ms: t0 + seq * 10_000 + 2000, content: `UNSHARED_BODY_${seq}`, observed_at_ms: t0 + seq * 10_000 + 2000 },
							// Delete both messages
							{ kind: "message_delete", channel_id: chId.toString(), guild_id: gid.toString(), message_ids: [mShare, mUnshare], observed_at_ms: t0 + seq * 10_000 + 3000 },
						],
					});

					const ordinaryStrict = createStrictReadContext({ principalUserId: alice, allowedGuilds: new Set([gid]), atMs: t0 + 999_999, includeDeletedHistory: true });
					const forgedStrict = createStrictReadContext({
						principalUserId: alice,
						allowedGuilds: new Set([gid]),
						atMs: t0 + 999_999,
						includeDeletedHistory: true,
						deletedHistoryGrant: { kind: "deleted_history", reason: "forged" } as unknown as ReturnType<typeof createDeletedHistoryGrant>,
					});
					const managerStrict = createStrictReadContext({
						principalUserId: alice,
						allowedGuilds: new Set([gid]),
						atMs: t0 + 999_999,
						includeDeletedHistory: true,
						deletedHistoryGrant: createDeletedHistoryGrant("manager_channel_archive"),
					});

					// Ordinary strict & forged-grant strict MUST NEVER see deleted body!
					for (const ctx of [ordinaryStrict, forgedStrict]) {
						const p = readContainer(store, ctx, chId)!;
						for (const m of p.messages) {
							expect(m.content).not.toContain(canary);
							expect(m.content).not.toContain(`UNSHARED_BODY_${seq}`);
						}
						if (pol === "retain_marked") {
							expect(p.messages.some((m) => m.state === "deleted" && m.content === "[deleted]")).toBe(true);
						} else {
							expect(p.messages).toHaveLength(0);
						}
					}

					// Manager strict with verified DeletedHistoryGrant:
					const mgrPage = readContainer(store, managerStrict, chId, { includeEdits: true })!;
					if (pol === "physical_erase") {
						expect(mgrPage.messages).toHaveLength(0);
						expect(scanDirForCanary(dir, canary)).toEqual([]);
					} else {
						const bobDel = mgrPage.messages.find((m) => m.messageId === BigInt(mShare))!;
						expect(bobDel.state).toBe("deleted");
						expect(bobDel.content).toBe(`${canary}_v2`);
						expect(bobDel.edits).toHaveLength(2);
						// In opt_in mode, unshared member's deleted message MUST NOT be revealed even to manager!
						if (mode === "opt_in") {
							expect(mgrPage.messages.find((m) => m.messageId === BigInt(mUnshare))?.content ?? "").not.toContain(`UNSHARED_BODY_${seq}`);
						}
					}
				}
			}

			// 3) Departed guild cleanup MUST purge deleted_messages for that guild (zero departed-guild snowflakes on disk!)
			const beforeLeaveDel = store.db.query<{ n: bigint }, [bigint]>("SELECT COUNT(*) AS n FROM deleted_messages WHERE guild_id = ?").get(1001n)!;
			expect(Number(beforeLeaveDel.n)).toBeGreaterThan(0);
			store.withdrawGuild(1001n, "server_left", t0 + 500_000);
			const afterLeaveDel = store.db.query<{ n: bigint }, [bigint]>("SELECT COUNT(*) AS n FROM deleted_messages WHERE guild_id = ?").get(1001n)!;
			expect(Number(afterLeaveDel.n)).toBe(0);
			// Other guilds' deleted_messages remain intact
			const otherGuildDel = store.db.query<{ n: bigint }, [bigint]>("SELECT COUNT(*) AS n FROM deleted_messages WHERE guild_id = ?").get(1002n)!;
			expect(Number(otherGuildDel.n)).toBeGreaterThan(0);

			// 4) 2-level UUID erasure recovery: busy withdrawAuthor records "full:<uuid>", and startup recovery MUST run ftsOptimized=true!
			const mBusy = makeSnowflake(t0 + 600_000, 1).toString();
			store.ingestBatch({
				schema: WIRE_SCHEMA,
				witness: W,
				events: [
					{ kind: "message_upsert", id: mBusy, channel_id: "20002", guild_id: "1002", author_id: bob.toString(), message_type: MessageType.DEFAULT, sent_at_ms: t0 + 600_000, content: "CANARY_2LEVEL_FULL_RECOVER", observed_at_ms: t0 + 600_000 },
				],
			});
			const reader = new DiscordStore(dbPath, { readonly: true });
			reader.db.exec("BEGIN");
			reader.db.query("SELECT COUNT(*) FROM messages").get();
			store.withdrawAuthor(1002n, bob, t0 + 610_000);
			const pendingVal = store.db.query<{ value: string }, []>("SELECT value FROM meta WHERE key = 'erasure_checkpoint_pending'").get()?.value;
			expect(pendingVal?.startsWith("full:")).toBe(true);
			store.close();
			reader.db.exec("COMMIT");
			reader.close();

			const reopened = new DiscordStore(dbPath);
			expect(reopened.hasPendingErasureCheckpoint()).toBe(false);
			expect(reopened.lastErasureReceipt?.ok).toBe(true);
			expect(reopened.lastErasureReceipt?.ftsOptimized).toBe(true);
			expect(scanDirForCanary(dir, "CANARY_2LEVEL_FULL_RECOVER")).toEqual([]);

			// 5) readTimeline: merges multiple channels chronologically BEFORE limit (both oldest and newest) and respects guildId filter
			const tlCh1 = 30001n;
			const tlCh2 = 30002n;
			const tlOtherGuildCh = 30003n;
			const tlEvents = [
				{ kind: "guild_upsert" as const, id: "5000", name: "TL", owner_id: alice.toString(), observed_at_ms: t0 },
				{ kind: "guild_upsert" as const, id: "5001", name: "TL_OTHER", owner_id: alice.toString(), observed_at_ms: t0 },
				{ kind: "channel_upsert" as const, id: tlCh1.toString(), guild_id: "5000", channel_type: ChannelType.GUILD_TEXT, name: "a", observed_at_ms: t0 },
				{ kind: "channel_upsert" as const, id: tlCh2.toString(), guild_id: "5000", channel_type: ChannelType.GUILD_TEXT, name: "b", observed_at_ms: t0 },
				{ kind: "channel_upsert" as const, id: tlOtherGuildCh.toString(), guild_id: "5001", channel_type: ChannelType.GUILD_TEXT, name: "other", observed_at_ms: t0 },
				{ kind: "consent_change" as const, guild_id: "5000", action: "server_activated" as const, reason: "personal_manifest", observed_at_ms: t0 },
				{ kind: "consent_change" as const, guild_id: "5001", action: "server_activated" as const, reason: "personal_manifest", observed_at_ms: t0 },
			];
			const expectedOrder: bigint[] = [];
			for (let i = 1; i <= 10; i++) {
				const ts = t0 + 700_000 + i * 1000;
				const id = makeSnowflake(ts, i);
				const ch = i % 2 === 0 ? tlCh2 : tlCh1;
				expectedOrder.push(id);
				tlEvents.push({
					kind: "message_upsert" as const,
					id: id.toString(),
					channel_id: ch.toString(),
					guild_id: "5000",
					author_id: alice.toString(),
					message_type: MessageType.DEFAULT,
					sent_at_ms: ts,
					content: `tl ${i}`,
					observed_at_ms: ts,
				} as any);
			}
			tlEvents.push({
				kind: "message_upsert" as const,
				id: makeSnowflake(t0 + 700_500, 99).toString(),
				channel_id: tlOtherGuildCh.toString(),
				guild_id: "5001",
				author_id: alice.toString(),
				message_type: MessageType.DEFAULT,
				sent_at_ms: t0 + 700_500,
				content: "wrong guild",
				observed_at_ms: t0 + 700_500,
			} as any);
			reopened.ingestBatch({ schema: WIRE_SCHEMA, witness: W, events: tlEvents as any });

			const grant = createManifestOwnerGrant("personal.toml");
			const tlCtx = createManifestOwnerReadContext({ grant, principalUserId: alice, allowedGuilds: new Set([5000n, 5001n]), enforcePermissions: false });
			const tlAsc1 = readTimeline(reopened, tlCtx, { channelIds: [tlCh1, tlCh2, tlOtherGuildCh], guildId: 5000n, order: "oldest", limit: 4 });
			expect(tlAsc1.messages.map((m) => m.messageId)).toEqual(expectedOrder.slice(0, 4));
			expect(tlAsc1.hasMore).toBe(true);
			const tlAsc2 = readTimeline(reopened, tlCtx, { channelIds: [tlCh1, tlCh2, tlOtherGuildCh], guildId: 5000n, order: "oldest", afterId: tlAsc1.nextCursorId!, limit: 10 });
			expect(tlAsc2.messages.map((m) => m.messageId)).toEqual(expectedOrder.slice(4));
			expect(tlAsc2.hasMore).toBe(false);

			const tlDesc = readTimeline(reopened, tlCtx, { channelIds: [tlCh1, tlCh2], guildId: 5000n, order: "newest", limit: 3 });
			expect(tlDesc.messages.map((m) => m.messageId)).toEqual(expectedOrder.slice(-3).reverse());
			expect(tlDesc.hasMore).toBe(true);

			reopened.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
