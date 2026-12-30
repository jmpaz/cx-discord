import { describe, expect, test } from "bun:test";
import { couldUserSeeThen, Perm, permissionDiff, whoCouldSeeThen } from "../src/permissions.ts";
import { ChannelType, makeSnowflake } from "../src/snowflake.ts";
import { DiscordStore } from "../src/store.ts";
import { WIRE_SCHEMA } from "../src/wire.ts";

describe("bi-temporal 53-bit Discord permissions", () => {
	test("evaluates roles, overwrites, private threads, DMs, and temporal diffs accurately", () => {
		const store = new DiscordStore(":memory:");
		const t1 = Date.UTC(2026, 2, 1, 10, 0, 0);
		const t2 = Date.UTC(2026, 2, 10, 10, 0, 0);
		const w = { id: "bot:100", kind: "bot_gateway" as const, mode: "live" as const };

		// Epoch 1 at t1:
		// Guild 100, Owner=7001, Members: 7001 (owner), 7002 (role 501), 7003 (no extra roles), 7004 (role 502 = admin)
		// @everyone (100) has VIEW_CHANNEL | READ_MESSAGE_HISTORY
		// Channel 200 (public): default
		// Channel 201 (lab): denies @everyone VIEW_CHANNEL, allows role 501 VIEW_CHANNEL
		// Channel 202 (private thread under 200): only 7002 is thread member
		// DM 300: recipients [7001, 7003]
		store.ingestBatch({
			schema: WIRE_SCHEMA,
			witness: w,
			events: [
				{ kind: "guild_upsert", id: "100", name: "Studio", owner_id: "7001", observed_at_ms: t1 },
				{ kind: "channel_upsert", id: "200", guild_id: "100", channel_type: ChannelType.GUILD_TEXT, name: "general", observed_at_ms: t1 },
				{ kind: "channel_upsert", id: "201", guild_id: "100", channel_type: ChannelType.GUILD_TEXT, name: "lab", observed_at_ms: t1 },
				{ kind: "channel_upsert", id: "202", guild_id: "100", channel_type: ChannelType.PRIVATE_THREAD, parent_id: "200", name: "secret-plan", observed_at_ms: t1 },
				{ kind: "channel_upsert", id: "300", guild_id: null, channel_type: ChannelType.DM, recipients: ["7001", "7003"], observed_at_ms: t1 },
				{
					kind: "permission_epoch",
					guild_id: "100",
					effective_at_ms: t1,
					complete: true,
					roles: [
						{ id: "100", name: "@everyone", permissions: (Perm.VIEW_CHANNEL | Perm.READ_MESSAGE_HISTORY).toString(), position: 0 },
						{ id: "501", name: "research", permissions: "0", position: 1 },
						{ id: "502", name: "admin", permissions: Perm.ADMINISTRATOR.toString(), position: 2 },
					],
					member_roles: [
						{ user_id: "7001", role_ids: [], present: true },
						{ user_id: "7002", role_ids: ["501"], present: true },
						{ user_id: "7003", role_ids: [], present: true },
						{ user_id: "7004", role_ids: ["502"], present: true },
					],
					channel_overwrites: [
						{
							channel_id: "201",
							overwrites: [
								{ target_id: "100", target_type: "role", allow: "0", deny: Perm.VIEW_CHANNEL.toString() },
								{ target_id: "501", target_type: "role", allow: Perm.VIEW_CHANNEL.toString(), deny: "0" },
							],
						},
					],
					thread_members: [
						{ thread_id: "202", user_id: "7002", present: true },
					],
					observed_at_ms: t1,
				},
			],
		});

		// Before t1: missing_epoch -> unknown (never lies!)
		expect(couldUserSeeThen(store, 200n, 7002n, t1 - 1000).verdict).toBe("unknown");

		// At t1 + 5000 (using snowflake coordinate!):
		const msgT1 = makeSnowflake(t1 + 5000, 1);
		expect(whoCouldSeeThen(store, 200n, msgT1).readableUserIds).toEqual([7001n, 7002n, 7003n, 7004n]);
		expect(whoCouldSeeThen(store, 201n, msgT1).readableUserIds).toEqual([7001n, 7002n, 7004n]); // 7003 denied!
		expect(whoCouldSeeThen(store, 202n, msgT1).readableUserIds).toEqual([7001n, 7002n, 7004n]); // private thread: owner, member 7002, admin 7004
		expect(whoCouldSeeThen(store, 300n, msgT1).readableUserIds).toEqual([7001n, 7003n]); // DM

		// Epoch 2 at t2 (incremental delta): 7003 gets role 501, 7002 loses READ_MESSAGE_HISTORY via member overwrite in 201, 7003 joins private thread 202
		store.ingestBatch({
			schema: WIRE_SCHEMA,
			witness: w,
			events: [{
				kind: "permission_epoch",
				guild_id: "100",
				effective_at_ms: t2,
				complete: false,
				member_roles: [{ user_id: "7003", role_ids: ["501"], present: true }],
				channel_overwrites: [{
					channel_id: "201",
					overwrites: [
						{ target_id: "100", target_type: "role", allow: "0", deny: Perm.VIEW_CHANNEL.toString() },
						{ target_id: "501", target_type: "role", allow: Perm.VIEW_CHANNEL.toString(), deny: "0" },
						{ target_id: "7002", target_type: "member", allow: "0", deny: Perm.READ_MESSAGE_HISTORY.toString() },
					],
				}],
				thread_members: [{ thread_id: "202", user_id: "7003", present: true }],
				observed_at_ms: t2,
			}],
		});

		// Historical query at t1 + 5000 STILL gives t1's exact audience!
		expect(whoCouldSeeThen(store, 201n, msgT1).readableUserIds).toEqual([7001n, 7002n, 7004n]);

		// Query at t2 + 5000 gives t2's exact audience!
		const audLabT2 = whoCouldSeeThen(store, 201n, t2 + 5000);
		expect(audLabT2.readableUserIds).toEqual([7001n, 7003n, 7004n]);
		expect(audLabT2.viewOnlyUserIds).toEqual([7002n]); // can view, cannot read history!

		// permissionDiff cleanly surfaces gained/lost access!
		const diffs = permissionDiff(store, 100n, t1 + 5000, t2 + 5000);
		const labDiff = diffs.find((d) => d.channelId === 201n)!;
		expect(labDiff.gainedRead).toEqual([7003n]);
		expect(labDiff.lostRead).toEqual([7002n]);
		const threadDiff = diffs.find((d) => d.channelId === 202n)!;
		expect(threadDiff.gainedRead).toEqual([7003n]);
		expect(threadDiff.lostRead).toEqual([]);
		store.close();
	});

	test("matches independent Discord permission oracle across 100 randomized role/overwrite configurations", () => {
		// Deterministic PRNG (xorshift32)
		let seed = 0xdecafbad;
		const rand = () => {
			seed ^= seed << 13;
			seed ^= seed >>> 17;
			seed ^= seed << 5;
			return (seed >>> 0) / 4294967296;
		};
		const pickBits = () => {
			let b = 0n;
			if (rand() < 0.45) b |= Perm.VIEW_CHANNEL;
			if (rand() < 0.45) b |= Perm.READ_MESSAGE_HISTORY;
			if (rand() < 0.15) b |= Perm.MANAGE_THREADS;
			if (rand() < 0.08) b |= Perm.ADMINISTRATOR;
			return b;
		};

		// Independent clean-room oracle following discord-connector/worker/test/worker/fake-discord.ts
		function oracleReads(
			guildId: bigint,
			ownerId: bigint,
			roles: Map<bigint, bigint>,
			memberRoles: Map<bigint, bigint[]>,
			overwrites: Array<{ id: bigint; type: 0 | 1; allow: bigint; deny: bigint }>,
			isPrivateThread: boolean,
			threadMembers: Set<bigint>,
			userId: bigint,
		): boolean {
			let base = Perm.ALL;
			if (userId !== ownerId) {
				let p = roles.get(guildId) ?? 0n;
				for (const r of memberRoles.get(userId) ?? []) p |= roles.get(r) ?? 0n;
				base = (p & Perm.ADMINISTRATOR) !== 0n ? Perm.ALL : p;
			}
			let p = base;
			if ((base & Perm.ADMINISTRATOR) === 0n) {
				const ev = overwrites.find((o) => o.type === 0 && o.id === guildId);
				if (ev) p = (p & ~ev.deny) | ev.allow;
				let ra = 0n, rd = 0n;
				for (const r of memberRoles.get(userId) ?? []) {
					const o = overwrites.find((x) => x.type === 0 && x.id === r);
					if (o) { ra |= o.allow; rd |= o.deny; }
				}
				p = (p & ~rd) | ra;
				const mo = overwrites.find((o) => o.type === 1 && o.id === userId);
				if (mo) p = (p & ~mo.deny) | mo.allow;
			}
			const needed = Perm.VIEW_CHANNEL | Perm.READ_MESSAGE_HISTORY;
			if ((p & needed) !== needed) return false;
			if (isPrivateThread) return (p & (Perm.MANAGE_THREADS | Perm.ADMINISTRATOR)) !== 0n || threadMembers.has(userId);
			return true;
		}

		for (let trial = 0; trial < 100; trial++) {
			const store = new DiscordStore(":memory:");
			const guildId = 1000n;
			const ownerId = 1n;
			const t = Date.UTC(2026, 0, 1) + trial * 1000;
			const roles = new Map<bigint, bigint>([
				[guildId, pickBits()],
				[10n, pickBits()],
				[11n, pickBits()],
				[12n, pickBits()],
			]);
			const memberRoles = new Map<bigint, bigint[]>();
			for (let u = 1n; u <= 6n; u++) {
				const list: bigint[] = [];
				for (const r of [10n, 11n, 12n]) if (rand() < 0.45) list.push(r);
				memberRoles.set(u, list);
			}
			const overwrites: Array<{ id: bigint; type: 0 | 1; allow: bigint; deny: bigint }> = [];
			for (const target of [guildId, 10n, 11n, 12n]) {
				if (rand() < 0.5) overwrites.push({ id: target, type: 0, allow: pickBits() & ~Perm.ADMINISTRATOR, deny: pickBits() & ~Perm.ADMINISTRATOR });
			}
			for (let u = 2n; u <= 6n; u++) {
				if (rand() < 0.35) overwrites.push({ id: u, type: 1, allow: pickBits() & ~Perm.ADMINISTRATOR, deny: pickBits() & ~Perm.ADMINISTRATOR });
			}
			const isPrivateThread = rand() < 0.4;
			const threadMembers = new Set<bigint>();
			for (let u = 1n; u <= 6n; u++) if (rand() < 0.5) threadMembers.add(u);

			store.ingestBatch({
				schema: WIRE_SCHEMA,
				witness: { id: "bot", kind: "bot_gateway", mode: "live" },
				events: [
					{ kind: "guild_upsert", id: "1000", name: "T", owner_id: "1", observed_at_ms: t },
					{ kind: "channel_upsert", id: "2000", guild_id: "1000", channel_type: ChannelType.GUILD_TEXT, name: "c", observed_at_ms: t },
					...(isPrivateThread ? [{ kind: "channel_upsert" as const, id: "2001", guild_id: "1000", channel_type: ChannelType.PRIVATE_THREAD, parent_id: "2000", name: "pt", observed_at_ms: t }] : []),
					{
						kind: "permission_epoch",
						guild_id: "1000",
						effective_at_ms: t,
						complete: true,
						roles: [...roles].map(([id, perms], i) => ({ id: id.toString(), name: `r${i}`, permissions: perms.toString(), position: i })),
						member_roles: [...memberRoles].map(([u, rs]) => ({ user_id: u.toString(), role_ids: rs.map(String), present: true })),
						channel_overwrites: [{ channel_id: "2000", overwrites: overwrites.map((o) => ({ target_id: o.id.toString(), target_type: o.type === 1 ? "member" : "role", allow: o.allow.toString(), deny: o.deny.toString() })) }],
						thread_members: isPrivateThread ? [...threadMembers].map((u) => ({ thread_id: "2001", user_id: u.toString(), present: true })) : [],
						observed_at_ms: t,
					},
				],
			});

			const targetCh = isPrivateThread ? 2001n : 2000n;
			for (let u = 1n; u <= 6n; u++) {
				const expected = oracleReads(guildId, ownerId, roles, memberRoles, overwrites, isPrivateThread, threadMembers, u);
				const actual = couldUserSeeThen(store, targetCh, u, t + 100);
				expect(actual.verdict === "visible").toBe(expected);
			}
			store.close();
		}
	});
});
