import {
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  type BigIntStats,
} from "node:fs";
import { Cause, Effect, Exit, Schema } from "./effect.ts";

export function sameFileIdentity(
  left: BigIntStats,
  right: BigIntStats,
): boolean {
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

class UnstableFileError extends Schema.TaggedError<UnstableFileError>()(
  "UnstableFileError",
  {
    reason: Schema.Literals(["not-regular", "changed"]),
    message: Schema.String,
  },
) {}

export class FileReadError extends Schema.TaggedError<FileReadError>()(
  "FileReadError",
  {
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

function unstableMessage(reason: UnstableFileError["reason"]): string {
  return reason === "changed"
    ? "File changed while being opened"
    : "File must be a regular, non-linked file";
}

function fileReadError(cause: unknown): FileReadError {
  return new FileReadError({
    message: cause instanceof Error ? cause.message : String(cause),
    cause,
  });
}

export const readUnlinkedFileEffect = Effect.fnUntraced(function* (
  filePath: string,
  limit: number,
): Effect.fn.Return<
  { content: Buffer; truncated: boolean },
  UnstableFileError | FileReadError
> {
  const linked = yield* Effect.try({
    try: () => lstatSync(filePath, { bigint: true }),
    catch: (cause) => fileReadError(cause),
  });
  if (!linked.isFile() || linked.nlink !== 1n) {
    return yield* new UnstableFileError({
      reason: "not-regular",
      message: unstableMessage("not-regular"),
    });
  }
  const descriptor = yield* Effect.try({
    try: () => openSync(filePath, "r"),
    catch: (cause) => fileReadError(cause),
  });
  return yield* Effect.acquireUseRelease(
    Effect.succeed(descriptor),
    (openedDescriptor) =>
      Effect.gen(function* () {
        const opened = yield* Effect.try({
          try: () => fstatSync(openedDescriptor, { bigint: true }),
          catch: (cause) => fileReadError(cause),
        });
        if (!opened.isFile() || opened.nlink !== 1n) {
          return yield* new UnstableFileError({
            reason: "not-regular",
            message: unstableMessage("not-regular"),
          });
        }
        if (!sameFileIdentity(opened, linked)) {
          return yield* new UnstableFileError({
            reason: "changed",
            message: unstableMessage("changed"),
          });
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
            catch: (cause) => fileReadError(cause),
          });
          if (count === 0) break;
          bytesRead += count;
        }
        return {
          content: buffer.subarray(0, Math.min(bytesRead, limit)),
          truncated: bytesRead > limit,
        };
      }),
    (openedDescriptor) =>
      Effect.try({
        try: () => closeSync(openedDescriptor),
        catch: (cause) => cause,
      }).pipe(Effect.orDie),
  );
});

export function readUnlinkedFile(
  filePath: string,
  limit: number,
): { content: Buffer; truncated: boolean } {
  const exit = Effect.runSyncExit(readUnlinkedFileEffect(filePath, limit));
  if (Exit.isSuccess(exit)) return exit.value;
  const squashed = Cause.squash(exit.cause);
  if (squashed instanceof FileReadError) {
    if (squashed.cause instanceof Error) throw squashed.cause;
    throw new Error(String(squashed.cause));
  }
  if (squashed instanceof Error) throw squashed;
  throw new Error(String(squashed));
}
