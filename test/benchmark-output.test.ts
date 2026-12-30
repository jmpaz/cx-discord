import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Timing = {
	n: number;
	samples_ms: number[];
	min_ms: number;
	p50_ms: number;
	p95_ms: number;
	max_ms: number;
};

type Reading = {
	cold: Timing;
	warm: Timing;
	pages_4k_cold: number | null;
	pages_4k_warm: number | null;
};

test("the scale report retains every observation and uses the nearest rank for p95", () => {
	const dir = mkdtempSync(join(tmpdir(), "scale-summary-"));
	try {
		const output = join(dir, "result.json");
		const cli = join(import.meta.dir, "..", "bench", "bench.ts");
		const run = Bun.spawnSync([process.execPath, "run", "--no-install", cli, "--messages=2000", "--out=" + output], {
			cwd: dir, env: { HOME: dir, TMPDIR: dir }, stdout: "ignore", stderr: "ignore",
		});
		expect(run.exitCode).toBe(0);
		const report = JSON.parse(readFileSync(output, "utf8")) as {
			measurement: { percentile: string };
			results: Reading[];
			strict_results?: Reading[];
		};
		expect(report.results.length).toBeGreaterThan(0);
		for (const row of [...report.results, ...(report.strict_results ?? [])]) {
			for (const [timing, count] of [[row.cold, 5], [row.warm, 9]] as const) {
				expect(timing.n).toBe(count);
				expect(timing.p95_ms).toBe(timing.max_ms);
				expect(timing.samples_ms).toHaveLength(count);
				const times = [...timing.samples_ms].sort((a, b) => a - b);
				expect(timing.min_ms).toBe(Number(times[0]!.toFixed(3)));
				expect(timing.p50_ms).toBe(Number(times[Math.floor(count / 2)]!.toFixed(3)));
				expect(timing.max_ms).toBe(Number(times.at(-1)!.toFixed(3)));
			}
			for (const units of [row.pages_4k_cold, row.pages_4k_warm]) {
				if (units !== null) expect(units).toBeGreaterThanOrEqual(0);
			}
		}
		expect(report.measurement.percentile).toBe("nearest-rank");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}, 45_000);
