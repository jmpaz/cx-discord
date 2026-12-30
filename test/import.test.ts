import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { importFromCxRuntimeGraphDb } from "../src/adapters/cx-runtime-import.ts";
import { createManifestOwnerGrant, createManifestOwnerReadContext, listPlaces, readContainer, search } from "../src/query.ts";
import { ChannelType, makeSnowflake } from "../src/snowflake.ts";
import { DiscordStore } from "../src/store.ts";

describe("cx-runtime graph.db importer", () => {
	test("unifies discord bot, legacy discord-rest split channel/thread refs, and discord-vencord DMs into one store", () => {
		const dir = mkdtempSync(join(tmpdir(), "discord-shape-import-"));
		try {
			const srcPath = join(dir, "graph.db");
			const dstPath = join(dir, "discord-shape.db");
			const src = new Database(srcPath);
			src.exec(`
				CREATE TABLE observations (
					sequence INTEGER PRIMARY KEY AUTOINCREMENT,
					id TEXT,
					provider TEXT,
					native_kind TEXT,
					action TEXT,
					object_ref TEXT,
					occurred_at TEXT,
					payload TEXT,
					provenance TEXT
				);
				CREATE INDEX observations_provider ON observations(provider, native_kind);
				CREATE TABLE graph_items_v2 (
					item_id TEXT PRIMARY KEY,
					canonical_key TEXT,
					provider TEXT,
					native_kind TEXT,
					native_id TEXT,
					observed_at TEXT
				);
				CREATE TABLE graph_representations_v2 (
					id TEXT PRIMARY KEY,
					item_id TEXT,
					kind TEXT,
					payload TEXT,
					observed_at TEXT,
					recorded_at TEXT
				);
			`);

			const t0 = Date.UTC(2026, 7, 1, 10, 0, 0);
			const m1 = makeSnowflake(t0, 1).toString();
			const m2 = makeSnowflake(t0 + 60_000, 2).toString();
			const dm1 = makeSnowflake(t0 + 120_000, 3).toString();

			src.query("INSERT INTO graph_items_v2 VALUES ('g1','discord:guild:100','discord','guild','100',?)").run(new Date(t0).toISOString());

			// Legacy REST message under discord:channel:201 (before thread 201 was reconciled!)
			src.query("INSERT INTO observations (id,provider,native_kind,action,object_ref,occurred_at,payload,provenance) VALUES (?,?,?,?,?,?,?,?)").run(
				"o1", "discord", "message_snapshot", "posted", `discord:message:201:${m1}`, new Date(t0).toISOString(),
				JSON.stringify({ id: m1, channel_id: "201", content: "early thread note", author: { id: "1", username: "ada" }, timestamp: new Date(t0).toISOString(), type: 0 }),
				JSON.stringify({ kind: "discord-rest", guildId: "100" }),
			);
			// Later Gateway thread reconcile under discord:thread:201
			src.query("INSERT INTO observations (id,provider,native_kind,action,object_ref,occurred_at,payload,provenance) VALUES (?,?,?,?,?,?,?,?)").run(
				"o2", "discord", "thread", "reconciled", "discord:thread:201", new Date(t0 + 30_000).toISOString(),
				JSON.stringify({ id: "201", parent_id: "200", name: "architecture", type: "public_thread", archived: false }),
				JSON.stringify({ guildId: "100" }),
			);
			// Later Gateway message in the same thread 201 + duplicate replay of m1
			src.query("INSERT INTO observations (id,provider,native_kind,action,object_ref,occurred_at,payload,provenance) VALUES (?,?,?,?,?,?,?,?)").run(
				"o3", "discord", "message", "created", `discord:message:201:${m1}`, new Date(t0 + 35_000).toISOString(),
				JSON.stringify({ id: m1, channel_id: "201", guild_id: "100", content: "early thread note", author: { id: "1", username: "ada" }, created_at: new Date(t0).toISOString(), type: "default" }),
				JSON.stringify({ guildId: "100" }),
			);
			src.query("INSERT INTO observations (id,provider,native_kind,action,object_ref,occurred_at,payload,provenance) VALUES (?,?,?,?,?,?,?,?)").run(
				"o4", "discord", "message", "created", `discord:message:201:${m2}`, new Date(t0 + 60_000).toISOString(),
				JSON.stringify({ id: m2, channel_id: "201", guild_id: "100", content: "second message in same thread", author: { id: "2", username: "bo" }, created_at: new Date(t0 + 60_000).toISOString(), type: "reply", reply_to: { channel_id: "201", message_id: m1, guild_id: "100" } }),
				JSON.stringify({ guildId: "100" }),
			);

			// Discord-Vencord DM chat + message
			src.query("INSERT INTO graph_items_v2 VALUES ('vc1','discord-vencord:chat:300','discord-vencord','chat','300',?)").run(new Date(t0).toISOString());
			src.query("INSERT INTO graph_representations_v2 VALUES ('vr1','vc1','vencord-channel-capture',?,?,?)").run(
				JSON.stringify({ channel: { channel_id: "300", channel_type: ChannelType.DM, guild_id: null, name: "Bo", raw: { recipients: [{ id: "2", username: "bo" }] } } }),
				new Date(t0).toISOString(), new Date(t0).toISOString(),
			);
			src.query("INSERT INTO graph_items_v2 VALUES ('vm1','discord-vencord:message:300:'||?,'discord-vencord','message',?,?)").run(dm1, dm1, new Date(t0 + 120_000).toISOString());
			src.query("INSERT INTO graph_representations_v2 VALUES ('vmr1','vm1','vencord-capture',?,?,?)").run(
				JSON.stringify({ raw: { id: dm1, channel_id: "300", channel_type: ChannelType.DM, content: "dm hello from vencord", author: { id: "2", username: "bo" }, timestamp: new Date(t0 + 120_000).toISOString(), type: 0 } }),
				new Date(t0 + 120_000).toISOString(), new Date(t0 + 120_000).toISOString(),
			);
			src.close();

			const store = new DiscordStore(dstPath);
			const stats = importFromCxRuntimeGraphDb(srcPath, store);
			expect(stats.messagesInserted).toBe(3);
			expect(stats.messagesDeduplicated).toBe(1); // m1 merged across REST + Gateway witnesses!

			const ctx = createManifestOwnerReadContext({
				grant: createManifestOwnerGrant("test-import"),
				principalUserId: 1n,
				allowedGuilds: new Set([100n]),
				allowDms: true,
				enforcePermissions: false,
			});

			// Split channel/thread healed into ONE thread container 201 with BOTH m1 & m2!
			const page = readContainer(store, ctx, 201n)!;
			expect(page.place.name).toBe("architecture");
			expect(page.place.noun).toBe("thread");
			expect(page.messages.map((m) => m.messageId.toString())).toEqual([m1, m2]);
			expect(page.messages[0]!.witnesses).toHaveLength(2);
			expect(page.messages[1]!.replyTo?.messageId.toString()).toBe(m1);

			// Vencord DM unified in the same store with guildId = null!
			const places = listPlaces(store, ctx);
			expect(places.find((p) => p.channelId === 300n)?.guildId).toBeNull();
			expect(search(store, ctx, "vencord").hits).toHaveLength(1);
			store.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
