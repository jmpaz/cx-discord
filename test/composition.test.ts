import { expect, test } from "bun:test";
import { ColumnarIndex, selectForDecisionModel } from "../src/later/columns.ts";
import { conversationForest, resolveContextSet, type ContextSelector } from "../src/later/compose.ts";
import { Perm } from "../src/permissions.ts";
import { createStrictReadContext } from "../src/query.ts";
import { ChannelType, makeSnowflake } from "../src/snowflake.ts";
import { DiscordStore } from "../src/store.ts";
import { WIRE_SCHEMA, type WireEvent } from "../src/wire.ts";

const start = Date.UTC(2025, 4, 1);
const when = (minute: number) => start + minute * 60000;
const id = (minute: number) => makeSnowflake(when(minute), minute);
const channelAt = (n: number) => [0, 4, 12].includes(n) ? 201n : [2, 6, 10, 16].includes(n) ? 202n : 200n;
const ref = (n: number) => `discord:message:${channelAt(n)}:${id(n)}`;
const hidden = new Set([1, 3, 5, 8, 14]);
const main = { kind: "channel", channelId: 200n } as const;
const guild = { kind: "guild", guildId: 100n } as const;
const visible = Array.from({ length: 18 }, (_, n) => n).filter(n => !hidden.has(n));

function exchange() {
	const store = new DiscordStore(":memory:");
	const common = { guild_id: "100", observed_at_ms: start };
	const reply = new Map([[9, 7], [11, 9], [13, 7], [14, 7], [15, 14], [17, 7]]);
	const messages = Array.from({ length: 18 }, (_, n): WireEvent => ({
		kind: "message_upsert", ...common, id: String(id(n)), channel_id: String(channelAt(n)),
		author_id: hidden.has(n) ? "302" : "301", message_type: reply.has(n) ? 19 : 0, sent_at_ms: when(n), content: String(n),
		...(reply.has(n) ? { reference: { kind: "reply", channel_id: "200", message_id: String(id(reply.get(n)!)) } } : {}),
	}));
	store.ingestBatch({ schema: WIRE_SCHEMA, witness: { id: "example", kind: "connector", mode: "poll" }, events: [
		{ kind: "guild_upsert", id: "100", name: "Study", owner_id: "300", observed_at_ms: start },
		{ kind: "channel_upsert", ...common, id: "200", name: "main", channel_type: ChannelType.GUILD_TEXT },
		{ kind: "channel_upsert", ...common, id: "201", name: "thread", parent_id: "200", channel_type: ChannelType.PUBLIC_THREAD },
		{ kind: "channel_upsert", ...common, id: "202", name: "other", channel_type: ChannelType.GUILD_TEXT },
		{ kind: "consent_change", ...common, action: "server_activated", confirmed_channel_ids: ["200","202"] },
		{ kind: "consent_change", ...common, action: "member_shared", user_id: "301", confirmed_channel_ids: ["200","202"] },
		{ kind: "permission_epoch", ...common, complete: true, effective_at_ms: start,
			roles: [{ id: "100", name: "@everyone", permissions: String(Perm.VIEW_CHANNEL | Perm.READ_MESSAGE_HISTORY), position: 0 }],
			member_roles: [{ user_id: "300", role_ids: [], present: true }] },
		...messages,
	] });
	const ctx = createStrictReadContext({ principalUserId: 300n, allowedGuilds: new Set([100n]), includeWithheldStubs: false, atMs: when(20) });
	const resolve = (selectors: ContextSelector[], maxMessages = 100) => {
		const result = resolveContextSet(store, ctx, selectors, { maxMessages });
		return [result.messages.map(m => Number(m.content)), result.truncated];
	};
	return { store, ctx, resolve, [Symbol.dispose]: () => store.close() };
}

test("guilds, parents and threads apply local limits to eligible messages in time order", () => {
	using x = exchange();
	expect(x.resolve([{ ...guild, limit: 4 }])).toEqual([[0, 2, 4, 6], false]);
	expect(x.resolve([{ ...main, threads: "include", limit: 3 }])).toEqual([[0, 4, 7], false]);
	expect(x.resolve([{ ...main, limit: 3 }])).toEqual([[7, 9, 11], false]);
	expect(x.resolve([{ ...main, threads: "only", limit: 2 }])).toEqual([[0, 4], false]);
});

test("a union is independent of selector order and duplicates before the global budget", () => {
	using x = exchange();
	const others = { kind: "channel", channelId: 202n } as const;
	for (const selectors of [[main, others], [others, main, others]]) {
		expect(x.resolve(selectors, 3)).toEqual([[2, 6, 7], true]);
	}
	expect(x.resolve([{ kind: "message", ref: ref(7) }, { kind: "message", ref: ref(7) }], 1)).toEqual([[7], false]);
	expect(x.resolve([main], 0)).toEqual([[], true]);
});

test("subtract filters the entire exclusion and refills the selected prefix", () => {
	using x = exchange();
	const latest = { kind: "message", ref: ref(17) } as const;
	expect(x.resolve([{ kind: "subtract", include: [latest], exclude: [main] }], 1)).toEqual([[], false]);
	expect(x.resolve([{ kind: "subtract", include: [guild], exclude: [{ ...guild, limit: 5 }] }], 2))
		.toEqual([[9, 10], true]);
	expect(x.resolve([{ kind: "subtract", include: [guild], exclude: [
		{ kind: "subtract", include: [guild], exclude: [latest] },
	] }], 1)).toEqual([[17], false]);
});

test("hidden rows cannot exhaust a range, anchor a neighborhood or bridge a gap", () => {
	using x = exchange();
	expect(x.resolve([{ kind: "range", from: ref(17), to: ref(1) }], 2)).toEqual([[7, 9], true]);
	expect(x.resolve([{ kind: "around", ref: ref(8) }])).toEqual([[], false]);
	expect(x.resolve([{ kind: "around", ref: ref(9), before: 1, after: 1 }])).toEqual([[7, 9, 11], false]);
	expect(x.resolve([{ kind: "around", ref: ref(7), gapMinutes: 1 }])).toEqual([[7], false]);
});

test("reply traversal stops at omitted messages and orders the surviving tree before clipping", () => {
	using x = exchange();
	const tree = (n: number): ContextSelector => ({ kind: "reply_tree", channelId: 200n, messageId: id(n) });
	expect(x.resolve([tree(14)])).toEqual([[], false]);
	expect(x.resolve([tree(15)])).toEqual([[15], false]);
	expect(x.resolve([tree(11)], 3)).toEqual([[7, 9, 11], true]);
	expect(x.resolve([tree(11)])).toEqual([[7, 9, 11, 13, 17], false]);
});

test("conversation clustering counts the same visible window as channel selection", () => {
	using x = exchange();
	const clusters = conversationForest(x.store, x.ctx, 200n, { limit: 3 });
	expect(clusters.flatMap(c => c.messages.map(m => Number(m.content)))).toEqual([7, 9, 11]);
});

test("bounded selections agree with a complete independent array model", () => {
	using x = exchange();
	for (let seed = 0; seed < 48; seed++) {
		const low = seed % 11, high = 17 - seed % 5, cap = 1 + seed % 6;
		const channelId = BigInt(200 + seed % 3);
		const take = (seed * 7) % 14;
		const selected = visible.filter(i => i >= low && i <= high);
		const removed = new Set(visible.filter(i => channelAt(i) === channelId).slice(0, take));
		const expected = selected.filter(i => !removed.has(i));
		expect(x.resolve([{ kind: "subtract", include: [{ ...guild, afterMs: when(low), beforeMs: when(high) }],
			exclude: [{ kind: "channel", channelId, limit: take }] }], cap)).toEqual([expected.slice(0, cap), expected.length > cap]);
	}
});

test("thread union and exclusion keep distinct IDs that share a millisecond", () => {
	using x = exchange();
	const time = when(19);
	const parents = new Set([0, 127, 255, 256, 511, 512, 767]);
	const threads = new Set([1, 2, 254, 257, 258, 510, 513, 514, 766]);
	const omitted = new Set([2, 127, 258]);
	const events = Array.from({ length: 768 }, (_, i): WireEvent => ({
		kind: "message_upsert", guild_id: "100", id: String(makeSnowflake(time, i)),
		channel_id: parents.has(i) ? "200" : threads.has(i) ? "201" : "202",
		author_id: omitted.has(i) ? "302" : "301",
		message_type: 0, sent_at_ms: time, observed_at_ms: time, content: String(i),
	}));
	x.store.ingestBatch({ schema: WIRE_SCHEMA, witness: { id: "example", kind: "connector", mode: "poll" }, events });

	const interval = { afterMs: time, beforeMs: time };
	const both = { ...main, ...interval, threads: "include" } as const;
	const area = { ...guild, ...interval, excludeChannelIds: [202n] };
	const expected = [0, 1, 254, 255, 256, 257, 510, 511, 512, 513, 514, 766, 767];
	for (const selectors of [[both], [area], [area, both, area]]) {
		expect(x.resolve(selectors)).toEqual([expected, false]);
		expect(x.resolve(selectors, 5)).toEqual([[0, 1, 254, 255, 256], true]);
	}
	const remaining: ContextSelector = {
		kind: "subtract", include: [both, area],
		exclude: [{ ...main, ...interval, threads: "only", limit: 3 }],
	};
	expect(x.resolve([remaining])).toEqual([[0, 255, 256, 510, 511, 512, 513, 514, 766, 767], false]);
});

test("ranked replies can supply overlapping neighborhoods without repeating the anchors", () => {
	using x = exchange();
	const columns = new ColumnarIndex();
	columns.buildFromStore(x.store);
	const anchors = selectForDecisionModel(x.store, columns, x.ctx,
		f => f.hasReply && f.sentAtMs <= when(13) ? 1 : 0,
		{ maxMessages: 2, maxWords: 2 });
	expect(anchors.candidatesMatched).toBe(3);
	const refs = anchors.selected.map(({ message }) => message.ref);
	expect(refs).toEqual([ref(13), ref(11)]);
	const neighbors: ContextSelector = {
		kind: "subtract",
		include: refs.map(ref => ({ kind: "around", ref, before: 2, after: 1 })),
		exclude: refs.map(ref => ({ kind: "message", ref })),
	};
	expect(x.resolve([neighbors], 2)).toEqual([[7, 9], true]);
	expect(x.resolve([neighbors], 3)).toEqual([[7, 9, 15], false]);
});
