import { expect, test } from "bun:test";
import type { DiscordGatewayClient } from "../../src/bot/gateway.ts";
import { isGuildActive } from "../../src/bot/control-store.ts";
import { channel, guest, guild, member, offlineBot } from "./offline.ts";

function dispatch(client: DiscordGatewayClient, kind: string, payload: object) {
	return client["handleDispatch"](kind, { ...payload }, false);
}

test("pause while history is in flight stops subsequent pages, pins and coverage", async () => {
	using bot = offlineBot();
	bot.activate();
	bot.share(member);
	const batch = Array.from({ length: 100 }, () => bot.fake.addMessage({ channel_id: channel, author_id: member }));
	let reads = 0, pins = 0;
	bot.rest.channelMessages = async () => {
		if (++reads > 1) return [];
		bot.control.pauseGuild(guild);
		return batch;
	};
	bot.rest.channelPins = async () => { pins++; return []; };
	const res = await bot.gateway.reconcileGuild(guild);
	expect({ reads, pins, spans: res.coverageSpansRecorded }).toEqual({ reads: 1, pins: 0, spans: 0 });
	expect(bot.core.db.query("SELECT 1 FROM coverage_spans").get()).toBeNull();
});

test("an author can withdraw between pages without leaving a pending page or stale bounds", async () => {
	using bot = offlineBot();
	bot.activate();
	bot.share(member);
	const batch = Array.from({ length: 100 }, () => bot.fake.addMessage({ channel_id: channel, author_id: member, content: "indexable" }));
	let reads = 0;
	bot.rest.channelMessages = async () => {
		if (++reads === 1) return batch;
		bot.control.withdrawMember(guild, member, {});
		return [];
	};
	await bot.gateway.reconcileGuild(guild);
	expect(reads).toBe(2);
	expect(bot.core.db.query("SELECT 1 FROM messages WHERE state = 0").get()).toBeNull();
	expect(bot.core.db.query("SELECT 1 FROM coverage_spans WHERE low_msg_id > 0 OR high_msg_id > 0").get()).toBeNull();
});

test("history bounds refer only to admitted records", async () => {
	using bot = offlineBot();
	bot.activate();
	bot.share(member);
	bot.fake.addMessage({ channel_id: channel, author_id: guest });
	const one = bot.fake.addMessage({ channel_id: channel, author_id: member });
	bot.fake.addMessage({ channel_id: channel, author_id: guest });
	await bot.gateway.reconcileGuild(guild);
	expect(bot.core.db.query("SELECT low_msg_id, high_msg_id FROM coverage_spans WHERE channel_id = ?").get(BigInt(channel)))
		.toEqual({ low_msg_id: BigInt(one.id), high_msg_id: BigInt(one.id) });
});

test("capture records a failed read without storing diagnostic text or attesting the head", async () => {
	using bot = offlineBot();
	bot.activate();
	bot.rest.channelMessages = async () => { throw new Error("private-diagnostic"); };
	await bot.gateway.reconcileGuild(guild);
	const row = bot.core.db.query<{ complete: bigint; reaches_head: bigint; reason: string }, []>("SELECT complete, reaches_head, reason FROM coverage_spans").get();
	expect(row).toEqual({ complete: 0n, reaches_head: 0n, reason: "fetch_failed" });
	expect(bot.control.activeSyncRefusals(guild)).toHaveLength(1);
	expect(JSON.stringify(bot.control.activeSyncRefusals(guild))).not.toContain("private-diagnostic");
});

test("temporary outage preserves the grant, removal retires the server and its words", async () => {
	using bot = offlineBot();
	bot.activate();
	bot.share(member);
	bot.fake.addMessage({ channel_id: channel, author_id: member, content: "indexable" });
	await bot.gateway.reconcileGuild(guild);
	await dispatch(bot.gateway, "GUILD_DELETE", { id: guild, unavailable: true });
	expect(isGuildActive(bot.control.guildControl(guild)!)).toBeTrue();
	expect(bot.core.db.query("SELECT 1 FROM messages WHERE state = 0").get()).not.toBeNull();
	await dispatch(bot.gateway, "GUILD_DELETE", { id: guild });
	expect(bot.control.guildControl(guild)).toBeNull();
	expect(bot.core.db.query("SELECT 1 FROM messages WHERE state = 0").get()).toBeNull();
	expect(bot.control.sharersOf(guild).size).toBe(0);
});

test("only admitted reactions on existing shared messages reach the index", async () => {
	using bot = offlineBot();
	bot.activate();
	bot.share(member);
	const shared = bot.fake.addMessage({ channel_id: channel, author_id: member });
	const other = bot.fake.addMessage({ channel_id: channel, author_id: guest });
	await bot.gateway.reconcileGuild(guild);
	const reaction = { guild_id: guild, channel_id: channel, emoji: { name: "tick" } };
	for (const [user_id, message_id] of [[guest, shared.id], [member, other.id], [member, shared.id]]) {
		await dispatch(bot.gateway, "MESSAGE_REACTION_ADD", { ...reaction, user_id, message_id });
	}
	expect(bot.core.db.query("SELECT message_id, user_id FROM reaction_users").all()).toEqual([{ message_id: BigInt(shared.id), user_id: BigInt(member) }]);
});

test("deletions outside a confirmed scope never enter the ingestion stream", async () => {
	using bot = offlineBot();
	const before = bot.core.db.query("SELECT COUNT(*) AS n FROM witnesses").get();
	await dispatch(bot.gateway, "MESSAGE_DELETE", { guild_id: guild, channel_id: channel, id: "700" });
	expect(bot.core.db.query("SELECT COUNT(*) AS n FROM witnesses").get()).toEqual(before);
	bot.activate();
	const after = bot.core.db.query("SELECT COUNT(*) AS n FROM witnesses").get();
	await dispatch(bot.gateway, "MESSAGE_DELETE_BULK", { guild_id: guild, channel_id: "299", ids: ["701"] });
	expect(bot.core.db.query("SELECT COUNT(*) AS n FROM witnesses").get()).toEqual(after);
});

test("a page obtained before a live delete cannot restore that message", async () => {
	using bot = offlineBot();
	bot.activate();
	bot.share(member);
	const first = bot.fake.addMessage({ channel_id: channel, author_id: member });
	const next = bot.fake.addMessage({ channel_id: channel, author_id: member });
	bot.rest.channelMessages = async () => {
		await dispatch(bot.gateway, "MESSAGE_DELETE_BULK", { guild_id: guild, channel_id: channel, ids: [first.id] });
		return [next, first];
	};
	await bot.gateway.reconcileGuild(guild);
	expect(bot.core.db.query("SELECT message_id FROM messages WHERE state = 0").all()).toEqual([{ message_id: BigInt(next.id) }]);
});
