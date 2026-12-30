import { Perm } from "../src/permissions.ts";
import { ChannelType, makeSnowflake, MessageFlags, MessageType } from "../src/snowflake.ts";
import { DiscordStore } from "../src/store.ts";
import { WIRE_SCHEMA, type WireEvent, type Witness } from "../src/wire.ts";

export type GeneratorOptions = {
	messages: number;
	guilds?: number;
	channelsPerGuild?: number;
	threadsPerChannel?: number;
	authors?: number;
	dms?: number;
	batchSize?: number;
	seed?: bigint;
	onProgress?: (written: number, total: number, elapsedMs: number) => void;
};

export type GeneratedManifest = {
	messages: number;
	guilds: bigint[];
	channels: bigint[];
	threads: bigint[];
	dms: bigint[];
	authors: bigint[];
	hotChannelId: bigint;
	hotThreadId: bigint;
	sampleMessageId: bigint;
	sampleMessageChannelId: bigint;
	sampleAuthorId: bigint;
	sampleUrl: string;
	sampleSearchTerm: string;
	withdrawAuthorId: bigint;
	withdrawGuildId: bigint;
	withdrawCanaryToken: string;
	elapsedMs: number;
	msgsPerSec: number;
	diskBytes: { db: number; wal: number; shm: number; total: number };
};

const VOCAB = [
	"architecture", "snowflake", "storage", "compact", "index", "thread", "channel", "permission",
	"revision", "snapshot", "forward", "witness", "coverage", "consent", "timeline", "reading",
	"context", "query", "latency", "memory", "cluster", "journal", "gateway", "webhook",
	"prototype", "design", "instrument", "signal", "measure", "verify", "compare", "schema",
	"algebra", "forest", "citation", "packet", "budget", "stream", "binary", "columnar",
];

const URL_POOL = [
	"https://example.org/spec/data-shape",
	"https://example.org/essays/instruments",
	"https://example.net/notes/sqlite-layout",
	"https://example.com/paper/bitemporal",
	"https://example.org/guide/permissions",
	"https://example.net/blog/latency-numbers",
	"https://example.org/archive/chat-medium",
	"https://example.com/rfc/wire-events",
];

class Rng {
	private state: bigint;
	constructor(seed = 0x9e3779b97f4a7c15n) {
		this.state = seed === 0n ? 1n : seed;
	}
	next(): number {
		let x = this.state;
		x ^= x >> 12n;
		x ^= (x << 25n) & 0xffffffffffffffffn;
		x ^= x >> 27n;
		this.state = x;
		const prod = (x * 0x2545f4914f6cdd1dn) & 0xffffffffffffffffn;
		return Number(prod >> 11n) / 9007199254740992;
	}
	int(max: number): number {
		return Math.floor(this.next() * max);
	}
}

/** Deterministically populates a DiscordStore with a realistic multi-guild/thread/DM synthetic Discord corpus. */
export function generateSyntheticCorpus(store: DiscordStore, opts: GeneratorOptions): GeneratedManifest {
	const tStart = performance.now();
	const rng = new Rng(opts.seed ?? 0x20261226n);
	const totalMsgs = opts.messages;
	const numGuilds = opts.guilds ?? Math.max(1, Math.min(8, Math.ceil(totalMsgs / 500_000)));
	const channelsPerGuild = opts.channelsPerGuild ?? 24;
	const threadsPerChannel = opts.threadsPerChannel ?? 6;
	const numAuthors = opts.authors ?? Math.max(25, Math.min(2000, Math.ceil(totalMsgs / 500)));
	const numDms = opts.dms ?? 12;
	const batchSize = opts.batchSize ?? 25_000;

	const t0 = Date.UTC(2025, 0, 1, 0, 0, 0);
	const witness: Witness = { id: "synth:bot", kind: "bot_gateway", mode: "backfill" };

	const guilds: bigint[] = [];
	const channels: bigint[] = [];
	const threads: bigint[] = [];
	const dms: bigint[] = [];
	const authors: bigint[] = [];
	const containerToGuild = new Map<bigint, bigint | null>();

	const setupEvents: WireEvent[] = [];
	for (let a = 0; a < numAuthors; a++) {
		const uid = makeSnowflake(t0 - 86_400_000, a + 1);
		authors.push(uid);
		setupEvents.push({
			kind: "user_upsert",
			id: uid.toString(),
			username: `member_${a + 1}`,
			global_name: `Member ${a + 1}`,
			observed_at_ms: t0,
		});
	}

	let seqId = 1000;
	for (let g = 0; g < numGuilds; g++) {
		const gid = makeSnowflake(t0 - 3_600_000, seqId++);
		guilds.push(gid);
		setupEvents.push({ kind: "guild_upsert", id: gid.toString(), name: `Guild ${g + 1}`, owner_id: authors[0]!.toString(), observed_at_ms: t0 });
		const catId = makeSnowflake(t0 - 3_500_000, seqId++);
		setupEvents.push({ kind: "channel_upsert", id: catId.toString(), guild_id: gid.toString(), channel_type: ChannelType.GUILD_CATEGORY, name: "workspace", position: 0, observed_at_ms: t0 });

		const guildChannels: bigint[] = [];
		for (let c = 0; c < channelsPerGuild; c++) {
			const chId = makeSnowflake(t0 - 3_400_000 + c * 100, seqId++);
			const isForum = c % 8 === 7;
			channels.push(chId);
			guildChannels.push(chId);
			containerToGuild.set(chId, gid);
			setupEvents.push({
				kind: "channel_upsert",
				id: chId.toString(),
				guild_id: gid.toString(),
				channel_type: isForum ? ChannelType.GUILD_FORUM : ChannelType.GUILD_TEXT,
				parent_id: catId.toString(),
				name: isForum ? `forum-${c + 1}` : `channel-${c + 1}`,
				position: c,
				observed_at_ms: t0,
			});

			for (let th = 0; th < threadsPerChannel; th++) {
				const thId = makeSnowflake(t0 - 3_000_000 + (c * threadsPerChannel + th) * 10, seqId++);
				threads.push(thId);
				containerToGuild.set(thId, gid);
				setupEvents.push({
					kind: "channel_upsert",
					id: thId.toString(),
					guild_id: gid.toString(),
					channel_type: th === threadsPerChannel - 1 ? ChannelType.PRIVATE_THREAD : ChannelType.PUBLIC_THREAD,
					parent_id: chId.toString(),
					owner_id: authors[(c + th) % authors.length]!.toString(),
					name: `thread-${c + 1}-${th + 1}`,
					thread_metadata: { archived: th % 4 === 0, create_timestamp_ms: t0 },
					observed_at_ms: t0,
				});
			}
		}

		// Permission epoch + personal_manifest activation for each guild
		const roleId = makeSnowflake(t0 - 3_550_000, seqId++);
		setupEvents.push({
			kind: "permission_epoch",
			guild_id: gid.toString(),
			effective_at_ms: t0,
			complete: true,
			roles: [
				{ id: gid.toString(), name: "@everyone", permissions: (Perm.VIEW_CHANNEL | Perm.READ_MESSAGE_HISTORY).toString(), position: 0 },
				{ id: roleId.toString(), name: "core", permissions: (Perm.VIEW_CHANNEL | Perm.READ_MESSAGE_HISTORY | Perm.SEND_MESSAGES).toString(), position: 1 },
			],
			member_roles: authors.slice(0, Math.min(50, authors.length)).map((u, idx) => ({
				user_id: u.toString(),
				role_ids: idx % 2 === 0 ? [roleId.toString()] : [],
				present: true,
			})),
			channel_overwrites: [{
				channel_id: guildChannels[guildChannels.length - 1]!.toString(),
				overwrites: [
					{ target_id: gid.toString(), target_type: "role", allow: "0", deny: Perm.VIEW_CHANNEL.toString() },
					{ target_id: roleId.toString(), target_type: "role", allow: Perm.VIEW_CHANNEL.toString(), deny: "0" },
				],
			}],
			observed_at_ms: t0,
		});
		setupEvents.push({
			kind: "consent_change",
			guild_id: gid.toString(),
			action: "server_activated",
			reason: "personal_manifest",
			observed_at_ms: t0,
		});
	}

	for (let d = 0; d < numDms; d++) {
		const dmId = makeSnowflake(t0 - 2_000_000 + d * 100, seqId++);
		dms.push(dmId);
		containerToGuild.set(dmId, null);
		const isGroup = d % 4 === 3;
		setupEvents.push({
			kind: "channel_upsert",
			id: dmId.toString(),
			guild_id: null,
			channel_type: isGroup ? ChannelType.GROUP_DM : ChannelType.DM,
			name: isGroup ? `group-${d + 1}` : null,
			recipients: isGroup
				? [authors[0]!.toString(), authors[(d % (authors.length - 1)) + 1]!.toString(), authors[((d + 1) % (authors.length - 1)) + 1]!.toString()]
				: [authors[0]!.toString(), authors[(d % (authors.length - 1)) + 1]!.toString()],
			observed_at_ms: t0,
		});
	}

	store.ingestBatch({ schema: WIRE_SCHEMA, witness, events: setupEvents }, { skipValidation: true });

	// All containers weighted so hotChannelId & hotThreadId have rich density (like real Discord servers)
	const allContainers = [...channels, ...threads, ...dms];
	const hotChannelId = channels[0]!;
	const hotThreadId = threads[0]!;
	const withdrawAuthorId = authors[authors.length - 1]!;
	const withdrawGuildId = guilds[0]!;
	const withdrawCanaryToken = "synthwithdrawcanary99421";
	const sampleSearchTerm = "bitemporal";

	const recentByContainer = new Map<bigint, bigint>();
	let sampleMessageId = 0n;
	let sampleMessageChannelId = hotThreadId;

	// Spread messages over ~1 year (31_536_000_000 ms)
	const spanMs = 31_536_000_000;
	const msStep = spanMs / Math.max(1, totalMsgs);

	let written = 0;
	while (written < totalMsgs) {
		const count = Math.min(batchSize, totalMsgs - written);
		const events: WireEvent[] = [];

		for (let i = 0; i < count; i++) {
			const idx = written + i;
			const ts = Math.trunc(t0 + idx * msStep);
			const msgId = makeSnowflake(ts, idx & 0xfff);

			// Zipf-ish container selection: 3% hotChannel, 1.5% hotThread, rest across all containers
			const rCont = rng.next();
			let chId: bigint;
			if (rCont < 0.03) chId = hotChannelId;
			else if (rCont < 0.045) chId = hotThreadId;
			else chId = allContainers[rng.int(allContainers.length)]!;
			const guildId = containerToGuild.get(chId) ?? null;

			// Author selection (author 0 posts ~12%, withdrawAuthor posts ~0.5% in guild 0)
			let authorId: bigint;
			if (guildId === withdrawGuildId && idx % 200 === 199) {
				authorId = withdrawAuthorId;
			} else if (rng.next() < 0.12) {
				authorId = authors[0]!;
			} else {
				authorId = authors[rng.int(authors.length - 1)]!;
			}

			// Realistic short-to-medium chat message text (6–24 words)
			const wCount = 6 + rng.int(18);
			const words: string[] = [];
			for (let w = 0; w < wCount; w++) words.push(VOCAB[rng.int(VOCAB.length)]!);
			if (idx % 2000 === 42) words.push(sampleSearchTerm);
			if (authorId === withdrawAuthorId) words.push(withdrawCanaryToken);
			let content = words.join(" ");

			// ~10% contain a canonical URL from URL_POOL (or unique URL)
			if (idx % 10 === 0) {
				const url = idx % 50 === 0 ? URL_POOL[idx % URL_POOL.length]! : `https://example.org/p/${idx % 5000}`;
				content += ` ${url}`;
			}

			// ~15% reply to recent message in same container
			const prevInCh = recentByContainer.get(chId);
			const isReply = prevInCh !== undefined && rng.next() < 0.15;
			const isForward = !isReply && prevInCh !== undefined && rng.next() < 0.01;
			const isPinned = rng.next() < 0.004;

			const attachments = rng.next() < 0.08
				? [{ id: makeSnowflake(ts, (idx & 0xfff) ^ 0x555).toString(), filename: `note_${idx}.png`, content_type: "image/png", size: 24_000 + rng.int(400_000) }]
				: undefined;

			events.push({
				kind: "message_upsert",
				id: msgId.toString(),
				channel_id: chId.toString(),
				guild_id: guildId !== null ? guildId.toString() : null,
				author_id: authorId.toString(),
				message_type: isReply ? MessageType.REPLY : MessageType.DEFAULT,
				flags: isForward ? MessageFlags.HAS_SNAPSHOT : 0,
				sent_at_ms: ts,
				content,
				pinned: isPinned,
				...(isReply ? { reference: { kind: "reply", guild_id: guildId?.toString() ?? null, channel_id: chId.toString(), message_id: prevInCh!.toString() } } : {}),
				...(isForward ? {
					reference: { kind: "forward", guild_id: guildId?.toString() ?? null, channel_id: chId.toString(), message_id: prevInCh!.toString() },
					snapshots: [{ index: 0, origin_guild_id: guildId?.toString() ?? null, origin_channel_id: chId.toString(), origin_message_id: prevInCh!.toString(), origin_author_id: authorId.toString(), content: `forwarded ${words.slice(0, 6).join(" ")}` }],
				} : {}),
				...(attachments ? { attachments } : {}),
				observed_at_ms: ts,
			});

			// ~4% edited once shortly after
			if (rng.next() < 0.04) {
				events.push({
					kind: "message_patch",
					id: msgId.toString(),
					channel_id: chId.toString(),
					guild_id: guildId !== null ? guildId.toString() : null,
					content: `${content} (edited)`,
					edited_at_ms: ts + 15_000,
					observed_at_ms: ts + 15_000,
				});
			}

			// Pick a mid-corpus message in hotThreadId as our sample openAround target
			if (sampleMessageId === 0n && chId === hotThreadId && idx > totalMsgs * 0.5) {
				sampleMessageId = msgId;
				sampleMessageChannelId = chId;
			}
			recentByContainer.set(chId, msgId);
		}

		store.ingestBatch({ schema: WIRE_SCHEMA, witness, events }, { skipValidation: true });
		written += count;
		if (opts.onProgress) opts.onProgress(written, totalMsgs, performance.now() - tStart);
	}

	store.checkpoint();
	const elapsedMs = performance.now() - tStart;
	return {
		messages: totalMsgs,
		guilds,
		channels,
		threads,
		dms,
		authors,
		hotChannelId,
		hotThreadId,
		sampleMessageId: sampleMessageId || recentByContainer.get(hotThreadId) || recentByContainer.get(hotChannelId)!,
		sampleMessageChannelId,
		sampleAuthorId: authors[0]!,
		sampleUrl: URL_POOL[0]!,
		sampleSearchTerm,
		withdrawAuthorId,
		withdrawGuildId,
		withdrawCanaryToken,
		elapsedMs: Number(elapsedMs.toFixed(1)),
		msgsPerSec: Math.round(totalMsgs / (elapsedMs / 1000)),
		diskBytes: store.diskFootprintBytes(),
	};
}
