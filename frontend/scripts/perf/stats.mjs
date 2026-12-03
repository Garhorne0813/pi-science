import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

export function quantile(sorted, q) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * q) - 1));
  return sorted[idx];
}

/**
 * Summarize numeric samples with explicit nearest-rank p95 sample-size caveat (R26).
 * At n = 20, nearest-rank p95 is the 19th order statistic and remains noisy compared
 * to median/IQR; use median/IQR as the primary CI gate and report sample limitations.
 */
export function summarize(samples, digits = 2) {
  if (!samples || samples.length === 0) return { n: 0 };
  const s = [...samples].sort((a, b) => a - b);
  const n = s.length;
  const mid = Math.floor(n / 2);
  const median = n % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
  const mean = s.reduce((a, b) => a + b, 0) / n;
  const variance = s.reduce((a, b) => a + (b - mean) ** 2, 0) / n;
  const sd = Math.sqrt(variance);
  const q25 = quantile(s, 0.25);
  const q75 = quantile(s, 0.75);
  const p95 = quantile(s, 0.95);
  const round = (v) => Number(v.toFixed(digits));
  return {
    n,
    median: round(median),
    iqr: round(q75 - q25),
    mean: round(mean),
    sd: round(sd),
    min: round(s[0]),
    max: round(s[n - 1]),
    p95: round(p95),
    p95Method: "nearest-rank",
    p95MinSamplesMet: n >= 20,
    p95SampleCaveat:
      n < 20
        ? "n < 20: insufficient sample size for tail estimation; compare median/IQR only"
        : "nearest-rank order statistic; prefer median/IQR as primary CI gate",
    raw: samples.map(round),
  };
}

export function collectEnvironmentMeta(repoRoot) {
  let commit = "unknown";
  let branch = "unknown";
  try {
    commit = execFileSync("git", ["-C", repoRoot, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    branch = execFileSync("git", ["-C", repoRoot, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" }).trim();
  } catch {
    // Non-git archive directory
  }
  const lockPath = path.join(repoRoot, "pnpm-lock.yaml");
  let lockHash = null;
  if (fs.existsSync(lockPath)) {
    lockHash = crypto.createHash("sha256").update(fs.readFileSync(lockPath)).digest("hex");
  }
  const cpus = os.cpus();
  return {
    commit,
    branch,
    dependencyLockSha256: lockHash,
    platform: `${os.platform()} ${os.release()} (${os.arch()})`,
    cpuModel: cpus[0]?.model ?? "unknown",
    cpuCores: cpus.length,
    totalMemGB: Number((os.totalmem() / 1024 ** 3).toFixed(1)),
    node: process.version,
    timestamp: new Date().toISOString(),
  };
}
