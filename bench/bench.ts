import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { ColumnarIndex, computeChannelPulse, selectForDecisionModel } from "../src/later/columns.ts";
import { whoCouldSeeThen } from "../src/permissions.ts";
import {
	byPerson,
	createManifestOwnerGrant,
	createManifestOwnerReadContext,
	createStrictReadContext,
	listPlaces,
	openAround,
	readContainer,
	search,
	whatChangedSince,
	whatHoldsLink,
} from "../src/query.ts";
import { makeSnowflake } from "../src/snowflake.ts";
import { DiscordStore } from "../src/store.ts";
import { WIRE_SCHEMA } from "../src/wire.ts";
import { generateSyntheticCorpus } from "./generate.ts";

type IoCounters = { rchar: number; syscr: number; readBytes: number };

function readIo(): IoCounters | null {
	try {
		const txt = readFileSync("/proc/self/io", "utf8");
		const map: Record<string, number> = {};
		for (const line of txt.trim().split("\n")) {
			const [k, v] = line.split(":");
			if (k && v?.trim() && Number.isFinite(Number(v))) map[k.trim()] = Number(v);
		}
		const { rchar, syscr, read_bytes: readBytes } = map;
		if (rchar === undefined || syscr === undefined || readBytes === undefined) return null;
		return { rchar, syscr, readBytes };
	} catch {
		return null;
	}
}

function summarize(samples: number[]) {
	const s = [...samples].sort((a, b) => a - b);
	const nearestRank = (p: number) => s[Math.ceil(p * s.length) - 1]!;
	return {
		n: s.length,
		samples_ms: samples,
		min_ms: Number(s[0]!.toFixed(3)),
		p50_ms: Number(nearestRank(0.5).toFixed(3)),
		p95_ms: Number(nearestRank(0.95).toFixed(3)),
		max_ms: Number(s[s.length - 1]!.toFixed(3)),
	};
}

function measureOp(
	name: string,
	dbPath: string,
	runs: number,
	fn: (store: DiscordStore) => Record<string, unknown>,
) {
	const coldTimes: number[] = [];
	let coldReadUnits: number | null = null;
	let coldSyscr: number | null = null;
	let coldReadBytes: number | null = null;
	let meta: Record<string, unknown> = {};

	const coldRuns = Math.max(3, Math.min(runs, 5));
	for (let i = 0; i < coldRuns; i++) {
		const st = new DiscordStore(dbPath, { readonly: true, cacheSizeKb: 16384 });
		const io0 = i === 0 ? readIo() : null;
		const t0 = performance.now();
		meta = fn(st);
		const dt = performance.now() - t0;
		const io1 = i === 0 ? readIo() : null;
		st.close();
		coldTimes.push(dt);
		if (io0 && io1) {
			coldReadUnits = Number(((io1.rchar - io0.rchar) / 4096).toFixed(1));
			coldSyscr = io1.syscr - io0.syscr;
			coldReadBytes = io1.readBytes - io0.readBytes;
		}
	}

	const warmStore = new DiscordStore(dbPath, { readonly: true, cacheSizeKb: 16384 });
	fn(warmStore); // prime
	const warmTimes: number[] = [];
	const ioW0 = readIo();
	for (let i = 0; i < runs; i++) {
		const t0 = performance.now();
		meta = fn(warmStore);
		warmTimes.push(performance.now() - t0);
	}
	const ioW1 = readIo();
	warmStore.close();

	const cold = summarize(coldTimes);
	const warm = summarize(warmTimes);
	const warmReadUnits = ioW0 && ioW1 ? Number(((ioW1.rchar - ioW0.rchar) / 4096 / runs).toFixed(2)) : null;
	const row = { name, cold, warm, pages_4k_cold: coldReadUnits, syscr_cold: coldSyscr, disk_read_bytes_cold: coldReadBytes, pages_4k_warm: warmReadUnits, meta };
	console.log(
		`${name.padEnd(28)} cold_p50=${String(cold.p50_ms).padStart(8)}ms (${String(coldReadUnits ?? "n/a").padStart(6)} × 4 KiB read)  warm_p50=${String(warm.p50_ms).padStart(7)}ms  ${JSON.stringify(meta)}`,
	);
	return row;
}

async function main() {
	const args = process.argv.slice(2);
	const countArg = args.find((a) => a.startsWith("--messages="))?.split("=")[1];
	const messages = countArg ? Number(countArg) : 100_000;
	const keepDir = args.includes("--keep");
	const runs = messages >= 1_000_000 ? 5 : 9;

	const dir = mkdtempSync(join(os.tmpdir(), `cx-discord-bench-${messages}-`));
	const dbPath = join(dir, "discord.db");
	const colsPath = join(dir, "discord.cols");

	console.log(`=== cx-discord scale benchmark (N = ${messages.toLocaleString()} messages) ===`);
	console.log("Env:", JSON.stringify({
		loadavg: os.loadavg().map((n) => Number(n.toFixed(2))),
		freemem_mb: Math.round(os.freemem() / 1048576),
		rss_mb: Math.round(process.memoryUsage().rss / 1048576),
	}));

	try {
		const store = new DiscordStore(dbPath, { cacheSizeKb: messages >= 1_000_000 ? 131072 : 32768 });
		const manifest = generateSyntheticCorpus(store, {
			messages,
			onProgress: (w, t, ms) => {
				if (t >= 500_000 && (w % 250_000 === 0 || w === t)) {
					console.log(`  generated ${w.toLocaleString()}/${t.toLocaleString()} in ${(ms / 1000).toFixed(1)}s (${Math.round(w / (ms / 1000)).toLocaleString()} msg/s, rss=${Math.round(process.memoryUsage().rss / 1048576)}MB)`);
				}
			},
		});

		const bytesPerMsg = Number((manifest.diskBytes.total / messages).toFixed(1));
		console.log(`Ingest: ${manifest.elapsedMs}ms (${manifest.msgsPerSec.toLocaleString()} msg/s), disk=${(manifest.diskBytes.total / 1048576).toFixed(2)} MB (${bytesPerMsg} B/msg), rss=${Math.round(process.memoryUsage().rss / 1048576)} MB`);

		// Build standalone [LATER] 32B columnar index
		const cols = new ColumnarIndex(colsPath);
		const tCol0 = performance.now();
		const colSlots = cols.buildFromStore(store);
		const colBuildMs = Number((performance.now() - tCol0).toFixed(1));
		console.log(`Columnar [LATER] build: ${colSlots.toLocaleString()} slots in ${colBuildMs}ms (${(cols.byteSize() / 1048576).toFixed(2)} MB, 32 B/msg)`);

		const latestSeq = store.db.query<{ s: bigint }, []>("SELECT MAX(seq) AS s FROM change_log").get()!.s;
		const sinceSeq = latestSeq > 500n ? latestSeq - 500n : 0n;
		store.close();

		const benchCtx = createManifestOwnerReadContext({
			grant: createManifestOwnerGrant("bench-synthetic"),
			principalUserId: manifest.sampleAuthorId,
			allowedGuilds: new Set(manifest.guilds),
			allowDms: true,
			enforcePermissions: false,
		});

		const results = [];
		results.push(measureOp("1. listPlaces", dbPath, runs, (st) => {
			const places = listPlaces(st, benchCtx, { limit: 500 });
			return { places: places.length };
		}));
		results.push(measureOp("2. readContainer(200)", dbPath, runs, (st) => {
			const page = readContainer(st, benchCtx, manifest.hotChannelId, { order: "oldest", limit: 200 })!;
			return { msgs: page.messages.length, total: page.total };
		}));
		results.push(measureOp("3. openAround(±3)", dbPath, runs, (st) => {
			const res = openAround(st, benchCtx, manifest.sampleMessageChannelId, manifest.sampleMessageId, { before: 3, after: 3 })!;
			return { before: res.before.length, after: res.after.length, replies: res.repliesTotal };
		}));
		results.push(measureOp("4. byPerson(200)", dbPath, runs, (st) => {
			const res = byPerson(st, benchCtx, manifest.sampleAuthorId, { limit: 200 });
			return { msgs: res.messages.length, total: res.total };
		}));
		results.push(measureOp("5. whatHoldsLink", dbPath, runs, (st) => {
			const res = whatHoldsLink(st, benchCtx, manifest.sampleUrl, { limit: 100 });
			return { holders: res.holders.length, total: res.total };
		}));
		results.push(measureOp("6. whatChangedSince(500)", dbPath, runs, (st) => {
			const res = whatChangedSince(st, benchCtx, { seq: sinceSeq }, { limit: 500 });
			return { changes: res.entries.length };
		}));
		results.push(measureOp("7. whoCouldSeeThen", dbPath, runs, (st) => {
			const res = whoCouldSeeThen(st, manifest.hotChannelId, Date.UTC(2025, 6, 1));
			return { basis: res.basis, readers: res.readableUserIds.length };
		}));
		results.push(measureOp("8. search(FTS5)", dbPath, runs, (st) => {
			const res = search(st, benchCtx, manifest.sampleSearchTerm, { limit: 50 });
			return { hits: res.hits.length };
		}));

		// [LATER] Columnar scan + decision-model bounded batch
		const roStore = new DiscordStore(dbPath, { readonly: true });
		const tPulse0 = performance.now();
		const pulse = computeChannelPulse(roStore, cols, benchCtx);
		const pulseMs = Number((performance.now() - tPulse0).toFixed(2));
		const tDec0 = performance.now();
		const decision = selectForDecisionModel(
			roStore,
			cols,
			benchCtx,
			(f) => (f.hasUrl ? 10 : 0) + (f.pinned ? 20 : 0) + (f.hasReply ? 3 : 0) + Math.min(5, f.wordCount * 0.1),
			{ maxMessages: 50, maxWords: 1200, minScore: 10 },
		);
		const decisionMs = Number((performance.now() - tDec0).toFixed(2));
		roStore.close();
		console.log(`9a. [LATER] channelPulse(${messages.toLocaleString()})   ${pulseMs}ms  channels=${pulse.length}`);
		console.log(`9b. [LATER] decisionModel(${messages.toLocaleString()})  ${decisionMs}ms  scanned=${decision.scannedVisible.toLocaleString()} selected=${decision.selected.length} words=${decision.totalWords}`);

		// 9c. Strict-mode (enforcePermissions: true, active shared guild, 50% sharing authors)
		const strictPrepStore = new DiscordStore(dbPath, { cacheSizeKb: 32768 });
		const tStrictPrep = Date.UTC(2026, 0, 1);
		const sharedAuthors = manifest.authors.slice(0, Math.ceil(manifest.authors.length / 2));
		const channelsByGuild = new Map<bigint, string[]>();
		for (const row of strictPrepStore.db.query<{ channel_id: bigint; guild_id: bigint }, []>(
			"SELECT channel_id, guild_id FROM channels WHERE guild_id IS NOT NULL AND channel_type NOT IN (4, 10, 11, 12)",
		).all()) {
			let arr = channelsByGuild.get(row.guild_id);
			if (!arr) channelsByGuild.set(row.guild_id, arr = []);
			arr.push(row.channel_id.toString());
		}
		const strictEvents = [];
		for (const [gid, chIds] of channelsByGuild) {
			strictEvents.push({
				kind: "consent_change" as const,
				guild_id: gid.toString(),
				action: "server_activated" as const,
				confirmed_channel_ids: chIds,
				observed_at_ms: tStrictPrep,
			});
			for (const uid of sharedAuthors) {
				strictEvents.push({
					kind: "consent_change" as const,
					guild_id: gid.toString(),
					action: "member_shared" as const,
					user_id: uid.toString(),
					confirmed_channel_ids: chIds,
					observed_at_ms: tStrictPrep + 1,
				});
			}
		}
		strictPrepStore.ingestBatch(
			{ schema: WIRE_SCHEMA, witness: { id: "synth:bot", kind: "bot_gateway", mode: "live" }, events: strictEvents },
			{ skipValidation: true },
		);
		strictPrepStore.checkpoint();
		const strictSampleRow = strictPrepStore.db.query<{ message_id: bigint }, [bigint, bigint]>(
			"SELECT message_id FROM messages WHERE channel_id = ? AND state = 0 AND author_id = ? ORDER BY message_id ASC LIMIT 1 OFFSET 10",
		).get(manifest.hotChannelId, manifest.sampleAuthorId);
		const strictSampleId = strictSampleRow?.message_id ?? manifest.sampleMessageId;
		const strictSampleCh = strictSampleRow ? manifest.hotChannelId : manifest.sampleMessageChannelId;
		strictPrepStore.close();

		const strictCtx = createStrictReadContext({
			principalUserId: manifest.sampleAuthorId,
			allowedGuilds: new Set(manifest.guilds),
			allowDms: false,
			atMs: Date.UTC(2025, 6, 1),
		});

		console.log("--- strict mode (enforcePermissions: true, active shared guilds, 50% sharing) ---");
		const strictResults = [];
		strictResults.push(measureOp("strict 1. listPlaces", dbPath, runs, (st) => {
			const places = listPlaces(st, strictCtx, { limit: 500 });
			return { places: places.length };
		}));
		strictResults.push(measureOp("strict 2. readContainer(200)", dbPath, runs, (st) => {
			const page = readContainer(st, strictCtx, manifest.hotChannelId, { order: "oldest", limit: 200 })!;
			return { msgs: page.messages.length, total: page.total };
		}));
		strictResults.push(measureOp("strict 3. openAround(±3)", dbPath, runs, (st) => {
			const res = openAround(st, strictCtx, strictSampleCh, strictSampleId, { before: 3, after: 3 })!;
			return { before: res.before.length, after: res.after.length, replies: res.repliesTotal };
		}));
		strictResults.push(measureOp("strict 4. byPerson(200)", dbPath, runs, (st) => {
			const res = byPerson(st, strictCtx, manifest.sampleAuthorId, { limit: 200 });
			return { msgs: res.messages.length, total: res.total };
		}));
		strictResults.push(measureOp("strict 5. whatHoldsLink", dbPath, runs, (st) => {
			const res = whatHoldsLink(st, strictCtx, manifest.sampleUrl, { limit: 100 });
			return { holders: res.holders.length, total: res.total };
		}));
		strictResults.push(measureOp("strict 6. whatChangedSince", dbPath, runs, (st) => {
			const res = whatChangedSince(st, strictCtx, { seq: sinceSeq }, { limit: 500 });
			return { changes: res.entries.length };
		}));
		strictResults.push(measureOp("strict 8. search(FTS5)", dbPath, runs, (st) => {
			const res = search(st, strictCtx, manifest.sampleSearchTerm, { limit: 50 });
			return { hits: res.hits.length };
		}));

		// 9d. Ordinary single message_delete latency (no-op + real, steady-state p50 across 5 deletes — must stay O(1) without O(corpus) FTS5 optimize)
		const delStore = new DiscordStore(dbPath);
		const delWitness = { id: "synth:bot", kind: "bot_gateway" as const, mode: "live" as const };
		const liveTargets = delStore.db.query<{ channel_id: bigint; message_id: bigint; guild_id: bigint | null }, [bigint]>(
			"SELECT channel_id, message_id, guild_id FROM messages WHERE state = 0 AND author_id != ? LIMIT 6 OFFSET 500",
		).all(manifest.withdrawAuthorId);
		// Prime WAL handle allocation with one message_delete before measuring steady-state p50
		if (liveTargets.length > 0) {
			const prime = liveTargets[0]!;
			delStore.ingestBatch({
				schema: WIRE_SCHEMA,
				witness: delWitness,
				events: [{ kind: "message_delete", channel_id: prime.channel_id.toString(), guild_id: prime.guild_id?.toString() ?? null, message_ids: [prime.message_id.toString()], observed_at_ms: tStrictPrep + 8_999_000 }],
			});
		}
		const noopTimes: number[] = [];
		let noopDeletedTotal = 0;
		for (let i = 0; i < 5; i++) {
			const t0 = performance.now();
			const rec = delStore.ingestBatch({
				schema: WIRE_SCHEMA,
				witness: delWitness,
				events: [{ kind: "message_delete", channel_id: manifest.hotChannelId.toString(), guild_id: manifest.guilds[0]!.toString(), message_ids: [makeSnowflake(tStrictPrep + 9_000_000 + i, 99).toString()], observed_at_ms: tStrictPrep + 9_000_000 + i }],
			});
			noopTimes.push(performance.now() - t0);
			noopDeletedTotal += rec.messagesDeleted;
		}
		const realTimes: number[] = [];
		let realDeletedTotal = 0;
		for (const target of liveTargets.slice(1, 6)) {
			const t0 = performance.now();
			const rec = delStore.ingestBatch({
				schema: WIRE_SCHEMA,
				witness: delWitness,
				events: [{ kind: "message_delete", channel_id: target.channel_id.toString(), guild_id: target.guild_id?.toString() ?? null, message_ids: [target.message_id.toString()], observed_at_ms: tStrictPrep + 9_000_100 }],
			});
			realTimes.push(performance.now() - t0);
			realDeletedTotal += rec.messagesDeleted;
		}
		const noopDelStats = summarize(noopTimes);
		const realDelStats = summarize(realTimes);
		delStore.close();
		console.log(`9d. single message_delete    noop_p50=${noopDelStats.p50_ms}ms (deleted=${noopDeletedTotal})  real_p50=${realDelStats.p50_ms}ms (deleted=${realDeletedTotal})`);

		// 10. Real physical withdrawal + hostile raw-disk canary scan at full scale!
		const rwStore = new DiscordStore(dbPath);
		const tW0 = performance.now();
		const withdrawnCount = rwStore.withdrawAuthor(manifest.withdrawGuildId, manifest.withdrawAuthorId);
		const withdrawMs = Number((performance.now() - tW0).toFixed(2));
		rwStore.close();

		// Scan every byte of db/wal/shm in 8 MB chunks (bounded RAM even at 10M msgs!)
		let rawCanaryHits = 0;
		const needle = Buffer.from(manifest.withdrawCanaryToken, "utf8");
		for (const f of readdirSync(dir)) {
			if (f.endsWith(".cols")) continue;
			const file = Bun.file(join(dir, f));
			const size = file.size;
			const chunkSize = 8 * 1024 * 1024;
			for (let off = 0; off < size; off += chunkSize - needle.length) {
				const slice = Buffer.from(await file.slice(off, Math.min(size, off + chunkSize)).arrayBuffer());
				if (slice.includes(needle)) rawCanaryHits++;
			}
		}
		console.log(`10. withdrawAuthor(${withdrawnCount} msgs)    ${withdrawMs}ms  raw_disk_canary_hits=${rawCanaryHits}`);

		const outJson = {
			messages,
			measurement: {
				percentile: "nearest-rank",
				peak_rss_mb: "process peak resident memory in MiB through the end of measurement",
				pages_4k_cold: "first fresh connection, process rchar / 4096",
				pages_4k_warm: "mean on reused connection, process rchar / 4096",
			},
			ingest_ms: manifest.elapsedMs,
			msgs_per_sec: manifest.msgsPerSec,
			disk_bytes: manifest.diskBytes,
			bytes_per_msg: bytesPerMsg,
			columnar_build_ms: colBuildMs,
			columnar_bytes: cols.byteSize(),
			results,
			strict_results: strictResults,
			single_delete: { noop: noopDelStats, noop_deleted: noopDeletedTotal, real: realDelStats, real_deleted: realDeletedTotal },
			later: { pulse_ms: pulseMs, pulse_channels: pulse.length, decision_ms: decisionMs, decision_scanned: decision.scannedVisible, decision_selected: decision.selected.length },
			withdraw: { withdrawn_msgs: withdrawnCount, withdraw_ms: withdrawMs, raw_disk_canary_hits: rawCanaryHits },
			peak_rss_mb: Math.round(process.resourceUsage().maxRSS / 1024),
		};

		const outPath = args.find((a) => a.startsWith("--out="))?.split("=")[1];
		if (outPath) await Bun.write(outPath, JSON.stringify(outJson, null, 2));
	} finally {
		if (!keepDir) rmSync(dir, { recursive: true, force: true });
	}
}

if (import.meta.main) {
	main().catch((err) => {
		console.error(err);
		process.exit(1);
	});
}
