import { expect, test } from "bun:test";
import { ChannelType, makeSnowflake } from "../../src/snowflake.ts";
import { channel, guest, guild, member, offlineBot } from "./offline.ts";

const viewer = { guildId: guild, userId: guest }, other = "205", thread = "206";
const time = Date.UTC(2026, 0, 1);
const messageId = (index: number) => String(makeSnowflake(time + 1000 * index, 0));

async function exchange() {
	const bot = offlineBot();
	bot.fake.addChannel({ id: other, guild_id: guild, type: ChannelType.GUILD_TEXT, name: "side" });
	bot.fake.addChannel({ id: thread, guild_id: guild, type: ChannelType.PUBLIC_THREAD, parent_id: channel, owner_id: member, name: "topic" });
	bot.activate([channel, other]);
	bot.share(member, [channel, other]);
	const order = [other, thread, channel, thread, other, channel, channel, channel];
	for (const [i, channel_id] of order.entries()) {
		bot.fake.addMessage({ channel_id, id: messageId(i), timestamp: new Date(time + i * 1000).toISOString(), author_id: member, content: String(i) });
	}
	await bot.gateway.reconcileGuild(guild);
	return bot;
}

test("a guild range is limited in global chronological order", async () => {
	using bot = await exchange();
	const page = await bot.reader.resolveRange(viewer, `discord:guild:${guild}`, { includeThreads: true, limit: 4 });
	expect(page.messages.map(m => m.id)).toEqual([0,1,2,3].map(messageId));
	expect(page.messages).toHaveLength(4);
	expect(new Set(page.channelsTouched)).toEqual(new Set([channel,other,thread]));
});

test("a scoped range merges replies from child threads before clipping", async () => {
	using bot = await exchange();
	const page = await bot.reader.resolveRange(viewer, `discord:channel:${channel}`, { includeThreads: true, limit: 2 });
	expect(page.messages.map(m => m.id)).toEqual([1,2].map(messageId));
	const bounded = await bot.reader.resolveRange(viewer, `discord:guild:${guild}`, { afterMs: time+3000, beforeMs: time+6000, limit: 2 });
	expect(bounded.messages.map(m => m.id)).toEqual([4,5].map(messageId));
});

test("the center counts toward the requested page size", async () => {
	using bot = await exchange();
	const page = await bot.reader.readMessages(viewer, channel, { around: messageId(5), limit: 1 });
	expect(page.messages.map(m => m.id)).toEqual([messageId(5)]);
});
