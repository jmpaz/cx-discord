import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Perm } from "../../src/permissions.ts";
import { ChannelType, MessageFlags, makeSnowflake } from "../../src/snowflake.ts";
import { DiscordStore } from "../../src/store.ts";
import { createHttpHandler } from "../../src/api/server.ts";
import { PrivacyReader } from "../../src/api/reading.ts";
import { BotConsentController } from "../../src/bot/consent.ts";
import { ControlStore, isGuildActive, SHARE } from "../../src/bot/control-store.ts";
import { buildProvenance } from "../../src/bot/digest.ts";
import { DiscordRestClient } from "../../src/bot/discord-rest.ts";
import { DiscordGatewayClient } from "../../src/bot/gateway.ts";
import { parseManifestToml, policyForMode, renderManifestToml } from "../../src/bot/manifest.ts";
import { FakeDiscord } from "./fake-discord.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
	while (cleanups.length) cleanups.pop()!();
});

const G = "290000000000000001";
const CH = "490000000000000001";
const CH2 = "490000000000000002";
const OWNER = "390000000000000001";
const MEMBER = "390000000000000002";
const GUEST = "390000000000000003";

async function makeHarness(dbPath = ":memory:") {
	const fake = new FakeDiscord();
	const pubHex = await fake.initKeys();
	fake.addUser({ id: OWNER, username: "owner", global_name: "Owner" });
	fake.addUser({ id: MEMBER, username: "member", global_name: "Member" });
	fake.addUser({ id: GUEST, username: "guest", global_name: "Guest" });
	fake.addGuild({ id: G, name: "Workshop", ownerId: OWNER });
	for (const u of [OWNER, MEMBER, GUEST]) fake.addMember(G, u, []);
	fake.addChannel({
		id: CH,
		guild_id: G,
		type: ChannelType.GUILD_TEXT,
		name: "work",
		permission_overwrites: [{ id: fake.botUser.id, type: 1, allow: (Perm.VIEW_CHANNEL | Perm.READ_MESSAGE_HISTORY).toString(), deny: "0" }],
	});

	const manifest = parseManifestToml(
		renderManifestToml({
			applicationId: fake.applicationId,
			storagePath: dbPath,
			publicUrl: "https://bot.example.test",
			guilds: [{ id: G, name: "Workshop", policy: "shared" }],
		}),
		{ env: { DISCORD_BOT_TOKEN: fake.botToken, DISCORD_PUBLIC_KEY: pubHex } },
	);
	const core = new DiscordStore(dbPath);
	cleanups.push(() => core.close());
	const control = new ControlStore(core);
	const rest = new DiscordRestClient({ apiBase: "https://discord.com/api/v10", botToken: fake.botToken, applicationId: fake.applicationId, fetchImpl: fake.fetchImpl });
	const prov = buildProvenance(process.cwd());
	const consent = new BotConsentController(manifest, control, rest, prov);
	const gw = new DiscordGatewayClient({ manifest, control, rest, consent });
	const reader = new PrivacyReader(control, rest, consent);
	const handler = createHttpHandler({ manifest, control, rest, consent, provenance: prov });
	control.ensureGuildControl({ guildId: G, policy: policyForMode("shared"), name: "Workshop", ownerId: OWNER });
	const dispatch = (kind: string, payload: Record<string, unknown>) =>
		(gw as unknown as { handleDispatch: (t: string, d: Record<string, unknown>, gap: boolean) => Promise<void> }).handleDispatch(kind, payload, false);
	return { fake, pubHex, manifest, core, control, rest, prov, consent, gw, reader, handler, dispatch };
}

describe("Additional Security & Correctness Invariants (Failing-First Audit)", () => {
	test("decision lifetime: policy downgrade clears confirmed channels, missing interaction id & non-monotonic replay rejected, confirmedAtMs mismatch refused, withdrawal change hides scrubbed count", async () => {
		const dir = mkdtempSync(join(tmpdir(), "discord-bot-audit-dec-"));
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
		const h = await makeHarness(join(dir, "bot.db"));

		// 1. Downgrading personal -> shared clears confirmed channels & resets to pending!
		h.control.ensureGuildControl({ guildId: G, policy: policyForMode("personal", true, "test-manifest"), name: "Workshop", ownerId: OWNER });
		h.control.setConfirmedChannels(G, [CH]);
		expect(h.consent.canPersistMessage(G, CH, null, MEMBER, false)).toBe(true);
		const downgraded = h.control.ensureGuildControl({ guildId: G, policy: policyForMode("shared"), name: "Workshop", ownerId: OWNER });
		expect(isGuildActive(downgraded)).toBe(false);
		expect(downgraded.channels.size).toBe(0);
		expect(h.core.db.query("SELECT 1 FROM guild_confirmed_channels WHERE guild_id = ?").get(BigInt(G))).toBeNull();

		// 2. Empty interaction ID, missing payload.id on HTTP webhook, and out-of-order replay timestamp are rejected!
		expect(h.consent.claimInteractionId("", 1000000)).toBe(false);
		expect(h.consent.claimInteractionId("op-1", 1000000)).toBe(true);
		expect(h.consent.claimInteractionId("op-2", 1700000)).toBe(true);
		expect(h.consent.claimInteractionId("op-1", 1000002)).toBe(false);
		const noIdBody = JSON.stringify({ type: 3, guild_id: G, member: { user: { id: OWNER } }, data: { custom_id: "du:about" } });
		const noIdHeaders = await h.fake.signRequest(noIdBody);
		expect((await h.handler(new Request("https://bot.example.test/discord/interactions", { method: "POST", headers: noIdHeaders, body: noIdBody }))).status).toBe(401);

		// 3. Re-activating with a new confirmedAtMs invalidates a stale GuildControl with the same channels!
		h.control.activateGuild(G, OWNER, [CH], null);
		const snap1 = h.control.guildControl(G)!;
		await Bun.sleep(5);
		h.control.pauseGuild(G);
		h.control.activateGuild(G, OWNER, [CH], null);
		expect(() => h.control.shareMember(snap1, MEMBER, [CH], {})).toThrow(/Stale/i);
		expect(h.control.choiceOf(G, MEMBER)).not.toBe(SHARE);

		// 4. Withdrawal change_log entry never exposes internal scrubbed message count!
		h.control.shareMember(h.control.guildControl(G)!, MEMBER, [CH], {});
		h.fake.addMessage({ channel_id: CH, author_id: MEMBER, content: "secret count" });
		await h.gw.reconcileGuild(G);
		h.control.withdrawMember(G, MEMBER, {});
		const changes = h.control.changesSince([G], [], 0, 100);
		const withdrawn = changes.find((c) => c.kind === "member-withheld");
		expect(withdrawn).toBeDefined();
		expect(withdrawn).not.toHaveProperty("scrubbed");
	});

	test("sign-in lifecycle: complete redirect_uris validation rejects null and userinfo, malformed cookie fails safely without 500", async () => {
		const h = await makeHarness();
		const valid = "https://reader.example.test/return";
		for (const bad of [null, 42, "https://user@reader.example.test/return", " https://reader.example.test/return"]) {
			const res = await h.handler(new Request("https://bot.example.test/oauth/register", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ redirect_uris: [valid, bad] }),
			}));
			expect(res.status).toBe(400);
		}
		const badCookieRes = await h.handler(new Request("https://bot.example.test/signin/callback?code=x&state=y", {
			headers: { cookie: "du_signin_state=%E0%A4%A" },
		}));
		expect(badCookieRes.status).toBe(403);
	});

	test("shared admission write-side: strips anonymous reactions & poll results, strips nested referenced_message without mutating input, fails closed on unknown thread owner & outside forwards", async () => {
		const h = await makeHarness();
		h.control.activateGuild(G, OWNER, [CH], null);
		h.control.shareMember(h.control.guildControl(G)!, MEMBER, [CH], {});
		h.control.setGuildSetting(h.control.guildControl(G)!, "names", "shown");

		// 1. Anonymous reaction counts & poll results are stripped on BOTH wire and admitted message!
		const aggMsg = h.fake.addMessage({
			channel_id: CH,
			author_id: MEMBER,
			content: "poll note",
			reactions: [{ count: 5, emoji: { name: "star" } }],
			poll: {
				question: { text: "pick" },
				answers: [{ answer_id: 1, poll_media: { text: "yes" } }],
				results: { answer_counts: [{ id: 1, count: 4 }] },
			},
		});
		const admittedAgg = h.consent.admitMessage(G, aggMsg, null)!;
		expect(admittedAgg.wire.reactions).toBeUndefined();
		expect(admittedAgg.wire.poll?.options).toEqual([{ id: 1, text: "yes" }]);
		expect(admittedAgg.message.reactions).toBeUndefined();
		expect(admittedAgg.message.poll?.results).toBeUndefined();

		// 2. Nested referenced_message, unshared mentions, and unshared thread title stripped WITHOUT mutating original input!
		const hidden = h.fake.addMessage({ channel_id: CH, author_id: GUEST, content: "unsharedsource" });
		const nestedMsg = h.fake.addMessage({
			channel_id: CH,
			author_id: MEMBER,
			content: "visible",
			referenced_message: hidden,
			mentions: [{ id: GUEST, username: "unsharedprofile" }],
			thread: { id: "490000000000000091", guild_id: G, parent_id: CH, owner_id: GUEST, name: "unsharedtitle", type: ChannelType.PUBLIC_THREAD },
		});
		const admittedNested = h.consent.admitMessage(G, nestedMsg, null)!;
		expect(JSON.stringify(admittedNested)).not.toContain("unshared");
		expect(nestedMsg.referenced_message?.content).toBe("unsharedsource");

		// 3. Thread with missing owner_id fails closed on both admitChannel and live listThreads!
		const unknownOwnerThread = h.fake.addChannel({
			id: "490000000000000092",
			guild_id: G,
			parent_id: CH,
			type: ChannelType.PUBLIC_THREAD,
			name: "unverified-title",
			thread_metadata: { archived: false },
		});
		const chWire = h.consent.admitChannel(G, unknownOwnerThread);
		expect(chWire?.name).toBeNull();
		expect(chWire?.last_message_id).toBeUndefined();
		const listed = await h.reader.listThreads({ guildId: G, userId: GUEST }, CH);
		expect(listed.find((t) => t.id === unknownOwnerThread.id)?.name).toBe("[redacted]");

		// 4. Shared server redacts outside forward authored by an unshared member of THIS server,
		//    while admitting outside forwards whose author is unknown or not a member here.
		await h.gw.reconcileGuild(G);
		const outsideFwd = h.fake.addMessage({
			channel_id: CH,
			author_id: MEMBER,
			content: "carrier",
			message_reference: { type: 1, guild_id: "999000000000000001", channel_id: "999000000000000002", message_id: "999000000000000003" },
			message_snapshots: [{ message: { id: "999000000000000003", channel_id: "999000000000000002", author: { id: GUEST }, timestamp: new Date().toISOString(), content: "outsidecopy" } }],
		});
		const admittedFwd = h.consent.admitMessage(G, outsideFwd, null)!;
		expect(admittedFwd.wire.snapshots?.[0]?.redacted).toBe("consent_withheld");
		expect(JSON.stringify(admittedFwd)).not.toContain("outsidecopy");

		const outsideUnknown = h.fake.addMessage({
			channel_id: CH,
			author_id: MEMBER,
			content: "carrier2",
			message_reference: { type: 1, guild_id: "999000000000000001", channel_id: "999000000000000002", message_id: "999000000000000004" },
			message_snapshots: [{ message: { id: "999000000000000004", channel_id: "999000000000000002", timestamp: new Date().toISOString(), content: "outsidepublic" } }],
		});
		const admittedPublic = h.consent.admitMessage(G, outsideUnknown, null)!;
		expect(admittedPublic.wire.snapshots?.[0]?.redacted).toBeUndefined();
		expect(admittedPublic.wire.snapshots?.[0]?.content).toBe("outsidepublic");
	});

	test("sync lifetime races: pause stops pins/coverage, mid-fetch withdrawal leaves no stale bounds, unconfirmed delete writes no witness, in-flight live delete blocks resurrection, unshared target blocks reaction_users", async () => {
		const h = await makeHarness();

		// 1. Delete outside confirmed scope never creates a witness row!
		const witsBefore = h.core.db.query<{ n: bigint }, []>("SELECT COUNT(*) AS n FROM witnesses").get()!.n;
		await h.dispatch("MESSAGE_DELETE", { guild_id: G, channel_id: CH, id: "700" });
		expect(h.core.db.query<{ n: bigint }, []>("SELECT COUNT(*) AS n FROM witnesses").get()!.n).toBe(witsBefore);

		h.control.activateGuild(G, OWNER, [CH], null);
		h.control.shareMember(h.control.guildControl(G)!, MEMBER, [CH], {});

		const witsAfterActivate = h.core.db.query<{ n: bigint }, []>("SELECT COUNT(*) AS n FROM witnesses").get()!.n;
		await h.dispatch("MESSAGE_DELETE_BULK", { guild_id: G, channel_id: CH2, ids: ["701"] });
		expect(h.core.db.query<{ n: bigint }, []>("SELECT COUNT(*) AS n FROM witnesses").get()!.n).toBe(witsAfterActivate);

		// 2. Reaction on an unshared/missing target writes 0 reaction_users!
		const sharedMsg = h.fake.addMessage({ channel_id: CH, author_id: MEMBER, content: "shared" });
		const unsharedMsg = h.fake.addMessage({ channel_id: CH, author_id: GUEST, content: "unshared" });
		await h.gw.reconcileGuild(G);
		await h.dispatch("MESSAGE_REACTION_ADD", { guild_id: G, channel_id: CH, message_id: unsharedMsg.id, user_id: MEMBER, emoji: { name: "ok" } });
		expect(h.core.db.query("SELECT 1 FROM reaction_users WHERE message_id = ?").get(BigInt(unsharedMsg.id))).toBeNull();
		expect(sharedMsg.id).toBeTruthy();

		// 3. Page fetched before live MESSAGE_DELETE_BULK arrives cannot resurrect the deleted message!
		const h2 = await makeHarness();
		h2.control.activateGuild(G, OWNER, [CH], null);
		h2.control.shareMember(h2.control.guildControl(G)!, MEMBER, [CH], {});
		const first = h2.fake.addMessage({ channel_id: CH, author_id: MEMBER, content: "deleted-in-flight" });
		const next = h2.fake.addMessage({ channel_id: CH, author_id: MEMBER, content: "kept-in-flight" });
		h2.rest.channelMessages = async () => {
			await h2.dispatch("MESSAGE_DELETE_BULK", { guild_id: G, channel_id: CH, ids: [first.id] });
			return [next, first];
		};
		await h2.gw.reconcileGuild(G);
		expect(h2.core.db.query<{ message_id: bigint }, []>("SELECT message_id FROM messages WHERE state = 0").all()).toEqual([{ message_id: BigInt(next.id) }]);

		// 4. Mid-backfill author withdrawal between page 1 and page 2 leaves 0 messages AND 0 stale coverage bounds!
		const h3 = await makeHarness();
		h3.control.activateGuild(G, OWNER, [CH], null);
		h3.control.shareMember(h3.control.guildControl(G)!, MEMBER, [CH], {});
		const page1 = Array.from({ length: 100 }, (_, i) => h3.fake.addMessage({ channel_id: CH, author_id: MEMBER, content: `m${i}` }));
		let calls = 0;
		h3.rest.channelMessages = async () => {
			if (++calls === 1) return page1;
			h3.control.withdrawMember(G, MEMBER, {});
			return [];
		};
		await h3.gw.reconcileGuild(G);
		expect(h3.core.db.query("SELECT 1 FROM messages WHERE state = 0").get()).toBeNull();
		expect(h3.core.db.query("SELECT 1 FROM coverage_spans WHERE low_msg_id > 0 OR high_msg_id > 0").get()).toBeNull();

		// 5. Pause while history is in flight stops pins and coverage!
		const h4 = await makeHarness();
		h4.control.activateGuild(G, OWNER, [CH], null);
		h4.control.shareMember(h4.control.guildControl(G)!, MEMBER, [CH], {});
		const pbatch = Array.from({ length: 100 }, (_, i) => h4.fake.addMessage({ channel_id: CH, author_id: MEMBER, content: `p${i}` }));
		let pinCalls = 0, readCalls = 0;
		h4.rest.channelMessages = async () => {
			if (++readCalls > 1) return [];
			h4.control.pauseGuild(G);
			return pbatch;
		};
		h4.rest.channelPins = async () => { pinCalls++; return []; };
		const sum = await h4.gw.reconcileGuild(G);
		expect({ readCalls, pinCalls, spans: sum.coverageSpansRecorded }).toEqual({ readCalls: 1, pinCalls: 0, spans: 0 });
		expect(h4.core.db.query("SELECT 1 FROM coverage_spans").get()).toBeNull();
	});

	test("delivery lifetime: mid-read overwrite revocation, mid-read withdrawal, private thread eviction, and missing permission_overwrites all fail closed", async () => {
		const caller = { guildId: G, userId: GUEST };
		const denyHist = [{ id: GUEST, type: 1 as const, allow: "0", deny: Perm.READ_MESSAGE_HISTORY.toString() }];
		const isRefused = (p: Promise<unknown>) => p.then(() => false, (e: { status?: number }) => e?.status === 403 || e?.status === 404);

		// 1. Overwrite change after projection fails delivery
		const h1 = await makeHarness();
		h1.control.activateGuild(G, OWNER, [CH], null);
		h1.control.shareMember(h1.control.guildControl(G)!, MEMBER, [CH], {});
		h1.fake.addMessage({ channel_id: CH, author_id: MEMBER, content: "published" });
		await h1.gw.reconcileGuild(G);
		const origProject = h1.reader.gate.projectMessage.bind(h1.reader.gate);
		h1.reader.gate.projectMessage = async (...args) => {
			const res = await origProject(...args);
			h1.fake.setChannelOverwrites(CH, denyHist);
			return res;
		};
		expect(await isRefused(h1.reader.readMessages(caller, CH))).toBe(true);

		// 2. Author withdrawal after projection fails delivery
		const h2 = await makeHarness();
		h2.control.activateGuild(G, OWNER, [CH], null);
		h2.control.shareMember(h2.control.guildControl(G)!, MEMBER, [CH], {});
		h2.fake.addMessage({ channel_id: CH, author_id: MEMBER, content: "published" });
		await h2.gw.reconcileGuild(G);
		const origProject2 = h2.reader.gate.projectMessage.bind(h2.reader.gate);
		h2.reader.gate.projectMessage = async (...args) => {
			const res = await origProject2(...args);
			h2.control.withdrawMember(G, MEMBER, {});
			return res;
		};
		expect(await isRefused(h2.reader.readMessages(caller, CH))).toBe(true);

		// 3. Private thread removal before delivery fails delivery
		const h3 = await makeHarness();
		h3.control.activateGuild(G, OWNER, [CH], null);
		h3.control.shareMember(h3.control.guildControl(G)!, MEMBER, [CH], {});
		const privTh = "490000000000000095";
		h3.fake.addChannel({ id: privTh, type: ChannelType.PRIVATE_THREAD, guild_id: G, parent_id: CH, owner_id: MEMBER, name: "members" });
		h3.fake.addThreadMember(privTh, GUEST);
		h3.fake.addMessage({ channel_id: privTh, author_id: MEMBER, content: "published" });
		await h3.gw.reconcileGuild(G);
		const origIsMem = h3.rest.isThreadMember.bind(h3.rest);
		h3.rest.isThreadMember = async (tid, uid) => {
			const before = await origIsMem(tid, uid);
			h3.fake.threadMembers.get(tid)?.delete(uid);
			return before;
		};
		expect(await isRefused(h3.reader.readMessages(caller, privTh))).toBe(true);

		// 4. Missing permission_overwrites field fails closed
		const h4 = await makeHarness();
		h4.control.activateGuild(G, OWNER, [CH], null);
		h4.control.shareMember(h4.control.guildControl(G)!, MEMBER, [CH], {});
		h4.fake.addMessage({ channel_id: CH, author_id: MEMBER, content: "published" });
		await h4.gw.reconcileGuild(G);
		delete h4.fake.channels.get(CH)!.permission_overwrites;
		expect(await isRefused(h4.reader.readMessages(caller, CH))).toBe(true);
	});

	test("cross-channel reference scope: admitted forward & reply resolve in origin scope, later origin restriction hides both excerpts while keeping carriers, range reports hasMore", async () => {
		const h = await makeHarness();
		const viewer = { guildId: G, userId: GUEST };
		const originCh = h.fake.addChannel({
			id: CH2,
			guild_id: G,
			type: ChannelType.GUILD_TEXT,
			name: "origin",
			permission_overwrites: [{ id: h.fake.botUser.id, type: 1, allow: (Perm.VIEW_CHANNEL | Perm.READ_MESSAGE_HISTORY).toString(), deny: "0" }],
		});
		h.control.activateGuild(G, OWNER, [CH2, CH], null);
		// Member shares ONLY in origin (CH2); Owner shares ONLY in destination (CH)!
		h.control.shareMember(h.control.guildControl(G)!, MEMBER, [CH2], {});
		h.control.shareMember(h.control.guildControl(G)!, OWNER, [CH], {});

		const baseMs = Date.UTC(2026, 0, 1);
		const seed = h.fake.addMessage({ id: String(makeSnowflake(baseMs, 0)), channel_id: CH2, author_id: MEMBER, content: "referenceword" });
		const fwd = h.fake.addMessage({
			id: String(makeSnowflake(baseMs + 1000, 0)),
			channel_id: CH,
			author_id: OWNER,
			flags: MessageFlags.HAS_SNAPSHOT,
			content: "carrierword",
			message_reference: { type: 1, guild_id: G, channel_id: CH2, message_id: seed.id },
			message_snapshots: [{ message: seed }],
		});
		const rep = h.fake.addMessage({
			id: String(makeSnowflake(baseMs + 2000, 0)),
			channel_id: CH,
			author_id: OWNER,
			type: 19,
			content: "answerword",
			message_reference: { type: 0, guild_id: G, channel_id: CH2, message_id: seed.id },
		});
		await h.gw.reconcileGuild(G);

		// 1. Reading CH resolves admitted forward from CH2 without leaking extra CH2 timeline rows!
		const page = await h.reader.readMessages(viewer, CH);
		expect(page.messages.map((m) => m.id)).toEqual([fwd.id, rep.id]);
		expect(page.messages[0]?.forwards[0]?.content).toBe("referenceword");
		// Default reply setting ("none") omits excerpt
		expect(page.messages[1]?.reply_to?.excerpt).toBeUndefined();

		// 2. Enabling reply="part" resolves reply excerpt using origin's consent scope (CH2)!
		h.control.setGuildSetting(h.control.guildControl(G)!, "reply", "part");
		const opened = await h.reader.openMessage(viewer, CH, rep.id);
		expect(opened.message.reply_to?.message_id).toBe(seed.id);
		expect(opened.message.reply_to?.excerpt).toContain("referenceword");

		// 3. Revoking GUEST's access to originCh hides reply excerpt and hidden forward origin metadata while showing forwarded copy!
		originCh.permission_overwrites = [
			{ id: h.fake.botUser.id, type: 1, allow: (Perm.VIEW_CHANNEL | Perm.READ_MESSAGE_HISTORY).toString(), deny: "0" },
			{ id: GUEST, type: 1, allow: "0", deny: Perm.VIEW_CHANNEL.toString() },
		];
		const afterDeny = await h.reader.readMessages(viewer, CH);
		expect(afterDeny.messages.map((m) => m.content)).toEqual(["carrierword", "answerword"]);
		expect(afterDeny.messages[0]?.forwards[0]?.redacted).toBe(false);
		expect(afterDeny.messages[0]?.forwards[0]?.content).toBe("referenceword");
		expect(afterDeny.messages[0]?.forwards[0]?.origin_channel_id).toBeNull();
		expect(afterDeny.messages[0]?.forwards[0]?.origin_message_id).toBeNull();
		expect(afterDeny.messages[0]?.forwards[0]?.origin_channel_name).toBeNull();
		expect(afterDeny.messages[0]?.forwards[0]?.origin_place).toBeNull();
		expect(afterDeny.messages[0]?.forwards[0]?.origin_ref).toBeNull();
		expect(afterDeny.messages[1]?.reply_to?.excerpt).toBeUndefined();
		expect(JSON.stringify(afterDeny)).not.toContain(CH2);
		expect(JSON.stringify(afterDeny)).not.toContain("origin-room");

		// 4. resolveRange reports accurate hasMore when limit clips chronologically!
		const range = await h.reader.resolveRange(viewer, `discord:channel:${CH}`, { limit: 1 });
		expect(range.messages).toHaveLength(1);
		expect(range.hasMore).toBe(true);
	});
});
