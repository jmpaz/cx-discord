import { expect, test } from "bun:test";
import { createManifestOwnerGrant, createManifestOwnerReadContext, readContainer } from "../../src/query.ts";
import { ChannelType, MessageFlags } from "../../src/snowflake.ts";
import { DiscordStore } from "../../src/store.ts";
import { validateWireBatch } from "../../src/wire.ts";
import { channel, guest, guild, member, offlineBot, owner } from "./offline.ts";

const viewer = { guildId: guild, userId: guest };
const forum = "210";
const ctx = createManifestOwnerReadContext({
	grant: createManifestOwnerGrant("local-fixture"), principalUserId: BigInt(guest),
	allowedGuilds: new Set([BigInt(guild)]), enforcePermissions: false, includeWithheldStubs: false,
});

async function threads() {
	const bot = offlineBot(), replica = new DiscordStore(":memory:");
	bot.fake.addChannel({ id: forum, guild_id: guild, type: ChannelType.GUILD_FORUM, name: "board" });
	const places = [channel, forum];
	bot.activate(places);
	bot.share(member, places);
	bot.share(owner, places);
	const topic = (parent_id: string, name: string) => bot.fake.addChannel({
		id: bot.fake.nextSnowflake(), guild_id: guild, parent_id, name, type: ChannelType.PUBLIC_THREAD, owner_id: member,
	});
	const branch = topic(channel, "Branch");
	const source = bot.fake.addMessage({ id: branch.id, channel_id: channel, author_id: member,
		content: "StartPoint", flags: MessageFlags.HAS_THREAD, thread: branch });
	const firstReply = bot.fake.addMessage({ channel_id: branch.id, author_id: owner, content: "FollowPoint" });
	const post = topic(forum, "Topic");
	const opening = bot.fake.addMessage({ id: post.id, channel_id: post.id, author_id: member, content: "TopicPoint" });
	const lastReply = bot.fake.addMessage({ channel_id: post.id, author_id: owner, content: "CommentPoint" });
	const unrelated = topic(forum, "Later");
	bot.fake.addMessage({ channel_id: unrelated.id, author_id: owner, content: "OnlyComment" });
	await bot.gateway.reconcileGuild(guild);
	let cursor = 0;
	const pull = async () => {
		const batch = await bot.reader.readWire(viewer, { afterSeq: cursor });
		for (const wire of batch.batches) replica.ingestBatch(validateWireBatch(JSON.parse(JSON.stringify(wire))));
		cursor = batch.next_seq;
		return batch.batches.flatMap(b => b.events);
	};
	const page = (store: DiscordStore, id: string) => readContainer(store, ctx, BigInt(id), { limit: 1, order: "newest" });
	return { bot, replica, source, branch, firstReply, post, opening, lastReply, unrelated, pull, page,
		[Symbol.dispose]() { bot[Symbol.dispose](); replica.close(); } };
}

test("a thread keeps its admitted parent message after a wire round trip", async () => {
	using x = await threads();
	expect(x.page(x.bot.core, x.branch.id)?.starter?.messageId).toBe(BigInt(x.source.id));
	await x.pull();
	const copy = x.page(x.replica, x.branch.id);
	expect(copy?.messages.map(m => m.messageId)).toEqual([BigInt(x.firstReply.id)]);
	expect(copy?.starter?.messageId).toBe(BigInt(x.source.id));
	expect(copy?.starter?.content).toBe("StartPoint");
});

test("the opening message of a forum post belongs to the post itself", async () => {
	using x = await threads();
	const page = x.page(x.bot.core, x.post.id);
	expect(page?.place.noun).toBe("forum post");
	expect(page?.messages.map(m => m.messageId)).toEqual([BigInt(x.lastReply.id)]);
	expect(page?.starter?.messageId).toBe(BigInt(x.opening.id));
	expect(page?.starter?.channelId).toBe(BigInt(x.post.id));
	expect(x.page(x.bot.core, x.unrelated.id)?.starter ?? null).toBeNull();
});

test("the receiving reader retains a forum parent even with no messages directly under it", async () => {
	using x = await threads();
	await x.pull();
	const page = x.page(x.replica, x.post.id);
	expect(page?.messages.map(m => m.messageId)).toEqual([BigInt(x.lastReply.id)]);
	expect(page?.place.noun).toBe("forum post");
	expect(page?.place.parentName).toBe("board");
	expect(page?.starter?.content).toBe("TopicPoint");
});

test("a withdrawn starter disappears from both channels without losing the other replies", async () => {
	using x = await threads();
	await x.pull();
	expect(x.page(x.replica, x.branch.id)?.starter?.content).toBe("StartPoint");
	expect(x.page(x.replica, x.post.id)?.starter?.content).toBe("TopicPoint");
	x.bot.control.withdrawMember(guild, member, {});
	await x.pull();
	for (const store of [x.bot.core, x.replica]) {
		for (const [thread, reply] of [[x.branch, x.firstReply], [x.post, x.lastReply]] as const) {
			const page = x.page(store, thread.id);
			expect(page?.starter ?? null).toBeNull();
			expect(page?.messages.map(m => m.messageId)).toEqual([BigInt(reply.id)]);
		}
	}
});

test("a new pull after the starter disappears cannot publish its old address as an opening message", async () => {
	using x = await threads();
	const starterOnWire = async () => {
		const part = await x.bot.reader.readWire(viewer, { afterSeq: 0 });
		const entry = part.batches.flatMap(b => b.events).find(e => e.kind === "channel_upsert" && e.id === x.branch.id);
		expect(entry?.kind).toBe("channel_upsert");
		return entry?.kind === "channel_upsert" ? [entry.starter_message_id, entry.starter_author_id] : null;
	};
	expect(await starterOnWire()).toEqual([x.source.id, member]);
	await x.bot.gateway["handleDispatch"]("MESSAGE_DELETE", { guild_id: guild, channel_id: channel, id: x.source.id }, false);
	expect(await starterOnWire()).toEqual([undefined, undefined]);
});
