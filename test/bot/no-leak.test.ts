import { describe, expect, test } from "bun:test";
import { Perm } from "../../src/permissions.ts";
import { ChannelType, type Snowflake } from "../../src/snowflake.ts";
import { DiscordStore } from "../../src/store.ts";
import { createHttpHandler } from "../../src/api/server.ts";
import { BotConsentController } from "../../src/bot/consent.ts";
import { ControlStore } from "../../src/bot/control-store.ts";
import { DiscordRestClient } from "../../src/bot/discord-rest.ts";
import { buildProvenance } from "../../src/bot/digest.ts";
import { DiscordGatewayClient } from "../../src/bot/gateway.ts";
import { parseManifestToml, renderManifestToml } from "../../src/bot/manifest.ts";
import { FakeDiscord, oracleCanMemberReadChannel } from "./fake-discord.ts";

function mulberry32(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

describe("Stage 3 — Adversarial 10-Seed Randomized No-Leak Fuzzer (Oracle Verified)", () => {
	for (let seed = 1; seed <= 10; seed++) {
		test(`seed ${seed}: zero forbidden tokens leak across /v1/*, /v1/wire, /v1/ranges, and /mcp`, async () => {
			const rand = mulberry32(seed * 7919 + 17);
			const fake = new FakeDiscord();
			const pubHex = await fake.initKeys();
			const guildId: Snowflake = `25000000000000${String(seed).padStart(4, "0")}`;
			const ownerId: Snowflake = `35000000000000${String(seed * 10 + 1).padStart(4, "0")}`;
			const users: Snowflake[] = [
				ownerId,
				`35000000000000${String(seed * 10 + 2).padStart(4, "0")}`,
				`35000000000000${String(seed * 10 + 3).padStart(4, "0")}`,
				`35000000000000${String(seed * 10 + 4).padStart(4, "0")}`,
				`35000000000000${String(seed * 10 + 5).padStart(4, "0")}`,
			];
			for (const [idx, uid] of users.entries()) {
				fake.addUser({ id: uid, username: `user_${seed}_${idx}`, global_name: `User ${seed}-${idx}` });
			}

			fake.addGuild({
				id: guildId,
				name: `Fuzz Guild ${seed}`,
				ownerId,
				everyonePerms: Perm.VIEW_CHANNEL | Perm.READ_MESSAGE_HISTORY,
			});

			const roleAlpha: Snowflake = `55000000000000${String(seed * 10 + 1).padStart(4, "0")}`;
			const roleBeta: Snowflake = `55000000000000${String(seed * 10 + 2).padStart(4, "0")}`;
			fake.addRole(guildId, { id: roleAlpha, name: "alpha", permissions: 0n });
			fake.addRole(guildId, { id: roleBeta, name: "beta", permissions: 0n });

			for (const uid of users) {
				const assigned: Snowflake[] = [];
				if (rand() < 0.5) assigned.push(roleAlpha);
				if (rand() < 0.5) assigned.push(roleBeta);
				fake.addMember(guildId, uid, assigned);
			}

			// Create 4 channels: 2 confirmed (one public, one role-gated), 1 unconfirmed, 1 private thread under confirmed
			const chPub: Snowflake = `45000000000000${String(seed * 10 + 1).padStart(4, "0")}`;
			const chAlpha: Snowflake = `45000000000000${String(seed * 10 + 2).padStart(4, "0")}`;
			const chUnconf: Snowflake = `45000000000000${String(seed * 10 + 3).padStart(4, "0")}`;
			const thPriv: Snowflake = `45000000000000${String(seed * 10 + 4).padStart(4, "0")}`;

			const botGrant = {
				id: fake.botUser.id,
				type: 1 as const,
				allow: (Perm.VIEW_CHANNEL | Perm.READ_MESSAGE_HISTORY | Perm.SEND_MESSAGES | Perm.MANAGE_THREADS).toString(),
				deny: "0",
			};

			fake.addChannel({
				id: chPub,
				guild_id: guildId,
				type: ChannelType.GUILD_TEXT,
				name: "public-chan",
				permission_overwrites: [botGrant],
			});
			fake.addChannel({
				id: chAlpha,
				guild_id: guildId,
				type: ChannelType.GUILD_TEXT,
				name: "alpha-only",
				permission_overwrites: [
					botGrant,
					{ id: guildId, type: 0, allow: "0", deny: Perm.VIEW_CHANNEL.toString() },
					{ id: roleAlpha, type: 0, allow: (Perm.VIEW_CHANNEL | Perm.READ_MESSAGE_HISTORY).toString(), deny: "0" },
				],
			});
			fake.addChannel({
				id: chUnconf,
				guild_id: guildId,
				type: ChannelType.GUILD_TEXT,
				name: "not-confirmed",
				permission_overwrites: [],
			});

			const threadOwner = users[Math.floor(rand() * users.length)]!;
			const threadTitleSecret = `TH_TITLE_${seed}_${threadOwner.slice(-4)}`;
			fake.addChannel({
				id: thPriv,
				guild_id: guildId,
				type: ChannelType.PRIVATE_THREAD,
				parent_id: chPub,
				owner_id: threadOwner,
				name: threadTitleSecret,
				thread_metadata: { archived: false, locked: false, create_timestamp: new Date().toISOString() },
			});
			for (const uid of users) {
				if (uid === threadOwner || rand() < 0.45) fake.addThreadMember(thPriv, uid);
			}

			const confirmedSet = new Set<Snowflake>([chPub, chAlpha]);

			const manifest = parseManifestToml(
				renderManifestToml({
					applicationId: fake.applicationId,
					storagePath: ":memory:",
					guilds: [{ id: guildId, name: `Fuzz Guild ${seed}`, policy: "shared" }],
				}),
				{ env: { DISCORD_BOT_TOKEN: fake.botToken, DISCORD_PUBLIC_KEY: pubHex } },
			);

			const core = new DiscordStore(":memory:");
			const control = new ControlStore(core);
			const rest = new DiscordRestClient({
				apiBase: "https://discord.com/api/v10",
				botToken: fake.botToken,
				applicationId: fake.applicationId,
				fetchImpl: fake.fetchImpl,
			});
			const provenance = buildProvenance(process.cwd());
			const consent = new BotConsentController(manifest, control, rest, provenance);
			const gw = new DiscordGatewayClient({ manifest, control, rest, consent });

			await consent.handleGuildJoin(guildId, ownerId);
			control.activateGuild(guildId, ownerId, [...confirmedSet], null);
			const activeCtrl = control.guildControl(guildId)!;

			// Randomly opt in ~50% of members on channels they can actually view
			const sharingByUser = new Map<Snowflake, Set<Snowflake>>();
			const guildObj = fake.guilds.get(guildId)!;
			const guildRoles = fake.roles.get(guildId)!;
			for (const uid of users) {
				if (rand() < 0.5) {
					const viewable = [...confirmedSet].filter((cid) => {
						const ch = fake.channels.get(cid)!;
						return oracleCanMemberReadChannel({
							guild: guildObj,
							roles: guildRoles,
							member: fake.members.get(`${guildId}:${uid}`) ?? null,
							userId: uid,
							channel: ch,
						}).canReadHistory;
					});
					if (viewable.length) {
						const covered = control.shareMember(activeCtrl, uid, viewable, { fuzz: seed });
						sharingByUser.set(uid, new Set(covered));
					}
				}
			}

			// Populate messages with unique secret tokens across all 4 containers + a cross-channel forward from chAlpha -> chPub!
			const secrets: Array<{
				token: string;
				channelId: Snowflake;
				confirmedParentId: Snowflake;
				authorId: Snowflake;
				originChannelId?: Snowflake;
				originAuthorId?: Snowflake;
			}> = [];

			let msgIdx = 0;
			let alphaOriginMsgId: Snowflake | null = null;
			let alphaOriginAuthor: Snowflake | null = null;
			for (const cid of [chPub, chAlpha, chUnconf, thPriv]) {
				const ch = fake.channels.get(cid)!;
				const confirmedParentId = ch.parent_id ?? cid;
				for (const uid of users) {
					const token = `TOK_S${seed}_M${++msgIdx}_${uid.slice(-4)}`;
					const msg = fake.addMessage({ channel_id: cid, author_id: uid, content: `fuzzword ${token}` });
					secrets.push({ token, channelId: cid, confirmedParentId, authorId: uid });
					if (cid === chAlpha && !alphaOriginMsgId) {
						alphaOriginMsgId = msg.id;
						alphaOriginAuthor = uid;
					}
				}
			}

			// Add a forward from chAlpha into chPub by a sharing user (if one exists)
			const sharer = [...sharingByUser.keys()][0];
			if (sharer && alphaOriginMsgId && alphaOriginAuthor) {
				const fwdToken = `TOK_S${seed}_FWD_ALPHA`;
				fake.addMessage({
					channel_id: chPub,
					author_id: sharer,
					content: "forwarding alpha note",
					message_reference: { type: 1, guild_id: guildId, channel_id: chAlpha, message_id: alphaOriginMsgId },
					message_snapshots: [
						{
							message: {
								id: alphaOriginMsgId,
								channel_id: chAlpha,
								guild_id: guildId,
								author: fake.users.get(alphaOriginAuthor)!,
								timestamp: new Date().toISOString(),
								content: `fuzzword ${fwdToken}`,
							},
						},
					],
				});
				secrets.push({
					token: fwdToken,
					channelId: chPub,
					confirmedParentId: chPub,
					authorId: sharer,
					originChannelId: chAlpha,
					originAuthorId: alphaOriginAuthor,
				});
			}

			await gw.reconcileGuild(guildId);
			const handler = createHttpHandler({ manifest, control, rest, consent, provenance });

			// Verify EVERY caller against the independent oracle across ALL HTTP + MCP surfaces!
			for (const callerId of users) {
				const key = control.issueKey(callerId, null, `fuzz-${callerId}`);
				const headers = { authorization: `Bearer ${key}`, "content-type": "application/json" };
				const callerMember = fake.members.get(`${guildId}:${callerId}`) ?? null;

				const oracleCanSee = (cid: Snowflake): boolean => {
					const ch = fake.channels.get(cid)!;
					const confParent = ch.parent_id ?? cid;
					if (!confirmedSet.has(confParent)) return false;
					const parentCh = ch.parent_id ? fake.channels.get(ch.parent_id) ?? null : null;
					return oracleCanMemberReadChannel({
						guild: guildObj,
						roles: guildRoles,
						member: callerMember,
						userId: callerId,
						channel: ch,
						parentChannel: parentCh,
						threadMembers: fake.threadMembers.get(cid),
					}).canReadHistory;
				};

				const oracleAllowsSecret = (s: (typeof secrets)[number]): boolean => {
					if (!oracleCanSee(s.channelId)) return false;
					const authorOk = Boolean(sharingByUser.get(s.authorId)?.has(s.confirmedParentId));
					if (!authorOk) return false;
					if (s.originChannelId && s.originAuthorId) {
						const originAuthorOk = Boolean(sharingByUser.get(s.originAuthorId)?.has(s.originChannelId));
						if (!originAuthorOk) return false;
					}
					return true;
				};

				const read = async (path: string, init?: RequestInit, status = 200) => {
					const response = await handler(new Request(`https://bot.example.test${path}`, { ...init, headers }));
					expect(response.status, path).toBe(status);
					return response.text();
				};
				const call = async (name: string, args: Record<string, unknown>) => {
					const result = JSON.parse(await read("/mcp", {
						method: "POST",
						body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
					})) as { error?: unknown; result?: { structuredContent?: unknown } };
					expect(result.error === undefined, name).toBe(true);
					return result.result;
				};
				const tool = async (name: string, args: Record<string, unknown>) => {
					const readable = await call(name, args);
					const data = await call(name, { ...args, format: "json" });
					expect(Boolean(data?.structuredContent), name).toBe(true);
					return JSON.stringify([readable, data]);
				};
				const spec = `discord:guild:${guildId}`;
				const responses = new Map<string, string>([
					["channels", await read(`/v1/servers/${guildId}/channels`)],
					["search", await read(`/v1/servers/${guildId}/search?q=fuzzword&limit=100`)],
					["wire", await read(`/v1/wire?guild_id=${guildId}&limit=1000`)],
					["range", await read(`/v1/ranges?spec=${spec}&include_threads=true`)],
					["MCP search", await tool("search", { guild_id: guildId, query: "fuzzword", limit: 100 })],
					["MCP range", await tool("range", { spec, include_threads: true })],
				]);
				for (const cid of [chPub, chAlpha, chUnconf, thPriv]) {
					responses.set(cid, await read(`/v1/channels/${cid}/messages?limit=100`, undefined, oracleCanSee(cid) ? 200 : 403));
				}

				const titleAllowed = oracleCanSee(thPriv) && Boolean(sharingByUser.get(threadOwner)?.has(chPub));
				for (const [route, body] of responses) {
					for (const s of secrets) {
						const allowed = oracleAllowsSecret(s);
						const inScope = route !== "channels" && (!fake.channels.has(route) || route === s.channelId);
						expect(body.includes(s.token), `Seed ${seed} caller ${callerId} route ${route} token ${s.token}`).toBe(allowed && inScope);
					}
					if (!titleAllowed) {
						expect(body.includes(threadTitleSecret), `Seed ${seed} caller ${callerId} route ${route} leaked thread title`).toBe(false);
					}
					if (!oracleCanSee(chAlpha)) {
						expect(body.includes(chAlpha), `Seed ${seed} caller ${callerId} route ${route} leaked hidden origin channel id`).toBe(false);
						expect(body.includes("alpha-only"), `Seed ${seed} caller ${callerId} route ${route} leaked hidden origin channel name`).toBe(false);
					}
				}
			}

			core.close();
		});
	}
});
