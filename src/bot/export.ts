import type { Snowflake } from "../snowflake.ts";
import type { PrivacyReader } from "../api/reading.ts";
import { resolveDiscordRange } from "./range.ts";

export interface ExportOptions {
	spec: string;
	callerId: Snowflake;
	channelId?: Snowflake;
	includeThreads?: boolean;
	after?: string;
	before?: string;
	limit?: number;
	format: "json" | "yaml" | "markdown";
}

function yamlScalar(value: unknown): string {
	if (value === null || value === undefined) return "null";
	if (typeof value === "boolean" || typeof value === "number") return String(value);
	const str = String(value);
	if (str === "" || /[:#\n\r\t"'{}[\],&*?|>!%@`]|^\s|\s$/.test(str)) {
		return JSON.stringify(str);
	}
	return str;
}

export function toYaml(value: unknown, indent = 0): string {
	const pad = " ".repeat(indent);
	if (value === null || value === undefined || typeof value !== "object") {
		return yamlScalar(value);
	}
	if (Array.isArray(value)) {
		if (!value.length) return "[]";
		return value
			.map((item) => {
				if (item !== null && typeof item === "object") {
					const rendered = toYaml(item, indent + 2);
					return `${pad}- ${rendered.trimStart()}`;
				}
				return `${pad}- ${yamlScalar(item)}`;
			})
			.join("\n");
	}
	const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined);
	if (!entries.length) return "{}";
	return entries
		.map(([k, v]) => {
			if (v !== null && typeof v === "object") {
				const isEmpty = Array.isArray(v) ? v.length === 0 : Object.keys(v).length === 0;
				if (isEmpty) return `${pad}${k}: ${Array.isArray(v) ? "[]" : "{}"}`;
				return `${pad}${k}:\n${toYaml(v, indent + 2)}`;
			}
			return `${pad}${k}: ${yamlScalar(v)}`;
		})
		.join("\n");
}

/** Exports any Discord channel, thread, forum, or url..url range directly from the store/REST without opening a Gateway socket. */
export async function exportDiscordTarget(reader: PrivacyReader, opts: ExportOptions): Promise<string> {
	const res = await resolveDiscordRange(reader, {
		spec: opts.spec,
		callerId: opts.callerId,
		channelId: opts.channelId,
		includeThreads: opts.includeThreads,
		after: opts.after,
		before: opts.before,
		limit: opts.limit,
	});
	if (opts.format === "markdown") return res.document;
	const payload = {
		spec: opts.spec,
		guild_id: res.guildId,
		guild_name: res.guildName,
		channels_touched: res.channelsTouched,
		message_count: res.messages.length,
		messages: res.messages,
	};
	if (opts.format === "yaml") return `${toYaml(payload)}\n`;
	return `${JSON.stringify(payload, null, 2)}\n`;
}
