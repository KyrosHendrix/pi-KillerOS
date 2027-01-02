import type { BigIntStats } from "node:fs";

const SETTLED_FILE_NANOSECONDS = 2_000_000_000n;

export function fileStamp(stats: BigIntStats | undefined): string | undefined {
  if (stats === undefined) return "missing";
  const changed = stats.ctimeNs > stats.mtimeNs ? stats.ctimeNs : stats.mtimeNs;
  const age = BigInt(Date.now()) * 1_000_000n - changed;
  if (stats.ctimeNs <= 0n || age < SETTLED_FILE_NANOSECONDS) return undefined;
  return [
    stats.dev,
    stats.ino,
    stats.mode,
    stats.nlink,
    stats.size,
    stats.mtimeNs,
    stats.ctimeNs,
  ].join(":");
}
