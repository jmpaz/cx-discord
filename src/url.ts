export type CanonicalUrl = {
	key: string;
	part: string | null;
	spelling: string;
};

export type ExtractedUrl = CanonicalUrl & {
	start: number;
	end: number;
	passage: string;
};

const TRACKING_PARAMETER = /^(?:utm_.*|fbclid|gclid|ref|ref_src|si|igsh|igshid|_r|_t|pp|feature|share_id|mc_cid|mc_eid)$/;
const TWITTER_HOST = /^(?:x\.com|(?:[a-z0-9-]+\.)*twitter\.com)$/;
const TWITTER_PARAMETERS = new Set(["s", "t"]);
const MARKDOWN_ESCAPE = /\\(?=[_*])/g;
const SUBSTACK_RESERVED = new Set(["open", "cdn", "substackcdn", "api", "support", "on", "email", "read", "www", "m"]);
const DISCORD_MEDIA_HOST = /(?:^|\.)discordapp\.(?:com|net)$/;
const DISCORD_CDN_PREFIX = /^https:\/\/(?:cdn|media)\.discordapp\.(?:com|net)\//i;
const URL_RE = /https?:\/\/[^\s<>()[\]"'`]+/gi;

function strippedHost(host: string): string {
	const stripped = host.replace(/^(?:www|m)\./, "");
	return stripped.includes(".") ? stripped : host;
}

function parameterName(pair: string): string {
	const name = pair.split("=", 1)[0]!;
	try {
		return decodeURIComponent(name.replace(/\+/g, " ")).toLowerCase();
	} catch {
		return name.toLowerCase();
	}
}

export function isDiscordMediaHost(rawUrl: string): boolean {
	try {
		return DISCORD_MEDIA_HOST.test(new URL(rawUrl).hostname.toLowerCase());
	} catch {
		return true;
	}
}

export function stripDiscordCdnQuery(rawUrl: string): string {
	return DISCORD_CDN_PREFIX.test(rawUrl) ? rawUrl.replace(/\?.*$/, "") : rawUrl;
}

export function canonicalUrl(raw: string): CanonicalUrl | null {
	const spelling = raw.trim();
	let url: URL;
	try {
		url = new URL(spelling.replace(MARKDOWN_ESCAPE, ""));
	} catch {
		return null;
	}
	if ((url.protocol !== "http:" && url.protocol !== "https:") || !url.hostname) return null;
	url.username = "";
	url.password = "";
	url.hostname = strippedHost(url.hostname.toLowerCase());
	url.pathname = url.pathname.replace(/(^|\/)index\.html$/, "$1");
	if (url.pathname !== "/") url.pathname = url.pathname.replace(/\/+$/, "") || "/";

	const twitter = TWITTER_HOST.test(url.hostname);
	const kept = url.search.slice(1).split("&").filter((pair) => {
		if (!pair) return false;
		const name = parameterName(pair);
		return !TRACKING_PARAMETER.test(name) && !(twitter && TWITTER_PARAMETERS.has(name));
	});
	url.search = kept.join("&");

	const fragment = url.hash.length > 1 ? url.hash : null;
	url.hash = "";

	const substack = rewriteSubstack(url);
	if (substack) {
		return { key: substack.key, part: substack.part ?? fragment, spelling };
	}
	return { key: url.href, part: fragment, spelling };
}

function rewriteSubstack(url: URL): { key: string; part: string | null } | null {
	const host = url.hostname;
	if (host === "open.substack.com") {
		const m = /^\/pub\/([a-z0-9-]+)\/p\/([^/]+)(?:\/(comments))?(?:\/.*)?$/i.exec(url.pathname);
		if (m && !SUBSTACK_RESERVED.has(m[1]!.toLowerCase())) {
			return { key: `https://${m[1]!.toLowerCase()}.substack.com/p/${m[2]!}`, part: m[3] ? "#comments" : null };
		}
	}
	const sub = /^([a-z0-9-]+)\.substack\.com$/.exec(host);
	if (sub && !SUBSTACK_RESERVED.has(sub[1]!)) {
		const m = /^\/p\/([^/]+)(?:\/(comments))?(?:\/.*)?$/i.exec(url.pathname);
		if (m) {
			return { key: `https://${sub[1]!}.substack.com/p/${m[1]!}`, part: m[2] ? "#comments" : null };
		}
	}
	return null;
}

function trimTrailingPunctuation(raw: string): string {
	let s = raw;
	while (s.length > 0 && /[.,;:!?'"`>)\]]$/.test(s)) {
		if (s.endsWith(")")) {
			const opens = (s.match(/\(/g) ?? []).length;
			const closes = (s.match(/\)/g) ?? []).length;
			if (closes <= opens) break;
		}
		s = s.slice(0, -1);
	}
	return s;
}

export function extractUrlsFromText(text: string): ExtractedUrl[] {
	if (!text.includes("http://") && !text.includes("https://")) return [];
	const results: ExtractedUrl[] = [];
	URL_RE.lastIndex = 0;
	for (const match of text.matchAll(URL_RE)) {
		const start = match.index ?? 0;
		const cleaned = trimTrailingPunctuation(match[0]);
		if (isDiscordMediaHost(cleaned)) continue;
		const canon = canonicalUrl(cleaned);
		if (!canon) continue;
		const end = start + cleaned.length;
		const pStart = Math.max(0, start - 100);
		const pEnd = Math.min(text.length, end + 100);
		const passage = text.slice(pStart, pEnd).replace(/\s+/g, " ").trim().slice(0, 300);
		results.push({ ...canon, start, end, passage });
	}
	return results;
}
