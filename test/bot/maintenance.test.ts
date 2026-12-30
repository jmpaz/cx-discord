import { expect, setSystemTime, test } from "bun:test";
import { SHARE, WITHHOLD } from "../../src/bot/control-store.ts";
import { channel, guest, guild, member, offlineBot, owner } from "./offline.ts";

const day = 86_400_000;

test("maintenance ages withdrawn decisions in shared mode while keeping active history", async () => {
	using bot = offlineBot();
	bot.activate();
	bot.share(member);
	bot.share(owner);
	const message = bot.fake.addMessage({ channel_id: channel, author_id: member });
	await bot.gateway.reconcileGuild(guild);
	bot.control.withdrawMember(guild, owner, {});
	expect(bot.control.choiceOf(guild, owner)).toBe(WITHHOLD);
	const start = Date.now();
	const days = bot.manifest.storage.retentionDays;
	try {
		setSystemTime(start + (days - 1) * day);
		await bot.consent.runMaintenance();
		expect(bot.control.choiceOf(guild, owner)).toBe(WITHHOLD);
		setSystemTime(start + (days + 1) * day);
		await bot.consent.runMaintenance();
		expect(bot.control.choiceOf(guild, owner)).toBeNull();
		expect(bot.control.choiceOf(guild, member)).toBe(SHARE);
		const page = await bot.reader.readMessages({ guildId: guild, userId: guest }, channel);
		expect(page.messages.map(row => row.id)).toEqual([message.id]);
	} finally {
		setSystemTime();
	}
});

test("the former reader window starts at departure even when the first pull is older", async () => {
	using bot = offlineBot();
	bot.activate();
	bot.share(member);
	bot.fake.addMessage({ channel_id: channel, author_id: member });
	await bot.gateway.reconcileGuild(guild);
	const viewer = { guildId: guild, userId: guest };
	const page = await bot.reader.readWire(viewer, {});
	const start = Date.now();
	const days = bot.manifest.storage.retentionDays;
	try {
		setSystemTime(start + 3 * day);
		bot.control.leaveGuild(guild);
		setSystemTime(start + (days + 2) * day);
		bot.control.purgeExpiredRecords(days);
		expect(bot.control.readGuildsOf(guest)).toEqual([guild]);
		const last = await bot.reader.readWire(viewer, { afterSeq: page.next_seq });
		expect(last.batches.flatMap(b => b.events)).toMatchObject([{ kind: "consent_change", action: "server_left" }]);

		setSystemTime(start + (days + 4) * day);
		bot.control.purgeExpiredRecords(days);
		expect(bot.control.readGuildsOf(guest)).toEqual([]);
	} finally {
		setSystemTime();
	}
});
