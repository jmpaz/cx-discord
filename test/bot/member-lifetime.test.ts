import { expect, setSystemTime, test } from "bun:test";
import { WITHHOLD } from "../../src/bot/control-store.ts";
import { policyForMode } from "../../src/bot/manifest.ts";
import { channel, guild, member, offlineBot, owner } from "./offline.ts";

for (const [mode, actor] of [["opt-out", member], ["opt-out", owner], ["shared", member]] as const) {
	const label = actor === member ? "self" : "manager";
	test(mode + " preset preserves " + label + " opt-out during scheduled cleanup", async () => {
		using bot = offlineBot();
		const policy = policyForMode(mode, { memberMode: "opt-out" });
		bot.control.ensureGuildControl({ guildId: guild, policy });
		if (policy.requireManagerConfirmation) bot.activate();
		else bot.control.setConfirmedChannels(guild, [channel]);
		const includesMember = () => bot.consent.canPersistMessage(guild, channel, null, member, false);
		expect(includesMember()).toBeTrue();
		bot.control.optOutMember(guild, member, actor, {});
		expect(includesMember()).toBeFalse();
		const history = bot.core.db.query("SELECT 1 FROM bot_sharing_log WHERE choice = ? LIMIT 1");
		expect(history.get(WITHHOLD)).not.toBeNull();
		const days = bot.manifest.storage.retentionDays;
		try {
			setSystemTime(Date.now() + (days + 1) * 86_400_000);
			await bot.consent.runMaintenance();
			expect(bot.control.consentOf(guild, member)).toMatchObject({ choice: WITHHOLD, setBy: actor });
			expect(includesMember()).toBeFalse();
			expect(history.get(WITHHOLD)).toBeNull();
			expect(bot.control.optInMember(guild, member, actor, {}).ok).toBeTrue();
			expect(includesMember()).toBeTrue();
		} finally {
			setSystemTime();
		}
	});
}
