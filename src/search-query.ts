import { parseSnowflake } from "./snowflake.ts";

export type HasMediaKind =
	| "image"
	| "video"
	| "audio"
	| "sound"
	| "file"
	| "attachment"
	| "link"
	| "embed"
	| "poll"
	| "forward"
	| "sticker";

export type SearchSortMode = "relevance" | "newest" | "oldest";

export interface ParsedDiscordSearchQuery {
	raw: string;
	textTerms: string[];
	phrases: string[];
	excludedTerms: string[];
	excludedPhrases: string[];
	hasOrOperator: boolean;
	from: string[];
	excludeFrom: string[];
	inChannels: string[];
	excludeInChannels: string[];
	mentions: string[];
	excludeMentions: string[];
	has: HasMediaKind[];
	excludeHas: HasMediaKind[];
	pinned: boolean | null;
	beforeMs: number | null;
	afterMs: number | null;
	beforeId: bigint | null;
	afterId: bigint | null;
	ftsQuery: string | null;
	ftsLiteralFallback: string | null;
}

const VALID_HAS = new Set<HasMediaKind>([
	"image",
	"video",
	"audio",
	"sound",
	"file",
	"attachment",
	"link",
	"embed",
	"poll",
	"forward",
	"sticker",
]);

const SNOWFLAKE_RE = /^[0-9]{15,20}$/;

function parseDateBound(raw: string, bound: "start" | "end"): { ms: number | null; id: bigint | null } {
	const v = raw.trim();
	if (!v) return { ms: null, id: null };
	if (SNOWFLAKE_RE.test(v)) {
		try {
			return { ms: null, id: parseSnowflake(v) };
		} catch {
			return { ms: null, id: null };
		}
	}
	// YYYY
	let m = /^([0-9]{4})$/.exec(v);
	if (m) {
		const y = Number(m[1]!);
		const ms = bound === "start"
			? Date.UTC(y, 0, 1, 0, 0, 0, 0)
			: Date.UTC(y, 11, 31, 23, 59, 59, 999);
		return { ms, id: null };
	}
	// YYYY-MM
	m = /^([0-9]{4})-([0-9]{2})$/.exec(v);
	if (m) {
		const y = Number(m[1]!);
		const mo = Number(m[2]!) - 1;
		if (mo < 0 || mo > 11) return { ms: null, id: null };
		const ms = bound === "start"
			? Date.UTC(y, mo, 1, 0, 0, 0, 0)
			: Date.UTC(y, mo + 1, 0, 23, 59, 59, 999);
		return { ms, id: null };
	}
	// YYYY-MM-DD
	m = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/.exec(v);
	if (m) {
		const y = Number(m[1]!);
		const mo = Number(m[2]!) - 1;
		const d = Number(m[3]!);
		const ms = bound === "start"
			? Date.UTC(y, mo, d, 0, 0, 0, 0)
			: Date.UTC(y, mo, d, 23, 59, 59, 999);
		return { ms, id: null };
	}
	const parsed = Date.parse(v);
	return Number.isFinite(parsed) ? { ms: parsed, id: null } : { ms: null, id: null };
}

interface RawToken {
	text: string;
	quoted: boolean;
	negated: boolean;
	key?: string;
	value?: string;
}

function tokenizeQuery(input: string): RawToken[] {
	const tokens: RawToken[] = [];
	let i = 0;
	const n = input.length;

	while (i < n) {
		while (i < n && /\s/.test(input[i]!)) i++;
		if (i >= n) break;

		let negated = false;
		if (input[i] === "-" && i + 1 < n && !/\s/.test(input[i + 1]!)) {
			negated = true;
			i++;
		}

		// Quoted phrase: "..." or -"..."
		if (input[i] === "\"") {
			i++;
			let buf = "";
			while (i < n && input[i] !== "\"") {
				if (input[i] === "\\" && i + 1 < n && (input[i + 1] === "\"" || input[i + 1] === "\\")) {
					i++;
				}
				buf += input[i++];
			}
			if (i < n && input[i] === "\"") i++;
			if (buf.trim()) tokens.push({ text: buf, quoted: true, negated });
			continue;
		}

		// Check for key:value (where value may be quoted)
		const start = i;
		let colonIdx = -1;
		while (i < n && !/\s/.test(input[i]!)) {
			if (input[i] === ":" && colonIdx === -1) {
				colonIdx = i;
				i++;
				if (i < n && input[i] === "\"") {
					i++;
					while (i < n && input[i] !== "\"") {
						if (input[i] === "\\" && i + 1 < n) i++;
						i++;
					}
					if (i < n && input[i] === "\"") i++;
					break;
				}
				continue;
			}
			i++;
		}

		const raw = input.slice(start, i);
		if (colonIdx !== -1) {
			const key = input.slice(start, colonIdx).toLowerCase();
			let val = input.slice(colonIdx + 1, i);
			const valQuoted = val.startsWith("\"") && val.endsWith("\"") && val.length >= 2;
			if (valQuoted) val = val.slice(1, -1).replace(/\\(["\\])/g, "$1");
			if (["from", "in", "mentions", "has", "before", "after", "during", "pinned"].includes(key) && val) {
				tokens.push({ text: raw, quoted: valQuoted, negated, key, value: val });
				continue;
			}
		}

		if (raw) tokens.push({ text: raw, quoted: false, negated });
	}
	return tokens;
}

function escapeFtsPhrase(text: string): string {
	return `"${text.replaceAll("\"", "\"\"")}"`;
}

function ftsTermExpr(term: string): string {
	// Support user-written prefix wildcards (e.g. "arch*") and clean FTS5 phrase quoting
	if (term.endsWith("*") && term.length >= 3 && /^[a-z0-9_-]+\*$/i.test(term)) {
		return `"${term.slice(0, -1).replaceAll("\"", "\"\"")}"*`;
	}
	return escapeFtsPhrase(term);
}

/**
 * Parses Discord-compatible search syntax:
 *   from:, in:, mentions:, has:image|video|audio|sound|file|attachment|link|embed|poll|forward|sticker,
 *   before:, after:, during:, pinned:true|false, "exact phrase", -exclude, OR, and prefix*.
 */
export function parseDiscordSearchQuery(raw: string): ParsedDiscordSearchQuery {
	const tokens = tokenizeQuery(raw.trim());
	const textTerms: string[] = [];
	const phrases: string[] = [];
	const excludedTerms: string[] = [];
	const excludedPhrases: string[] = [];
	const from: string[] = [];
	const excludeFrom: string[] = [];
	const inChannels: string[] = [];
	const excludeInChannels: string[] = [];
	const mentions: string[] = [];
	const excludeMentions: string[] = [];
	const has: HasMediaKind[] = [];
	const excludeHas: HasMediaKind[] = [];
	let pinned: boolean | null = null;
	let beforeMs: number | null = null;
	let afterMs: number | null = null;
	let beforeId: bigint | null = null;
	let afterId: bigint | null = null;
	let hasOrOperator = false;

	const positiveFtsPieces: string[] = [];
	const literalPieces: string[] = [];

	for (let idx = 0; idx < tokens.length; idx++) {
		const tok = tokens[idx]!;
		if (tok.key && tok.value !== undefined) {
			const val = tok.value.trim();
			switch (tok.key) {
				case "from":
					(tok.negated ? excludeFrom : from).push(val);
					continue;
				case "in":
					(tok.negated ? excludeInChannels : inChannels).push(val);
					continue;
				case "mentions":
					(tok.negated ? excludeMentions : mentions).push(val);
					continue;
				case "has": {
					const kind = val.toLowerCase() as HasMediaKind;
					if (VALID_HAS.has(kind)) {
						(tok.negated ? excludeHas : has).push(kind);
					}
					continue;
				}
				case "pinned": {
					const lower = val.toLowerCase();
					if (lower === "true" || lower === "yes" || lower === "1") pinned = !tok.negated;
					else if (lower === "false" || lower === "no" || lower === "0") pinned = tok.negated;
					continue;
				}
				case "before": {
					const b = parseDateBound(val, "start");
					if (b.ms !== null) beforeMs = beforeMs === null ? b.ms - 1 : Math.min(beforeMs, b.ms - 1);
					if (b.id !== null) beforeId = beforeId === null ? b.id : (b.id < beforeId ? b.id : beforeId);
					continue;
				}
				case "after": {
					const a = parseDateBound(val, "end");
					if (a.ms !== null) afterMs = afterMs === null ? a.ms + 1 : Math.max(afterMs, a.ms + 1);
					if (a.id !== null) afterId = afterId === null ? a.id : (a.id > afterId ? a.id : afterId);
					continue;
				}
				case "during": {
					const start = parseDateBound(val, "start");
					const end = parseDateBound(val, "end");
					if (start.ms !== null) afterMs = afterMs === null ? start.ms : Math.max(afterMs, start.ms);
					if (end.ms !== null) beforeMs = beforeMs === null ? end.ms : Math.min(beforeMs, end.ms);
					continue;
				}
			}
		}

		// Handle boolean OR between positive terms
		if (!tok.quoted && !tok.negated && tok.text === "OR" && positiveFtsPieces.length > 0 && idx + 1 < tokens.length) {
			hasOrOperator = true;
			positiveFtsPieces.push("OR");
			continue;
		}
		if (!tok.quoted && !tok.negated && tok.text === "AND" && positiveFtsPieces.length > 0 && idx + 1 < tokens.length) {
			continue;
		}

		if (tok.negated) {
			if (tok.quoted) excludedPhrases.push(tok.text);
			else excludedTerms.push(tok.text);
			continue;
		}

		if (tok.quoted) {
			phrases.push(tok.text);
			const expr = escapeFtsPhrase(tok.text);
			positiveFtsPieces.push(expr);
			literalPieces.push(expr);
		} else {
			textTerms.push(tok.text);
			positiveFtsPieces.push(ftsTermExpr(tok.text));
			literalPieces.push(escapeFtsPhrase(tok.text));
		}
	}

	// Trim trailing dangling OR
	while (positiveFtsPieces.at(-1) === "OR") positiveFtsPieces.pop();

	let ftsQuery: string | null = null;
	if (positiveFtsPieces.length > 0) {
		const negPieces = [
			...excludedPhrases.map(escapeFtsPhrase),
			...excludedTerms.map(ftsTermExpr),
		];
		const base = positiveFtsPieces.join(" ");
		ftsQuery = negPieces.length > 0 ? `${base} ${negPieces.map((p) => `NOT ${p}`).join(" ")}` : base;
	}

	const ftsLiteralFallback = literalPieces.length > 0 ? literalPieces.join(" ") : null;

	return {
		raw,
		textTerms,
		phrases,
		excludedTerms,
		excludedPhrases,
		hasOrOperator,
		from,
		excludeFrom,
		inChannels,
		excludeInChannels,
		mentions,
		excludeMentions,
		has,
		excludeHas,
		pinned,
		beforeMs,
		afterMs,
		beforeId,
		afterId,
		ftsQuery,
		ftsLiteralFallback,
	};
}

/** Builds a short centered excerpt around the first matched term/phrase for search hit display. */
export function buildMatchSnippet(text: string, terms: readonly string[], maxLen = 180): string {
	const clean = text.replace(/\s+/g, " ").trim();
	if (!clean) return "";
	if (clean.length <= maxLen) return clean;
	const lower = clean.toLowerCase();
	let bestIdx = -1;
	for (const raw of terms) {
		const needle = raw.replace(/\*$/, "").trim().toLowerCase();
		if (!needle) continue;
		const idx = lower.indexOf(needle);
		if (idx !== -1 && (bestIdx === -1 || idx < bestIdx)) bestIdx = idx;
	}
	if (bestIdx === -1 || bestIdx < maxLen * 0.6) {
		return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
	}
	const start = Math.max(0, bestIdx - Math.floor(maxLen * 0.35));
	const end = Math.min(clean.length, start + maxLen);
	const prefix = start > 0 ? "…" : "";
	const suffix = end < clean.length ? "…" : "";
	return `${prefix}${clean.slice(start, end).trim()}${suffix}`;
}
