import { expect, test } from "bun:test";
import { DiscordStore } from "../src/store.ts";
import { WIRE_SCHEMA, type WireEvent, type Witness } from "../src/wire.ts";

const first: Witness = { id: "first", kind: "bot_gateway", mode: "live" };
const later: Witness = { id: "later", kind: "bot_rest", mode: "backfill" };
const sent = Date.UTC(2025, 1, 2);
const message = { id: "500", channel_id: "200", guild_id: "100", author_id: "300", message_type: 0, sent_at_ms: sent };

for (const kind of ["message_patch", "message_upsert"] as const) {
	test(kind + " records the initial witness before attaching the editing source", () => {
		const store = new DiscordStore(":memory:");
		try {
			const ingest = (witness: Witness, event: WireEvent) => store.ingestBatch({ schema: WIRE_SCHEMA, witness, events: [event] });
			ingest(later, { ...message, id: "501", kind: "message_upsert", content: "Control", observed_at_ms: sent + 50 });
			ingest(first, { ...message, kind: "message_upsert", content: "FirstVersion", observed_at_ms: sent + 100 });
			ingest(later, { ...message, kind, content: "SecondVersion", edited_at_ms: sent + 80, observed_at_ms: sent + 100 });
			const seen = store.db.query<{ name: string; observed_ms: bigint }, []>(`
				SELECT w.name, r.observed_ms FROM message_revisions r JOIN witnesses w USING(witness_id)
				WHERE r.message_id = 500 ORDER BY r.rev_seq
			`).all();
			expect(seen).toEqual([
				{ name: "first", observed_ms: BigInt(sent + 100) },
				{ name: "later", observed_ms: BigInt(sent + 100) },
			]);
		} finally { store.close(); }
	});
}
