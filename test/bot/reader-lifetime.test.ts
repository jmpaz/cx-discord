import { expect, test } from "bun:test";
import { Perm } from "../../src/permissions.ts";
import { ChannelType } from "../../src/snowflake.ts";
import { channel, guest, guild, member, offlineBot } from "./offline.ts";

const caller = { guildId: guild, userId: guest };
const denyHistory = [{ id: guest, type: 1 as const, allow: "0", deny: String(Perm.READ_MESSAGE_HISTORY) }];

async function workshop() {
	const bot = offlineBot();
	bot.activate();
	bot.share(member);
	bot.fake.addMessage({ channel_id: channel, author_id: member, content: "published" });
	await bot.gateway.reconcileGuild(guild);
	return bot;
}

function refusal(read: Promise<unknown>) {
	return read.then(() => false, err => err?.status === 403 || err?.status === 404 || err?.status === 409);
}

test("a role change after projection is respected before returning a page", async () => {
	using bot = await workshop();
	expect((await bot.reader.readMessages(caller, channel)).messages).toHaveLength(1);
	const gate = bot.reader.gate, project = gate.projectMessage.bind(gate);
	gate.projectMessage = async (...args) => {
		const result = await project(...args);
		bot.fake.setChannelOverwrites(channel, denyHistory);
		return result;
	};
	expect(await refusal(bot.reader.readMessages(caller, channel))).toBeTrue();
});

test("withdrawal during a read invalidates an already projected message", async () => {
	using bot = await workshop();
	const gate = bot.reader.gate, project = gate.projectMessage.bind(gate);
	gate.projectMessage = async (...args) => {
		const result = await project(...args);
		bot.control.withdrawMember(guild, member, {});
		return result;
	};
	expect(await refusal(bot.reader.readMessages(caller, channel))).toBeTrue();
});

test("a private thread still requires membership at delivery", async () => {
	using bot = offlineBot();
	bot.activate();
	bot.share(member);
	const id = "231";
	bot.fake.addChannel({ id, type: ChannelType.PRIVATE_THREAD, guild_id: guild, parent_id: channel, owner_id: member, name: "members" });
	bot.fake.addThreadMember(id, guest);
	bot.fake.addMessage({ channel_id: id, author_id: member, content: "published" });
	await bot.gateway.reconcileGuild(guild);
	expect((await bot.reader.readMessages(caller, id)).messages).toHaveLength(1);
	const memberNow = bot.rest.isThreadMember.bind(bot.rest);
	bot.rest.isThreadMember = async (thread, user) => {
		const before = await memberNow(thread, user);
		bot.fake.threadMembers.get(thread)?.delete(user);
		return before;
	};
	expect(await refusal(bot.reader.readMessages(caller, id))).toBeTrue();
});

test("channel evidence must include the actual overwrite list", async () => {
	using bot = await workshop();
	delete bot.fake.channels.get(channel)!.permission_overwrites;
	expect(await refusal(bot.reader.readMessages(caller, channel))).toBeTrue();
});

test("the live membership record must refer to the requested reader", async () => {
	using bot = await workshop();
	const other = bot.fake.members.get(`${guild}:${member}`)!;
	bot.rest.guildMember = async () => other;
	expect(await refusal(bot.reader.readMessages(caller, channel))).toBeTrue();
});

test("range scopes are checked again after channel discovery", async () => {
	using bot = await workshop();
	const list = bot.reader.listChannels.bind(bot.reader);
	bot.reader.listChannels = async (...args) => {
		const res = await list(...args);
		bot.fake.setChannelOverwrites(channel, denyHistory);
		return res;
	};
	const count = await bot.reader.resolveRange(caller, `discord:guild:${guild}`).then(r => r.messages.length, err => err?.status === 403 || err?.status === 409 ? 0 : -1);
	expect(count).toBe(0);
});
