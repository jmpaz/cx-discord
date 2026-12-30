import type { Snowflake } from "../snowflake.ts";
import { renderDocument } from "../api/documents.ts";
import { parseRangeSpec, type ParsedRangeSpec } from "../api/range-spec.ts";
import { msTimestampRange, type PrivacyReader, type ProjectedMessage } from "../api/reading.ts";

export interface RangeToolOptions {
	spec: string;
	callerId: Snowflake;
	scopedGuildId?: Snowflake | null;
	channelId?: Snowflake;
	includeThreads?: boolean;
	after?: string;
	before?: string;
	limit?: number;
	format?: "document" | "json";
}

export interface RangeToolResult {
	parsed: ParsedRangeSpec;
	guildId: Snowflake;
	guildName: string;
	channelsTouched: Snowflake[];
	messages: ProjectedMessage[];
	document: string;
}

/** Standalone declarative Discord range resolver shared by CLI, API, and MCP. */
export async function resolveDiscordRange(reader: PrivacyReader, opts: RangeToolOptions): Promise<RangeToolResult> {
	const parsed = parseRangeSpec(opts.spec, opts.channelId);
	const { afterMs, beforeMs } = msTimestampRange(opts.after, opts.before);
	const res = await reader.resolveRange({ userId: opts.callerId, guildId: opts.scopedGuildId ?? null }, opts.spec, {
		channelId: opts.channelId,
		includeThreads: opts.includeThreads,
		afterMs,
		beforeMs,
		limit: opts.limit,
	});
	const document = renderDocument(res.messages, {
		title: `Range: ${opts.spec}`,
		guildName: res.guildName,
	});
	return {
		parsed,
		guildId: res.guildId,
		guildName: res.guildName,
		channelsTouched: res.channelsTouched,
		messages: res.messages,
		document,
	};
}

export { parseRangeSpec };
