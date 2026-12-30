import { PrivacyReader } from "../../src/api/reading.ts";
import { BotConsentController } from "../../src/bot/consent.ts";
import { ControlStore } from "../../src/bot/control-store.ts";
import { DiscordRestClient } from "../../src/bot/discord-rest.ts";
import { DiscordGatewayClient } from "../../src/bot/gateway.ts";
import { parseManifestToml, renderManifestToml } from "../../src/bot/manifest.ts";
import { ChannelType } from "../../src/snowflake.ts";
import { DiscordStore } from "../../src/store.ts";
import { FakeDiscord } from "./fake-discord.ts";

export const guild = "100", channel = "200", owner = "300", member = "301", guest = "302";
export const provenance = { version: "test", digest: "offline", commit: null };

export function offlineBot(path = ":memory:") {
	const fake = new FakeDiscord();
	const manifest = parseManifestToml(renderManifestToml({
		applicationId: fake.applicationId, storagePath: path, publicUrl: "https://bot.example.test",
		guilds: [{ id: guild, name: "Workshop", policy: "shared" }],
	}), { env: { DISCORD_BOT_TOKEN: fake.botToken, DISCORD_PUBLIC_KEY: "00".repeat(32) } });
	fake.addGuild({ id: guild, name: "Workshop", ownerId: owner });
	for (const user of [owner, member, guest]) fake.addMember(guild, user);
	fake.addChannel({ id: channel, guild_id: guild, name: "work", type: ChannelType.GUILD_TEXT });
	const core = new DiscordStore(path);
	const control = new ControlStore(core);
	const rest = new DiscordRestClient({
		apiBase: "https://discord.com/api/v10", botToken: fake.botToken, applicationId: fake.applicationId, fetchImpl: fake.fetchImpl,
	});
	const consent = new BotConsentController(manifest, control, rest, provenance);
	const gateway = new DiscordGatewayClient({ manifest, control, rest, consent });
	const reader = new PrivacyReader(control, rest);
	control.ensureGuildControl({ guildId: guild });
	const activate = (ids = [channel]) => control.activateGuild(guild, owner, ids, null);
	const share = (userId: string, ids = [channel]) => control.shareMember(control.guildControl(guild)!, userId, ids, {});
	return { fake, manifest, core, control, rest, consent, gateway, reader, activate, share, [Symbol.dispose]: () => core.close() };
}
