import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BotConsentController } from "../../src/bot/consent.ts";
import { ControlStore, isGuildActive } from "../../src/bot/control-store.ts";
import { policyForMode } from "../../src/bot/manifest.ts";
import { DiscordStore } from "../../src/store.ts";
import { channel, guild, member, offlineBot, owner, provenance } from "./offline.ts";

test("a confirmed scope cannot be restored from an old control object after pause", () => {
	using bot = offlineBot();
	bot.activate();
	const beforePause = bot.control.guildControl(guild)!;
	bot.control.pauseGuild(guild);
	expect(() => bot.control.shareMember(beforePause, member, [channel], {})).toThrow(/Stale guild confirmation/);
	expect(bot.control.choiceOf(guild, member)).not.toBe("share");
});

test("a new shared installation starts without a previous personal grant", () => {
	using bot = offlineBot();
	bot.control.ensureGuildControl({ guildId: guild, policy: policyForMode("personal", true, "test") });
	bot.control.setConfirmedChannels(guild, [channel]);
	expect(bot.consent.canPersistMessage(guild, channel, null, member, false)).toBeTrue();
	const fresh = new ControlStore(bot.core);
	expect(isGuildActive(fresh.guildControl(guild)!)).toBeFalse();
	const shared = bot.control.ensureGuildControl({ guildId: guild });
	expect(isGuildActive(shared)).toBeFalse();
	expect(shared.channels.size).toBe(0);
	expect(bot.core.db.query("SELECT 1 FROM guild_confirmed_channels").get()).toBeNull();
});

test("leaving and rejoining require fresh member grants and fresh channel confirmation", () => {
	using bot = offlineBot();
	bot.activate();
	bot.share(member);
	bot.control.leaveGuild(guild);
	expect(bot.core.db.query("SELECT 1 FROM consent_grants").get()).toBeNull();
	expect(bot.core.db.query("SELECT 1 FROM guild_confirmed_channels").get()).toBeNull();
	bot.control.ensureGuildControl({ guildId: guild });
	bot.activate();
	expect(bot.consent.canPersistMessage(guild, channel, null, member, false)).toBeFalse();
});

test("control and core grants commit as one decision", () => {
	using bot = offlineBot();
	bot.activate();
	bot.core.db.exec("CREATE TEMP TRIGGER fail_grant BEFORE INSERT ON consent_grants BEGIN SELECT RAISE(ABORT, 'interrupted grant'); END");
	expect(() => bot.share(member)).toThrow("interrupted grant");
	expect(bot.consent.canPersistMessage(guild, channel, null, member, false)).toBeFalse();
	expect(bot.core.db.query("SELECT 1 FROM bot_sharing_log").get()).toBeNull();
	bot.core.db.exec("DROP TRIGGER fail_grant");
	expect(bot.share(member)).toEqual([channel]);
});

test("a failed withdrawal blocks reads and is completed on restart", async () => {
	using bot = offlineBot();
	bot.activate();
	bot.share(member);
	bot.fake.addMessage({ channel_id: channel, author_id: member, content: "persisted" });
	await bot.gateway.reconcileGuild(guild);
	expect(bot.core.db.query("SELECT 1 FROM messages WHERE body_zstd IS NOT NULL").get()).toBeTruthy();
	bot.core.db.exec("CREATE TEMP TRIGGER fail_removal BEFORE UPDATE OF state ON messages BEGIN SELECT RAISE(ABORT, 'interrupted removal'); END");
	expect(() => bot.control.withdrawMember(guild, member, {})).toThrow("interrupted removal");
	expect(bot.consent.canPersistMessage(guild, channel, null, member, false)).toBeFalse();
	bot.core.db.exec("DROP TRIGGER fail_removal");
	const afterRestart = new ControlStore(bot.core);
	expect(afterRestart.choiceOf(guild, member)).toBe("withhold");
	expect(bot.core.db.query("SELECT 1 FROM messages WHERE body_zstd IS NOT NULL").get()).toBeNull();
	expect(afterRestart.changesSince([guild], [], 0, 100).filter(c => c.kind === "member-withheld")).toHaveLength(1);
});

test("an interaction has one owner across connections and process restarts", () => {
	const dir = mkdtempSync(join(tmpdir(), "offline-control-"));
	try {
		const path = join(dir, "control.db");
		using bot = offlineBot(path);
		expect(bot.consent.claimInteractionId("operation", 1000000)).toBeTrue();
		const reader = new DiscordStore(path);
		try {
			const second = new BotConsentController(bot.manifest, new ControlStore(reader), bot.rest, provenance);
			expect(second.claimInteractionId("operation", 1000001)).toBeFalse();
			expect(second.claimInteractionId("", 1000001)).toBeFalse();
			expect(second.claimInteractionId("new-operation", 1700000)).toBeTrue();
			expect(second.claimInteractionId("operation", 1000002)).toBeFalse();
		} finally { reader.close(); }
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a failed activation leaves the manager's confirmation pending", () => {
	using bot = offlineBot();
	bot.core.db.exec("CREATE TEMP TRIGGER fail_activation BEFORE INSERT ON guild_confirmed_channels BEGIN SELECT RAISE(ABORT, 'interrupted activation'); END");
	expect(() => bot.control.activateGuild(guild, owner, [channel], null)).toThrow("interrupted activation");
	expect(isGuildActive(bot.control.guildControl(guild)!)).toBeFalse();
});
