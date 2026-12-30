import { afterEach, describe, expect, test } from "bun:test";
import { Perm } from "../../src/permissions.ts";
import { ChannelType } from "../../src/snowflake.ts";
import { DiscordStore } from "../../src/store.ts";
import { createHttpHandler } from "../../src/api/server.ts";
import { BotConsentController } from "../../src/bot/consent.ts";
import { ControlStore } from "../../src/bot/control-store.ts";
import { buildProvenance } from "../../src/bot/digest.ts";
import { DiscordRestClient } from "../../src/bot/discord-rest.ts";
import { DiscordGatewayClient } from "../../src/bot/gateway.ts";
import { ManifestError, parseManifestToml } from "../../src/bot/manifest.ts";
import { FakeDiscord } from "./fake-discord.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
	while (cleanups.length) cleanups.pop()!();
});

describe("default_guild_policy — automatic enrollment of newly invited servers without hand-editing bot.toml", () => {
	test("rejects personal as default_guild_policy (fail-closed) and preserves explicit allowlist when omitted", async () => {
		const fake = new FakeDiscord();
		const pubHex = await fake.initKeys();
		expect(() =>
			parseManifestToml(
				`schema = "discord-bot/v1"\n[bot]\napplication_id = "${fake.applicationId}"\nbot_token_env = "T"\npublic_key_env = "P"\ndefault_guild_policy = "personal"\n[storage]\npath = ":memory:"\n`,
				{ env: { T: fake.botToken, P: pubHex } },
			),
		).toThrow(ManifestError);

		const manifest = parseManifestToml(
			`schema = "discord-bot/v1"\n[bot]\napplication_id = "${fake.applicationId}"\nbot_token_env = "T"\npublic_key_env = "P"\n[storage]\npath = ":memory:"\n`,
			{ env: { T: fake.botToken, P: pubHex } },
		);
		const core = new DiscordStore(":memory:");
		cleanups.push(() => core.close());
		const control = new ControlStore(core);
		const rest = new DiscordRestClient({ apiBase: "https://discord.com/api/v10", botToken: fake.botToken, applicationId: fake.applicationId, fetchImpl: fake.fetchImpl });
		const consent = new BotConsentController(manifest, control, rest, buildProvenance(process.cwd()));
		expect(consent.isGuildPermitted("298000000000000099")).toBe(false);
	});

	test("auto-enrolls any invited server under default_guild_policy while respecting bot channel permissions, member permissions, opt-outs, and explicit [[guilds]] overrides", async () => {
		const fake = new FakeDiscord();
		const pubHex = await fake.initKeys();

		const gPersonal = "298000000000000001";
		const gUnlisted = "298000000000000002";
		const owner = "398000000000000001";
		const member = "398000000000000002";
		const optOutMember = "398000000000000003";
		const outsider = "398000000000000004";

		const chPersonal = "498000000000000001";
		const chPublic = "498000000000000002";
		const chMemberHidden = "498000000000000003";
		const chBotBlocked = "498000000000000004";
		const chAddedLater = "498000000000000005";

		fake.addUser({ id: owner, username: "owner" });
		fake.addUser({ id: member, username: "member" });
		fake.addUser({ id: optOutMember, username: "optedout" });
		fake.addUser({ id: outsider, username: "outsider" });

		const botAllow = {
			id: fake.botUser.id,
			type: 1 as const,
			allow: (Perm.VIEW_CHANNEL | Perm.READ_MESSAGE_HISTORY | Perm.SEND_MESSAGES).toString(),
			deny: "0",
		};

		fake.addGuild({ id: gPersonal, name: "Personal Lab", ownerId: owner });
		fake.addMember(gPersonal, owner, []);
		fake.addChannel({ id: chPersonal, guild_id: gPersonal, type: ChannelType.GUILD_TEXT, name: "notes", permission_overwrites: [botAllow] });
		fake.addMessage({ channel_id: chPersonal, author_id: owner, content: "PERSONAL_OVERRIDE_OK" });

		// Unlisted server NOT in [[guilds]] at all!
		fake.addGuild({ id: gUnlisted, name: "Newly Invited Server", ownerId: owner });
		fake.addMember(gUnlisted, owner, []);
		fake.addMember(gUnlisted, member, []);
		fake.addMember(gUnlisted, optOutMember, []);
		const cPub = fake.addChannel({ id: chPublic, guild_id: gUnlisted, type: ChannelType.GUILD_TEXT, name: "lobby", permission_overwrites: [botAllow] });
		const cHid = fake.addChannel({
			id: chMemberHidden,
			guild_id: gUnlisted,
			type: ChannelType.GUILD_TEXT,
			name: "staff-only",
			permission_overwrites: [{ id: gUnlisted, type: 0 as const, allow: "0", deny: Perm.VIEW_CHANNEL.toString() }, botAllow],
		});
		const cBotBlocked = fake.addChannel({
			id: chBotBlocked,
			guild_id: gUnlisted,
			type: ChannelType.GUILD_TEXT,
			name: "bot-cannot-see",
			permission_overwrites: [{ id: fake.botUser.id, type: 1 as const, allow: "0", deny: Perm.VIEW_CHANNEL.toString() }],
		});

		fake.addMessage({ channel_id: chPublic, author_id: owner, content: "AUTO_ENROLLED_PUBLIC_OK" });
		fake.addMessage({ channel_id: chPublic, author_id: optOutMember, content: "OPTOUT_SECRET_NEVER_SERVED" });
		fake.addMessage({ channel_id: chMemberHidden, author_id: owner, content: "MEMBER_HIDDEN_SECRET" });
		fake.addMessage({ channel_id: chBotBlocked, author_id: owner, content: "BOT_BLOCKED_SECRET" });

		const manifest = parseManifestToml(
			`
schema = "discord-bot/v1"
[bot]
application_id = "${fake.applicationId}"
bot_token_env = "T"
public_key_env = "P"
default_guild_policy = "opt-out"
default_delete_policy = "hide"
[storage]
path = ":memory:"
[[guilds]]
id = "${gPersonal}"
policy = "personal"
`,
			{ env: { T: fake.botToken, P: pubHex } },
		);

		const core = new DiscordStore(":memory:");
		cleanups.push(() => core.close());
		const control = new ControlStore(core);
		const rest = new DiscordRestClient({ apiBase: "https://discord.com/api/v10", botToken: fake.botToken, applicationId: fake.applicationId, fetchImpl: fake.fetchImpl });
		const prov = buildProvenance(process.cwd());
		const consent = new BotConsentController(manifest, control, rest, prov);
		const gw = new DiscordGatewayClient({ manifest, control, rest, consent });
		const dispatch = (kind: string, payload: Record<string, unknown>) =>
			(gw as unknown as { handleDispatch: (t: string, d: Record<string, unknown>, gap: boolean) => Promise<void> }).handleDispatch(kind, payload, false);

		// Explicit personal server keeps its explicit personal override
		await consent.handleGuildJoin(gPersonal, owner);
		expect(control.guildControl(gPersonal)?.policy.mode).toBe("personal");

		// Newly invited unlisted server arrives over GUILD_CREATE -> auto-enrolled under opt-out + hide!
		await dispatch("GUILD_CREATE", {
			id: gUnlisted,
			name: "Newly Invited Server",
			owner_id: owner,
			roles: fake.roles.get(gUnlisted) ?? [],
			members: [...fake.members.entries()].filter(([k]) => k.startsWith(`${gUnlisted}:`)).map(([, v]) => v),
			channels: [cPub, cHid, cBotBlocked],
			threads: [],
		});

		const ctrl = control.guildControl(gUnlisted);
		expect(ctrl?.policy.mode).toBe("opt-out");
		expect(ctrl?.policy.deletePolicy).toBe("hide");
		expect(ctrl?.channels.has(chPublic)).toBe(true);
		expect(ctrl?.channels.has(chMemberHidden)).toBe(true);
		expect(ctrl?.channels.has(chBotBlocked)).toBe(false);

		// Opt-out works on the auto-enrolled server
		control.erase({ kind: "member", guildId: gUnlisted, userId: optOutMember, setBy: optOutMember, evidence: { via: "opt-out" } });

		// New channel added later is automatically picked up via CHANNEL_CREATE!
		const cLater = fake.addChannel({ id: chAddedLater, guild_id: gUnlisted, type: ChannelType.GUILD_TEXT, name: "later-room", permission_overwrites: [botAllow] });
		await dispatch("CHANNEL_CREATE", cLater as unknown as Record<string, unknown>);
		const mLater = fake.addMessage({ channel_id: chAddedLater, author_id: owner, content: "NEW_CHANNEL_AUTO_CAPTURED" });
		await dispatch("MESSAGE_CREATE", { ...mLater, guild_id: gUnlisted });

		const handler = createHttpHandler({ manifest, control, rest, consent, provenance: prov });
		const memberH = { authorization: `Bearer ${control.issueKey(member, null, "m")}` };
		const outsiderH = { authorization: `Bearer ${control.issueKey(outsider, null, "o")}` };

		// Live member sees public + later-room, NEVER hidden, NEVER bot-blocked, NEVER opted-out author!
		const chList = (await (await handler(new Request(`https://bot.example.test/v1/servers/${gUnlisted}/channels`, { headers: memberH }))).json()) as { channels: Array<{ id: string }> };
		expect(chList.channels.map((c) => c.id).sort()).toEqual([chAddedLater, chPublic].sort());

		const pubText = await (await handler(new Request(`https://bot.example.test/v1/channels/${chPublic}/messages`, { headers: memberH }))).text();
		expect(pubText).toContain("AUTO_ENROLLED_PUBLIC_OK");
		expect(pubText).not.toContain("OPTOUT_SECRET_NEVER_SERVED");
		expect((await handler(new Request(`https://bot.example.test/v1/channels/${chMemberHidden}/messages`, { headers: memberH }))).status).toBe(403);
		expect((await handler(new Request(`https://bot.example.test/v1/channels/${chBotBlocked}/messages`, { headers: memberH }))).status).toBe(403);
		expect(await (await handler(new Request(`https://bot.example.test/v1/channels/${chAddedLater}/messages`, { headers: memberH }))).text()).toContain("NEW_CHANNEL_AUTO_CAPTURED");

		// Outsider is completely blocked from the auto-enrolled server!
		expect((await handler(new Request(`https://bot.example.test/v1/servers/${gUnlisted}/channels`, { headers: outsiderH }))).status).toBe(403);
	});
});
