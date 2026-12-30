import { expect, test } from "bun:test";
import { createManifestOwnerGrant, createManifestOwnerReadContext, openAround, readContainer } from "../../src/query.ts";
import { ChannelType, MessageFlags } from "../../src/snowflake.ts";
import { DiscordStore } from "../../src/store.ts";
import { validateWireBatch } from "../../src/wire.ts";
import { channel, guest, guild, member, offlineBot, owner } from "./offline.ts";

const viewer = { guildId: guild, userId: guest };
async function copyExchange() {
	const bot = offlineBot();
	const replica = new DiscordStore(":memory:");
	bot.activate();
	bot.share(member);
	bot.share(owner);
	const thread = "207";
	bot.fake.addChannel({ id: thread, guild_id: guild, type: ChannelType.PUBLIC_THREAD, name: "discussion", owner_id: member, parent_id: channel });
	const seed = bot.fake.addMessage({ channel_id: channel, author_id: member, content: "originword https://example.invalid/test" });
	const answer = bot.fake.addMessage({ channel_id: channel, author_id: owner, content: "answerword", type: 19,
		message_reference: { message_id: seed.id, channel_id: channel, guild_id: guild },
		attachments: [{ id: "601", filename: "notes.txt", size: 18, content_type: "text/plain" }] });
	const forwarded = bot.fake.addMessage({ channel_id: channel, author_id: owner, content: "carrierword", flags: MessageFlags.HAS_SNAPSHOT,
		message_reference: { type: 1, message_id: seed.id, channel_id: channel, guild_id: guild }, message_snapshots: [{ message: seed }] });
	bot.fake.addMessage({ channel_id: thread, author_id: member, content: "threadword" });
	await bot.gateway.reconcileGuild(guild);
	const signal = { channel_id: channel, guild_id: guild, message_id: answer.id, user_id: member, emoji: { name: "circle" } };
	await bot.gateway["handleDispatch"]("MESSAGE_REACTION_ADD", signal, false);
	const ctx = createManifestOwnerReadContext({
		grant: createManifestOwnerGrant("offline-copy"), principalUserId: BigInt(guest), allowedGuilds: new Set([BigInt(guild)]), enforcePermissions: false,
	});
	let cursor = 0;
	async function pull() {
		const part = await bot.reader.readWire(viewer, { afterSeq: cursor });
		for (const b of part.batches) replica.ingestBatch(validateWireBatch(JSON.parse(JSON.stringify(b))));
		cursor = part.next_seq;
		return part.batches.flatMap(b => b.events);
	}
	await pull();
	const open = (id: string) => openAround(replica, ctx, BigInt(channel), BigInt(id))!.message;
	return { bot, replica, ctx, pull, open, seed, answer, forwarded, signal, thread, [Symbol.dispose]() { bot[Symbol.dispose](); replica.close(); } };
}

test("visible replies still point to their target on the receiving side", async () => {
	using x = await copyExchange();
	const src = (await x.bot.reader.openMessage(viewer, channel, x.answer.id)).message;
	expect(src.reply_to?.message_id).toBe(x.seed.id);
	const dest = x.open(x.answer.id);
	expect(dest.content).toBe(src.content);
	expect(dest.attachments[0]?.filename).toBe("notes.txt");
	expect(dest.replyTo?.messageId).toBe(BigInt(x.seed.id));
});

test("an authorized forward keeps enough provenance to erase the second copy", async () => {
	using x = await copyExchange();
	const src = (await x.bot.reader.openMessage(viewer, channel, x.forwarded.id)).message;
	expect(src.forwards[0]?.content).toContain("originword");
	const copy = x.open(x.forwarded.id).forwarded[0];
	expect(copy?.originAuthorId).toBe(BigInt(member));
	expect(copy?.content).toContain("originword");
	x.bot.control.withdrawMember(guild, member, {});
	await x.pull();
	expect(x.open(x.forwarded.id).content).toBe("carrierword");
	expect(x.open(x.forwarded.id).forwarded[0]?.content).toBeUndefined();
	expect(x.replica.db.query("SELECT 1 FROM msg_fts WHERE msg_fts MATCH 'originword'").get()).toBeNull();
	expect(x.replica.db.query("SELECT 1 FROM fwd_fts WHERE fwd_fts MATCH 'originword'").get()).toBeNull();
});

test("the latest admitted reactions survive first sync and incremental removal", async () => {
	using x = await copyExchange();
	const src = (await x.bot.reader.openMessage(viewer, channel, x.answer.id)).message;
	expect(src.reactions[0]?.user_ids).toEqual([member]);
	expect(x.open(x.answer.id).reactions[0]?.reactors?.map(r => String(r.userId))).toEqual([member]);
	await x.bot.gateway["handleDispatch"]("MESSAGE_REACTION_REMOVE", x.signal, false);
	await x.pull();
	expect(x.open(x.answer.id).reactions).toEqual([]);
});

test("wire containers keep thread identity and visible title", async () => {
	using x = await copyExchange();
	const page = readContainer(x.replica, x.ctx, BigInt(x.thread))!;
	expect(page.messages.map(m => m.content)).toEqual(["threadword"]);
	expect(page.place.parentId).toBe(BigInt(channel));
	expect(page.place.channelType).toBe(ChannelType.PUBLIC_THREAD);
	expect(page.place.name).toBe("discussion");
});

test("a first pull after an edit agrees on the current reply without inventing the earlier version", async () => {
	using x = await copyExchange();
	const previous = x.open(x.answer.id).content;
	const replacement = "2003";
	const edited = x.bot.fake.editStoredMessage(channel, x.answer.id, replacement, false);
	edited.edited_timestamp = new Date(Date.parse(edited.timestamp) + 5000).toISOString();
	await x.bot.gateway["handleDispatch"]("MESSAGE_UPDATE", { ...edited }, false);
	await x.pull();

	const early = x.open(x.answer.id);
	expect(early.content).toBe(replacement);
	expect(early.attachments[0]?.filename).toBe("notes.txt");
	expect(early.editedAt).toBe(edited.edited_timestamp);
	expect(early.edits?.map(edit => edit.content)).toContain(previous);

	const late = new DiscordStore(":memory:");
	try {
		const page = await x.bot.reader.readWire(viewer, { afterSeq: 0 });
		late.ingestBatches(page.batches.map(batch => validateWireBatch(JSON.parse(JSON.stringify(batch)))));
		const current = openAround(late, x.ctx, BigInt(channel), BigInt(x.answer.id))!.message;
		expect(current.content).toBe(early.content);
		expect(current.editedAt).toBe(early.editedAt);
		expect(current.replyTo?.messageId).toBe(BigInt(x.seed.id));
		expect(current.attachments[0]?.filename).toBe(early.attachments[0]?.filename);
		expect(current.reactions[0]?.reactors?.map(r => String(r.userId))).toEqual([member]);
		expect(current.edits?.map(edit => edit.content) ?? []).not.toContain(previous);
	} finally {
		late.close();
	}
});
