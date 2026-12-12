import { createReadStream, watch } from "node:fs";
import { Effect, Schema } from "effect";
import { hasErrorCode } from "./errors.ts";
import {
  decode,
  inspectWorktreeWithoutFiltersEffect,
  PassiveGitFailure,
  PassiveGitScanError,
  type PassiveGitEffectError,
  passiveWorktreeMode,
  passiveWorktreeSettingsEffect,
  readWorktreeFileEffect,
  resolvePassiveHeadEffect,
  runPassiveGitEffect,
  WORKTREE_CONTENT_LIMIT,
  type PassiveWorktreeFile as DirtyFile,
  type PassiveWorktreeSnapshot,
} from "./passive-git-status.ts";
import path from "node:path";
import { createInflate } from "node:zlib";

const MAX_DIFF_OPERATIONS = 500_000;
const MAX_FUZZY_RENAME_PAIRS = 400;
export const MAX_RECEIPT_FILES = 20;
const GIT_OBJECT_HEADER_LIMIT = 1_024;

export const CHANGE_UNAVAILABLE_REASONS = [
  "not-git",
  "head-changed",
  "timeout",
  "too-large",
  "error",
] as const satisfies readonly (
  | "not-git"
  | "head-changed"
  | PassiveGitFailure["reason"]
)[];
type ChangeUnavailableReason = (typeof CHANGE_UNAVAILABLE_REASONS)[number];

class HeadChangedError extends Schema.TaggedError<HeadChangedError>()(
  "HeadChanged",
  {},
) {}

export type ChangedFile =
  | {
      kind: "added" | "modified" | "deleted";
      path: string;
      additions: number;
      deletions: number;
      detail?: "binary" | "mode";
    }
  | {
      kind: "renamed";
      path: string;
      previousPath: string;
      additions: number;
      deletions: number;
      detail?: "binary" | "mode";
    };

export type ChangeSummary =
  | {
      state: "available";
      totalFiles: number;
      additions: number;
      deletions: number;
      files: ChangedFile[];
      omittedFiles: number;
    }
  | { state: "unavailable"; reason: ChangeUnavailableReason };

export interface ChangeReceiptCollection {
  finish(): Promise<ChangeSummary>;
  dispose(): Promise<void>;
}

type Repository = {
  root: string;
  gitDirectory: string;
  commonDirectory: string;
  objectDirectory: string;
  blobCache: Map<string, Buffer>;
  blobCacheBytes: number;
};

function scanError(message: string, cause?: unknown): PassiveGitScanError {
  return new PassiveGitScanError({
    message,
    cause: cause ?? new Error(message),
  });
}

function asPassiveError(cause: unknown): PassiveGitEffectError {
  if (cause instanceof PassiveGitFailure) return cause;
  if (cause instanceof PassiveGitScanError) return cause;
  return scanError(
    cause instanceof Error ? cause.message : String(cause),
    cause,
  );
}

function hasPassiveCode(error: PassiveGitEffectError, code: string): boolean {
  return (
    hasErrorCode(error, code) ||
    (error instanceof PassiveGitScanError && hasErrorCode(error.cause, code))
  );
}

const repositoryEffect = Effect.fnUntraced(function* (cwd: string) {
  const buffer = yield* runPassiveGitEffect(cwd, [
    "rev-parse",
    "--path-format=absolute",
    "--show-toplevel",
    "--git-dir",
    "--git-common-dir",
    "--git-path",
    "objects",
  ]);
  const result = (yield* Effect.try({
    try: () => decode(buffer),
    catch: asPassiveError,
  }))
    .trimEnd()
    .split(/\r?\n/u);
  const [root, gitDirectory, commonDirectory, objectDirectory] = result;
  if (!root || !gitDirectory || !commonDirectory || !objectDirectory)
    return yield* Effect.fail(new PassiveGitFailure("error"));
  return {
    root,
    gitDirectory,
    commonDirectory,
    objectDirectory,
    blobCache: new Map<string, Buffer>(),
    blobCacheBytes: 0,
  };
});

type Snapshot = PassiveWorktreeSnapshot;
type RepositoryMonitor = {
  changedPaths: Set<string>;
  inUse: boolean;
  repo: Repository;
  snapshot: Snapshot;
  watchFailed: boolean;
  watchers: Array<ReturnType<typeof watch>>;
};

const repositoryMonitors = new Map<string, RepositoryMonitor>();

function discardMonitor(monitor: RepositoryMonitor): void {
  for (const watcher of monitor.watchers) watcher.close();
  if (repositoryMonitors.get(monitor.repo.root) === monitor)
    repositoryMonitors.delete(monitor.repo.root);
}

function sameRepository(left: Repository, right: Repository): boolean {
  return (
    left.root === right.root &&
    left.gitDirectory === right.gitDirectory &&
    left.commonDirectory === right.commonDirectory &&
    left.objectDirectory === right.objectDirectory
  );
}

const snapshotEffect = Effect.fnUntraced(function* (repo: Repository) {
  return yield* inspectWorktreeWithoutFiltersEffect(repo.root, (args) =>
    runPassiveGitEffect(repo.root, args),
  );
});

const snapshotKnownPathsEffect = Effect.fnUntraced(function* (
  repo: Repository,
  baseline: Snapshot,
  paths: readonly string[],
) {
  const files = new Map<string, DirtyFile>();
  let totalBytes = 0;
  for (const filePath of paths) {
    const previous = baseline.files.get(filePath);
    if (!previous) return undefined;
    const file = yield* readWorktreeFileEffect(
      repo.root,
      filePath,
      WORKTREE_CONTENT_LIMIT - totalBytes,
    ).pipe(
      Effect.catchTag("PassiveGitScanError", (error) =>
        hasPassiveCode(error, "ENOENT")
          ? Effect.succeed("enoent" as const)
          : Effect.fail(error),
      ),
    );
    if (file === "enoent") {
      files.set(filePath, {
        ...previous,
        mode: undefined,
        content: undefined,
      });
      continue;
    }
    totalBytes += file.content.length;
    if (totalBytes > WORKTREE_CONTENT_LIMIT)
      return yield* Effect.fail(new PassiveGitFailure("too-large"));
    files.set(filePath, {
      ...previous,
      mode: passiveWorktreeMode(file.mode, previous.indexMode, baseline),
      content: file.content,
      contentObjectId: undefined,
    });
  }
  return { ...baseline, files };
});

const currentHeadEffect = Effect.fnUntraced(function* (repo: Repository) {
  return yield* resolvePassiveHeadEffect((args) =>
    runPassiveGitEffect(repo.root, args, { stdoutLimit: 4_096 }),
  );
});

function observes(filePath: string, observedPaths: readonly string[]): boolean {
  return (
    observedPaths.includes(".") ||
    observedPaths.some(
      (observed) =>
        filePath === observed ||
        filePath.startsWith(`${observed}/`) ||
        observed.startsWith(`${filePath}/`),
    )
  );
}

const refreshSnapshotEffect = Effect.fnUntraced(function* (
  monitor: RepositoryMonitor,
  observedPaths: readonly string[],
  current: Snapshot = monitor.snapshot,
) {
  if (monitor.watchFailed || observedPaths.length > 200)
    return yield* snapshotEffect(monitor.repo);
  if (observedPaths.length === 0) return current;
  const scoped = yield* snapshotKnownPathsEffect(
    monitor.repo,
    current,
    observedPaths,
  );
  if (!scoped) return yield* snapshotEffect(monitor.repo);
  const files = new Map(current.files);
  for (const filePath of files.keys()) {
    if (observes(filePath, observedPaths)) files.delete(filePath);
  }
  for (const [filePath, file] of scoped.files) files.set(filePath, file);
  return { ...scoped, files };
});

function createMonitor(
  repo: Repository,
  initialSnapshot: Snapshot,
): RepositoryMonitor {
  const changedPaths = new Set<string>();
  const monitor: RepositoryMonitor = {
    changedPaths,
    inUse: false,
    repo,
    snapshot: initialSnapshot,
    watchFailed: false,
    watchers: [],
  };
  const observe = (
    directory: string,
    options: { recursive?: boolean },
    callback: (event: "change" | "rename", filename: string | null) => void,
  ): void => {
    try {
      const watcher = watch(directory, options, callback);
      watcher.unref();
      watcher.on("error", () => {
        monitor.watchFailed = true;
      });
      monitor.watchers.push(watcher);
    } catch {
      monitor.watchFailed = true;
    }
  };
  observe(repo.root, { recursive: true }, (event, filename) => {
    if (!filename) {
      monitor.watchFailed = true;
      return;
    }
    const normalized = String(filename).replaceAll("\\", "/");
    if (normalized === ".git" || normalized.startsWith(".git/")) return;
    changedPaths.add(
      event === "rename" ? path.posix.dirname(normalized) : normalized,
    );
  });
  observe(repo.gitDirectory, {}, (_event, filename) => {
    if (filename && String(filename).replaceAll("\\", "/") === "index")
      changedPaths.add(".");
  });
  return monitor;
}

const looseBlobEffect = Effect.fnUntraced(function* (
  objectDirectory: string,
  id: string,
  limit: number,
) {
  return yield* Effect.callback<Buffer | undefined, PassiveGitEffectError>(
    (resume) => {
      const source = createReadStream(
        path.join(objectDirectory, id.slice(0, 2), id.slice(2)),
      );
      const inflater = createInflate();
      let header = Buffer.alloc(0);
      let expectedSize: number | undefined;
      let body: Buffer | undefined;
      let bodyBytes = 0;
      let settled = false;
      const succeed = (value: Buffer | undefined): void => {
        if (settled) return;
        settled = true;
        source.destroy();
        inflater.destroy();
        resume(Effect.succeed(value));
      };
      const fail = (error: PassiveGitEffectError): void => {
        if (settled) return;
        settled = true;
        source.destroy();
        inflater.destroy();
        resume(Effect.fail(error));
      };
      const processChunk = (raw: Buffer): PassiveGitEffectError | undefined => {
        let data = raw;
        if (expectedSize === undefined) {
          const separator = data.indexOf(0);
          if (separator < 0) {
            if (header.length + data.length > GIT_OBJECT_HEADER_LIMIT)
              return scanError("invalid blob header");
            header =
              header.length === 0
                ? Buffer.from(data)
                : Buffer.concat([header, data]);
            return undefined;
          }
          if (header.length + separator > GIT_OBJECT_HEADER_LIMIT)
            return scanError("invalid blob header");
          const headerBytes =
            header.length === 0
              ? data.subarray(0, separator)
              : Buffer.concat([header, data.subarray(0, separator)]);
          const match = /^blob ([0-9]+)$/u.exec(headerBytes.toString("ascii"));
          if (!match?.[1]) return scanError("invalid blob");
          const size = Number(match[1]);
          if (!Number.isSafeInteger(size) || size > limit)
            return new PassiveGitFailure("too-large");
          expectedSize = size;
          body = Buffer.alloc(expectedSize);
          data = data.subarray(separator + 1);
        }
        if (
          !body ||
          expectedSize === undefined ||
          data.length > expectedSize - bodyBytes
        )
          return scanError("invalid blob");
        data.copy(body, bodyBytes);
        bodyBytes += data.length;
        return undefined;
      };
      source.once("error", (error) => inflater.destroy(error));
      inflater.once("error", (error) => {
        if (hasErrorCode(error, "ENOENT")) succeed(undefined);
        else fail(asPassiveError(error));
      });
      inflater.on("data", (chunk: Buffer) => {
        const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        const error = processChunk(data);
        if (error) fail(error);
      });
      inflater.once("end", () => {
        const result = body;
        if (
          expectedSize === undefined ||
          !result ||
          bodyBytes !== expectedSize
        ) {
          fail(scanError("invalid blob"));
          return;
        }
        succeed(result);
      });
      source.pipe(inflater);
      return Effect.sync(() => {
        source.destroy();
        inflater.destroy();
      });
    },
  );
});

function cacheBlob(repo: Repository, id: string, content: Buffer): void {
  if (content.length > WORKTREE_CONTENT_LIMIT) return;
  if (repo.blobCacheBytes + content.length > WORKTREE_CONTENT_LIMIT) {
    repo.blobCache.clear();
    repo.blobCacheBytes = 0;
  }
  repo.blobCache.set(id, content);
  repo.blobCacheBytes += content.length;
}

const loadHeadBlobsEffect = Effect.fnUntraced(function* (
  repo: Repository,
  ids: readonly string[],
) {
  const blobs = new Map<string, Buffer>();
  const missing: string[] = [];
  let blobBytes = 0;
  for (const id of new Set(ids)) {
    const cached = repo.blobCache.get(id);
    if (cached !== undefined) {
      if (cached.length > WORKTREE_CONTENT_LIMIT - blobBytes)
        return yield* Effect.fail(new PassiveGitFailure("too-large"));
      blobBytes += cached.length;
      blobs.set(id, cached);
      continue;
    }
    const content = yield* looseBlobEffect(
      repo.objectDirectory,
      id,
      WORKTREE_CONTENT_LIMIT - blobBytes,
    );
    if (content !== undefined) {
      blobBytes += content.length;
      blobs.set(id, content);
      cacheBlob(repo, id, content);
    } else missing.push(id);
  }
  if (missing.length > 0) {
    const batchOutputLimit =
      WORKTREE_CONTENT_LIMIT +
      missing.reduce((total, id) => total + id.length + 32, 0);
    const output = yield* runPassiveGitEffect(
      repo.root,
      ["cat-file", "--batch"],
      {
        input: Buffer.from(`${missing.join("\n")}\n`),
        stdoutLimit: batchOutputLimit,
      },
    );
    let offset = 0;
    for (const id of missing) {
      const headerEnd = output.indexOf(10, offset);
      if (headerEnd < 0 || headerEnd - offset > GIT_OBJECT_HEADER_LIMIT)
        return yield* scanError("invalid batch blob");
      const match = /^([0-9a-f]+) blob ([0-9]+)$/u.exec(
        output.subarray(offset, headerEnd).toString("ascii"),
      );
      if (!match?.[1] || match[1] !== id || !match[2])
        return yield* scanError("invalid batch blob");
      const size = Number(match[2]);
      if (
        !Number.isSafeInteger(size) ||
        size > WORKTREE_CONTENT_LIMIT - blobBytes
      )
        return yield* Effect.fail(new PassiveGitFailure("too-large"));
      const start = headerEnd + 1;
      const end = start + size;
      if (output[end] !== 10) return yield* scanError("invalid batch body");
      const content = Buffer.from(output.subarray(start, end));
      blobBytes += size;
      blobs.set(id, content);
      cacheBlob(repo, id, content);
      offset = end + 1;
    }
    if (offset !== output.length) return yield* scanError("invalid batch blob");
  }
  return blobs;
});

type FileState = { mode: string; content: Buffer };

function sameDirtyFile(
  left: DirtyFile | undefined,
  right: DirtyFile | undefined,
): boolean {
  if (!left || !right) return left === right;
  return (
    left.headMode === right.headMode &&
    left.headObjectId === right.headObjectId &&
    left.indexMode === right.indexMode &&
    left.indexObjectId === right.indexObjectId &&
    left.mode === right.mode &&
    left.contentObjectId === right.contentObjectId &&
    (left.content && right.content
      ? left.content.equals(right.content)
      : left.content === right.content)
  );
}

function lines(content: Buffer): string[] {
  return (content.toString("latin1").match(/[^\n]*\n|[^\n]+$/gu) ?? []).map(
    (line) => (line.endsWith("\r\n") ? `${line.slice(0, -2)}\n` : line),
  );
}

function sameFileState(
  left: FileState | undefined,
  right: FileState | undefined,
): boolean {
  if (!left || !right) return left === right;
  return left.mode === right.mode && left.content.equals(right.content);
}

function lineDelta(
  before: Buffer,
  after: Buffer,
): { additions: number; deletions: number } | PassiveGitEffectError {
  const left = lines(before);
  const right = lines(after);
  const maximum = left.length + right.length;
  let frontier = new Map<number, number>([[1, 0]]);
  let operations = 0;
  for (let distance = 0; distance <= maximum; distance += 1) {
    const next = new Map<number, number>();
    for (let diagonal = -distance; diagonal <= distance; diagonal += 2) {
      operations += 1;
      if (operations > MAX_DIFF_OPERATIONS)
        return new PassiveGitFailure("too-large");
      let x =
        diagonal === -distance ||
        (diagonal !== distance &&
          (frontier.get(diagonal - 1) ?? -1) <
            (frontier.get(diagonal + 1) ?? -1))
          ? (frontier.get(diagonal + 1) ?? 0)
          : (frontier.get(diagonal - 1) ?? 0) + 1;
      let y = x - diagonal;
      while (x < left.length && y < right.length && left[x] === right[y]) {
        x += 1;
        y += 1;
      }
      if (x >= left.length && y >= right.length) {
        return {
          additions: (distance + right.length - left.length) / 2,
          deletions: (distance + left.length - right.length) / 2,
        };
      }
      next.set(diagonal, x);
    }
    frontier = next;
  }
  return scanError("line diff failed");
}

function isBinary(content: Buffer): boolean {
  return content.subarray(0, 8_000).includes(0);
}

function binarySimilarity(left: Buffer, right: Buffer): number {
  const maximum = Math.max(left.length, right.length);
  if (maximum === 0) return 1;
  let equalBytes = 0;
  for (let index = 0; index < Math.min(left.length, right.length); index += 1) {
    if (left[index] === right[index]) equalBytes += 1;
  }
  return equalBytes / maximum;
}

const compareEffect = Effect.fnUntraced(function* (
  repo: Repository,
  baseline: Snapshot,
  settlement: Snapshot,
) {
  if (baseline.head !== settlement.head) return yield* new HeadChangedError({});
  const paths = new Set(
    [...baseline.files.keys(), ...settlement.files.keys()].filter(
      (filePath) =>
        !sameDirtyFile(
          baseline.files.get(filePath),
          settlement.files.get(filePath),
        ),
    ),
  );
  const ids = [...paths].flatMap((filePath) => {
    const sources = [
      baseline.files.get(filePath),
      settlement.files.get(filePath),
    ];
    return sources.flatMap((source) =>
      [
        source?.headObjectId,
        source?.indexObjectId,
        source?.contentObjectId,
      ].filter((id): id is string => Boolean(id)),
    );
  });
  const headBlobs = yield* loadHeadBlobsEffect(repo, ids);
  const cleanHeadState = (
    fallback: DirtyFile | undefined,
  ): FileState | undefined | PassiveGitScanError => {
    if (!fallback?.headMode || !fallback.headObjectId) return undefined;
    const content = headBlobs.get(fallback.headObjectId);
    if (!content) return scanError("missing HEAD blob");
    return { mode: fallback.headMode, content };
  };
  const current = (
    file: DirtyFile | undefined,
    fallback: DirtyFile | undefined,
  ): FileState | undefined | PassiveGitScanError => {
    if (!file) return cleanHeadState(fallback);
    if (!file.mode) return undefined;
    const content =
      file.content ??
      (file.contentObjectId ? headBlobs.get(file.contentObjectId) : undefined);
    if (!content) return scanError("missing selected blob");
    return { mode: file.mode, content };
  };
  const indexed = (
    file: DirtyFile | undefined,
    fallback: DirtyFile | undefined,
  ): FileState | undefined | PassiveGitScanError => {
    if (!file) return cleanHeadState(fallback);
    if (!file.indexMode || !file.indexObjectId) return undefined;
    const content = headBlobs.get(file.indexObjectId);
    if (!content) return scanError("missing index blob");
    return { mode: file.indexMode, content };
  };
  const removed: Array<{ path: string; file: FileState }> = [];
  const added: Array<{ path: string; file: FileState }> = [];
  const modified: Array<{ path: string; before: FileState; after: FileState }> =
    [];
  for (const filePath of paths) {
    const beforeEntry = baseline.files.get(filePath);
    const afterEntry = settlement.files.get(filePath);
    const worktreeBefore = current(beforeEntry, afterEntry);
    if (worktreeBefore instanceof PassiveGitScanError)
      return yield* worktreeBefore;
    const worktreeAfter = current(afterEntry, beforeEntry);
    if (worktreeAfter instanceof PassiveGitScanError)
      return yield* worktreeAfter;
    const indexBefore = indexed(beforeEntry, afterEntry);
    if (indexBefore instanceof PassiveGitScanError) return yield* indexBefore;
    const indexAfter = indexed(afterEntry, beforeEntry);
    if (indexAfter instanceof PassiveGitScanError) return yield* indexAfter;
    const [before, after] = sameFileState(worktreeBefore, worktreeAfter)
      ? [indexBefore, indexAfter]
      : [worktreeBefore, worktreeAfter];
    if (sameFileState(before, after)) continue;
    if (!before && after) added.push({ path: filePath, file: after });
    else if (before && !after) removed.push({ path: filePath, file: before });
    else if (before && after) modified.push({ path: filePath, before, after });
  }

  const renames = new Map<
    string,
    { path: string; file: FileState; additions: number; deletions: number }
  >();
  const consumedAdditions = new Set<string>();
  for (const oldFile of removed) {
    const exact = added.find(
      (candidate) =>
        !consumedAdditions.has(candidate.path) &&
        candidate.file.content.equals(oldFile.file.content),
    );
    if (!exact) continue;
    renames.set(oldFile.path, { ...exact, additions: 0, deletions: 0 });
    consumedAdditions.add(exact.path);
  }
  if (removed.length * added.length <= MAX_FUZZY_RENAME_PAIRS) {
    for (const oldFile of removed) {
      if (renames.has(oldFile.path)) continue;
      const oldIsBinary = isBinary(oldFile.file.content);
      let best:
        | {
            path: string;
            file: FileState;
            additions: number;
            deletions: number;
            score: number;
          }
        | undefined;
      for (const candidate of added) {
        if (
          consumedAdditions.has(candidate.path) ||
          isBinary(candidate.file.content) !== oldIsBinary
        )
          continue;
        const delta = oldIsBinary
          ? { additions: 0, deletions: 0 }
          : lineDelta(oldFile.file.content, candidate.file.content);
        if (!("additions" in delta)) return yield* Effect.fail(delta);
        const score = oldIsBinary
          ? binarySimilarity(oldFile.file.content, candidate.file.content)
          : (lines(oldFile.file.content).length +
              lines(candidate.file.content).length -
              delta.additions -
              delta.deletions) /
            (2 *
              Math.max(
                lines(oldFile.file.content).length,
                lines(candidate.file.content).length,
                1,
              ));
        if (score >= 0.5 && (!best || score > best.score))
          best = { ...candidate, ...delta, score };
      }
      if (!best) continue;
      renames.set(oldFile.path, best);
      consumedAdditions.add(best.path);
    }
  }

  const changes: ChangedFile[] = [];
  for (const oldFile of removed) {
    const rename = renames.get(oldFile.path);
    if (rename) {
      const binary =
        isBinary(oldFile.file.content) || isBinary(rename.file.content);
      changes.push({
        kind: "renamed",
        path: rename.path,
        previousPath: oldFile.path,
        additions: rename.additions,
        deletions: rename.deletions,
        ...(binary
          ? { detail: "binary" as const }
          : oldFile.file.mode !== rename.file.mode &&
              rename.additions === 0 &&
              rename.deletions === 0
            ? { detail: "mode" as const }
            : {}),
      });
      continue;
    }
    const binary = isBinary(oldFile.file.content);
    changes.push({
      kind: "deleted",
      path: oldFile.path,
      additions: 0,
      deletions: binary ? 0 : lines(oldFile.file.content).length,
      ...(binary ? { detail: "binary" as const } : {}),
    });
  }
  for (const newFile of added) {
    if (consumedAdditions.has(newFile.path)) continue;
    const binary = isBinary(newFile.file.content);
    changes.push({
      kind: "added",
      path: newFile.path,
      additions: binary ? 0 : lines(newFile.file.content).length,
      deletions: 0,
      ...(binary ? { detail: "binary" as const } : {}),
    });
  }
  for (const file of modified) {
    const binary =
      isBinary(file.before.content) || isBinary(file.after.content);
    const delta =
      binary || file.before.content.equals(file.after.content)
        ? { additions: 0, deletions: 0 }
        : lineDelta(file.before.content, file.after.content);
    if (!("additions" in delta)) return yield* Effect.fail(delta);
    changes.push({
      kind: "modified",
      path: file.path,
      ...delta,
      ...(binary
        ? { detail: "binary" as const }
        : file.before.mode !== file.after.mode &&
            file.before.content.equals(file.after.content)
          ? { detail: "mode" as const }
          : {}),
    });
  }
  changes.sort((left, right) =>
    left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
  );
  const additions = changes.reduce((total, file) => total + file.additions, 0);
  const deletions = changes.reduce((total, file) => total + file.deletions, 0);
  const summary: ChangeSummary = {
    state: "available",
    totalFiles: changes.length,
    additions,
    deletions,
    files: changes.slice(0, MAX_RECEIPT_FILES),
    omittedFiles: Math.max(0, changes.length - MAX_RECEIPT_FILES),
  };
  return summary;
});

function unavailableCollection(
  reason: ChangeUnavailableReason,
): ChangeReceiptCollection {
  const summary: ChangeSummary = { state: "unavailable", reason };
  return {
    finish: () => Promise.resolve(summary),
    dispose: () => Promise.resolve(),
  };
}

function unavailableForError(error: unknown): ChangeReceiptCollection {
  const reason: ChangeUnavailableReason =
    error instanceof PassiveGitFailure &&
    decode(error.stderr).includes("not a git repository")
      ? "not-git"
      : error instanceof PassiveGitFailure
        ? error.reason
        : "error";
  return unavailableCollection(reason);
}

export const beginChangeReceiptEffect = Effect.fn("changeReceipt.begin")(
  function* (cwd: string) {
    const attempt = Effect.gen(function* () {
      let repo = yield* repositoryEffect(cwd);
      const existing = repositoryMonitors.get(repo.root);
      if (existing && !sameRepository(existing.repo, repo)) {
        discardMonitor(existing);
      }
      let monitor: RepositoryMonitor;
      if (existing && sameRepository(existing.repo, repo)) {
        monitor = existing;
        repo = existing.repo;
      } else {
        monitor = createMonitor(repo, yield* snapshotEffect(repo));
        repositoryMonitors.set(repo.root, monitor);
      }
      if (monitor.inUse)
        return yield* scanError("change collection already active");
      const idleChanges = [...monitor.changedPaths];
      monitor.changedPaths.clear();
      yield* Effect.gen(function* () {
        const [head, settings] = yield* Effect.all(
          [
            currentHeadEffect(repo),
            passiveWorktreeSettingsEffect((args) =>
              runPassiveGitEffect(repo.root, args),
            ),
          ],
          { concurrency: "unbounded" },
        );
        monitor.snapshot =
          head !== monitor.snapshot.head ||
          settings.fileMode !== monitor.snapshot.fileMode ||
          settings.symlinks !== monitor.snapshot.symlinks
            ? yield* snapshotEffect(repo)
            : yield* refreshSnapshotEffect(monitor, idleChanges);
      }).pipe(
        Effect.onError(() =>
          Effect.sync(() => {
            discardMonitor(monitor);
          }),
        ),
      );
      const baseline = monitor.snapshot;
      monitor.inUse = true;
      let disposed = false;
      const finishEffect = Effect.gen(function* () {
        if (disposed) {
          const summary: ChangeSummary = {
            state: "unavailable",
            reason: "error",
          };
          return summary;
        }
        disposed = true;
        const finishInner = Effect.gen(function* () {
          monitor.changedPaths.clear();
          let settlement = yield* snapshotEffect(repo);
          while (monitor.changedPaths.size > 0) {
            const observedPaths = [...monitor.changedPaths];
            monitor.changedPaths.clear();
            settlement = yield* refreshSnapshotEffect(
              monitor,
              observedPaths,
              settlement,
            );
          }
          if ((yield* currentHeadEffect(repo)) !== baseline.head)
            return yield* new HeadChangedError({});
          const summary = yield* compareEffect(repo, baseline, settlement);
          monitor.snapshot = settlement;
          return summary;
        });
        return yield* finishInner.pipe(
          Effect.catchTag("HeadChanged", () =>
            Effect.sync((): ChangeSummary => {
              discardMonitor(monitor);
              return { state: "unavailable", reason: "head-changed" };
            }),
          ),
          Effect.catch((error) =>
            Effect.sync((): ChangeSummary => {
              discardMonitor(monitor);
              return {
                state: "unavailable",
                reason:
                  error instanceof PassiveGitFailure ? error.reason : "error",
              };
            }),
          ),
          Effect.catchDefect(() =>
            Effect.sync((): ChangeSummary => {
              discardMonitor(monitor);
              return { state: "unavailable", reason: "error" };
            }),
          ),
          Effect.ensuring(
            Effect.sync(() => {
              monitor.inUse = false;
            }),
          ),
        );
      });
      const disposeEffect = Effect.sync(() => {
        disposed = true;
        monitor.inUse = false;
      });
      const collection: ChangeReceiptCollection = {
        finish: () => Effect.runPromise(finishEffect),
        dispose: () => Effect.runPromise(disposeEffect),
      };
      return collection;
    });
    return yield* attempt.pipe(
      Effect.catch((error) => Effect.sync(() => unavailableForError(error))),
      Effect.catchDefect((defect) =>
        Effect.sync(() => unavailableForError(defect)),
      ),
    );
  },
);

export function beginChangeReceipt(
  cwd: string,
): Promise<ChangeReceiptCollection> {
  return Effect.runPromise(beginChangeReceiptEffect(cwd));
}

export function disposeChangeReceipts(): void {
  for (const monitor of repositoryMonitors.values()) discardMonitor(monitor);
  repositoryMonitors.clear();
}
