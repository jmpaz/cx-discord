import { expect, test } from "bun:test";
import { ChannelType, MessageFlags } from "../../src/snowflake.ts";
import { Perm } from "../../src/permissions.ts";
import { channel, guest, guild, member, offlineBot, owner } from "./offline.ts";

const origin = "201", viewer = { userId: guest, guildId: guild };

async function referenceExchange() {
	const bot = offlineBot();
	const source = bot.fake.addChannel({ id: origin, guild_id: guild, name: "source", type: ChannelType.GUILD_TEXT });
	bot.activate([origin, channel]);
	bot.share(member, [origin]);
	bot.share(owner, [channel]);
	const seed = bot.fake.addMessage({ channel_id: origin, author_id: member, content: "referenceword" });
	const reference = { guild_id: guild, channel_id: origin, message_id: seed.id };
	const forward = bot.fake.addMessage({ channel_id: channel, author_id: owner, flags: MessageFlags.HAS_SNAPSHOT,
		content: "carrierword", message_reference: { ...reference, type: 1 }, message_snapshots: [{ message: seed }] });
	const reply = bot.fake.addMessage({ channel_id: channel, author_id: owner, type: 19,
		content: "answerword", message_reference: reference });
	await bot.gateway.reconcileGuild(guild);
	return { ...bot, source, forward, reply, seed };
}

test("a selected channel includes an admitted forward without adding extra timeline rows", async () => {
	using bot = await referenceExchange();
	const page = await bot.reader.readMessages(viewer, channel);
	expect(page.messages.map(m => m.id)).toEqual([bot.forward.id, bot.reply.id]);
	expect(page.messages[0]?.forwards[0]?.content).toBe("referenceword");
	expect((await bot.reader.openMessage(viewer, channel, bot.forward.id)).message.forwards[0]?.content).toBe("referenceword");
	const wire = await bot.reader.readWire(viewer, {});
	const forwarded = wire.batches.flatMap(b => b.events).find(e => e.kind === "message_upsert" && e.id === bot.forward.id);
	expect(forwarded?.kind === "message_upsert" && forwarded.snapshots?.[0]?.origin_author_id === member).toBeTrue();
});

test("reply context uses the target author's actual sharing scope", async () => {
	using bot = await referenceExchange();
	const preview = (await bot.reader.openMessage(viewer, channel, bot.reply.id)).message.reply_to;
	expect(preview?.excerpt).toBeUndefined();
	bot.control.setGuildSetting(bot.control.guildControl(guild)!, "reply", "part");
	const reply = (await bot.reader.openMessage(viewer, channel, bot.reply.id)).message.reply_to;
	expect(reply?.message_id).toBe(bot.seed.id);
	expect(reply?.excerpt).toContain("referenceword");
	const range = await bot.reader.resolveRange(viewer, `discord:guild:${guild}`, {});
	expect(range.messages.find(m => m.id === bot.reply.id)?.reply_to?.excerpt).toContain("referenceword");
});

test("a later reader restriction hides reply excerpt and hidden forward origin metadata while keeping forwarded copy", async () => {
	using bot = await referenceExchange();
	bot.control.setGuildSetting(bot.control.guildControl(guild)!, "reply", "part");
	const first = await bot.reader.readMessages(viewer, channel);
	expect(first.messages[0]?.forwards[0]?.content).toBe("referenceword");
	expect(first.messages[0]?.forwards[0]?.origin_channel_id).toBe(origin);
	expect(first.messages[0]?.forwards[0]?.origin_ref).toContain(origin);
	expect(first.messages[1]?.reply_to?.excerpt).toContain("referenceword");
	bot.source.permission_overwrites = [{ id: guest, type: 1, allow: "0", deny: Perm.VIEW_CHANNEL.toString() }];
	const second = await bot.reader.readMessages(viewer, channel);
	expect(second.messages.map(m => m.content)).toEqual(["carrierword", "answerword"]);
	expect(second.messages[0]?.forwards[0]?.redacted).toBeFalse();
	expect(second.messages[0]?.forwards[0]?.content).toBe("referenceword");
	expect(second.messages[0]?.forwards[0]?.origin_channel_id).toBeNull();
	expect(second.messages[0]?.forwards[0]?.origin_message_id).toBeNull();
	expect(second.messages[0]?.forwards[0]?.origin_channel_name).toBeNull();
	expect(second.messages[0]?.forwards[0]?.origin_place).toBeNull();
	expect(second.messages[0]?.forwards[0]?.origin_ref).toBeNull();
	expect(second.messages[1]?.reply_to?.excerpt).toBeUndefined();
	expect(JSON.stringify(second)).not.toContain(origin);
	expect(JSON.stringify(second)).not.toContain("source");
});
