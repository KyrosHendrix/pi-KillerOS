import {
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  type BigIntStats,
} from "node:fs";
import { Effect } from "./effect.ts";

function sameFileIdentity(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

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

export const readUnlinkedFileEffect = Effect.fnUntraced(function* (
  filePath: string,
  limit: number,
): Effect.fn.Return<{ content: Buffer; truncated: boolean }, unknown> {
  const linked = yield* Effect.try({
    try: () => lstatSync(filePath, { bigint: true }),
    catch: (cause) => cause,
  });
  if (!linked.isFile() || linked.nlink !== 1n) {
    return yield* Effect.fail("File must be a regular, non-linked file");
  }
  return yield* Effect.acquireUseRelease(
    Effect.try({
      try: () => openSync(filePath, "r"),
      catch: (cause) => cause,
    }),
    (openedDescriptor) =>
      Effect.gen(function* () {
        const opened = yield* Effect.try({
          try: () => fstatSync(openedDescriptor, { bigint: true }),
          catch: (cause) => cause,
        });
        if (!opened.isFile() || opened.nlink !== 1n) {
          return yield* Effect.fail("File must be a regular, non-linked file");
        }
        if (!sameFileIdentity(opened, linked)) {
          return yield* Effect.fail("File changed while being opened");
        }
        const buffer = Buffer.alloc(limit + 1);
        let bytesRead = 0;
        while (bytesRead < buffer.length) {
          const count = yield* Effect.try({
            try: () =>
              readSync(
                openedDescriptor,
                buffer,
                bytesRead,
                buffer.length - bytesRead,
                null,
              ),
            catch: (cause) => cause,
          });
          if (count === 0) break;
          bytesRead += count;
        }
        return {
          content: buffer.subarray(0, Math.min(bytesRead, limit)),
          truncated: bytesRead > limit,
        };
      }),
    (openedDescriptor) => Effect.sync(() => closeSync(openedDescriptor)),
  );
});
