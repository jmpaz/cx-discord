import { afterEach, describe, expect, test } from "bun:test";
import { Perm } from "../../src/permissions.ts";
import { ChannelType } from "../../src/snowflake.ts";
import { DiscordStore } from "../../src/store.ts";
import { BotConsentController } from "../../src/bot/consent.ts";
import { ControlStore } from "../../src/bot/control-store.ts";
import { buildProvenance } from "../../src/bot/digest.ts";
import { DiscordRestClient } from "../../src/bot/discord-rest.ts";
import { DiscordGatewayClient } from "../../src/bot/gateway.ts";
import { parseManifestToml } from "../../src/bot/manifest.ts";
import { ObservationPusher, type PushedObservation } from "../../src/bot/observation-push.ts";
import { FakeDiscord } from "./fake-discord.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
	while (cleanups.length) cleanups.pop()!();
});

describe("ObservationPusher — durable, consent-enforcing, non-poisoning runtime ingest bridge", () => {
	test("carries messages, edits, deletes (with category_id+parent_id), reactions, pins, channels, threads, and opt-outs across multiple servers with zero batch-poisoning and zero gap across outages", async () => {
		const fake = new FakeDiscord();
		const pubHex = await fake.initKeys();

		const gPersonal = "295000000000000001";
		const gOptOut = "295000000000000002";
		const owner = "395000000000000001";
		const alice = "395000000000000002";
		const bobOptOut = "395000000000000003";

		const catPersonal = "495000000000000001";
		const chPersonal = "495000000000000002";
		const thPersonal = "495000000000000003";
		const chRefused = "495000000000000004";
		const chOptOut = "495000000000000005";

		fake.addUser({ id: owner, username: "owner", global_name: "Owner" });
		fake.addUser({ id: alice, username: "alice", global_name: "Alice" });
		fake.addUser({ id: bobOptOut, username: "bob", global_name: "Bob" });

		const botAllow = {
			id: fake.botUser.id,
			type: 1 as const,
			allow: (Perm.VIEW_CHANNEL | Perm.READ_MESSAGE_HISTORY | Perm.SEND_MESSAGES).toString(),
			deny: "0",
		};

		fake.addGuild({ id: gPersonal, name: "Personal Lab", ownerId: owner });
		fake.addMember(gPersonal, owner, []);
		fake.addChannel({ id: catPersonal, guild_id: gPersonal, type: ChannelType.GUILD_CATEGORY, name: "main" });
		fake.addChannel({ id: chPersonal, guild_id: gPersonal, type: ChannelType.GUILD_TEXT, parent_id: catPersonal, name: "general", permission_overwrites: [botAllow] });
		fake.addChannel({ id: chRefused, guild_id: gPersonal, type: ChannelType.GUILD_TEXT, parent_id: catPersonal, name: "unscoped-on-downstream", permission_overwrites: [botAllow] });
		fake.addChannel({ id: thPersonal, guild_id: gPersonal, type: ChannelType.PUBLIC_THREAD, parent_id: chPersonal, owner_id: owner, name: "research-thread" });

		fake.addGuild({ id: gOptOut, name: "Community", ownerId: alice });
		fake.addMember(gOptOut, alice, []);
		fake.addMember(gOptOut, bobOptOut, []);
		fake.addChannel({ id: chOptOut, guild_id: gOptOut, type: ChannelType.GUILD_TEXT, name: "town-square", permission_overwrites: [botAllow] });

		const manifest = parseManifestToml(
			`
schema = "discord-bot/v1"
[bot]
application_id = "${fake.applicationId}"
bot_token_env = "BOT_TOK"
public_key_env = "BOT_PUB"
[storage]
path = ":memory:"
[observation_push]
enabled = true
endpoint = "http://127.0.0.1:8788/internal/observations"
token_env = "INGEST_TOK"
batch_size = 50
poll_interval_ms = 500
[[guilds]]
id = "${gPersonal}"
policy = "personal"
[[guilds]]
id = "${gOptOut}"
policy = "opt-out"
`,
			{ env: { BOT_TOK: fake.botToken, BOT_PUB: pubHex, INGEST_TOK: "test-ingest-bearer" } },
		);

		const core = new DiscordStore(":memory:");
		cleanups.push(() => core.close());
		const control = new ControlStore(core);
		const rest = new DiscordRestClient({ apiBase: "https://discord.com/api/v10", botToken: fake.botToken, applicationId: fake.applicationId, fetchImpl: fake.fetchImpl });
		const prov = buildProvenance(process.cwd());
		const consent = new BotConsentController(manifest, control, rest, prov);
		const gw = new DiscordGatewayClient({ manifest, control, rest, consent });

		await consent.handleGuildJoin(gPersonal, owner);
		await consent.handleGuildJoin(gOptOut, alice);
		await gw.reconcileGuild(gPersonal);
		await gw.reconcileGuild(gOptOut);

		// Simulated downstream ingest endpoint matching cx-runtime's POST /internal/observations contract:
		// - rejects chRefused with HTTP 403 + refused[] while accepting valid entries in the same batch
		// - optionally fails with HTTP 503 during a simulated outage
		const received: PushedObservation[] = [];
		let outage = false;
		const ingestFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
			expect((init?.headers as Record<string, string>)?.authorization).toBe("Bearer test-ingest-bearer");
			if (outage) return Response.json({ error: "busy" }, { status: 503 });
			const body = JSON.parse(String(init?.body ?? "{}")) as { observations: PushedObservation[] };
			const accepted: PushedObservation[] = [];
			const refused: Array<{ index: number; object: string }> = [];
			body.observations.forEach((obs, index) => {
				if (obs.container.includes(chRefused) || obs.object.includes(chRefused)) {
					refused.push({ index, object: obs.object });
				} else {
					accepted.push(obs);
				}
			});
			received.push(...accepted);
			if (refused.length) {
				return Response.json(
					{ error: "Discord observation batch contains entries outside the authorized scopes", refused, accepted: accepted.length },
					{ status: 403 },
				);
			}
			return Response.json({ accepted: accepted.length }, { status: 202 });
		}) as unknown as typeof fetch;

		const pusher = new ObservationPusher(control, manifest.observationPush!, { fetchImpl: ingestFetch });

		// 1. Live events across personal + opt-out servers, plus one message in chRefused (to prove zero batch-poisoning!)
		const m1 = fake.addMessage({ channel_id: chPersonal, author_id: owner, content: "Initial note in general" });
		const mThread = fake.addMessage({ channel_id: thPersonal, author_id: owner, content: "Thread note" });
		const mRefused = fake.addMessage({ channel_id: chRefused, author_id: owner, content: "In refused channel" });
		const mAlice = fake.addMessage({ channel_id: chOptOut, author_id: alice, content: "Alice community post" });
		const mBob = fake.addMessage({ channel_id: chOptOut, author_id: bobOptOut, content: "BOB_BEFORE_OPTOUT" });

		const dispatch = (kind: string, payload: Record<string, unknown>) =>
			(gw as unknown as { handleDispatch: (t: string, d: Record<string, unknown>, gap: boolean) => Promise<void> }).handleDispatch(kind, payload, false);

		await dispatch("MESSAGE_CREATE", { ...m1, guild_id: gPersonal });
		await dispatch("MESSAGE_CREATE", { ...mThread, guild_id: gPersonal });
		await dispatch("MESSAGE_CREATE", { ...mRefused, guild_id: gPersonal });
		await dispatch("MESSAGE_CREATE", { ...mAlice, guild_id: gOptOut });
		await dispatch("MESSAGE_CREATE", { ...mBob, guild_id: gOptOut });

		const r1 = await pusher.flushAll();
		expect(r1.refused).toBeGreaterThanOrEqual(1);
		expect(r1.pushed).toBeGreaterThanOrEqual(6);

		// Parent channel & thread observations ALWAYS arrived before child messages!
		const idxCh = received.findIndex((o) => o.nativeKind === "channel" && o.object === `discord:channel:${chPersonal}`);
		const idxTh = received.findIndex((o) => o.nativeKind === "thread" && o.object === `discord:thread:${thPersonal}`);
		const idxM1 = received.findIndex((o) => o.nativeKind === "message" && o.object === `discord:message:${chPersonal}:${m1.id}`);
		const idxMTh = received.findIndex((o) => o.nativeKind === "message" && o.object === `discord:message:${thPersonal}:${mThread.id}`);
		expect(idxCh).toBeGreaterThanOrEqual(0);
		expect(idxTh).toBeGreaterThan(idxCh);
		expect(idxM1).toBeGreaterThan(idxCh);
		expect(idxMTh).toBeGreaterThan(idxTh);

		// Message payload carries every field required for cx-runtime "rich" completeness!
		const m1Obs = received[idxM1]!;
		expect(m1Obs.provenance).toMatchObject({ transport: "gateway", guildId: gPersonal, representation: { completeness: "rich" } });
		expect(m1Obs.payload).toMatchObject({
			content: "Initial note in general",
			embeds: [],
			attachments: [],
			message_snapshots: [],
			mentions: [],
			mention_roles: [],
			mention_everyone: false,
			reactions: [],
			pinned: false,
			message_reference: null,
		});

		// Refused channel did NOT poison valid messages, and IS visibly logged in bot_sync_refusals!
		expect(received.some((o) => o.object === `discord:message:${chOptOut}:${mAlice.id}`)).toBe(true);
		expect(control.activeSyncRefusals(gPersonal).some((ref) => ref.channelId === chRefused && ref.kind === "observation_push")).toBe(true);

		// 2. Edits, reactions, pins, and deletes (including category_id & parent_id on thread delete!) during simulated 503 outage -> zero gap on recovery!
		outage = true;
		await dispatch("MESSAGE_UPDATE", { ...m1, guild_id: gPersonal, content: "Edited note in general", edited_timestamp: "2026-12-27T12:00:00.000Z", pinned: true });
		await dispatch("MESSAGE_REACTION_ADD", { guild_id: gPersonal, channel_id: chPersonal, message_id: m1.id, user_id: owner, emoji: { name: "🔥" } });
		await dispatch("MESSAGE_DELETE", { id: mThread.id, channel_id: thPersonal, guild_id: gPersonal });

		const duringOutage = await pusher.flushAll();
		expect(duringOutage.retryableError).toBe("HTTP 503");

		outage = false;
		const afterRecovery = await pusher.flushAll();
		expect(afterRecovery.retryableError).toBeUndefined();
		expect(received.some((o) => o.nativeKind === "message" && o.action === "updated" && o.payload.content === "Edited note in general")).toBe(true);
		expect(received.some((o) => o.nativeKind === "reaction" && o.target === `discord:message:${chPersonal}:${m1.id}`)).toBe(true);
		expect(received.some((o) => o.nativeKind === "pin-state" && o.object === `discord:channel:${chPersonal}` && (o.payload.pins as string[]).includes(m1.id))).toBe(true);
		const delObs = received.find((o) => o.nativeKind === "message" && o.action === "deleted" && o.object === `discord:message:${thPersonal}:${mThread.id}`);
		expect(delObs?.tombstone).toBe(true);
		expect(delObs?.payload).toMatchObject({ category_id: catPersonal, parent_id: chPersonal });

		// 3. Per-person opt-out on opt-out server: tombstones Bob's prior message AND never pushes Bob's subsequent messages!
		control.erase({ kind: "member", guildId: gOptOut, userId: bobOptOut, setBy: bobOptOut, evidence: { via: "opt-out" } });
		const mBobAfter = fake.addMessage({ channel_id: chOptOut, author_id: bobOptOut, content: "BOB_AFTER_OPTOUT_NEVER_PUSHED" });
		await dispatch("MESSAGE_CREATE", { ...mBobAfter, guild_id: gOptOut });
		await pusher.flushAll();

		expect(received.some((o) => o.action === "deleted" && o.tombstone === true && o.object === `discord:message:${chOptOut}:${mBob.id}`)).toBe(true);
		expect(JSON.stringify(received)).not.toContain("BOB_AFTER_OPTOUT_NEVER_PUSHED");
	});
});
