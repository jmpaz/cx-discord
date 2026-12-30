import { expect, test } from "bun:test";
import { channel, guest, guild, member, offlineBot } from "./offline.ts";

const viewer = { guildId: guild, userId: guest };

async function exchange() {
	const bot = offlineBot();
	bot.activate();
	bot.share(member);
	bot.fake.addMessage({ channel_id: channel, author_id: member });
	await bot.gateway.reconcileGuild(guild);
	return bot;
}

test("only terminal events are paged for a former reader, even with a one-row window", async () => {
	using bot = await exchange();
	await bot.reader.readMessages(viewer, channel);
	bot.control.leaveGuild(guild);
	const page = await bot.reader.listChanges(viewer, 0, 1);
	expect(page.changes.map(c => c.kind)).toEqual(["server-left"]);
	expect(page.next_seq).toBeGreaterThan(0);
	expect((await bot.reader.listChanges(viewer, page.next_seq, 1)).changes).toHaveLength(0);
});

test("wire-only readers can observe the final removal after routine housekeeping", async () => {
	using bot = await exchange();
	const first = await bot.reader.readWire(viewer, {});
	expect(first.batches.flatMap(b => b.events).some(e => e.kind === "message_upsert")).toBeTrue();
	bot.control.leaveGuild(guild);
	bot.control.purgeExpiredRecords(30);
	const last = await bot.reader.readWire(viewer, { afterSeq: first.next_seq });
	expect(last.batches.flatMap(b => b.events)).toMatchObject([{ kind: "consent_change", guild_id: guild, action: "server_left" }]);
});
