import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("reported peak memory comes from the process high-water mark", () => {
	const dir = mkdtempSync(join(tmpdir(), "scale-memory-"));
	try {
		const output = join(dir, "result.json");
		const preload = join(dir, "usage.js");
		const cli = join(import.meta.dir, "..", "bench", "bench.ts");
		writeFileSync(preload, `
			import { writeFileSync } from "node:fs";
			const usage = process.resourceUsage();
			process.resourceUsage = () => ({ ...usage, maxRSS: 4095 * 1024 });
			writeFileSync("loaded", String(process.resourceUsage().maxRSS));
		`);
		const run = Bun.spawnSync([process.execPath, "run", "--no-install", "--preload=" + preload, cli, "--messages=2000", "--out=" + output], {
			cwd: dir, env: { HOME: dir, TMPDIR: dir }, stdout: "ignore", stderr: "ignore",
		});
		expect(run.exitCode).toBe(0);
		expect(existsSync(join(dir, "loaded"))).toBeTrue();
		expect(readFileSync(join(dir, "loaded"), "utf8")).toBe(String(4095 * 1024));
		expect(JSON.parse(readFileSync(output, "utf8")).peak_rss_mb).toBe(4095);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}, 45_000);
