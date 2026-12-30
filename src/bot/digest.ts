import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

export const VERSION = "1.0.0";

const DIGEST_ENTRIES = ["src", "package.json"];

const SOURCE_ROOT = join(import.meta.dir, "..", "..");

function collectFiles(root: string, entry: string): string[] {
	const full = join(root, entry);
	const stat = statSync(full, { throwIfNoEntry: false });
	if (!stat) return [];
	if (!stat.isDirectory()) return [full];
	return readdirSync(full)
		.sort()
		.flatMap((child) => collectFiles(root, join(entry, child)));
}

export function computeSourceDigest(root: string): string {
	const hash = createHash("sha256");
	const paths = DIGEST_ENTRIES.flatMap((entry) => collectFiles(root, entry)).sort();
	for (const filePath of paths) {
		hash.update(`${relative(root, filePath).split(sep).join("/")}\0`);
		hash.update(readFileSync(filePath));
		hash.update("\0");
	}
	return hash.digest("hex").slice(0, 16);
}

export function computeGitCommit(root: string): string | null {
	try {
		const head = execFileSync("git", ["rev-parse", "HEAD"], {
			cwd: root,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		if (!head) return null;
		const dirty = execFileSync("git", ["status", "--porcelain", "--", "src", "package.json"], {
			cwd: root,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		return dirty ? `${head}-modified` : head;
	} catch {
		return null;
	}
}

export interface BuildProvenance {
	version: string;
	commit: string | null;
	digest: string;
}

export function buildProvenance(root: string = SOURCE_ROOT): BuildProvenance {
	return {
		version: VERSION,
		commit: process.env.SOURCE_COMMIT?.trim() || computeGitCommit(root),
		digest: process.env.SOURCE_DIGEST?.trim() || computeSourceDigest(root),
	};
}
