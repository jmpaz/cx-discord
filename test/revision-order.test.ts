import { expect, test } from "bun:test";
import { createManifestOwnerGrant, createManifestOwnerReadContext, readContainer } from "../src/query.ts";
import { DiscordStore, decompressBody, type StoredMessageBody } from "../src/store.ts";
import { WIRE_SCHEMA, type MessageUpsertEvent, type WireEvent, type Witness } from "../src/wire.ts";

const live: Witness = { id: "live", kind: "bot_gateway", mode: "live" };
const history: Witness = { id: "history", kind: "bot_rest", mode: "backfill" };
const principal = createManifestOwnerReadContext({
	grant: createManifestOwnerGrant("test-order"), principalUserId: 300n, allowedGuilds: new Set([100n]), enforcePermissions: false,
});
const sent = Date.UTC(2025, 1, 2);
const key = { id: "500", channel_id: "200", guild_id: "100" };

function version(index: number, observed = index): MessageUpsertEvent {
	return {
		kind: "message_upsert", ...key, author_id: "300", message_type: 0,
		sent_at_ms: sent, edited_at_ms: index ? sent + index : null,
		content: String(index), observed_at_ms: sent + observed,
	};
}

function fixture() {
	const store = new DiscordStore(":memory:");
	return {
		store,
		add: (witness: Witness, ...events: WireEvent[]) => store.ingestBatch({ schema: WIRE_SCHEMA, witness, events }),
		read: () => readContainer(store, principal, 200n, { includeEdits: true, includeLinks: true })!.messages[0]!,
		changes: () => store.db.query<{ kind: string }, []>(
			"SELECT kind FROM change_log WHERE message_id = 500 ORDER BY seq",
		).all().map(row => row.kind),
		[Symbol.dispose]: () => store.close(),
	};
}

for (const kind of ["message_patch", "message_upsert"] as const) {
	test(kind + " updates a pin exactly once without inventing an edit", () => {
		using db = fixture();
		db.add(live, version(0));
		const pin = { ...version(0, 1), kind, pinned: true };
		const receipt = db.add(history, pin, { ...pin, observed_at_ms: sent + 2 });
		expect(receipt.messagesEdited).toBe(0);
		expect(db.read().pinned).toBeTrue();
		expect(db.read().edits ?? []).toHaveLength(0);
		expect(db.changes()).toEqual(["message_upsert", "pin_delta"]);
		db.add(live, { ...pin, pinned: false, observed_at_ms: sent + 3 });
		expect(db.read().pinned).toBeFalse();
		expect(db.changes()).toEqual(["message_upsert", "pin_delta", "pin_delta"]);
	});

	test(kind + " retains a previously unseen earlier edit without changing current text or links", () => {
		using db = fixture();
		const newest = { ...version(3), content: "https://example.org/3" };
		db.add(live, version(0), newest);
		const late = { ...version(1, 4), kind, content: "https://example.org/1" };
		db.add(history, late);
		const current = db.read();
		expect(current.content).toBe(newest.content);
		expect(current.editedAt).toBe(new Date(sent + 3).toISOString());
		expect(current.links?.map(l => l.urlKey)).toEqual(["https://example.org/3"]);
		expect(current.edits?.map(e => e.content)).toEqual(["0", late.content, newest.content]);
		expect(current.edits?.map(e => e.observedAt)).toEqual([0, 4, 3].map(i => new Date(sent + i).toISOString()));
		expect(db.add(history, late).messagesEdited).toBe(0);
		db.add(live, version(5));
		expect(db.read().edits?.map(e => e.content)).toEqual(["0", late.content, newest.content, "5"]);
	});
}

test("re-importing a complete sequence records no new revisions or change events", () => {
	using db = fixture();
	const timeline = [version(0), version(1), version(2)];
	db.add(live, ...timeline);
	const before = db.read().edits;
	const changes = db.changes();
	const replay = db.add(history, ...timeline);
	expect(replay.messagesEdited).toBe(0);
	expect(replay.messagesDeduplicated).toBe(3);
	expect(db.read().edits).toEqual(before);
	expect(db.changes()).toEqual(changes);
});

test("the first observation can already be edited and a later edit can restore earlier words", () => {
	using db = fixture();
	db.add(live, version(3));
	db.add(history, version(0, 6), version(2, 7), version(1, 8));
	expect(db.read().content).toBe("3");
	expect(db.read().edits?.map(e => e.content)).toEqual(["0", "1", "2", "3"]);
	db.add(live, { ...version(9), content: "1" });
	expect(db.read().edits?.map(e => e.content)).toEqual(["0", "1", "2", "3", "1"]);
	expect(db.read().editedAt).toBe(new Date(sent + 9).toISOString());
});

test("a partial update without an edit time still augments the current version", () => {
	using db = fixture();
	db.add(live, version(0), version(2));
	db.add(live, { ...key, kind: "message_patch", embeds: [{ title: "Preview" }], observed_at_ms: sent + 3 });
	const current = db.read();
	expect(current.content).toBe("2");
	expect(current.embeds.map(e => e.title)).toEqual(["Preview"]);
	expect(current.editedAt).toBe(new Date(sent + 2).toISOString());
});

test("a pin-only update leaves the body and original edit time intact", () => {
	using db = fixture();
	db.add(live, version(1));
	const event = { kind: "message_patch" as const, ...key, observed_at_ms: sent + 2, pinned: true };
	db.add(history, event, event);
	const current = db.read();
	expect(current.pinned).toBeTrue();
	expect(current.content).toBe("1");
	expect(current.editedAt).toBe(new Date(sent + 1).toISOString());
	expect(db.changes()).toEqual(["message_upsert", "pin_delta"]);
});

test("a delayed partial version cannot inherit fields from a later body", () => {
	using db = fixture();
	db.add(live, version(0), { ...version(3), pinned: true, embeds: [{ title: "Third" }] });
	db.add(history, { ...key, kind: "message_patch", content: "1", edited_at_ms: sent + 1, observed_at_ms: sent + 4, pinned: false });
	const late = db.store.db.query<{ body_zstd: Uint8Array }, [number]>(
		"SELECT body_zstd FROM message_revisions WHERE message_id = 500 AND edited_ms = ?",
	).get(sent + 1);
	expect(decompressBody<StoredMessageBody>(late?.body_zstd)).toEqual({ content: "1" });
	expect(db.read().pinned).toBeTrue();
	expect(db.read().embeds.map(e => e.title)).toEqual(["Third"]);
});

test("a delayed embed alone supplies no historical words", () => {
	using db = fixture();
	db.add(live, version(3));
	db.add(history, { ...key, kind: "message_patch", embeds: [{ title: "First" }], edited_at_ms: sent + 1, observed_at_ms: sent + 4 });
	const current = db.read();
	expect(current.embeds).toEqual([]);
	expect(current.edits ?? []).toHaveLength(0);
	expect(current.editedAt).toBe(new Date(sent + 3).toISOString());
});

test("an identical body with a later edit time can bracket a missing version", () => {
	using db = fixture();
	db.add(live, version(0), { ...version(3), content: "0" });
	db.add(history, version(2, 5));
	expect(db.read().editedAt).toBe(new Date(sent + 3).toISOString());
	expect(db.read().edits?.map(e => e.content)).toEqual(["0", "2", "0"]);
});

test("the revision pointer continues to identify the current body after out-of-order inserts", () => {
	using db = fixture();
	db.add(live, version(5));
	for (const i of [3, 1, 4, 0, 6, 2]) {
		db.add(history, version(i, 10 + i));
		const row = db.store.db.query<{ body_zstd: Uint8Array }, []>(`
			SELECT r.body_zstd FROM messages m JOIN message_revisions r USING(channel_id, message_id)
			WHERE m.message_id = 500 AND m.current_rev = r.rev_seq
		`).get();
		expect(decompressBody<StoredMessageBody>(row?.body_zstd)?.content).toBe(i === 2 || i === 6 ? "6" : "5");
	}
	const timeline = db.read().edits!;
	expect(timeline.map(e => e.content)).toEqual(["0", "1", "2", "3", "4", "5", "6"]);
	expect(new Set(timeline.map(e => e.revSeq)).size).toBe(7);
});

test("two versions at the same edit time stay distinguishable and a repeat does not rewind them", () => {
	using db = fixture();
	const left = version(1), right = { ...version(1, 2), content: "next" };
	db.add(live, left, right);
	db.add(history, left);
	expect(db.read().content).toBe(right.content);
	expect(db.read().edits?.map(e => e.content)).toEqual([left.content, right.content]);
});

function* permutations(items: number[]): Generator<number[]> {
	if (items.length === 0) yield [];
	for (const first of items) {
		for (const tail of permutations(items.filter(i => i !== first))) yield [first, ...tail];
	}
}

test("all arrival orders of five complete observations agree after a second import", () => {
	using db = fixture();
	const sequence = [0, 1, 2, 3, 4];
	let count = 0;
	for (const order of permutations(sequence)) {
		const id = String(1000 + count++);
		const events = order.map((i, j) => ({ ...version(i, 20 + j), id }));
		db.add(live, ...events);
		const replay = db.add(history, ...events.toReversed());
		expect(replay.messagesDeduplicated).toBe(sequence.length);
		expect(replay.messagesEdited).toBe(0);
	}
	const page = readContainer(db.store, principal, 200n, { limit: 200, includeEdits: true })!;
	expect(count).toBe(120);
	expect(page.messages).toHaveLength(count);
	for (const message of page.messages) {
		expect(message.content).toBe("4");
		expect(message.edits?.map(e => e.content)).toEqual(sequence.map(String));
	}
});

function mentioned(db: ReturnType<typeof fixture>) {
	return db.read().mentions.map(m => m.kind + "-" + m.id).sort();
}

test("an embed unfurl keeps mention targets supplied outside the text", () => {
	using db = fixture();
	db.add(live, { ...version(0), mention_user_ids: ["301"], mention_role_ids: ["400"], mention_channel_ids: ["200"] });
	expect(mentioned(db)).toEqual(["channel-200", "role-400", "user-301"]);
	db.add(live, { ...key, kind: "message_patch", observed_at_ms: sent + 1, embeds: [{ title: "501" }] });
	expect(mentioned(db)).toEqual(["channel-200", "role-400", "user-301"]);
});

test("a mention-only observation replaces supplied lists once and preserves the others", () => {
	using db = fixture();
	db.add(live, { ...version(0), mention_user_ids: ["301"], mention_role_ids: ["400"] });
	const update = { ...key, kind: "message_patch" as const, observed_at_ms: sent + 1, mention_user_ids: ["302"] };
	db.add(live, update, update);
	expect(mentioned(db)).toEqual(["role-400", "user-302"]);
	expect(db.changes()).toEqual(["message_upsert", "message_upsert"]);
	db.add(live, { ...update, observed_at_ms: sent + 2, mention_role_ids: [] });
	expect(mentioned(db)).toEqual(["user-302"]);
	expect(db.read().edits ?? []).toHaveLength(0);
});

test("updated mention lists retain parsed references while a text replacement retires them", () => {
	using db = fixture();
	db.add(live, { ...version(0), content: "<@301> <@&400>", mention_user_ids: ["301", "302"] });
	db.add(live, { ...key, kind: "message_patch", observed_at_ms: sent + 1, mention_user_ids: [] });
	expect(mentioned(db)).toEqual(["role-400", "user-301"]);
	db.add(live, { ...key, kind: "message_patch", observed_at_ms: sent + 2, content: "<@303>" });
	expect(mentioned(db)).toEqual(["user-303"]);
});

test("a historical version contributes no mentions to the current text", () => {
	using db = fixture();
	db.add(live, { ...version(2), mention_user_ids: ["301"] });
	db.add(history, { ...version(1, 3), mention_role_ids: ["400"] });
	expect(mentioned(db)).toEqual(["user-301"]);
});

test("explicit everyone changes leave the current text and edit history intact", () => {
	using db = fixture();
	db.add(live, { ...version(0), mention_everyone: true });
	expect(db.read().mentionEveryone).toBeTrue();
	const patch = { ...key, kind: "message_patch" as const, observed_at_ms: sent + 1, mention_everyone: false };
	db.add(live, patch, patch);
	expect(db.read().mentionEveryone).toBeFalse();
	expect(db.changes()).toEqual(["message_upsert", "message_upsert"]);
	expect(db.read().edits ?? []).toHaveLength(0);
});
