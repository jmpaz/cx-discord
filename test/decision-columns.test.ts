import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, truncateSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildVisibilityBitset, ColumnarIndex, computeChannelPulse, selectForDecisionModel } from "../src/later/columns.ts";
import { createManifestOwnerGrant, createManifestOwnerReadContext, createStrictReadContext, readContainer } from "../src/query.ts";
import { Perm } from "../src/permissions.ts";
import { DiscordStore } from "../src/store.ts";
import { makeSnowflake } from "../src/snowflake.ts";
import { WIRE_SCHEMA, type WireEvent } from "../src/wire.ts";

const time = Date.UTC(2025, 5, 1);
const id = (n: number) => makeSnowflake(time + n, n);
const ctx = createManifestOwnerReadContext({
	grant: createManifestOwnerGrant("example"), principalUserId: 300n, allowedGuilds: new Set([100n]), enforcePermissions: false,
});
function fixture(words: number[], disk = false) {
	const dir = disk ? mkdtempSync(join(tmpdir(), "column-check-")) : null;
	const path = dir ? join(dir, "study.db") : ":memory:";
	const store = new DiscordStore(path);
	const common = { guild_id: "100", observed_at_ms: time };
	const ingest = (...events: WireEvent[]) => store.ingestBatch({ schema: WIRE_SCHEMA, witness: { id: "example", kind: "connector", mode: "poll" }, events });
	ingest(
		{ kind: "guild_upsert", id: "100", name: "Study", observed_at_ms: time },
		{ kind: "channel_upsert", ...common, id: "200", name: "main", channel_type: 0 },
		...words.map((length, n): WireEvent => ({
			kind: "message_upsert", ...common, id: String(id(n)), channel_id: "200", author_id: "301",
			message_type: 0, sent_at_ms: time + n, content: Array(length).fill("unit").join(" "),
		})),
	);
	const columns = new ColumnarIndex(dir && join(dir, "study.cols"));
	columns.buildFromStore(store);
	return { store, columns, ingest, path, [Symbol.dispose]() {
		store.close();
		if (dir) rmSync(dir, { recursive: true, force: true });
	} };
}

test("a decision budget applies to the highest-ranked item as well as the rest", () => {
	using x = fixture([12, 3, 1]);
	const result = selectForDecisionModel(x.store, x.columns, ctx, f => f.wordCount, { maxMessages: 2, maxWords: 4 });
	expect(result.totalWords).toBe(4);
	expect(result.selected.map(s => s.message.messageId)).toEqual([id(1), id(2)]);
	expect(result.candidatesMatched).toBe(3);
	expect(result.budgetExhausted).toBeTrue();
});

test("a lower-cost candidate can use the remaining budget after a larger one is skipped", () => {
	using x = fixture([4, 3, 1]);
	const result = selectForDecisionModel(x.store, x.columns, ctx, f => f.wordCount, { maxMessages: 2, maxWords: 5 });
	expect(result.selected.map(s => s.message.messageId)).toEqual([id(0), id(2)]);
	expect(result.totalWords).toBe(5);
});

test("a zero budget reports matches without delivering their content", () => {
	using x = fixture([4]);
	for (const budget of [{ maxMessages: 0, maxWords: 5 }, { maxMessages: 1, maxWords: 0 }]) {
		const result = selectForDecisionModel(x.store, x.columns, ctx, () => 1, budget);
		expect(result.budgetExhausted).toBeTrue();
		expect(result.selected).toHaveLength(0);
		expect(result.totalWords).toBe(0);
	}
});

test("counts beyond the packed word field keep their full cost", () => {
	using x = fixture([65536, 2]);
	const result = selectForDecisionModel(x.store, x.columns, ctx, f => f.wordCount, { maxMessages: 1, maxWords: 65535 });
	expect(result.selected.map(s => s.message.messageId)).toEqual([id(1)]);
	expect(result.totalWords).toBe(2);
	expect(computeChannelPulse(x.store, x.columns, ctx)[0]?.totalWords).toBe(65538);
});

test("nonfinite scores cannot displace a real result and fractional counts are rejected", () => {
	using x = fixture([2, 1]);
	const pick = (maxMessages: number) => selectForDecisionModel(x.store, x.columns, ctx, f => f.wordCount === 2 ? NaN : 1, { maxMessages, maxWords: 3 });
	expect(pick(1).selected.map(s => s.message.messageId)).toEqual([id(1)]);
	expect(pick(1).candidatesMatched).toBe(1);
	expect(() => pick(0.5)).toThrow(RangeError);
});


test("ranked selection agrees with a full greedy pass on small inputs", () => {
	const costs = Array.from({ length: 41 }, (_, i) => 1 + (i * 17 + 3) % 11);
	const score = (slot: number) => (slot * 5 + 2) % 7;
	const order = costs.map((cost, slot) => ({ cost, slot })).filter(x => score(x.slot) > 0)
		.sort((a, b) => score(b.slot) - score(a.slot) || b.slot - a.slot);
	using x = fixture(costs);
	for (const maxMessages of [0, 1, 7, 45]) {
		for (const maxWords of [0, 2, 6, 11, 23, 500]) {
			let words = 0;
			const expected: bigint[] = [];
			for (const item of order) {
				if (expected.length >= maxMessages || words + item.cost > maxWords) continue;
				words += item.cost;
				expected.push(id(item.slot));
			}
			const page = selectForDecisionModel(x.store, x.columns, ctx, f => score(f.slot), { maxMessages, maxWords });
			expect(page.selected.map(s => s.message.messageId)).toEqual(expected);
			expect(page.totalWords).toBe(words);
			expect(page.scannedVisible).toBe(costs.length);
			expect(page.candidatesMatched).toBe(order.length);
			expect(page.budgetExhausted).toBe(order.length > expected.length);
		}
	}
});

test("an edit invalidates earlier word counts until the projection is rebuilt", () => {
	using x = fixture([1]);
	expect(buildVisibilityBitset(x.store, x.columns, ctx).visibleCount).toBe(1);
	x.ingest({ kind: "message_patch", channel_id: "200", guild_id: "100", id: String(id(0)), content: "unit unit unit",
		edited_at_ms: time + 10, observed_at_ms: time + 10 });
	expect(() => selectForDecisionModel(x.store, x.columns, ctx, () => 1, { maxMessages: 1, maxWords: 1 })).toThrow(/rebuild/i);
	x.columns.buildFromStore(x.store);
	expect(selectForDecisionModel(x.store, x.columns, ctx, () => 1, { maxMessages: 1, maxWords: 1 }).selected).toHaveLength(0);
});

test("a projected file works across connections but stops serving old activity after withdrawal", () => {
	using x = fixture([1, 2, 3], true);
	const reader = new DiscordStore(x.path, { readonly: true });
	try {
		expect(computeChannelPulse(reader, x.columns, ctx)[0]?.messages).toBe(3);
		x.store.withdrawAuthor(100n, 301n, time + 20);
		expect(() => computeChannelPulse(reader, x.columns, ctx)).toThrow(/rebuild/i);
		x.columns.buildFromStore(x.store);
		expect(buildVisibilityBitset(reader, x.columns, ctx).visibleCount).toBe(0);
	} finally { reader.close(); }
});

test("matching channel and row counts cannot identify the source of a projection", () => {
	using left = fixture([1, 2]);
	using right = fixture([4, 7]);
	expect(() => buildVisibilityBitset(right.store, left.columns, ctx)).toThrow(/rebuild/i);
});

test("a pin snapshot changes the projection only when committed", () => {
	using x = fixture([2]);
	const pin: WireEvent = { kind: "pin_snapshot", channel_id: "200", pinned_message_ids: [String(id(0))], observed_at_ms: time + 1 };
	expect(() => x.store.db.transaction(() => { x.ingest(pin); throw new Error("rollback"); })()).toThrow("rollback");
	expect(buildVisibilityBitset(x.store, x.columns, ctx).visibleCount).toBe(1);
	x.ingest(pin);
	expect(() => buildVisibilityBitset(x.store, x.columns, ctx)).toThrow(/rebuild/i);
	x.columns.buildFromStore(x.store);
	expect(selectForDecisionModel(x.store, x.columns, ctx, f => Number(f.pinned), { maxMessages: 1, maxWords: 3 }).selected).toHaveLength(1);
});

test("reopening a projection requires the complete file from that build", () => {
	using x = fixture([1, 2], true);
	const path = x.columns.path!;
	const reopened = new ColumnarIndex(path);
	expect(buildVisibilityBitset(x.store, reopened, ctx).visibleCount).toBe(2);
	truncateSync(path, 32);
	expect(() => buildVisibilityBitset(x.store, reopened, ctx)).toThrow(/rebuild/i);
	expect(() => buildVisibilityBitset(x.store, new ColumnarIndex(path), ctx)).toThrow(/rebuild/i);
});

test("a rebuilt projection leaves no address or cost in withdrawn slots", () => {
	using x = fixture([1, 2], true);
	x.store.withdrawAuthor(100n, 301n, time + 2);
	x.columns.buildFromStore(x.store, 1);
	let observed = 0;
	x.columns.forEachChunk((chunk, _, count) => {
		for (let i = 0; i < count; i++) {
			expect(chunk.subarray(i * 32, i * 32 + 24).every(byte => !byte)).toBeTrue();
			expect(new DataView(chunk.buffer, chunk.byteOffset + i * 32, 32).getUint16(30, true)).toBe(0);
			observed++;
		}
	}, 1);
	expect(observed).toBe(2);
});

test("a strict column scan and a strict channel read agree on webhook authorship", () => {
	using x = fixture([1]);
	const common = { guild_id: "100", observed_at_ms: time + 20 };
	x.ingest(
		{ kind: "consent_change", ...common, action: "server_activated", confirmed_channel_ids: ["200"] },
		{ kind: "consent_change", ...common, action: "member_shared", user_id: "301", confirmed_channel_ids: ["200"] },
		{ kind: "permission_epoch", ...common, complete: true, effective_at_ms: time + 20,
			roles: [{ id: "100", name: "@everyone", permissions: String(Perm.VIEW_CHANNEL | Perm.READ_MESSAGE_HISTORY), position: 0 }],
			member_roles: [{ user_id: "300", role_ids: [], present: true }] },
		{ kind: "message_upsert", ...common, id: String(id(1)), channel_id: "200", author_id: "301", webhook_id: "401",
			message_type: 0, sent_at_ms: time + 1, content: "unit" },
	);
	x.columns.buildFromStore(x.store);
	const strict = createStrictReadContext({ principalUserId: 300n, allowedGuilds: new Set([100n]), includeWithheldStubs: false, atMs: time + 30 });
	const page = readContainer(x.store, strict, 200n, { limit: 2 });
	expect(page?.messages.map(m => m.messageId)).toEqual([id(0)]);
	expect(buildVisibilityBitset(x.store, x.columns, strict).visibleCount).toBe(1);
});

test("a changed source during scoring requires a fresh decision", () => {
	using x = fixture([2, 1]);
	expect(() => selectForDecisionModel(x.store, x.columns, ctx, f => {
		if (f.slot === 0) {
			x.ingest({ kind: "pin_snapshot", channel_id: "200", pinned_message_ids: [String(id(0))], observed_at_ms: time + 1 });
			x.columns.buildFromStore(x.store);
		}
		return 1;
	}, { maxMessages: 1, maxWords: 3 })).toThrow(/rebuild/i);
});

test("a rebuilt file invalidates earlier handles and supports read-only reopen", () => {
	using x = fixture([1, 2], true);
	const old = new ColumnarIndex(x.columns.path);
	const reader = new DiscordStore(x.path, { readonly: true });
	try {
		expect(buildVisibilityBitset(reader, old, ctx).visibleCount).toBe(2);
		x.columns.buildFromStore(reader);
		expect(() => buildVisibilityBitset(reader, old, ctx)).toThrow(/rebuild/i);
		expect(buildVisibilityBitset(reader, new ColumnarIndex(x.columns.path), ctx).visibleCount).toBe(2);
	} finally { reader.close(); }
});
