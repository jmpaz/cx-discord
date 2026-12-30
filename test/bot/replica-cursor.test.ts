import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DiscordStore } from "../../src/store.ts";
import { validateWireBatch, type WireBatch } from "../../src/wire.ts";
import { channel, guest, guild, member, offlineBot, owner } from "./offline.ts";

type Page = { batches: WireBatch[]; next_seq: number };

function progress(store: DiscordStore) {
	return Number(store.db.query<{ value: string }, []>("SELECT value FROM meta WHERE key = 'consumer_position'").get()?.value ?? 0);
}

function receive(store: DiscordStore, after: number, page: Page, interrupt?: () => void) {
	const committed = store.db.transaction(() => {
		if (after !== progress(store) || page.next_seq <= after) return false;
		store.ingestBatches(page.batches);
		store.db.query("INSERT OR REPLACE INTO meta(key, value) VALUES ('consumer_position', ?)").run(String(page.next_seq));
		interrupt?.();
		return true;
	}).immediate();
	if (committed && store.hasPendingErasureCheckpoint()) expect(store.recoverPendingErasure()?.ok).toBeTrue();
	return committed;
}

for (const limit of [1, 100]) {
	test("an interrupted consumer resumes through edit, withdrawal and departure at page size " + limit, async () => {
		using bot = offlineBot();
		bot.activate();
		bot.share(member);
		bot.share(owner);
		const original = bot.fake.addMessage({ channel_id: channel, author_id: member, content: "1001" });
		const reply = bot.fake.addMessage({ channel_id: channel, author_id: owner, content: "1002", type: 19,
			message_reference: { message_id: original.id, channel_id: channel, guild_id: guild } });
		await bot.gateway.reconcileGuild(guild);
		const path = mkdtempSync(join(tmpdir(), "consumer-"));
		const file = join(path, "local.db");
		let store = new DiscordStore(file);
		const restart = () => { store.close(); store = new DiscordStore(file); };
		const rows = () => store.db.query<{ message_id: bigint }, []>(
			"SELECT message_id FROM messages WHERE state = 0 AND body_zstd IS NOT NULL ORDER BY message_id",
		).all().map(m => String(m.message_id));
		const drain = async () => {
			for (let i = 0; i < 50; i++) {
				const after = progress(store);
				const raw = await bot.reader.readWire({ userId: guest, guildId: guild }, { afterSeq: after, limit });
				const page = { next_seq: raw.next_seq, batches: raw.batches.map(b => validateWireBatch(JSON.parse(JSON.stringify(b)))) };
				if (after === page.next_seq) return;
				const before = rows();
				const stop = new Error("Interrupted before commit");
				expect(() => receive(store, after, page, () => { throw stop; })).toThrow(stop);
				expect(progress(store)).toBe(after);
				expect(rows()).toEqual(before);
				expect(receive(store, after, page)).toBeTrue();
				restart();
				expect(progress(store)).toBeGreaterThan(after);
				expect(receive(store, after, page)).toBeFalse();
			}
			throw new Error("Cursor did not settle");
		};
		try {
			await drain();
			expect(rows()).toEqual([original.id, reply.id]);
			const sources = store.db.query<{ name: string }, [bigint]>(`
				SELECT w.name FROM message_witnesses m
				JOIN channel_witnesses c USING(channel_id, witness_id)
				JOIN witnesses w USING(witness_id)
				WHERE m.message_id = ?
			`).all(BigInt(original.id));
			expect(sources.map(w => w.name)).toEqual(["bot:api:" + guest]);
			await bot.gateway["handleDispatch"]("MESSAGE_UPDATE", { ...bot.fake.editStoredMessage(channel, original.id, "1003", false) }, false);
			await drain();
			expect(store.db.query("SELECT 1 FROM msg_fts WHERE msg_fts MATCH '1003'").get()).not.toBeNull();
			expect(store.db.query("SELECT 1 FROM msg_fts WHERE msg_fts MATCH '1001'").get()).toBeNull();
			bot.control.withdrawMember(guild, member, {});
			await drain();
			expect(rows()).toEqual([reply.id]);
			expect(store.db.query("SELECT 1 FROM message_revisions WHERE message_id = ?").get(BigInt(original.id))).toBeNull();
			expect(store.db.query("SELECT 1 FROM msg_fts WHERE msg_fts MATCH '1003'").get()).toBeNull();
			bot.control.leaveGuild(guild);
			await drain();
			expect(rows()).toEqual([]);
			expect(store.hasPendingErasureCheckpoint()).toBeFalse();
		} finally {
			store.close();
			rmSync(path, { recursive: true, force: true });
		}
	});
}
