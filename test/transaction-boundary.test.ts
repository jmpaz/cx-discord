import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DiscordStore } from "../src/store.ts";
import { WIRE_SCHEMA, type WireBatch, type WireEvent } from "../src/wire.ts";

const time = Date.UTC(2025, 5, 1);
function batch(...events: WireEvent[]): WireBatch {
	return { schema: WIRE_SCHEMA, witness: { id: "observed", kind: "bot_gateway", mode: "live" }, events };
}

const deletion = batch({
	kind: "message_delete", channel_id: "200", guild_id: "100", message_ids: ["500"], observed_at_ms: time + 1000,
});

const operations: Record<string, (store: DiscordStore) => void> = {
	ingestBatch: store => store.ingestBatch(deletion),
	ingestBatches: store => store.ingestBatches([deletion]),
	withdrawAuthor: store => store.withdrawAuthor(100n, 300n, time + 1000),
	withdrawGuild: store => store.withdrawGuild(100n, "server_paused", time + 1000),
};

for (const [name, apply] of Object.entries(operations)) {
	test(name + " defers the WAL checkpoint to the enclosing transaction owner", () => {
		const dir = mkdtempSync(join(tmpdir(), "outer-commit-"));
		const store = new DiscordStore(join(dir, "test.sqlite"));
		try {
			const pending = () => store.hasPendingErasureCheckpoint();
			const live = () => !!store.db.query("SELECT 1 FROM messages WHERE message_id = 500 AND state = 0 AND body_zstd IS NOT NULL").get();
			store.ingestBatch(batch({
				kind: "message_upsert", channel_id: "200", guild_id: "100", id: "500", author_id: "300",
				message_type: 0, content: "Fixture500", sent_at_ms: time, observed_at_ms: time,
			}));
			store.checkpoint();
			expect(live()).toBeTrue();
			expect(pending()).toBeFalse();
			const cancel = new Error("Outer transaction rolled back");
			const outer = store.db.transaction((commit: boolean) => {
				apply(store);
				expect(store.db.inTransaction).toBeTrue();
				expect(live()).toBeFalse();
				expect(pending()).toBeTrue();
				if (!commit) throw cancel;
			});
			expect(() => outer(false)).toThrow(cancel);
			expect(live()).toBeTrue();
			expect(pending()).toBeFalse();
			outer(true);
			expect(live()).toBeFalse();
			expect(pending()).toBeTrue();
			expect(store.recoverPendingErasure()?.ok).toBeTrue();
			expect(pending()).toBeFalse();
		} finally {
			store.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});
}

const incoming = batch({
	kind: "message_upsert", channel_id: "200", guild_id: "100", id: "500", author_id: "300",
	message_type: 0, content: "500", sent_at_ms: time, observed_at_ms: time,
});
const otherSource: WireBatch = {
	...batch({ kind: "guild_upsert", id: "100", name: "100", observed_at_ms: time }),
	witness: { id: "history", kind: "bot_rest", mode: "backfill" },
};

function checkProvenance(store: DiscordStore) {
	const message = store.db.query<{ name: string }, []>(
		"SELECT w.name FROM message_witnesses m JOIN witnesses w USING(witness_id) WHERE m.message_id = 500",
	).all();
	const channel = store.db.query<{ name: string }, []>(
		"SELECT w.name FROM channel_witnesses c JOIN witnesses w USING(witness_id) WHERE c.channel_id = 200",
	).all();
	expect(message.map(m => m.name)).toEqual(["observed"]);
	expect(channel.map(c => c.name)).toEqual(["observed"]);
}

for (const existing of [false, true]) {
	test("retry after a cursor rollback restores " + (existing ? "existing" : "new") + " witness links", () => {
		const store = new DiscordStore(":memory:");
		try {
			if (existing) store.ingestBatch({ ...incoming, events: otherSource.events });
			store.db.exec("CREATE TABLE progress (cursor INTEGER)");
			const stop = new Error("Interrupted before cursor commit");
			const apply = store.db.transaction((abort: boolean) => {
				store.ingestBatch(incoming);
				store.db.query("INSERT INTO progress VALUES (1)").run();
				if (abort) throw stop;
			});
			expect(() => apply(true)).toThrow(stop);
			expect(store.db.query("SELECT 1 FROM progress").get()).toBeNull();
			expect(store.db.query("SELECT 1 FROM messages").get()).toBeNull();
			store.ingestBatch(otherSource);
			apply(false);
			expect(store.db.query("SELECT 1 FROM progress WHERE cursor = 1").get()).not.toBeNull();
			checkProvenance(store);
		} finally { store.close(); }
	});
}

test("an incomplete batch import can retry on the same connection with correct witnesses", () => {
	const store = new DiscordStore(":memory:");
	try {
		const unsupported = { ...incoming, schema: "future" } as unknown as WireBatch;
		expect(() => store.ingestBatches([incoming, unsupported])).toThrow();
		expect(store.db.query("SELECT 1 FROM messages").get()).toBeNull();
		store.ingestBatch(otherSource);
		store.ingestBatch(incoming);
		checkProvenance(store);
	} finally { store.close(); }
});
