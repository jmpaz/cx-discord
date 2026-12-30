import { expect, test } from "bun:test";
import { ChannelType } from "../../src/snowflake.ts";
import { channel, guest, guild, member, offlineBot, owner } from "./offline.ts";

const viewer = { guildId: guild, userId: guest };

test("the read API never fetches unshared history on a reader's behalf", async () => {
	using bot = offlineBot();
	bot.activate();
	bot.share(member);
	const visible = bot.fake.addMessage({ channel_id: channel, author_id: member, content: "published" });
	const privateMessage = bot.fake.addMessage({ channel_id: channel, author_id: guest, content: "unpublished" });
	await bot.gateway.reconcileGuild(guild);
	const reads = bot.fake.audit.messageReadsByGuild.get(guild);
	const result = await bot.reader.readMessages(viewer, channel);
	expect(result.messages.map(m => m.id)).toEqual([visible.id]);
	expect(result.channel.message_count).toBe(1);
	expect(result.channel.last_message_id).toBe(visible.id);
	expect(await bot.reader.openMessage(viewer, channel, privateMessage.id).then(() => true, () => false)).toBeFalse();
	expect(bot.fake.audit.messageReadsByGuild.get(guild)).toBe(reads);
});

test("withdrawn messages do not leave activity stubs in pages or changes", async () => {
	using bot = offlineBot();
	bot.activate();
	bot.share(member);
	bot.share(owner);
	const removed = bot.fake.addMessage({ channel_id: channel, author_id: member, content: "removed" });
	const visible = bot.fake.addMessage({ channel_id: channel, author_id: owner, content: "published" });
	await bot.gateway.reconcileGuild(guild);
	bot.control.withdrawMember(guild, member, {});
	const page = await bot.reader.readMessages(viewer, channel);
	expect(page.messages.map(m => m.id)).toEqual([visible.id]);
	expect(JSON.stringify(await bot.reader.readWire(viewer, {})).includes(removed.id)).toBeFalse();
	const changes = await bot.reader.listChanges(viewer, 0);
	const withdrawal = changes.changes.find(c => c.kind === "member-withheld");
	expect(withdrawal).toBeDefined();
	expect(withdrawal).not.toHaveProperty("scrubbed");
});

test("anonymous reaction and poll aggregates cannot attest to a sharing decision", () => {
	using bot = offlineBot();
	bot.activate();
	bot.share(member);
	const msg = bot.fake.addMessage({
		channel_id: channel, author_id: member,
		reactions: [{ count: 3, emoji: { name: "round" } }],
		poll: { question: { text: "choose" }, answers: [{ answer_id: 1, poll_media: { text: "a" } }],
			results: { answer_counts: [{ id: 1, count: 2 }] } },
	});
	const admitted = bot.consent.admitMessage(guild, msg, null)!;
	expect(admitted.wire.reactions?.length ?? 0).toBe(0);
	expect(admitted.wire.poll?.options).toEqual([{ id: 1, text: "a" }]);
	expect(admitted.message.reactions?.length ?? 0).toBe(0);
	expect(admitted.message.poll?.results).toBeUndefined();
});

test("admitted message and wire outputs agree on nested messages, mention profiles and thread labels", () => {
	using bot = offlineBot();
	bot.activate();
	bot.share(member);
	const hidden = bot.fake.addMessage({ channel_id: channel, author_id: guest, content: "unsharedsource" });
	const msg = bot.fake.addMessage({
		channel_id: channel, author_id: member, content: "visible",
		referenced_message: hidden, mentions: [{ id: guest, username: "unsharedprofile" }],
		thread: { id: "211", guild_id: guild, parent_id: channel, owner_id: guest, name: "unsharedtitle", type: ChannelType.PUBLIC_THREAD },
	});
	bot.control.setGuildSetting(bot.control.guildControl(guild)!, "names", "shown");
	const admitted = bot.consent.admitMessage(guild, msg, null)!;
	expect(admitted.message.content).toBe("visible");
	expect(JSON.stringify(admitted).includes("unshared")).toBeFalse();
	expect(msg.referenced_message?.content).toBe("unsharedsource");
});

test("unknown thread ownership cannot authorize a stored or live title", async () => {
	using bot = offlineBot();
	bot.activate();
	const thread = bot.fake.addChannel({
		guild_id: guild, parent_id: channel, type: ChannelType.PUBLIC_THREAD, id: "212", name: "unverified",
		thread_metadata: { archived: false },
	});
	expect(bot.consent.admitChannel(guild, thread)?.name === "unverified").toBeFalse();
	expect((await bot.reader.listThreads(viewer, channel)).find(t => t.id === thread.id)?.name).toBe("[redacted]");
});

test("outside forwards are admitted on a shared server unless the author is a non-consenting member of this server", async () => {
	using bot = offlineBot();
	bot.activate();
	bot.share(member);
	await bot.gateway.reconcileGuild(guild);

	// Author is an unshared member of THIS server -> redacted
	const fromUnsharedMember = bot.fake.addMessage({ channel_id: channel, author_id: member,
		message_reference: { type: 1, guild_id: "101", channel_id: "202", message_id: "500" },
		message_snapshots: [{ message: { id: "500", channel_id: "202", author: { id: guest }, timestamp: new Date().toISOString(), content: "memberoutsidecopy" } }],
	});
	const admittedBlocked = bot.consent.admitMessage(guild, fromUnsharedMember, null)!;
	expect(admittedBlocked.wire.snapshots?.[0]?.redacted).toBe("consent_withheld");
	expect(JSON.stringify(admittedBlocked).includes("memberoutsidecopy")).toBeFalse();

	// Author unknown (standard Discord snapshot) -> admitted
	const fromUnknown = bot.fake.addMessage({ channel_id: channel, author_id: member,
		message_reference: { type: 1, guild_id: "101", channel_id: "202", message_id: "501" },
		message_snapshots: [{ message: { id: "501", channel_id: "202", timestamp: new Date().toISOString(), content: "unknownoutsidecopy" } }],
	});
	const admittedUnknown = bot.consent.admitMessage(guild, fromUnknown, null)!;
	expect(admittedUnknown.wire.snapshots?.[0]?.redacted).toBeUndefined();
	expect(admittedUnknown.wire.snapshots?.[0]?.content).toBe("unknownoutsidecopy");

	// Author is not a member of THIS server -> admitted
	const fromOutsider = bot.fake.addMessage({ channel_id: channel, author_id: member,
		message_reference: { type: 1, guild_id: "101", channel_id: "202", message_id: "502" },
		message_snapshots: [{ message: { id: "502", channel_id: "202", author: { id: "999" }, timestamp: new Date().toISOString(), content: "outsidercopy" } }],
	});
	const admittedOutsider = bot.consent.admitMessage(guild, fromOutsider, null)!;
	expect(admittedOutsider.wire.snapshots?.[0]?.redacted).toBeUndefined();
	expect(admittedOutsider.wire.snapshots?.[0]?.content).toBe("outsidercopy");
});
