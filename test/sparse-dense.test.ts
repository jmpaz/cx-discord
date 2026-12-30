import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { resolveContextSet } from "../src/later/compose.ts";
import { Perm } from "../src/permissions.ts";
import {
	createManifestOwnerGrant,
	createManifestOwnerReadContext,
	createStrictReadContext,
	listPlaces,
	openAround,
	readContainer,
	readWireTarget,
} from "../src/query.ts";
import { ChannelType, makeSnowflake } from "../src/snowflake.ts";
import { DiscordStore } from "../src/store.ts";
import { WIRE_SCHEMA, type WireEvent } from "../src/wire.ts";

const t0 = Date.UTC(2025, 6, 1);
const witness = { id: "sparse-dense-test", kind: "bot_gateway" as const, mode: "live" as const };
const mid = (i: number) => makeSnowflake(t0 + i, 0);

test("adaptive grant lookup matches across sparse channels, >400 author promotion, webhooks, and listPlaces", () => {
	const store = new DiscordStore(":memory:");
	try {
		const ingest = (events: WireEvent[]) => store.ingestBatch({ schema: WIRE_SCHEMA, witness, events });
		ingest([
			{ kind: "guild_upsert", id: "100", name: "BigServer", owner_id: "999", observed_at_ms: t0 },
			{ kind: "channel_upsert", id: "200", guild_id: "100", channel_type: ChannelType.GUILD_TEXT, name: "sparse", observed_at_ms: t0 },
			{ kind: "channel_upsert", id: "201", guild_id: "100", channel_type: ChannelType.GUILD_TEXT, name: "dense", observed_at_ms: t0 },
			{
				kind: "permission_epoch",
				guild_id: "100",
				effective_at_ms: t0,
				observed_at_ms: t0,
				complete: true,
				roles: [{ id: "100", name: "@everyone", permissions: String(Perm.VIEW_CHANNEL | Perm.READ_MESSAGE_HISTORY), position: 0 }],
				member_roles: [{ user_id: "999", role_ids: [], present: true }],
			},
			{ kind: "consent_change", action: "server_activated", guild_id: "100", confirmed_channel_ids: ["200", "201"], observed_at_ms: t0 },
		]);

		// 600 guild grants (crosses the 400-author promotion threshold for dense, stays far above sparse's 20 authors)
		const grantEvents: WireEvent[] = [];
		for (let u = 0; u < 600; u++) {
			if (u % 3 === 2) continue; // 400 sharing, 200 not sharing
			grantEvents.push({
				kind: "consent_change",
				action: "member_shared",
				guild_id: "100",
				user_id: String(1000 + u),
				confirmed_channel_ids: ["200", "201"],
				observed_at_ms: t0,
			});
		}
		ingest(grantEvents);

		// Channel 200 (sparse): 20 distinct authors + 1 webhook from a sharing author (must be excluded in strict shared mode)
		const sparseEvents: WireEvent[] = [];
		let sparseExpected = 0;
		for (let i = 0; i < 60; i++) {
			const u = i % 20;
			if (u % 3 !== 2) sparseExpected++;
			sparseEvents.push({
				kind: "message_upsert",
				id: String(mid(i)),
				guild_id: "100",
				channel_id: "200",
				author_id: String(1000 + u),
				message_type: 0,
				sent_at_ms: t0 + i,
				observed_at_ms: t0 + i,
				content: `sparse-${i}`,
			});
		}
		sparseEvents.push({
			kind: "message_upsert",
			id: String(mid(60)),
			guild_id: "100",
			channel_id: "200",
			author_id: "1000",
			webhook_id: "777",
			message_type: 0,
			sent_at_ms: t0 + 60,
			observed_at_ms: t0 + 60,
			content: "webhook-hidden",
		});
		ingest(sparseEvents);

		// Channel 201 (dense): 500 distinct authors (> 400 threshold, triggers guild preload promotion)
		const denseEvents: WireEvent[] = [];
		let denseExpected = 0;
		for (let u = 0; u < 500; u++) {
			if (u % 3 !== 2) denseExpected++;
			denseEvents.push({
				kind: "message_upsert",
				id: String(mid(100 + u)),
				guild_id: "100",
				channel_id: "201",
				author_id: String(1000 + u),
				message_type: 0,
				sent_at_ms: t0 + 100 + u,
				observed_at_ms: t0 + 100 + u,
				content: `dense-${u}`,
			});
		}
		ingest(denseEvents);

		const ctx = createStrictReadContext({
			principalUserId: 999n,
			allowedGuilds: new Set([100n]),
			includeWithheldStubs: false,
			atMs: t0 + 1000,
		});

		const sparsePage = readContainer(store, ctx, 200n, { limit: 100 });
		expect(sparsePage?.total).toBe(sparseExpected);
		expect(sparsePage?.messages).toHaveLength(sparseExpected);
		expect(sparsePage?.messages.some((m) => m.content === "webhook-hidden")).toBeFalse();

		const densePage = readContainer(store, ctx, 201n, { limit: 1000 });
		expect(densePage?.total).toBe(denseExpected);
		expect(densePage?.messages).toHaveLength(denseExpected);

		const places = listPlaces(store, ctx, { guildId: 100n });
		const byId = new Map(places.map((p) => [p.channelId, p]));
		expect(byId.get(200n)?.messageCount).toBe(sparseExpected);
		expect(byId.get(201n)?.messageCount).toBe(denseExpected);
	} finally {
		store.close();
	}
});

test("readWireTarget matches openAround target hydration for edits, links, withheld, and missing messages", () => {
	const store = new DiscordStore(":memory:");
	try {
		const ingest = (events: WireEvent[]) => store.ingestBatch({ schema: WIRE_SCHEMA, witness, events });
		ingest([
			{ kind: "guild_upsert", id: "100", name: "Studio", owner_id: "999", observed_at_ms: t0 },
			{ kind: "channel_upsert", id: "200", guild_id: "100", channel_type: ChannelType.GUILD_TEXT, name: "general", observed_at_ms: t0 },
			{
				kind: "permission_epoch",
				guild_id: "100",
				effective_at_ms: t0,
				observed_at_ms: t0,
				complete: true,
				roles: [{ id: "100", name: "@everyone", permissions: String(Perm.VIEW_CHANNEL | Perm.READ_MESSAGE_HISTORY), position: 0 }],
				member_roles: [{ user_id: "999", role_ids: [], present: true }],
			},
			{ kind: "consent_change", action: "server_activated", guild_id: "100", confirmed_channel_ids: ["200"], observed_at_ms: t0 },
			{ kind: "consent_change", action: "member_shared", guild_id: "100", user_id: "301", confirmed_channel_ids: ["200"], observed_at_ms: t0 },
			{ kind: "message_upsert", id: String(mid(1)), guild_id: "100", channel_id: "200", author_id: "301", message_type: 0, sent_at_ms: t0 + 1, observed_at_ms: t0 + 1, content: "v1 https://example.invalid/a" },
			{ kind: "message_patch", id: String(mid(1)), guild_id: "100", channel_id: "200", edited_at_ms: t0 + 2, observed_at_ms: t0 + 2, content: "v2 https://example.invalid/b" },
			{ kind: "message_upsert", id: String(mid(2)), guild_id: "100", channel_id: "200", author_id: "302", message_type: 0, sent_at_ms: t0 + 3, observed_at_ms: t0 + 3, content: "unshared" },
		]);

		const ctx = createStrictReadContext({
			principalUserId: 999n,
			allowedGuilds: new Set([100n]),
			includeWithheldStubs: false,
			atMs: t0 + 100,
		});

		const viaTarget = readWireTarget(store, ctx, 200n, mid(1));
		const viaOpen = openAround(store, ctx, 200n, mid(1), { before: 0, after: 0, maxReplies: 0 });
		expect(viaTarget?.message).toEqual(viaOpen?.message);
		expect(viaTarget?.message.edits?.map((e) => e.content)).toEqual(["v1 https://example.invalid/a", "v2 https://example.invalid/b"]);
		expect(viaTarget?.message.links?.map((l) => l.urlKey)).toContain("https://example.invalid/b");

		expect(readWireTarget(store, ctx, 200n, mid(2))).toBeNull();
		expect(readWireTarget(store, ctx, 200n, mid(999))).toBeNull();
	} finally {
		store.close();
	}
});

test("bounded hybrid timeline matches exact set across dense, rare (<8/256 switch), empty, and parent+threads shapes", () => {
	const store = new DiscordStore(":memory:");
	try {
		const ingest = (events: WireEvent[]) => store.ingestBatch({ schema: WIRE_SCHEMA, witness, events });
		ingest([
			{ kind: "guild_upsert", id: "100", name: "Dense", observed_at_ms: t0 },
			{ kind: "guild_upsert", id: "101", name: "Rare", observed_at_ms: t0 },
			{ kind: "channel_upsert", id: "200", guild_id: "100", channel_type: ChannelType.GUILD_TEXT, name: "d-main", observed_at_ms: t0 },
			{ kind: "channel_upsert", id: "201", guild_id: "100", channel_type: ChannelType.PUBLIC_THREAD, parent_id: "200", name: "d-thread", observed_at_ms: t0 },
			{ kind: "channel_upsert", id: "202", guild_id: "100", channel_type: ChannelType.GUILD_TEXT, name: "no-threads", observed_at_ms: t0 },
			{ kind: "channel_upsert", id: "203", guild_id: "101", channel_type: ChannelType.GUILD_TEXT, name: "r-main", observed_at_ms: t0 },
			{ kind: "channel_upsert", id: "204", guild_id: "101", channel_type: ChannelType.PUBLIC_THREAD, parent_id: "203", name: "r-thread", observed_at_ms: t0 },
		]);

		const events: WireEvent[] = [];
		const rareIds: bigint[] = [];
		const rareParentIds: bigint[] = [];
		const denseParentIds: bigint[] = [];
		// 1,200 messages: guild 101 appears every 100th message (2 in first 256 -> triggers CROSS JOIN fallback!)
		for (let i = 0; i < 1200; i++) {
			const rare = i % 100 === 50;
			const gid = rare ? "101" : "100";
			const cid = rare ? (i % 200 === 50 ? "203" : "204") : (i % 3 === 0 ? "201" : i % 3 === 1 ? "200" : "202");
			const id = mid(i);
			if (rare) {
				rareIds.push(id);
				rareParentIds.push(id);
			} else if (cid === "200" || cid === "201") {
				denseParentIds.push(id);
			}
			events.push({
				kind: "message_upsert",
				id: String(id),
				guild_id: gid,
				channel_id: cid,
				author_id: "301",
				message_type: 0,
				sent_at_ms: t0 + i,
				observed_at_ms: t0 + i,
				content: `m-${i}`,
			});
		}
		ingest(events);

		const ctx = createManifestOwnerReadContext({
			grant: createManifestOwnerGrant("test"),
			principalUserId: 300n,
			allowedGuilds: new Set([100n, 101n]),
			enforcePermissions: false,
		});

		const rareRes = resolveContextSet(store, ctx, [{ kind: "guild", guildId: 101n }], { maxMessages: 50 });
		expect(rareRes.messages.map((m) => m.messageId)).toEqual(rareIds);
		expect(rareRes.truncated).toBeFalse();

		const rareParent = resolveContextSet(store, ctx, [{ kind: "channel", channelId: 203n, threads: "include" }], { maxMessages: 50 });
		expect(rareParent.messages.map((m) => m.messageId)).toEqual(rareParentIds);

		const denseParent = resolveContextSet(store, ctx, [{ kind: "channel", channelId: 200n, threads: "include", afterMs: t0 + 10, beforeMs: t0 + 500 }], { maxMessages: 25 });
		expect(denseParent.messages.map((m) => m.messageId)).toEqual(denseParentIds.filter((id) => id >= mid(10) && id <= mid(500)).slice(0, 25));
		expect(denseParent.truncated).toBeTrue();

		const emptyThreads = resolveContextSet(store, ctx, [{ kind: "channel", channelId: 202n, threads: "only" }], { maxMessages: 50 });
		expect(emptyThreads.messages).toHaveLength(0);
		expect(emptyThreads.truncated).toBeFalse();

		const noThreadsInclude = resolveContextSet(store, ctx, [{ kind: "channel", channelId: 202n, threads: "include" }], { maxMessages: 10 });
		expect(noThreadsInclude.messages).toHaveLength(10);
		expect(noThreadsInclude.messages.every((m) => m.channelId === 202n)).toBeTrue();
	} finally {
		store.close();
	}
});

test("adaptive grant lookup stays chunked past 400 authors when the guild roster is sparse and promotes when dense", () => {
	const store = new DiscordStore(":memory:");
	try {
		const ingest = (events: WireEvent[]) => store.ingestBatch({ schema: WIRE_SCHEMA, witness, events });
		ingest([
			{ kind: "guild_upsert", id: "100", name: "SparseRoster", owner_id: "999", observed_at_ms: t0 },
			{ kind: "channel_upsert", id: "200", guild_id: "100", channel_type: ChannelType.GUILD_TEXT, name: "mid", observed_at_ms: t0 },
			{
				kind: "permission_epoch",
				guild_id: "100",
				effective_at_ms: t0,
				observed_at_ms: t0,
				complete: true,
				roles: [{ id: "100", name: "@everyone", permissions: String(Perm.VIEW_CHANNEL | Perm.READ_MESSAGE_HISTORY), position: 0 }],
				member_roles: [{ user_id: "999", role_ids: [], present: true }],
			},
			{ kind: "consent_change", action: "server_activated", guild_id: "100", confirmed_channel_ids: ["200"], observed_at_ms: t0 },
		]);

		// 405 authors in channel 200 (crosses 400). First with 405 grants (dense <= 2*405 -> promotes to guild scan).
		const msgs: WireEvent[] = [];
		const baseGrants: WireEvent[] = [];
		let expected = 0;
		for (let u = 0; u < 405; u++) {
			if (u % 5 !== 4) {
				expected++;
				baseGrants.push({ kind: "consent_change", action: "member_shared", guild_id: "100", user_id: String(1000 + u), confirmed_channel_ids: ["200"], observed_at_ms: t0 });
			}
			msgs.push({ kind: "message_upsert", id: String(mid(u)), guild_id: "100", channel_id: "200", author_id: String(1000 + u), message_type: 0, sent_at_ms: t0 + u, observed_at_ms: t0 + u, content: `u-${u}` });
		}
		ingest([...baseGrants, ...msgs]);

		const ctx = createStrictReadContext({ principalUserId: 999n, allowedGuilds: new Set([100n]), includeWithheldStubs: false, atMs: t0 + 5000 });
		const countPaths = () => {
			const counts = { all: 0, batch: 0, probe: 0 };
			const orig = store.db.query;
			store.db.query = ((sql: string, ...args: unknown[]) => {
				if (sql.includes("FROM consent_grants")) {
					if (sql.includes("OFFSET")) counts.probe++;
					else if (sql.includes("user_id IN")) counts.batch++;
					else if (!sql.includes("user_id = ?")) counts.all++;
				}
				return orig.apply(store.db, [sql, ...args] as Parameters<typeof orig>);
			}) as typeof store.db.query;
			try {
				const page = readContainer(store, ctx, 200n, { limit: 500 });
				return { page, counts };
			} finally {
				store.db.query = orig;
			}
		};

		const dense = countPaths();
		expect(dense.page?.total).toBe(expected);
		expect(dense.counts.probe).toBe(1);
		expect(dense.counts.all).toBe(1);
		expect(dense.counts.batch).toBe(0);

		// Add 1,000 unrelated grants so total grants (1,324) > 2 * 405 (810) -> probe hits and stays chunked (2 batches, 0 full scans!)
		const extraGrants: WireEvent[] = [];
		for (let u = 0; u < 1000; u++) {
			extraGrants.push({ kind: "consent_change", action: "member_shared", guild_id: "100", user_id: String(5000 + u), confirmed_channel_ids: ["200"], observed_at_ms: t0 });
		}
		ingest(extraGrants);

		const sparse = countPaths();
		expect(sparse.page?.total).toBe(expected);
		expect(sparse.page?.messages.map((m) => m.messageId)).toEqual(dense.page?.messages.map((m) => m.messageId));
		expect(sparse.counts.probe).toBe(1);
		expect(sparse.counts.all).toBe(0);
		expect(sparse.counts.batch).toBe(2);
	} finally {
		store.close();
	}
});

test("every package.json export exists and ./compose loads cleanly", async () => {
	const root = resolve(import.meta.dir, "..");
	const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { exports: Record<string, string> };
	for (const [subpath, target] of Object.entries(pkg.exports)) {
		const abs = resolve(root, target);
		expect(existsSync(abs), `${subpath} -> ${target}`).toBeTrue();
	}
	const mod = await import(pathToFileURL(resolve(root, pkg.exports["./compose"]!)).href);
	expect(typeof mod.resolveContextSet).toBe("function");
	expect(typeof mod.conversationForest).toBe("function");
});
