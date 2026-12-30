import { describe, expect, test } from "bun:test";
import {
	byPerson,
	createManifestOwnerGrant,
	createManifestOwnerReadContext,
	createStrictReadContext,
	listPins,
	listPlaces,
	openAround,
	readContainer,
	search,
	whatChangedSince,
	whatHoldsLink,
	type ReadContext,
} from "../src/query.ts";
import { Perm } from "../src/permissions.ts";
import { renderOpenReading } from "../src/reading.ts";
import { ChannelType, makeSnowflake, MessageFlags, MessageType } from "../src/snowflake.ts";
import { DiscordStore } from "../src/store.ts";
import { WIRE_SCHEMA } from "../src/wire.ts";

function buildFixtureStore() {
	const store = new DiscordStore(":memory:");
	const t0 = Date.UTC(2026, 5, 1, 12, 0, 0);
	const m = (i: number) => makeSnowflake(t0 + i * 60_000, i).toString();
	const wBot = { id: "bot:100", kind: "bot_gateway" as const, account_id: "900", mode: "live" as const };
	const wVesktop = { id: "vesktop:laptop:7001", kind: "client_vesktop" as const, account_id: "7001", mode: "live" as const };

	store.ingestBatch({
		schema: WIRE_SCHEMA,
		witness: wBot,
		events: [
			{ kind: "guild_upsert", id: "100", name: "Atelier", owner_id: "7001", observed_at_ms: t0 },
			{ kind: "channel_upsert", id: "200", guild_id: "100", channel_type: ChannelType.GUILD_FORUM, name: "notes", observed_at_ms: t0 },
			{ kind: "channel_upsert", id: "201", guild_id: "100", channel_type: ChannelType.PUBLIC_THREAD, parent_id: "200", owner_id: "7001", name: "reading list", observed_at_ms: t0 },
			{ kind: "channel_upsert", id: "202", guild_id: "100", channel_type: ChannelType.PUBLIC_THREAD, parent_id: "200", owner_id: "7003", name: "excluded-thread", observed_at_ms: t0 },
			{ kind: "user_upsert", id: "7001", username: "ada", global_name: "Ada", observed_at_ms: t0 },
			{ kind: "user_upsert", id: "7002", username: "bo", global_name: "Bo", observed_at_ms: t0 },
			{ kind: "user_upsert", id: "7003", username: "cam", global_name: "Cam", observed_at_ms: t0 },
			{
				kind: "message_upsert",
				id: m(1),
				channel_id: "201",
				guild_id: "100",
				author_id: "7001",
				message_type: MessageType.DEFAULT,
				sent_at_ms: t0 + 60_000,
				content: "Opening essay https://example.org/instruments?utm_source=x",
				pinned: true,
				observed_at_ms: t0 + 60_000,
			},
			{
				kind: "message_upsert",
				id: m(2),
				channel_id: "201",
				guild_id: "100",
				author_id: "7003", // Cam (will test read-time exclusion!)
				message_type: MessageType.DEFAULT,
				sent_at_ms: t0 + 120_000,
				content: "Cam says secretcamword about https://example.org/instruments",
				observed_at_ms: t0 + 120_000,
			},
			{
				kind: "message_upsert",
				id: m(3),
				channel_id: "201",
				guild_id: "100",
				author_id: "7002",
				message_type: MessageType.REPLY,
				sent_at_ms: t0 + 180_000,
				content: "Agreeing with <@7003> and <@7001> on https://example.org/instruments",
				mention_user_ids: ["7001", "7003"],
				reference: { kind: "reply", guild_id: "100", channel_id: "201", message_id: m(2) },
				attachments: [{ id: "8001", filename: "sketch.png", content_type: "image/png", size: 2_500_000 }],
				embeds: [{ title: "Other Page", url: "https://example.org/other" }],
				observed_at_ms: t0 + 180_000,
			},
			{
				kind: "message_upsert",
				id: m(4),
				channel_id: "201",
				guild_id: "100",
				author_id: "7001",
				message_type: MessageType.REPLY,
				sent_at_ms: t0 + 240_000,
				content: "Following up on your sketch",
				reference: { kind: "reply", guild_id: "100", channel_id: "201", message_id: m(3) },
				observed_at_ms: t0 + 240_000,
			},
			{
				kind: "message_upsert",
				id: m(5),
				channel_id: "201",
				guild_id: "100",
				author_id: "7002",
				message_type: MessageType.DEFAULT,
				flags: MessageFlags.HAS_SNAPSHOT,
				sent_at_ms: t0 + 300_000,
				content: "",
				reference: { kind: "forward", guild_id: "100", channel_id: "201", message_id: m(2) },
				snapshots: [{ index: 0, origin_guild_id: "100", origin_channel_id: "201", origin_message_id: m(2), origin_author_id: "7003", content: "forwarded cam secret" }],
				observed_at_ms: t0 + 300_000,
			},
			// Exact reactions on m(3) by Ada (7001) and Cam (7003)
			{ kind: "reaction_delta", channel_id: "201", message_id: m(3), guild_id: "100", op: "add", emoji: { name: "🔥" }, user_id: "7001", observed_at_ms: t0 + 190_000 },
			{ kind: "reaction_delta", channel_id: "201", message_id: m(3), guild_id: "100", op: "add", emoji: { name: "🔥" }, user_id: "7003", observed_at_ms: t0 + 195_000 },
			{ kind: "reaction_delta", channel_id: "201", message_id: m(3), guild_id: "100", op: "add", emoji: { name: "🎉" }, user_id: "7003", observed_at_ms: t0 + 196_000 },
			{ kind: "coverage_span", channel_id: "201", guild_id: "100", low_message_id: m(1), high_message_id: m(5), reaches_start: true, reaches_head: true, complete: true, observed_at_ms: t0 + 300_000 },
		],
	});

	// Vesktop captures a DM with Bo (7002)
	store.ingestBatch({
		schema: WIRE_SCHEMA,
		witness: wVesktop,
		events: [
			{ kind: "channel_upsert", id: "300", guild_id: null, channel_type: ChannelType.DM, recipients: ["7001", "7002"], observed_at_ms: t0 + 400_000 },
			{
				kind: "message_upsert",
				id: m(6),
				channel_id: "300",
				guild_id: null,
				author_id: "7002",
				message_type: MessageType.DEFAULT,
				sent_at_ms: t0 + 400_000,
				content: `look at https://discord.com/channels/100/201/${m(3)}`,
				observed_at_ms: t0 + 400_000,
			},
		],
	});

	return { store, m, t0 };
}

describe("query engine & read-time account exclusion everywhere", () => {
	test("enforces excludedAccounts across counts, messages, reply quotes, forwards, mentions, reactions, thread titles, links, byPerson, and search", () => {
		const { store, m } = buildFixtureStore();
		const ownerGrant = createManifestOwnerGrant("test-manifest");
		const baseCtx = createManifestOwnerReadContext({
			grant: ownerGrant,
			principalUserId: 7001n,
			allowedGuilds: new Set([100n]),
			allowDms: true,
			enforcePermissions: false,
			mineGuilds: new Set([100n]),
		});
		const exclCtx = createManifestOwnerReadContext({
			grant: ownerGrant,
			principalUserId: 7001n,
			allowedGuilds: new Set([100n]),
			allowDms: true,
			enforcePermissions: false,
			excludedAccounts: new Set([7003n]),
			mineGuilds: new Set([100n]),
		});

		// 1. Place listing counts & thread titles
		const placesAll = listPlaces(store, baseCtx);
		const placesExcl = listPlaces(store, exclCtx);
		expect(placesAll.find((p) => p.channelId === 201n)!.messageCount).toBe(5);
		expect(placesExcl.find((p) => p.channelId === 201n)!.messageCount).toBe(4); // Cam's msg excluded from count!
		expect(placesAll.find((p) => p.channelId === 202n)!.name).toBe("excluded-thread");
		expect(placesExcl.find((p) => p.channelId === 202n)!.name).toBe("[redacted]"); // Cam's thread title redacted!

		// 2. readContainer omits Cam's message AND redacts Cam's forward snapshot
		const threadExcl = readContainer(store, exclCtx, 201n, { order: "oldest" })!;
		expect(threadExcl.messages.map((x) => x.messageId.toString())).toEqual([m(1), m(3), m(4), m(5)]);
		const fwdMsg = threadExcl.messages.find((x) => x.messageId.toString() === m(5))!;
		expect(fwdMsg.forwarded[0]!.redacted).toBeTrue();
		expect(fwdMsg.forwarded[0]!.redactedReason).toBe("account_excluded");
		expect(fwdMsg.forwarded[0]!.content).toBeUndefined();

		// 3. openAround on m(3): reply quote to Cam redacted, <@7003> scrubbed to @[redacted], Cam dropped from mentions & reactions, 🎉 reaction dropped completely!
		const opened = openAround(store, exclCtx, 201n, BigInt(m(3)))!;
		expect(opened.before.map((x) => x.messageId.toString())).toEqual([m(1)]); // skipped Cam's m(2)!
		expect(opened.after.map((x) => x.messageId.toString())).toEqual([m(4), m(5)]);
		expect(opened.message.replyTo!.redacted).toBeTrue();
		expect(opened.message.replyTo!.redactedReason).toBe("account_excluded");
		expect(opened.message.replyTo!.excerpt).toBeUndefined();
		expect(opened.message.content).toContain("@[redacted]");
		expect(opened.message.content).not.toContain("7003");
		expect(opened.message.mentions.map((x) => x.id)).toEqual([7001n]);
		expect(opened.message.reactions).toHaveLength(1); // 🎉 (only Cam) vanished; 🔥 count dropped from 2 to 1!
		expect(opened.message.reactions[0]!.count).toBe(1);
		expect(opened.message.reactions[0]!.reactors!.map((r) => r.userId)).toEqual([7001n]);
		// Incoming citation from DM m(6) works!
		expect(opened.incomingCitations).toHaveLength(1);
		expect(opened.incomingCitations[0]!.sourceChannelId).toBe(300n);

		// 4. Render reading matches cx-runtime Discord + chat-family format!
		const rendered = renderOpenReading(opened, exclCtx);
		expect(rendered.lines[0]).toContain('message in forum post "reading list" · in forum "notes" · server "Atelier" · yours');
		expect(rendered.lines.some((l) => l.includes("reply to · a message outside what you can read"))).toBeTrue();
		expect(rendered.lines.some((l) => l.includes("sketch.png (image/png, 2.5 MB)"))).toBeTrue();
		expect(rendered.lines.some((l) => l.includes("reactions · 🔥 you"))).toBeTrue();
		expect(rendered.lines.some((l) => l.includes("cited by · 1 Discord message"))).toBeTrue();

		// 5. whatHoldsLink excludes Cam's message from both holders AND total count!
		const linksAll = whatHoldsLink(store, baseCtx, "https://www.example.org/instruments?fbclid=999");
		const linksExcl = whatHoldsLink(store, exclCtx, "https://www.example.org/instruments?fbclid=999");
		expect(linksAll.total).toBe(3);
		expect(linksExcl.total).toBe(2);

		// 6. byPerson returns empty + excluded: true for Cam
		expect(byPerson(store, exclCtx, 7003n)).toMatchObject({ excluded: true, total: 0, messages: [] });
		expect(byPerson(store, exclCtx, 7001n).total).toBe(2);

		// 7. search NEVER leaks Cam's text, forward snapshot, or JSON syntax keys!
		expect(search(store, exclCtx, "secretcamword").hits).toHaveLength(0);
		expect(search(store, exclCtx, "forwarded cam secret").hits).toHaveLength(0);
		expect(search(store, baseCtx, "state").hits).toHaveLength(0); // zero JSON-key pollution!
		expect(search(store, exclCtx, "sketch").hits.map((h) => h.message.messageId.toString())).toEqual([m(4), m(3)]);

		// 8. Pins + changes + DM open reading
		expect(listPins(store, exclCtx, 201n)).toHaveLength(1);
		expect(whatChangedSince(store, exclCtx, { seq: 0n }).entries.every((e) => e.authorId !== 7003n)).toBeTrue();
		const dmOpen = openAround(store, exclCtx, 300n, BigInt(m(6)))!;
		expect(renderOpenReading(dmOpen, exclCtx).lines[0]).toContain("message in DM with Bo");

		store.close();
	});

	test("enforces strict consent grants per channel and fails closed on missing, unconfirmed, or forged authority", () => {
		const store = new DiscordStore(":memory:");
		const t0 = Date.UTC(2026, 6, 1, 9, 0, 0);
		const m1 = makeSnowflake(t0, 1).toString();
		const m2 = makeSnowflake(t0 + 1000, 2).toString();
		const w = { id: "conn:100", kind: "connector" as const, mode: "poll" as const };

		store.ingestBatch({
			schema: WIRE_SCHEMA,
			witness: w,
			events: [
				{ kind: "guild_upsert", id: "100", name: "Shared", owner_id: "7001", observed_at_ms: t0 },
				{ kind: "channel_upsert", id: "200", guild_id: "100", channel_type: ChannelType.GUILD_TEXT, name: "shared", observed_at_ms: t0 },
				{ kind: "consent_change", guild_id: "100", action: "server_activated", confirmed_channel_ids: [], observed_at_ms: t0 },
				{ kind: "consent_change", guild_id: "100", action: "member_shared", user_id: "7001", confirmed_channel_ids: ["200"], observed_at_ms: t0 },
				{ kind: "message_upsert", id: m1, channel_id: "200", guild_id: "100", author_id: "7001", message_type: 0, sent_at_ms: t0, content: "Ada shares this", observed_at_ms: t0 },
				{ kind: "message_upsert", id: m2, channel_id: "200", guild_id: "100", author_id: "7002", message_type: 0, sent_at_ms: t0 + 1000, content: "Bo did not opt in", observed_at_ms: t0 + 1000 },
			],
		});

		const strictCtx = createStrictReadContext({ principalUserId: 7001n, allowedGuilds: new Set([100n, 101n]), atMs: t0 + 5000 });

		// 1. Zero confirmed channels MUST fail closed!
		expect(readContainer(store, strictCtx, 200n)).toBeNull();
		expect(listPlaces(store, strictCtx)).toHaveLength(0);

		// 2. Confirm channel 200, but with NO permission epoch yet -> verdict "unknown" MUST fail closed!
		store.ingestBatch({
			schema: WIRE_SCHEMA,
			witness: w,
			events: [{ kind: "consent_change", guild_id: "100", action: "server_activated", confirmed_channel_ids: ["200"], observed_at_ms: t0 + 100 }],
		});
		expect(readContainer(store, strictCtx, 200n)).toBeNull();

		// 3. Record complete permission epoch -> now 7001 can read channel 200, Bo stays redacted!
		store.ingestBatch({
			schema: WIRE_SCHEMA,
			witness: w,
			events: [{
				kind: "permission_epoch",
				guild_id: "100",
				effective_at_ms: t0,
				complete: true,
				roles: [{ id: "100", name: "@everyone", permissions: (Perm.VIEW_CHANNEL | Perm.READ_MESSAGE_HISTORY).toString(), position: 0 }],
				member_roles: [
					{ user_id: "7001", role_ids: [], present: true },
					{ user_id: "7002", role_ids: [], present: true },
				],
				observed_at_ms: t0,
			}],
		});

		const page = readContainer(store, strictCtx, 200n)!;
		expect(page).not.toBeNull();
		expect(page.messages).toHaveLength(2);
		expect(page.messages[0]!.redacted).toBeFalse();
		expect(page.messages[0]!.content).toBe("Ada shares this");
		expect(page.messages[1]!.redacted).toBeTrue();
		expect(page.messages[1]!.content).toBe("[redacted]");
		expect(search(store, strictCtx, "opt").hits).toHaveLength(0);
		expect(search(store, strictCtx, "shares").hits).toHaveLength(1);

		// 4. Hostile fail-closed checks: empty object, forged owner_full without symbol, strict with enforcePermissions:false, unallowed guild
		const attacks: ReadContext[] = [
			{} as unknown as ReadContext,
			{ principalUserId: 7001n, policy: { kind: "owner_full", manifestSource: "forged" }, allowedGuilds: new Set([100n]), allowDms: true, enforcePermissions: false, excludedAccounts: new Set() } as unknown as ReadContext,
			{ principalUserId: 7001n, policy: { kind: "strict" }, allowedGuilds: new Set([100n]), allowDms: true, enforcePermissions: false, excludedAccounts: new Set() },
			createStrictReadContext({ principalUserId: 7001n, allowedGuilds: new Set([999n]), atMs: t0 + 5000 }),
		];
		for (const badCtx of attacks) {
			expect(listPlaces(store, badCtx)).toHaveLength(0);
			expect(readContainer(store, badCtx, 200n)).toBeNull();
			expect(openAround(store, badCtx, 200n, BigInt(m1))).toBeNull();
			expect(byPerson(store, badCtx, 7001n).total).toBe(0);
			expect(whatChangedSince(store, badCtx, { seq: 0n }).entries).toHaveLength(0);
			expect(search(store, badCtx, "shares").hits).toHaveLength(0);
		}
		expect(() => createManifestOwnerReadContext({
			grant: { kind: "owner_full", manifestSource: "forged" } as never,
			principalUserId: 7001n,
			allowedGuilds: new Set([100n]),
		})).toThrow();

		// 5. A personal-manifest guild grants inherent full access under the exact same strict ReadContext once permissions are known
		const m3 = makeSnowflake(t0 + 2000, 3).toString();
		store.ingestBatch({
			schema: WIRE_SCHEMA,
			witness: w,
			events: [
				{ kind: "guild_upsert", id: "101", name: "Personal", owner_id: "7001", observed_at_ms: t0 },
				{ kind: "channel_upsert", id: "201", guild_id: "101", channel_type: ChannelType.GUILD_TEXT, name: "inbox", observed_at_ms: t0 },
				{ kind: "consent_change", guild_id: "101", action: "server_activated", reason: "personal_manifest", observed_at_ms: t0 },
				{
					kind: "permission_epoch",
					guild_id: "101",
					effective_at_ms: t0,
					complete: true,
					roles: [{ id: "101", name: "@everyone", permissions: (Perm.VIEW_CHANNEL | Perm.READ_MESSAGE_HISTORY).toString(), position: 0 }],
					member_roles: [{ user_id: "7001", role_ids: [], present: true }],
					observed_at_ms: t0,
				},
				{ kind: "message_upsert", id: m3, channel_id: "201", guild_id: "101", author_id: "7002", message_type: 0, sent_at_ms: t0 + 2000, content: "inherent personal server note", observed_at_ms: t0 + 2000 },
			],
		});
		const personalPage = readContainer(store, strictCtx, 201n)!;
		expect(personalPage.messages).toHaveLength(1);
		expect(personalPage.messages[0]!.redacted).toBeFalse();
		expect(personalPage.messages[0]!.content).toBe("inherent personal server note");

		// 6. Same-guild forward from an unreadable private channel into a confirmed public channel shows copied content without leaking origin channel metadata, while still redacting unknown/unconsented original authors.
		const mSecretFwd = makeSnowflake(t0 + 3000, 4).toString();
		const mStrictReact = makeSnowflake(t0 + 4000, 5).toString();
		store.ingestBatch({
			schema: WIRE_SCHEMA,
			witness: w,
			events: [
				{ kind: "channel_upsert", id: "209", guild_id: "100", channel_type: ChannelType.GUILD_TEXT, name: "secret-staff", observed_at_ms: t0 + 2500 },
				{
					kind: "message_upsert",
					id: mSecretFwd,
					channel_id: "200",
					guild_id: "100",
					author_id: "7001",
					message_type: MessageType.DEFAULT,
					flags: MessageFlags.HAS_SNAPSHOT,
					sent_at_ms: t0 + 3000,
					content: "forwarding a private note",
					reference: { kind: "forward", guild_id: "100", channel_id: "209", message_id: "555" },
					snapshots: [
						{
							index: 0,
							origin_guild_id: "100",
							origin_channel_id: "209",
							origin_message_id: "555",
							origin_author_id: "7001",
							content: "TOPSECRET_FORWARD_LEAK_TOKEN",
						},
						{
							index: 1,
							origin_guild_id: "100",
							origin_channel_id: "200",
							origin_message_id: "556",
							origin_author_id: null,
							content: "UNKNOWN_ORIGIN_AUTHOR_TOKEN",
						},
						{
							index: 2,
							origin_guild_id: "100",
							origin_channel_id: "209",
							origin_message_id: "557",
							origin_author_id: "7002",
							content: "UNSHARED_HIDDEN_AUTHOR_TOKEN",
						},
					],
					observed_at_ms: t0 + 3000,
				},
				{
					kind: "message_upsert",
					id: mStrictReact,
					channel_id: "200",
					guild_id: "100",
					author_id: "7001",
					message_type: MessageType.DEFAULT,
					sent_at_ms: t0 + 4000,
					content: "message with mixed reactions",
					reactions: [{ emoji: { name: "🔥" }, count: 2, user_ids: ["7001", "7002"] }],
					observed_at_ms: t0 + 4000,
				},
			],
		});
		const fwdOpened = openAround(store, strictCtx, 200n, BigInt(mSecretFwd))!;
		expect(fwdOpened.message.forwarded).toHaveLength(3);
		expect(fwdOpened.message.forwarded[0]!.redacted).toBeFalse();
		expect(fwdOpened.message.forwarded[0]!.content).toBe("TOPSECRET_FORWARD_LEAK_TOKEN");
		expect(fwdOpened.message.forwarded[0]!.originChannelId).toBeNull();
		expect(fwdOpened.message.forwarded[0]!.originMessageId).toBeNull();
		expect(fwdOpened.message.forwarded[0]!.originRef).toBeNull();
		expect(fwdOpened.message.forwarded[1]!.redacted).toBeTrue();
		expect(fwdOpened.message.forwarded[1]!.content).toBeUndefined();
		expect(fwdOpened.message.forwarded[2]!.redacted).toBeTrue();
		expect(fwdOpened.message.forwarded[2]!.content).toBeUndefined();
		expect(search(store, strictCtx, "TOPSECRET_FORWARD_LEAK_TOKEN").hits).toHaveLength(1);
		expect(search(store, strictCtx, "UNKNOWN_ORIGIN_AUTHOR_TOKEN").hits).toHaveLength(0);
		expect(search(store, strictCtx, "UNSHARED_HIDDEN_AUTHOR_TOKEN").hits).toHaveLength(0);

		// Exact reactions under strict mode MUST filter out non-sharing member 7002
		const reactOpened = openAround(store, strictCtx, 200n, BigInt(mStrictReact))!;
		expect(reactOpened.message.reactions).toHaveLength(1);
		expect(reactOpened.message.reactions[0]!.count).toBe(1);
		expect(reactOpened.message.reactions[0]!.reactors?.map((r) => r.userId)).toEqual([7001n]);

		// 7. B-H2, B-H3, B-H4, B-H5, B-M2 regression proofs:
		// B-H3: Strict PlaceSummary hides unconsented Bo's message count & timestamp; deleted channels refuse reads
		expect(page.place.messageCount).toBe(1); // Only Ada's live shared message before mSecretFwd/mStrictReact
		const strictList = listPlaces(store, strictCtx, { guildId: 100n });
		expect(strictList).toHaveLength(1);
		expect(strictList[0]!.messageCount).toBe(3); // Ada's m1, mSecretFwd, mStrictReact (NOT Bo's unconsented m2)

		// B-H2: Private-channel deletion MUST NOT leak in whatChangedSince; pin_delta carries guild_id
		const mSecretDel = makeSnowflake(t0 + 4500, 6).toString();
		store.ingestBatch({
			schema: WIRE_SCHEMA,
			witness: w,
			events: [
				{ kind: "message_upsert", id: mSecretDel, channel_id: "209", guild_id: "100", author_id: "7001", message_type: 0, sent_at_ms: t0 + 4500, content: "secret draft", observed_at_ms: t0 + 4500 },
				{ kind: "message_delete", channel_id: "209", guild_id: "100", message_ids: [mSecretDel], observed_at_ms: t0 + 4600 },
				{ kind: "pin_delta", channel_id: "200", message_id: m1, pinned: true, observed_at_ms: t0 + 4700 },
			],
		});
		const changes = whatChangedSince(store, strictCtx, { seq: 0n }, { guildId: 100n });
		expect(changes.entries.some((e) => e.channelId === 209n)).toBeFalse();
		expect(changes.entries.some((e) => e.kind === "pin_delta" && e.guildId === 100n && e.messageId === BigInt(m1))).toBeTrue();

		// B-H4: Excluded/unconsented mentions sanitized across edits[], embeds[], poll, and attachment description
		const mRichMentions = makeSnowflake(t0 + 5000, 7).toString();
		store.ingestBatch({
			schema: WIRE_SCHEMA,
			witness: w,
			events: [
				{
					kind: "message_upsert",
					id: mRichMentions,
					channel_id: "200",
					guild_id: "100",
					author_id: "7001",
					message_type: 0,
					sent_at_ms: t0 + 5000,
					content: "v1 ping <@7002>",
					attachments: [{ id: "8801", filename: "note.png", description: "photo of <@7002>" }],
					embeds: [{ title: "about <@7002>", description: "see <@7002>", fields: [{ name: "who", value: "<@7002>" }], footer: { text: "cc <@7002>" } }],
					poll: { question: "ask <@7002>?", options: [{ id: 1, text: "yes <@7002>" }] },
					observed_at_ms: t0 + 5000,
				},
				{
					kind: "message_patch",
					id: mRichMentions,
					channel_id: "200",
					guild_id: "100",
					content: "v2 ping <@7002>",
					edited_at_ms: t0 + 5100,
					observed_at_ms: t0 + 5100,
				},
			],
		});
		const richOpen = openAround(store, strictCtx, 200n, BigInt(mRichMentions))!;
		expect(richOpen.message.content).not.toContain("7002");
		expect(richOpen.message.edits?.every((e) => !e.content.includes("7002"))).toBeTrue();
		expect(richOpen.message.attachments[0]!.description).not.toContain("7002");
		expect(richOpen.message.embeds[0]!.title).not.toContain("7002");
		expect(richOpen.message.embeds[0]!.description).not.toContain("7002");
		expect(richOpen.message.embeds[0]!.fields?.[0]!.value).not.toContain("7002");
		expect(richOpen.message.embeds[0]!.footer?.text).not.toContain("7002");
		expect(richOpen.message.poll?.question).not.toContain("7002");
		expect(richOpen.message.poll?.options[0]!.text).not.toContain("7002");

		// B-H5: Multi-guild FTS5 cursor pagination (350 hidden hits in another guild never starve 1 visible hit) + malformed syntax never throws
		const floodEvents = Array.from({ length: 350 }, (_, i) => ({
			kind: "message_upsert" as const,
			id: makeSnowflake(t0 + 10_000 + i * 10, i & 4095).toString(),
			channel_id: "209",
			guild_id: "100",
			author_id: "7001",
			message_type: 0,
			sent_at_ms: t0 + 10_000 + i * 10,
			content: `private channel flood needle_pagination_word ${i}`,
			observed_at_ms: t0 + 10_000 + i * 10,
		}));
		store.ingestBatch({
			schema: WIRE_SCHEMA,
			witness: w,
			events: [
				{
					kind: "message_upsert",
					id: makeSnowflake(t0 + 6000, 8).toString(),
					channel_id: "200",
					guild_id: "100",
					author_id: "7001",
					message_type: 0,
					sent_at_ms: t0 + 6000,
					content: "older visible hit needle_pagination_word",
					observed_at_ms: t0 + 6000,
				},
				...floodEvents,
			],
		});
		const pagedHits = search(store, strictCtx, "needle_pagination_word", { limit: 10 });
		expect(pagedHits.hits).toHaveLength(1);
		expect(pagedHits.hits[0]!.message.content).toContain("older visible hit");
		expect(() => search(store, strictCtx, 'http://example.org/foo (unbalanced "quote')).not.toThrow();
		const excludedPersonal = readContainer(store, createStrictReadContext({ principalUserId: 7001n, allowedGuilds: new Set([101n]), excludedAccounts: new Set([7002n]), atMs: t0 + 5000 }), 201n)!;
		expect(excludedPersonal.messages).toHaveLength(0);
		expect(excludedPersonal.place.messageCount).toBe(0);
		expect(excludedPersonal.place.lastMessageId).toBeNull();

		// B-H3: Deleted channel refuses direct readContainer/openAround/search
		store.ingestBatch({
			schema: WIRE_SCHEMA,
			witness: w,
			events: [{ kind: "channel_delete", id: "201", guild_id: "101", observed_at_ms: t0 + 20_000 }],
		});
		expect(readContainer(store, strictCtx, 201n)).toBeNull();
		expect(openAround(store, strictCtx, 201n, BigInt(m3))).toBeNull();
		expect(search(store, strictCtx, "inherent").hits).toHaveLength(0);
		store.close();
	});

	test("core import graph stays strictly free of LATER modules", async () => {
		const coreFiles = [
			"src/snowflake.ts",
			"src/url.ts",
			"src/wire.ts",
			"src/schema.ts",
			"src/store.ts",
			"src/permissions.ts",
			"src/query.ts",
			"src/reading.ts",
			"src/index.ts",
		];
		for (const file of coreFiles) {
			const text = await Bun.file(file).text();
			expect(text).not.toMatch(/from\s+["']\.\/later\b/);
			expect(text).not.toMatch(/from\s+["']\.\/adapters\b/);
			expect(text).not.toContain("columns.bin");
			expect(text).not.toContain("attachment_media");
		}
	});
});
