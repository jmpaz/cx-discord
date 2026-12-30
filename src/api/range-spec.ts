import { parseDiscordRef, parseSnowflake, type Snowflake } from "../snowflake.ts";

export type ParsedRangeSpec =
	| { kind: "message_range"; guildId: Snowflake | null; channelId: Snowflake; startId: Snowflake; endId: Snowflake }
	| { kind: "single_message"; guildId: Snowflake | null; channelId: Snowflake; messageId: Snowflake }
	| { kind: "container"; guildId: Snowflake | null; channelId: Snowflake }
	| { kind: "guild"; guildId: Snowflake };

const RAW_ID_RE = /^[0-9]{1,20}$/;

export function parseRangeSpec(raw: string, defaultChannelId?: Snowflake): ParsedRangeSpec {
	const input = raw.trim();
	if (!input) throw new Error("Empty range specification");

	const dots = input.indexOf("..");
	if (dots !== -1) {
		const leftRaw = input.slice(0, dots).trim();
		const rightRaw = input.slice(dots + 2).trim();
		if (!leftRaw || !rightRaw) throw new Error(`Invalid range "${input}": both start and end are required`);

		const leftRef = parseDiscordRef(leftRaw);
		const rightRef = parseDiscordRef(rightRaw);

		if (leftRef?.kind === "message" && rightRef?.kind === "message") {
			if (leftRef.channelId !== rightRef.channelId) {
				throw new Error("Range endpoints must be in the same channel or thread");
			}
			const [low, high] =
				leftRef.messageId <= rightRef.messageId
					? [leftRef.messageId, rightRef.messageId]
					: [rightRef.messageId, leftRef.messageId];
			return {
				kind: "message_range",
				guildId: leftRef.guildId ? leftRef.guildId.toString() : rightRef.guildId ? rightRef.guildId.toString() : null,
				channelId: leftRef.channelId.toString(),
				startId: low.toString(),
				endId: high.toString(),
			};
		}

		if (RAW_ID_RE.test(leftRaw) && RAW_ID_RE.test(rightRaw)) {
			if (!defaultChannelId) {
				throw new Error("Bare snowflake range requires a channel_id context");
			}
			const a = parseSnowflake(leftRaw);
			const b = parseSnowflake(rightRaw);
			const [low, high] = a <= b ? [a, b] : [b, a];
			return {
				kind: "message_range",
				guildId: null,
				channelId: parseSnowflake(defaultChannelId).toString(),
				startId: low.toString(),
				endId: high.toString(),
			};
		}

		if (leftRef?.kind === "message" && RAW_ID_RE.test(rightRaw)) {
			const b = parseSnowflake(rightRaw);
			const [low, high] = leftRef.messageId <= b ? [leftRef.messageId, b] : [b, leftRef.messageId];
			return {
				kind: "message_range",
				guildId: leftRef.guildId ? leftRef.guildId.toString() : null,
				channelId: leftRef.channelId.toString(),
				startId: low.toString(),
				endId: high.toString(),
			};
		}

		throw new Error(`Unsupported range endpoints: "${input}"`);
	}

	const ref = parseDiscordRef(input);
	if (ref?.kind === "message") {
		return {
			kind: "single_message",
			guildId: ref.guildId ? ref.guildId.toString() : null,
			channelId: ref.channelId.toString(),
			messageId: ref.messageId.toString(),
		};
	}
	if (ref?.kind === "container") {
		return {
			kind: "container",
			guildId: ref.guildId ? ref.guildId.toString() : null,
			channelId: ref.channelId.toString(),
		};
	}
	if (ref?.kind === "guild") {
		return { kind: "guild", guildId: ref.guildId.toString() };
	}

	if (RAW_ID_RE.test(input)) {
		if (defaultChannelId) {
			return {
				kind: "single_message",
				guildId: null,
				channelId: parseSnowflake(defaultChannelId).toString(),
				messageId: parseSnowflake(input).toString(),
			};
		}
		return { kind: "container", guildId: null, channelId: parseSnowflake(input).toString() };
	}

	throw new Error(`Unrecognized Discord reference or range: "${input}"`);
}
