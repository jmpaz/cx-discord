import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { importFromCxRuntimeGraphDb } from "../src/adapters/cx-runtime-import.ts";
import { createManifestOwnerGrant, createManifestOwnerReadContext, readContainer } from "../src/query.ts";
import { makeSnowflake } from "../src/snowflake.ts";
import { DiscordStore } from "../src/store.ts";

const time = Date.UTC(2025, 0, 8);
const mid = String(makeSnowflake(time, 5));
const iso = (ms: number) => new Date(ms).toISOString();
const principal = createManifestOwnerReadContext({
	grant: createManifestOwnerGrant("test-graph"), principalUserId: 300n, allowedGuilds: new Set([100n]), enforcePermissions: false,
});
const common = { id: mid, channel_id: "201", guild_id: "100", timestamp: iso(time), author: { id: "300" }, type: 0 };
const position = { guildId: "100", channelId: "200", threadId: "201" };
type Observation = { kind: string; payload: object; action?: string; rest?: boolean };
const first = { kind: "message", payload: { ...common, content: "PointOne" } };
const second = { kind: "message_snapshot", payload: { ...common, content: "PointTwo", edited_at: iso(time + 1) } };
const reacted = { kind: "reaction", action: "added", rest: true,
	payload: { position, messageId: mid, userId: "301", emoji: { name: "circle" } } };

function source(rows: Observation[], index: "standard" | "renamed" | "none" = "standard") {
	const dir = mkdtempSync(join(tmpdir(), "graph-order-"));
	const path = join(dir, "graph.db");
	const db = new Database(path);
	try {
		db.exec(`
			CREATE TABLE graph_items_v2 (native_id TEXT, canonical_key TEXT, observed_at TEXT, provider TEXT, native_kind TEXT);
			CREATE TABLE observations (sequence INTEGER PRIMARY KEY, provider TEXT, native_kind TEXT, action TEXT, object_ref TEXT,
				occurred_at TEXT, payload TEXT, provenance TEXT);
		`);
		if (index === "standard") db.exec("CREATE INDEX observations_provider ON observations(provider, native_kind)");
		if (index === "renamed") db.exec("CREATE INDEX by_provider ON observations(provider, native_kind)");
		const insert = db.prepare("INSERT INTO observations VALUES (?, 'discord', ?, ?, ?, ?, ?, ?)");
		insert.run(1, "channel", "created", "discord:channel:200", iso(time), JSON.stringify({ id: "200", type: 0, guild_id: "100" }), null);
		insert.run(2, "thread", "created", "discord:thread:201", iso(time), JSON.stringify({ id: "201", type: 11, parent_id: "200", guild_id: "100" }), null);
		for (const [i, row] of rows.entries()) {
			insert.run(3+i, row.kind, row.action ?? "created", "discord:message:201:" + mid, iso(time + 100 + i),
				JSON.stringify(row.payload), JSON.stringify({ guildId: "100", kind: row.rest ? "discord-rest" : "discord-bot" }));
		}
	} finally { db.close(); }
	const read = (batchSize: number) => {
		const target = new DiscordStore(":memory:");
		try {
			const receipt = importFromCxRuntimeGraphDb(path, target, { batchSize, includeVencord: false });
			const page = (id: bigint) => readContainer(target, principal, id, { includeEdits: true })?.messages ?? [];
			const sources = target.db.query<{ kind: string; observed_ms: bigint }, []>(`
				SELECT w.kind, r.observed_ms FROM message_revisions r JOIN witnesses w USING(witness_id) ORDER BY rev_seq
			`).all();
			return { receipt, sources, parent: page(200n), thread: page(201n) };
		} finally { target.close(); }
	};
	return { read, [Symbol.dispose]: () => rmSync(dir, { recursive: true, force: true }) };
}

test("changing import batch size does not reorder edits between gateway and history", () => {
	using db = source([first, second]);
	for (const size of [1, 2, 2000]) {
		const { receipt, thread } = db.read(size);
		expect(receipt.messagesEdited).toBe(1);
		expect(thread[0]?.content).toBe("PointTwo");
		expect(thread[0]?.edits?.map(e => e.content)).toEqual(["PointOne", "PointTwo"]);
	}
});

test("the original revision keeps its observation time and source when another witness edits", () => {
	using db = source([first, second]);
	const { sources } = db.read(1);
	expect(sources).toEqual([
		{ kind: "bot_gateway", observed_ms: BigInt(time + 100) },
		{ kind: "bot_rest", observed_ms: BigInt(time + 101) },
	]);
});

test("a history reaction after a gateway message survives the same batch", () => {
	using db = source([first, reacted]);
	for (const size of [1, 2, 2000]) {
		const { thread } = db.read(size);
		expect(thread[0]?.reactions[0]?.reactors?.map(r => r.userId)).toEqual([301n]);
	}
});

test("a thread position locates messages, reactions and deletion in the same container", () => {
	const positioned = { ...first, payload: { ...first.payload, channel_id: undefined, position } };
	using before = source([positioned, reacted]);
	const initial = before.read(1);
	expect(initial.parent).toHaveLength(0);
	expect(initial.thread.map(m => m.messageId)).toEqual([BigInt(mid)]);
	expect(initial.thread[0]?.reactions[0]?.count).toBe(1);
	using after = source([positioned, reacted, { kind: "message", action: "deleted", payload: { id: mid, position } }]);
	for (const size of [1, 2, 2000]) {
		const recovered = after.read(size);
		expect(recovered.thread).toHaveLength(0);
		expect(recovered.parent).toHaveLength(0);
	}
});

test("importing an ordered thread is independent of the source index name", () => {
	for (const index of ["standard", "renamed", "none"] as const) {
		using db = source([first, second], index);
		const { thread } = db.read(10);
		expect(thread.map(m => m.messageId)).toEqual([BigInt(mid)]);
		expect(thread[0]?.edits?.map(e => e.content)).toEqual(["PointOne", "PointTwo"]);
	}
});
