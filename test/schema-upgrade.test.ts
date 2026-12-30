import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DiscordStore } from "../src/store.ts";
import { WIRE_SCHEMA } from "../src/wire.ts";
import { SCHEMA_SQL, STORE_SCHEMA_VERSION } from "../src/schema.ts";

function fixture(version: number, setup: string) {
	const dir = mkdtempSync(join(tmpdir(), "schema-upgrade-"));
	const file = join(dir, "source.sqlite");
	const db = new Database(file);
	try {
		db.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID");
		db.query("INSERT INTO meta VALUES ('schema_version', ?)").run(String(version));
		db.exec(setup);
	} finally {
		db.close();
	}
	return { file, [Symbol.dispose]: () => rmSync(dir, { recursive: true, force: true }) };
}

function checkBothOpens(file: string, check: (db: Database) => void) {
	for (const readonly of [false, true]) {
		const store = new DiscordStore(file, { readonly });
		try {
			const db = store.db;
			expect(db.query("SELECT value FROM meta WHERE key = 'schema_version'").get())
				.toEqual({ value: String(STORE_SCHEMA_VERSION) });
			expect(db.query("SELECT count(*) AS n FROM sqlite_schema WHERE type='index' AND name IN ('idx_urls_origin_msg', 'idx_deleted_msg_guild')").get())
				.toEqual({ n: 2n });
			check(db);
		} finally {
			store.close();
		}
	}
}

test("a legacy URL keeps its key and an unknown origin after upgrading", () => {
	using old = fixture(1, `
		CREATE TABLE urls (
			url_key TEXT NOT NULL, channel_id INTEGER NOT NULL, message_id INTEGER NOT NULL,
			field TEXT NOT NULL, subfield TEXT NOT NULL, guild_id INTEGER, author_id INTEGER,
			span_start INTEGER, span_end INTEGER, passage TEXT,
			PRIMARY KEY (url_key, message_id, channel_id, field, subfield)
		) WITHOUT ROWID;
		INSERT INTO urls (url_key,channel_id,message_id,field,subfield) VALUES ('1',200,500,'body','');
	`);
	checkBothOpens(old.file, db => {
		expect(db.query("SELECT url_key, origin_message_id FROM urls WHERE channel_id=200 AND message_id=500").get())
			.toEqual({ url_key: "1", origin_message_id: null });
	});
});

test("earlier deletion rows without a known channel survive a schema upgrade", () => {
	using old = fixture(1, `
		CREATE TABLE deleted_messages (
			channel_id INTEGER NOT NULL, message_id INTEGER NOT NULL, deleted_ms INTEGER NOT NULL,
			PRIMARY KEY (channel_id, message_id)
		) WITHOUT ROWID;
		INSERT INTO deleted_messages VALUES (200,500,123);
	`);
	checkBothOpens(old.file, db => {
		expect(db.query("SELECT guild_id, deleted_ms FROM deleted_messages WHERE channel_id=200 AND message_id=500").get())
			.toEqual({ guild_id: null, deleted_ms: 123n });
	});
});

test("a newly created deletion table recovers recorded removals even at the same schema version", () => {
	using old = fixture(2, `
		CREATE TABLE deleted_message_ids (message_id INTEGER PRIMARY KEY);
		INSERT INTO deleted_message_ids VALUES (500), (501);
		CREATE TABLE change_log (
			seq INTEGER PRIMARY KEY AUTOINCREMENT, observed_ms INTEGER NOT NULL, kind TEXT NOT NULL,
			guild_id INTEGER, channel_id INTEGER, message_id INTEGER, author_id INTEGER, detail_json TEXT
		);
		INSERT INTO change_log (observed_ms,kind,guild_id,channel_id,message_id) VALUES (123,'message_delete',100,200,500);
	`);
	checkBothOpens(old.file, db => {
		expect(db.query("SELECT guild_id, deleted_ms FROM deleted_messages WHERE channel_id=200 AND message_id=500").get())
			.toEqual({ guild_id: 100n, deleted_ms: 123n });
	});
	const store = new DiscordStore(old.file);
	try {
		store.ingestBatch({
			schema: WIRE_SCHEMA,
			witness: { id: "source", kind: "bot_gateway", mode: "live" },
			events: [
				{ kind: "guild_upsert", id: "100", name: "example", observed_at_ms: 200 },
				{ kind: "consent_change", action: "server_left", guild_id: "100", observed_at_ms: 201 },
			],
		});
		expect(store.db.query("SELECT message_id FROM deleted_messages").all()).toEqual([]);
		expect(store.db.query("SELECT message_id FROM deleted_message_ids").all()).toEqual([{ message_id: 501n }]);
	} finally {
		store.close();
	}
});

test("an interrupted upgrade leaves the former schema intact for retry", () => {
	using old = fixture(1, `
		CREATE TRIGGER pause_upgrade BEFORE INSERT ON meta WHEN NEW.key='schema_version'
		BEGIN SELECT RAISE(ABORT, 'pause upgrade'); END;
	`);
	expect(() => new DiscordStore(old.file).close()).toThrow("pause upgrade");
	const db = new Database(old.file);
	try {
		expect(db.query("SELECT value FROM meta WHERE key='schema_version'").get()).toEqual({ value: "1" });
		expect(db.query("SELECT name FROM sqlite_schema WHERE type='table' AND name!='meta'").all()).toEqual([]);
		db.exec("DROP TRIGGER pause_upgrade");
	} finally {
		db.close();
	}
	checkBothOpens(old.file, () => {});
});

test("a removal saved by ID alone still applies after migration and restart", () => {
	using old = fixture(2, `
		CREATE TABLE deleted_message_ids (message_id INTEGER PRIMARY KEY);
		INSERT INTO deleted_message_ids VALUES (500);
	`);
	new DiscordStore(old.file).close();
	const store = new DiscordStore(old.file);
	try {
		const time = Date.UTC(2025, 1, 2);
		const receipt = store.ingestBatch({
			schema: WIRE_SCHEMA,
			witness: { id: "history", kind: "bot_rest", mode: "backfill" },
			events: ["500", "501"].map(id => ({
				kind: "message_upsert" as const, id, channel_id: "200", guild_id: "100",
				author_id: "300", message_type: 0, content: "", sent_at_ms: time, observed_at_ms: time,
			})),
		});
		expect(receipt.messagesInserted).toBe(1);
		expect(store.db.query("SELECT message_id FROM messages ORDER BY message_id").all()).toEqual([{ message_id: 501n }]);
	} finally {
		store.close();
	}
});

test("the exported schema creates the origin and deletion indexes on a new store", () => {
	const db = new Database(":memory:");
	try {
		db.exec(SCHEMA_SQL);
		expect(db.query("SELECT name FROM sqlite_schema WHERE name IN ('idx_urls_origin_msg','idx_deleted_msg_guild') ORDER BY name").all())
			.toEqual([{ name: "idx_deleted_msg_guild" }, { name: "idx_urls_origin_msg" }]);
	} finally {
		db.close();
	}
});
