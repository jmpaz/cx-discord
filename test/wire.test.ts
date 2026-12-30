import { describe, expect, test } from "bun:test";
import {
	ChannelType,
	containerNoun,
	discordJumpUrl,
	extractDiscordCitations,
	makeSnowflake,
	msToMaxSnowflake,
	msToMinSnowflake,
	parseDiscordRef,
	parseSnowflake,
	snowflakeToMs,
} from "../src/snowflake.ts";
import { canonicalUrl, extractUrlsFromText, isDiscordMediaHost, stripDiscordCdnQuery } from "../src/url.ts";
import { canonicalEmojiKey, parseEmojiKey, parseNdjsonWire, validateWireBatch, WIRE_SCHEMA } from "../src/wire.ts";

describe("snowflake & ref semantics", () => {
	test("preserves exact 64-bit snowflake precision above 2^53", () => {
		const raw = "1400000000000000011";
		const id = parseSnowflake(raw);
		expect(id.toString()).toBe(raw);
		expect(Number(id).toString()).not.toBe(raw); // JS float64 rounds this!

		const t = Date.UTC(2026, 5, 15, 12, 30, 45, 123);
		const made = makeSnowflake(t, 42, 7);
		expect(snowflakeToMs(made)).toBe(t);
		expect(made >= msToMinSnowflake(t)).toBeTrue();
		expect(made <= msToMaxSnowflake(t)).toBeTrue();
	});

	test("snowflake bounds agree with the signed storage range", () => {
		const maximum = (1n << 63n) - 1n;
		const lastMs = snowflakeToMs(maximum);
		expect(parseSnowflake(String(maximum))).toBe(maximum);
		expect(msToMaxSnowflake(lastMs)).toBe(maximum);
		expect(parseSnowflake(makeSnowflake(lastMs, 4095, 1023))).toBe(maximum);
		expect(() => parseSnowflake(String(maximum + 1n))).toThrow();
		expect(() => parseSnowflake(-1n)).toThrow();
	});

	test("parses all canonical Discord refs and web URLs into one container ID space", () => {
		expect(parseDiscordRef("discord:guild:100")).toEqual({ kind: "guild", guildId: 100n });
		expect(parseDiscordRef("discord:channel:200")).toEqual({ kind: "container", hint: "channel", channelId: 200n });
		expect(parseDiscordRef("discord:thread:200")).toEqual({ kind: "container", hint: "thread", channelId: 200n });
		expect(parseDiscordRef("discord:dm:300")).toEqual({ kind: "container", hint: "dm", channelId: 300n });
		expect(parseDiscordRef("discord:message:200:5001")).toEqual({ kind: "message", channelId: 200n, messageId: 5001n });
		expect(parseDiscordRef("discord:attachment:200:5001:9001")).toEqual({ kind: "attachment", channelId: 200n, messageId: 5001n, attachmentId: 9001n });
		expect(parseDiscordRef("https://discord.com/channels/@me/300/5001")).toEqual({ kind: "message", guildId: null, channelId: 300n, messageId: 5001n });
		expect(parseDiscordRef("https://canary.discord.com/channels/100/200/5001?attachment-id=9001")).toEqual({
			kind: "attachment",
			guildId: 100n,
			channelId: 200n,
			messageId: 5001n,
			attachmentId: 9001n,
		});
		expect(discordJumpUrl(null, 300n, 5001n)).toBe("https://discord.com/channels/@me/300/5001");
		expect(containerNoun(ChannelType.PUBLIC_THREAD, ChannelType.GUILD_FORUM)).toBe("forum post");
		expect(containerNoun(ChannelType.PUBLIC_THREAD, ChannelType.GUILD_TEXT)).toBe("thread");
		expect(containerNoun(ChannelType.GROUP_DM)).toBe("group DM");
	});

	test("extracts intra-Discord citations from text", () => {
		const c = extractDiscordCitations("see https://discord.com/channels/100/200/5001 and https://discord.com/channels/@me/300/5002");
		expect(c).toHaveLength(2);
		expect(c[0]).toMatchObject({ guildId: 100n, channelId: 200n, messageId: 5001n });
		expect(c[1]).toMatchObject({ guildId: null, channelId: 300n, messageId: 5002n });
	});
});

describe("URL canonicalization", () => {
	test("strips tracking params, normalizes hosts, excludes Discord media CDN", () => {
		expect(canonicalUrl("https://www.example.org/essay/index.html?utm_source=x&id=7#sec2")).toEqual({
			key: "https://example.org/essay?id=7",
			part: "#sec2",
			spelling: "https://www.example.org/essay/index.html?utm_source=x&id=7#sec2",
		});
		expect(canonicalUrl("https://open.substack.com/pub/writer/p/note-one/comments")).toEqual({
			key: "https://writer.substack.com/p/note-one",
			part: "#comments",
			spelling: "https://open.substack.com/pub/writer/p/note-one/comments",
		});
		expect(isDiscordMediaHost("https://cdn.discordapp.com/attachments/1/2/pic.png?ex=abc")).toBeTrue();
		expect(stripDiscordCdnQuery("https://cdn.discordapp.com/attachments/1/2/pic.png?ex=abc&hm=def")).toBe("https://cdn.discordapp.com/attachments/1/2/pic.png");
		const extracted = extractUrlsFromText("check https://example.org/post?utm_medium=chat and https://cdn.discordapp.com/attachments/1/2/a.png.");
		expect(extracted).toHaveLength(1);
		expect(extracted[0]!.key).toBe("https://example.org/post");
	});
});

describe("discord-shape/v1 wire validation", () => {
	test("validates multi-witness batch and enforces DM/guild and timezone invariants", () => {
		const valid = validateWireBatch({
			schema: WIRE_SCHEMA,
			witness: { id: "vesktop:laptop:7001", kind: "client_vesktop", account_id: "7001", mode: "live" },
			events: [
				{
					kind: "channel_upsert",
					id: "3001",
					guild_id: null,
					channel_type: ChannelType.DM,
					recipients: ["7002"],
					observed_at_ms: "2026-06-01T10:00:00Z",
				},
				{
					kind: "message_upsert",
					id: makeSnowflake(Date.UTC(2026, 5, 1, 10, 0, 0)).toString(),
					channel_id: "3001",
					guild_id: null,
					author_id: "7002",
					message_type: 0,
					content: "hello from DM",
					observed_at_ms: Date.UTC(2026, 5, 1, 10, 0, 1),
				},
			],
		});
		expect(valid.events).toHaveLength(2);
		expect(canonicalEmojiKey({ name: "👍" })).toBe("unicode:👍");
		expect(parseEmojiKey(canonicalEmojiKey({ id: "9001", name: "spark", animated: true }))).toEqual({
			id: "9001",
			name: "spark",
			animated: true,
		});

		// Rejects DM and Group DM with non-null guild_id, and guild channel with null guild_id
		expect(() =>
			validateWireBatch({
				schema: WIRE_SCHEMA,
				witness: { id: "w", kind: "client_vesktop", mode: "live" },
				events: [{ kind: "channel_upsert", id: "3001", guild_id: "100", channel_type: ChannelType.DM, observed_at_ms: 1000 }],
			}),
		).toThrow();
		expect(() =>
			validateWireBatch({
				schema: WIRE_SCHEMA,
				witness: { id: "w", kind: "client_vesktop", mode: "live" },
				events: [{ kind: "channel_upsert", id: "3002", guild_id: "100", channel_type: ChannelType.GROUP_DM, observed_at_ms: 1000 }],
			}),
		).toThrow();
		expect(() =>
			validateWireBatch({
				schema: WIRE_SCHEMA,
				witness: { id: "w", kind: "bot_gateway", mode: "live" },
				events: [{ kind: "channel_upsert", id: "2001", guild_id: null, channel_type: ChannelType.GUILD_TEXT, observed_at_ms: 1000 }],
			}),
		).toThrow();

		// Rejects naive timestamp without timezone
		expect(() =>
			validateWireBatch({
				schema: WIRE_SCHEMA,
				witness: { id: "w", kind: "bot_gateway", mode: "live" },
				events: [{ kind: "guild_upsert", id: "100", name: "Studio", observed_at_ms: "2026-06-01T10:00:00" }],
			}),
		).toThrow();

		// Parses NDJSON stream
		const ndjson = parseNdjsonWire(JSON.stringify(valid) + "\n\n" + JSON.stringify(valid));
		expect(ndjson).toHaveLength(2);
	});
});
