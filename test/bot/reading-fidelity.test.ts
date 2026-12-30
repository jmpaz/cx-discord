import { expect, test } from "bun:test";
import { renderDocument } from "../../src/api/documents.ts";
import { McpHandler } from "../../src/api/mcp.ts";
import { PrivacyReader, type ProjectedMessage } from "../../src/api/reading.ts";
import { BotConsentController } from "../../src/bot/consent.ts";
import { ControlStore } from "../../src/bot/control-store.ts";
import { DiscordRestClient } from "../../src/bot/discord-rest.ts";
import { DiscordGatewayClient } from "../../src/bot/gateway.ts";
import { parseManifestToml, renderManifestToml } from "../../src/bot/manifest.ts";
import { ChannelType, MessageFlags } from "../../src/snowflake.ts";
import { DiscordStore } from "../../src/store.ts";
import { FakeDiscord } from "./fake-discord.ts";
import { channel, guest, guild, member, offlineBot, owner, provenance } from "./offline.ts";

const caller = { guildId: guild, userId: guest };
const draft = "DraftPoint";
const revision = "RevisedPoint";
const replyText = "ReplyPoint";
const attachment = "sample.svg";

async function discussion() {
	const bot = offlineBot();
	bot.activate();
	bot.share(member);
	bot.share(owner);
	const add = (author_id: string, content: string) => bot.fake.addMessage({ channel_id: channel, author_id, content });
	const lead = add(owner, "LeadPoint");
	const original = add(member, draft);
	add(guest, "OmittedPoint");
	const answer = bot.fake.addMessage({ channel_id: channel, author_id: owner, content: replyText, type: 19,
		message_reference: { message_id: original.id, channel_id: channel, guild_id: guild },
		attachments: [{ id: "606", filename: attachment, size: 18, content_type: "image/svg+xml", description: "DiagramPoint" }] });
	const file = bot.fake.addMessage({ channel_id: channel, author_id: member, content: "",
		attachments: [{ id: "607", filename: "trace.csv", size: 12, content_type: "text/csv" }] });
	const forwarded = bot.fake.addMessage({ channel_id: channel, author_id: owner, content: "CarrierPoint", flags: MessageFlags.HAS_SNAPSHOT,
		message_reference: { type: 1, message_id: lead.id, channel_id: channel, guild_id: guild }, message_snapshots: [{ message: lead }] });
	const tail = add(member, "TailPoint https://example.invalid/path");
	await bot.gateway.reconcileGuild(guild);
	await bot.gateway["handleDispatch"]("MESSAGE_UPDATE", { ...bot.fake.editStoredMessage(channel, original.id, revision, false) }, false);
	await bot.gateway["handleDispatch"]("MESSAGE_REACTION_ADD", {
		channel_id: channel, guild_id: guild, message_id: answer.id, user_id: member, emoji: { name: "circle" },
	}, false);

	const mcp = new McpHandler(bot.reader);
	const open = async (id: string, format = "document") => {
		const call = async (requested: string) => {
			const response = await mcp.handle(caller, { jsonrpc: "2.0", id: 1, method: "tools/call",
				params: { name: "open", arguments: { channel_id: channel, message_id: id, format: requested } } });
			expect(response.status).toBe(200);
			expect(response.body?.error).toBeUndefined();
			return response.body?.result as {
				content: [{ text: string }];
				structuredContent?: Awaited<ReturnType<typeof bot.reader.openMessage>>;
			};
		};
		const data = (await call("json")).structuredContent!;
		expect(data.message.id).toBe(id);
		return { text: (await call(format)).content[0].text, data };
	};
	return { bot, lead, original, answer, file, forwarded, tail, open, [Symbol.dispose]: () => bot[Symbol.dispose]() };
}

test("the structured reader preserves the admitted timeline and its evidence", async () => {
	using x = await discussion();
	const { messages } = await x.bot.reader.readMessages(caller, channel, { includeEdits: true });
	expect(messages.map(m => m.id)).toEqual([x.lead, x.original, x.answer, x.file, x.forwarded, x.tail].map(m => m.id));
	expect(messages[1]?.edits?.map(e => e.content)).toEqual([draft, revision]);
	expect(messages[2]?.reply_to?.message_id).toBe(x.original.id);
	expect(messages[2]?.attachments[0]?.description).toBe("DiagramPoint");
	expect(messages[2]?.reactions[0]?.user_ids).toEqual([member]);
	expect(messages[4]?.forwards[0]?.origin_message_id).toBe(x.lead.id);
	expect(messages[5]?.content).toContain("https://example.invalid/path");
	expect(JSON.stringify(messages).includes("OmittedPoint")).toBeFalse();
});

test("a single-message MCP reading gives each turn once even when a neighbor replies", async () => {
	using x = await discussion();
	const { text, data } = await x.open(x.original.id);
	expect(data.replies.map(m => m.id)).toContain(x.answer.id);
	expect(data.after.map(m => m.id)).toContain(x.answer.id);
	expect(text.split(revision).length - 1).toBe(1);
	expect(text).toContain("edited");
});

test("a response in the neighborhood is also linked without being repeated", async () => {
	using x = await discussion();
	const { text } = await x.open(x.original.id);
	expect(text.split(replyText).length - 1).toBe(1);
});

test("a file-only turn is identifiable in plain text", async () => {
	using x = await discussion();
	const file = await x.open(x.file.id);
	expect(file.data.message.attachments[0]?.filename).toBe("trace.csv");
	expect(file.text).toContain("trace.csv");
});

test("a text-only model receives attachment evidence, exact reactions and the reply relation", async () => {
	using x = await discussion();
	const answer = await x.open(x.answer.id);
	expect(answer.text).toContain(attachment);
	expect(answer.text).toContain("DiagramPoint");
	expect(answer.text).toContain("circle");
	expect(answer.text).toContain(x.original.id);
});

test("the requested JSON format also applies to a single message", async () => {
	using x = await discussion();
	const { text, data } = await x.open(x.forwarded.id, "json");
	expect(text.startsWith("{")).toBeTrue();
	expect(JSON.parse(text)).toEqual(JSON.parse(JSON.stringify(data)));
});

test("around pages report remaining history only when their center exists", async () => {
	using x = await discussion();
	const around = (id: string, includeEdits: boolean) => x.bot.reader.readMessages(caller, channel, { around: id, limit: 3, includeEdits });
	const center = await around(x.original.id, false);
	expect(center.messages.map(m => m.id)).toEqual([x.lead.id, x.original.id, x.answer.id]);
	expect(center.hasMore).toBeTrue();
	expect((await around("999", true)).hasMore).toBeFalse();
});

test("the center of an around page omits revision bodies when edits are disabled", async () => {
	using x = await discussion();
	const page = await x.bot.reader.readMessages(caller, channel, { around: x.original.id, limit: 3, includeEdits: false });
	expect(page.messages[1]?.edits).toBeUndefined();
});

test("neighbors honor the same edit option as an ordinary timeline", async () => {
	using x = await discussion();
	const page = await x.bot.reader.readMessages(caller, channel, { around: x.answer.id, limit: 3, includeEdits: true });
	expect(page.messages[0]?.edits?.map(e => e.content)).toEqual([draft, revision]);
});

test("a missing reply target makes no claim about the original author", async () => {
	using bot = offlineBot();
	bot.activate();
	bot.share(member);
	const item = bot.fake.addMessage({ channel_id: channel, author_id: member, content: "LinkedPoint", type: 19,
		message_reference: { message_id: "999", channel_id: channel, guild_id: guild } });
	await bot.gateway.reconcileGuild(guild);
	const opened = await bot.reader.openMessage(caller, channel, item.id);
	expect(opened.message.reply_to?.redacted).toBeTrue();
	const document = renderDocument([opened.message], { title: "Study" });
	expect(document).toContain("unavailable");
	expect(opened.reading.lines.join(" ")).toContain("unavailable");
});

test("an identified deletion stays distinct from an unshared message in a transcript", async () => {
	using x = await discussion();
	const projected = (await x.open(x.original.id)).data.message;
	const removed: ProjectedMessage & { deleted: true } = { ...projected, author: null, content: "[deleted]", redacted: true, deleted: true };
	const transcript = renderDocument([removed], { title: "Study" });
	expect(transcript).toContain("[deleted]");
	expect(transcript).not.toContain("not sharing");
	expect(transcript).not.toContain(revision);
});

test("gateway edits keep the explicit mention list in sync with the admitted message", async () => {
	using bot = offlineBot();
	bot.activate();
	bot.share(owner);
	bot.share(member);
	const msg = bot.fake.addMessage({ channel_id: channel, author_id: member, content: "510" });
	await bot.gateway.reconcileGuild(guild);
	const targets = () => bot.core.db.query<{ target_id: bigint }, [bigint]>(
		"SELECT target_id FROM mentions WHERE message_id = ? ORDER BY target_id",
	).all(BigInt(msg.id)).map(m => m.target_id);
	const update = (fields: object) => bot.gateway["handleDispatch"]("MESSAGE_UPDATE", {
		id: msg.id, channel_id: channel, guild_id: guild, ...fields,
	}, false);
	const everyone = () => Boolean(bot.core.db.query<{ mention_everyone: bigint }, [bigint]>(
		"SELECT mention_everyone FROM messages WHERE message_id = ?",
	).get(BigInt(msg.id))?.mention_everyone);
	expect(targets()).toEqual([]);
	await update({ content: "511", mention_everyone: true, mentions: [{ id: owner }, { id: guest }], mention_roles: ["400"] });
	expect(targets()).toEqual([BigInt(owner), 400n]);
	await update({ embeds: [{ title: "512" }] });
	expect(targets()).toEqual([BigInt(owner), 400n]);
	expect(everyone()).toBeTrue();
	await update({ mentions: [], mention_everyone: false });
	expect(targets()).toEqual([400n]);
	expect(everyone()).toBeFalse();
});

test("connections populates in_reply_to preview on an open guild even when inline reply quotes default to none", async () => {
	const fake = new FakeDiscord();
	const manifest = parseManifestToml(
		renderManifestToml({
			applicationId: fake.applicationId,
			storagePath: ":memory:",
			publicUrl: "https://bot.example.test",
			guilds: [{ id: guild, name: "Open Workshop", policy: "open" }],
		}),
		{ env: { DISCORD_BOT_TOKEN: fake.botToken, DISCORD_PUBLIC_KEY: "00".repeat(32) } },
	);
	fake.addGuild({ id: guild, name: "Open Workshop", ownerId: owner });
	fake.addMember(guild, owner);
	fake.addMember(guild, member);
	fake.addChannel({ id: channel, guild_id: guild, name: "work", type: ChannelType.GUILD_TEXT });
	const parent = fake.addMessage({ channel_id: channel, author_id: member, content: "ParentMessagePreview" });
	const reply = fake.addMessage({
		channel_id: channel,
		author_id: owner,
		content: "ChildReplyBody",
		type: 19,
		message_reference: { message_id: parent.id, channel_id: channel, guild_id: guild },
	});

	const core = new DiscordStore(":memory:");
	try {
		const control = new ControlStore(core);
		const rest = new DiscordRestClient({
			apiBase: "https://discord.com/api/v10",
			botToken: fake.botToken,
			applicationId: fake.applicationId,
			fetchImpl: fake.fetchImpl,
		});
		const consent = new BotConsentController(manifest, control, rest, provenance);
		const gateway = new DiscordGatewayClient({ manifest, control, rest, consent });
		const reader = new PrivacyReader(control, rest, consent);
		control.allowGuild(guild);
		await consent.handleGuildJoin(guild);
		await gateway.reconcileGuild(guild);

		const mcp = new McpHandler(reader);
		const rpc = await mcp.handle(
			{ guildId: guild, userId: owner },
			{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "connections", arguments: { ref: `discord:message:${channel}:${reply.id}` } } },
		);
		expect(rpc.status).toBe(200);
		expect(rpc.body?.error).toBeUndefined();
		const result = rpc.body?.result as { content: Array<{ text: string }> };
		const text = result.content[0]!.text;
		expect(text).toContain("## In reply to");
		expect(text).toContain(`discord:message:${channel}:${parent.id}`);
		expect(text).toContain("ParentMessagePreview");

		const conns = await reader.readConnections({ guildId: guild, userId: owner }, `discord:message:${channel}:${reply.id}`);
		expect(conns.kind).toBe("message");
		if (conns.kind === "message") {
			expect(conns.in_reply_to?.excerpt).toBe("ParentMessagePreview");
		}
	} finally {
		core.close();
	}
});
