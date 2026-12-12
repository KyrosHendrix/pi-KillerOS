import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  openSync,
  realpathSync,
  statSync,
  type BigIntStats,
} from "node:fs";
import { spawn } from "node:child_process";
import { lstat, open, readlink } from "node:fs/promises";
import path from "node:path";
import { Effect, Schema } from "effect";
import { hasErrorCode } from "./errors.ts";
import { terminateWindowsProcessTreeEffect } from "./process-tree.ts";

export const WORKTREE_CONTENT_LIMIT = 128 * 1024 * 1024;
const PASSIVE_METADATA_ARGS = ["-c", "core.fsmonitor=false"] as const;
const GIT_TIMEOUT_MS = 5_000;
const GIT_OUTPUT_LIMIT = 16 * 1024 * 1024;

export class PassiveGitFailure extends Error {
  readonly reason: "error" | "timeout" | "too-large";
  readonly stderr: Buffer;

  constructor(reason: PassiveGitFailure["reason"], stderr = Buffer.alloc(0)) {
    super(reason);
    this.reason = reason;
    this.stderr = stderr;
  }
}

export class PassiveGitScanError extends Schema.TaggedError<PassiveGitScanError>()(
  "PassiveGitScanError",
  {
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

export type PassiveGitEffectError = PassiveGitFailure | PassiveGitScanError;

function toPassiveGitError(cause: unknown): PassiveGitEffectError {
  if (
    cause instanceof PassiveGitFailure ||
    cause instanceof PassiveGitScanError
  )
    return cause;
  return new PassiveGitScanError({
    message: cause instanceof Error ? cause.message : String(cause),
    cause,
  });
}

function hasPassiveCode(error: PassiveGitEffectError, code: string): boolean {
  return (
    hasErrorCode(error, code) ||
    (error instanceof PassiveGitScanError && hasErrorCode(error.cause, code))
  );
}

export type PassiveGitRunner = (args: readonly string[]) => Promise<Buffer>;

export type PassiveGitRunnerEffect = (
  args: readonly string[],
) => Effect.Effect<Buffer, PassiveGitEffectError>;

function runnerEffect(runGit: PassiveGitRunner): PassiveGitRunnerEffect {
  return (args) =>
    Effect.tryPromise({ try: () => runGit(args), catch: toPassiveGitError });
}

function decodeBufferEffect(
  buffer: Buffer,
): Effect.Effect<string, PassiveGitEffectError> {
  return Effect.try({ try: () => decode(buffer), catch: toPassiveGitError });
}

let consoleAttached: boolean | undefined;

export function hideGitConsole(): boolean {
  if (consoleAttached === undefined) {
    try {
      closeSync(openSync("\\\\.\\CONOUT$", "w"));
      consoleAttached = true;
    } catch {
      consoleAttached = false;
    }
  }
  return !consoleAttached;
}

export const resolvePassiveHeadEffect = Effect.fn(
  "passiveGit.resolvePassiveHead",
)(function* (runGit: PassiveGitRunnerEffect) {
  const head = (yield* decodeBufferEffect(
    yield* runGit(["rev-parse", "--revs-only", "--end-of-options", "HEAD"]),
  )).trim();
  if (head && !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u.test(head))
    return yield* new PassiveGitScanError({
      message: "invalid HEAD",
      cause: new Error("invalid HEAD"),
    });
  return head || "(initial)";
});

export type PassiveWorktreeFile = {
  path: string;
  headMode?: string;
  headObjectId?: string;
  indexMode?: string;
  indexObjectId?: string;
  mode?: string;
  content?: Buffer;
  contentObjectId?: string;
};

export type PassiveWorktreeSnapshot = {
  head: string;
  files: Map<string, PassiveWorktreeFile>;
  fileMode: boolean;
  symlinks: boolean;
};

type PassiveWorktreeSettings = Pick<
  PassiveWorktreeSnapshot,
  "fileMode" | "symlinks"
> & { autoCrlf: string };

export const passiveWorktreeSettingsEffect = Effect.fn(
  "passiveGit.passiveWorktreeSettings",
)(function* (runGit: PassiveGitRunnerEffect) {
  const output = yield* decodeBufferEffect(
    yield* runGit([
      "-c",
      "killeros.probe=true",
      "config",
      "-z",
      "--type=bool-or-str",
      "--get-regexp",
      "^(core\\.(autocrlf|filemode|symlinks)|killeros\\.probe)$",
    ]),
  );
  const values = new Map<string, string[]>();
  for (const record of output.split("\0")) {
    if (!record) continue;
    const separator = record.indexOf("\n");
    const key = separator < 0 ? record : record.slice(0, separator);
    values.set(key, [
      ...(values.get(key) ?? []),
      separator < 0 ? "true" : record.slice(separator + 1),
    ]);
  }
  if (!values.has("killeros.probe"))
    return yield* new PassiveGitScanError({
      message: "incomplete Git settings",
      cause: new Error("incomplete Git settings"),
    });
  const bool = (key: string): boolean | PassiveGitScanError => {
    const all = values.get(key) ?? ["true"];
    if (all.some((value) => value !== "true" && value !== "false"))
      return new PassiveGitScanError({
        message: `invalid ${key}`,
        cause: new Error(`invalid ${key}`),
      });
    return all.at(-1) === "true";
  };
  const fileMode = bool("core.filemode");
  if (fileMode instanceof PassiveGitScanError) return yield* fileMode;
  const symlinks = bool("core.symlinks");
  if (symlinks instanceof PassiveGitScanError) return yield* symlinks;
  return {
    autoCrlf: (values.get("core.autocrlf")?.at(-1) ?? "false")
      .trim()
      .toLowerCase(),
    fileMode,
    symlinks,
  };
});

export function passiveWorktreeSettings(
  runGit: PassiveGitRunner,
): Promise<PassiveWorktreeSettings> {
  return Effect.runPromise(passiveWorktreeSettingsEffect(runnerEffect(runGit)));
}

export function passiveWorktreeMode(
  actual: string,
  indexed: string | undefined,
  settings: Pick<PassiveWorktreeSnapshot, "fileMode" | "symlinks">,
): string {
  if (actual === "100644" || actual === "100755") {
    if (indexed === "120000" && !settings.symlinks) return indexed;
    if ((indexed === "100644" || indexed === "100755") && !settings.fileMode)
      return indexed;
  }
  return actual;
}

type IndexEntry = {
  mode: string;
  objectId: string;
  eolAttributes: string;
  ctimeNanoseconds: bigint;
  mtimeNanoseconds: bigint;
  size: bigint;
  skipWorktree: boolean;
};

type TreeEntry = { mode: string; objectId: string };

function searchPathEntries(env: NodeJS.ProcessEnv): string[] {
  const values: string[] = [];
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === "path" && typeof value === "string")
      values.push(value);
  }
  const entries: string[] = [];
  for (const value of values) entries.push(...value.split(path.delimiter));
  return entries;
}

function pathExtensionEntries(env: NodeJS.ProcessEnv): string[] {
  let raw: string | undefined;
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === "pathext" && typeof value === "string") {
      raw = value;
      break;
    }
  }
  raw ??= ".COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC;.CPL";
  return raw
    .split(";")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => (entry.startsWith(".") ? entry : `.${entry}`));
}

function unquoted(entry: string): string {
  if (entry.length >= 2) {
    const first = entry[0];
    const last = entry[entry.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'"))
      return entry.slice(1, -1);
  }
  return entry;
}

function inspectedRoot(cwd: string): string | undefined {
  if (!cwd || typeof cwd !== "string") return undefined;
  let start: string;
  try {
    start = path.resolve(cwd);
  } catch {
    return undefined;
  }
  let base: string;
  try {
    base = realpathSync.native(start);
  } catch {
    base = start;
  }
  let current = base;
  for (;;) {
    try {
      if (existsSync(path.join(current, ".git"))) {
        try {
          return realpathSync.native(current);
        } catch {
          return current;
        }
      }
    } catch {}
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return base;
}

function insideInspected(candidate: string, root: string): boolean {
  const normalizedCandidate = path.normalize(candidate).toLowerCase();
  const normalizedRoot = path.normalize(root).toLowerCase();
  const trimmed =
    normalizedRoot.length > 3 && normalizedRoot.endsWith(path.sep)
      ? normalizedRoot.slice(0, -1)
      : normalizedRoot;
  if (normalizedCandidate === trimmed) return true;
  return normalizedCandidate.startsWith(`${trimmed}${path.sep}`);
}

function traversesInspected(candidate: string, root: string): boolean {
  let current = path.dirname(candidate);
  for (;;) {
    try {
      if (insideInspected(realpathSync.native(current), root)) return true;
    } catch {
      return true;
    }
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

export function passiveGitCommand(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const root = inspectedRoot(cwd);
  if (!root) return undefined;
  const entries = searchPathEntries(env);
  if (entries.length === 0) return undefined;
  const baseNames = [
    "git",
    ...pathExtensionEntries(env).map((extension) => `git${extension}`),
  ];
  for (const raw of entries) {
    if (raw === "" || raw.trim() === "") continue;
    const directory = unquoted(raw);
    if (
      directory === "" ||
      directory.trim() === "" ||
      !path.isAbsolute(directory)
    )
      continue;
    for (const base of baseNames) {
      const candidate = path.join(directory, base);
      if (insideInspected(candidate, root)) continue;
      try {
        if (!statSync(candidate).isFile()) continue;
      } catch {
        continue;
      }
      let resolved: string;
      try {
        resolved = realpathSync.native(candidate);
      } catch {
        continue;
      }
      if (
        path.isAbsolute(resolved) &&
        !insideInspected(resolved, root) &&
        !traversesInspected(candidate, root)
      )
        return resolved;
    }
  }
  return undefined;
}

export function passiveGitEnv(
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  const selectors = [
    "GIT_DIR",
    "GIT_CEILING_DIRECTORIES",
    "GIT_DISCOVERY_ACROSS_FILESYSTEM",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_COMMON_DIR",
    "GIT_NAMESPACE",
  ];
  let hasPath = false;
  for (const key of Object.keys(env)) {
    const normalized = key.toUpperCase();
    if (
      selectors.includes(normalized) ||
      normalized === "GIT_OPTIONAL_LOCKS" ||
      normalized === "GIT_NO_LAZY_FETCH" ||
      normalized === "LC_ALL" ||
      normalized === "LANGUAGE"
    ) {
      delete env[key];
    } else if (normalized === "PATH") {
      env[key] = "";
      hasPath = true;
    }
  }
  if (!hasPath) env.PATH = "";
  env.GIT_OPTIONAL_LOCKS = "0";
  env.GIT_NO_LAZY_FETCH = "1";
  env.LC_ALL = "C";
  return env;
}

export function decode(buffer: Buffer): string {
  return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
}

const parseIndexEffect = Effect.fnUntraced(function* (output: Buffer) {
  const text = yield* decodeBufferEffect(output);
  const pattern =
    /([0-7]{6}) ([0-9a-f]{40}(?:[0-9a-f]{24})?) ([0-3])\t([^\t]*)\t([^\0]*)\0  ctime: (\d+):(\d+)\n  mtime: (\d+):(\d+)\n  dev: \d+\tino: \d+\n  uid: \d+\tgid: \d+\n  size: (\d+)\tflags: ([0-9a-f]+)\n/gu;
  const entries = new Map<string, IndexEntry>();
  let end = 0;
  for (const match of text.matchAll(pattern)) {
    if (match.index !== end)
      return yield* new PassiveGitScanError({
        message: "invalid index metadata",
        cause: new Error("invalid index metadata"),
      });
    end = match.index + match[0].length;
    const [
      ,
      mode,
      objectId,
      stage,
      eolAttributes,
      filePath,
      ctimeSeconds,
      ctimeNanoseconds,
      mtimeSeconds,
      mtimeNanoseconds,
      size,
      flags,
    ] = match;
    if (
      !mode ||
      !objectId ||
      !stage ||
      eolAttributes === undefined ||
      filePath === undefined ||
      !ctimeSeconds ||
      !ctimeNanoseconds ||
      !mtimeSeconds ||
      !mtimeNanoseconds ||
      !size ||
      !flags ||
      stage !== "0"
    ) {
      return yield* new PassiveGitScanError({
        message: "unsupported index entry",
        cause: new Error("unsupported index entry"),
      });
    }
    entries.set(filePath, {
      mode,
      objectId,
      eolAttributes: eolAttributes.trim(),
      ctimeNanoseconds:
        BigInt(ctimeSeconds) * 1_000_000_000n + BigInt(ctimeNanoseconds),
      mtimeNanoseconds:
        BigInt(mtimeSeconds) * 1_000_000_000n + BigInt(mtimeNanoseconds),
      size: BigInt(size),
      skipWorktree: (Number.parseInt(flags, 16) & 0x40000000) !== 0,
    });
  }
  if (end !== text.length)
    return yield* new PassiveGitScanError({
      message: "incomplete index metadata",
      cause: new Error("incomplete index metadata"),
    });
  return entries;
});

const parseTreeEffect = Effect.fnUntraced(function* (output: Buffer) {
  const entries = new Map<string, TreeEntry>();
  for (const record of (yield* decodeBufferEffect(output)).split("\0")) {
    if (!record) continue;
    const match =
      /^([0-7]{6}) (?:blob|commit) ([0-9a-f]{40}(?:[0-9a-f]{24})?)\t([^\0]+)$/u.exec(
        record,
      );
    if (!match?.[1] || !match[2] || !match[3])
      return yield* new PassiveGitScanError({
        message: "invalid tree entry",
        cause: new Error("invalid tree entry"),
      });
    entries.set(match[3], { mode: match[1], objectId: match[2] });
  }
  return entries;
});

const parsePathsEffect = Effect.fnUntraced(function* (output: Buffer) {
  const records = (yield* decodeBufferEffect(output)).split("\0");
  if (records.at(-1) !== "")
    return yield* new PassiveGitScanError({
      message: "incomplete path list",
      cause: new Error("incomplete path list"),
    });
  return records.slice(0, -1);
});

const worktreeModeEffect = Effect.fnUntraced(function* (stats: BigIntStats) {
  if (stats.isSymbolicLink()) return "120000";
  if (!stats.isFile())
    return yield* new PassiveGitScanError({
      message: "unsupported worktree entry",
      cause: new Error("unsupported worktree entry"),
    });
  return stats.mode & 0o111n ? "100755" : "100644";
});

const readBoundedFileEffect = Effect.fnUntraced(function* (
  filePath: string,
  limit: number,
) {
  return yield* Effect.acquireUseRelease(
    Effect.tryPromise({
      try: () => open(filePath, "r"),
      catch: toPassiveGitError,
    }),
    (handle) =>
      Effect.exit(
        Effect.gen(function* () {
          const stats = yield* Effect.tryPromise({
            try: () => handle.stat(),
            catch: toPassiveGitError,
          });
          if (!stats.isFile())
            return yield* Effect.fail(new PassiveGitFailure("error"));
          if (stats.size > limit)
            return yield* Effect.fail(new PassiveGitFailure("too-large"));
          const content = Buffer.alloc(stats.size + 1);
          let length = 0;
          while (length < content.length) {
            const { bytesRead } = yield* Effect.tryPromise({
              try: () =>
                handle.read(content, length, content.length - length, length),
              catch: toPassiveGitError,
            });
            if (bytesRead === 0) break;
            length += bytesRead;
          }
          if (length > stats.size)
            return yield* Effect.fail(new PassiveGitFailure("error"));
          return content.subarray(0, length);
        }),
      ),
    (handle) =>
      Effect.tryPromise({
        try: () => handle.close(),
        catch: toPassiveGitError,
      }),
  ).pipe(Effect.flatten);
});

const worktreeContentEffect = Effect.fnUntraced(function* (
  absolutePath: string,
  stats: BigIntStats,
  limit: number,
) {
  if (stats.isSymbolicLink()) {
    const target = yield* Effect.tryPromise({
      try: () => readlink(absolutePath),
      catch: toPassiveGitError,
    });
    return Buffer.from(target);
  }
  if (stats.size > BigInt(limit))
    return yield* Effect.fail(new PassiveGitFailure("too-large"));
  return yield* readBoundedFileEffect(absolutePath, limit);
});

export const readWorktreeFileEffect = Effect.fn("passiveGit.readWorktreeFile")(
  function* (root: string, filePath: string, limit: number) {
    const absolutePath = path.join(root, ...filePath.split("/"));
    const stats = yield* Effect.tryPromise({
      try: () => lstat(absolutePath, { bigint: true }),
      catch: toPassiveGitError,
    });
    return {
      mode: yield* worktreeModeEffect(stats),
      content: yield* worktreeContentEffect(absolutePath, stats, limit),
    };
  },
);

const readFileStateEffect = Effect.fnUntraced(function* (
  root: string,
  entry: IndexEntry | undefined,
  filePath: string,
  remaining: number,
) {
  const absolutePath = path.join(root, ...filePath.split("/"));
  const stats = yield* Effect.tryPromise({
    try: () => lstat(absolutePath, { bigint: true }),
    catch: toPassiveGitError,
  });
  const mode = yield* worktreeModeEffect(stats);
  const statsMatch =
    entry !== undefined &&
    entry.mode === mode &&
    entry.size === stats.size &&
    entry.ctimeNanoseconds === stats.ctimeNs &&
    entry.mtimeNanoseconds === stats.mtimeNs;
  if (statsMatch) return { mode, statsMatch, content: undefined };
  return {
    mode,
    content: yield* worktreeContentEffect(absolutePath, stats, remaining),
    statsMatch,
  };
});

function blobObjectId(content: Buffer, length: number): string {
  const algorithm = length === 64 ? "sha256" : "sha1";
  return createHash(algorithm)
    .update(`blob ${content.length}\0`)
    .update(content)
    .digest("hex");
}

function matchesIndex(
  content: Buffer,
  entry: IndexEntry,
  autoCrlf: string,
): boolean {
  if (blobObjectId(content, entry.objectId.length) === entry.objectId)
    return true;
  if (entry.mode === "120000" || !content.includes(Buffer.from("\r\n")))
    return false;
  const attributes = entry.eolAttributes;
  if (attributes === "-text") return false;
  const automatic = attributes.startsWith("text=auto") || !attributes;
  if (!attributes && !["true", "input"].includes(autoCrlf)) return false;
  if (automatic) {
    let printable = 0;
    let nonprintable = 0;
    for (let index = 0; index < content.length; index += 1) {
      const byte = content[index];
      if (byte === 0 || (byte === 13 && content[index + 1] !== 10))
        return false;
      if (
        byte === 13 ||
        byte === 10 ||
        (byte === 26 && index === content.length - 1)
      )
        continue;
      if (byte === 127 || (byte < 32 && ![8, 9, 12, 27].includes(byte)))
        nonprintable += 1;
      else printable += 1;
    }
    if (Math.floor(printable / 128) < nonprintable) return false;
  }
  const normalized = Buffer.from(
    content.toString("latin1").replaceAll("\r\n", "\n"),
    "latin1",
  );
  return blobObjectId(normalized, entry.objectId.length) === entry.objectId;
}

export const inspectWorktreeWithoutFiltersEffect = Effect.fn(
  "passiveGit.inspectWorktreeWithoutFilters",
)(function* (
  root: string,
  runGit: PassiveGitRunnerEffect,
  untracked: "content" | "paths" = "content",
) {
  const [indexOutput, untrackedOutput, head, settingsResult] =
    yield* Effect.all(
      [
        runGit([
          ...PASSIVE_METADATA_ARGS,
          "ls-files",
          "--cached",
          "--debug",
          "-z",
          "--full-name",
          "--format=%(objectmode) %(objectname) %(stage)%x09%(eolattr)%x09%(path)",
        ]),
        runGit([
          ...PASSIVE_METADATA_ARGS,
          "ls-files",
          "--others",
          "--exclude-standard",
          "-z",
          "--full-name",
        ]),
        resolvePassiveHeadEffect(runGit),
        passiveWorktreeSettingsEffect(runGit),
      ],
      { concurrency: "unbounded" },
    );
  const { autoCrlf, ...settings } = settingsResult;
  const index = yield* parseIndexEffect(indexOutput);
  const tree =
    head !== "(initial)"
      ? yield* parseTreeEffect(
          yield* runGit(["ls-tree", "-r", "-z", "--full-tree", head]),
        )
      : new Map<string, TreeEntry>();
  const files = new Map<string, PassiveWorktreeFile>();
  let contentBytes = 0;

  for (const filePath of new Set([...tree.keys(), ...index.keys()])) {
    const headEntry = tree.get(filePath);
    const indexEntry = index.get(filePath);
    if (headEntry?.mode === "160000" || indexEntry?.mode === "160000") continue;
    const staged =
      headEntry?.mode !== indexEntry?.mode ||
      headEntry?.objectId !== indexEntry?.objectId;
    let mode: string | undefined;
    let content: Buffer | undefined;
    let worktreeChanged = false;
    if (indexEntry && !indexEntry.skipWorktree) {
      const state = yield* readFileStateEffect(
        root,
        indexEntry,
        filePath,
        WORKTREE_CONTENT_LIMIT - contentBytes,
      ).pipe(
        Effect.catchTag("PassiveGitScanError", (error) =>
          hasPassiveCode(error, "ENOENT")
            ? Effect.succeed("enoent" as const)
            : Effect.fail(error),
        ),
      );
      if (state === "enoent") {
        worktreeChanged = true;
      } else {
        mode = passiveWorktreeMode(state.mode, indexEntry.mode, settings);
        content = state.content;
        if (content) contentBytes += content.length;
        worktreeChanged =
          !state.statsMatch &&
          (mode !== indexEntry.mode ||
            !content ||
            !matchesIndex(content, indexEntry, autoCrlf));
      }
    }
    if (!staged && !worktreeChanged) continue;
    files.set(filePath, {
      path: filePath,
      headMode: headEntry?.mode,
      headObjectId: headEntry?.objectId,
      indexMode: indexEntry?.mode,
      indexObjectId: indexEntry?.objectId,
      mode: worktreeChanged ? mode : indexEntry?.mode,
      ...(worktreeChanged && content
        ? { content }
        : indexEntry
          ? { contentObjectId: indexEntry.objectId }
          : {}),
    });
  }

  for (const filePath of yield* parsePathsEffect(untrackedOutput)) {
    if (untracked === "paths") {
      const stats = yield* Effect.tryPromise({
        try: () =>
          lstat(path.join(root, ...filePath.split("/")), { bigint: true }),
        catch: toPassiveGitError,
      });
      files.set(filePath, {
        ...files.get(filePath),
        path: filePath,
        mode: yield* worktreeModeEffect(stats),
        contentObjectId: undefined,
      });
      continue;
    }
    const state = yield* readFileStateEffect(
      root,
      undefined,
      filePath,
      WORKTREE_CONTENT_LIMIT - contentBytes,
    );
    if (!state.content)
      return yield* new PassiveGitScanError({
        message: "missing untracked content",
        cause: new Error("missing untracked content"),
      });
    contentBytes += state.content.length;
    const previous = files.get(filePath);
    files.set(filePath, {
      ...previous,
      path: filePath,
      mode: state.mode,
      content: state.content,
      contentObjectId: undefined,
    });
  }
  return { head, files, ...settings };
});

export function inspectWorktreeWithoutFilters(
  root: string,
  runGit: PassiveGitRunner,
  untracked: "content" | "paths" = "content",
): Promise<PassiveWorktreeSnapshot> {
  return Effect.runPromise(
    inspectWorktreeWithoutFiltersEffect(root, runnerEffect(runGit), untracked),
  );
}

function safeGitCommand(cwd: string): string | undefined {
  try {
    return passiveGitCommand(cwd);
  } catch {
    return undefined;
  }
}

export const runPassiveGitEffect = Effect.fn("passiveGit.runPassiveGit")(
  function* (
    cwd: string,
    args: readonly string[],
    {
      input,
      stdoutLimit = GIT_OUTPUT_LIMIT,
      command = safeGitCommand(cwd),
    }: { input?: Buffer; stdoutLimit?: number; command?: string } = {},
  ) {
    if (!command) return yield* Effect.fail(new PassiveGitFailure("error"));
    return yield* Effect.callback<Buffer, PassiveGitFailure>((resume) => {
      const child = spawn(command, args, {
        cwd,
        env: passiveGitEnv(),
        stdio: [input ? "pipe" : "ignore", "pipe", "pipe"],
        windowsHide: hideGitConsole(),
      });
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let failure: PassiveGitFailure | undefined;
      let terminating = false;
      const terminate = (): void => {
        if (terminating) return;
        terminating = true;
        const pid = child.pid;
        if (pid === undefined || child.exitCode !== null || child.signalCode)
          return void child.kill();
        Effect.runFork(
          terminateWindowsProcessTreeEffect(pid).pipe(
            Effect.flatMap((confirmed) =>
              confirmed ? Effect.void : Effect.sync(() => child.kill()),
            ),
          ),
        );
      };
      const timer = setTimeout(() => {
        failure = new PassiveGitFailure("timeout");
        terminate();
      }, GIT_TIMEOUT_MS);
      timer.unref();
      const capture =
        (chunks: Buffer[], isStdout: boolean) =>
        (chunk: Buffer): void => {
          const nextBytes =
            (isStdout ? stdoutBytes : stderrBytes) + chunk.length;
          if (nextBytes > (isStdout ? stdoutLimit : GIT_OUTPUT_LIMIT)) {
            failure = new PassiveGitFailure("too-large");
            terminate();
            return;
          }
          if (isStdout) stdoutBytes = nextBytes;
          else stderrBytes = nextBytes;
          chunks.push(chunk);
        };
      child.stdout?.on("data", capture(stdout, true));
      child.stderr?.on("data", capture(stderr, false));
      if (input) child.stdin?.end(input);
      child.once("error", () => {
        clearTimeout(timer);
        resume(Effect.fail(new PassiveGitFailure("error")));
      });
      child.once("close", (code) => {
        clearTimeout(timer);
        if (failure) resume(Effect.fail(failure));
        else if (code === 0) resume(Effect.succeed(Buffer.concat(stdout)));
        else
          resume(
            Effect.fail(new PassiveGitFailure("error", Buffer.concat(stderr))),
          );
      });
      return Effect.sync(() => {
        clearTimeout(timer);
        terminate();
      });
    });
  },
);

export interface GitFileChanges {
  modified: number;
  added: number;
  deleted: number;
}

export const resolveGitFileChangesEffect = Effect.fnUntraced(function* (
  cwd: string,
  trusted: boolean,
) {
  if (!trusted) return undefined;
  const attempt = Effect.gen(function* () {
    const command = safeGitCommand(cwd);
    if (!command) return undefined;
    const root = (yield* decodeBufferEffect(
      yield* runPassiveGitEffect(
        cwd,
        ["rev-parse", "--path-format=absolute", "--show-toplevel"],
        { command },
      ),
    )).trim();
    if (!path.isAbsolute(root)) return undefined;
    const snapshot = yield* inspectWorktreeWithoutFiltersEffect(
      root,
      (args) => runPassiveGitEffect(root, args, { command }),
      "paths",
    );
    const changes: GitFileChanges = { modified: 0, added: 0, deleted: 0 };
    const deletedObjectIds: string[] = [];
    const addedObjectIds: string[] = [];
    for (const file of snapshot.files.values()) {
      if (!file.mode) {
        changes.deleted += 1;
        if (!file.indexMode && file.headObjectId)
          deletedObjectIds.push(file.headObjectId);
      } else if (!file.headMode) {
        changes.added += 1;
        if (file.indexObjectId) addedObjectIds.push(file.indexObjectId);
      } else changes.modified += 1;
    }
    for (const objectId of deletedObjectIds) {
      const match = addedObjectIds.indexOf(objectId);
      if (match < 0) continue;
      addedObjectIds.splice(match, 1);
      changes.deleted -= 1;
      changes.added -= 1;
      changes.modified += 1;
    }
    return changes;
  });
  return yield* attempt.pipe(
    Effect.catch(() => Effect.succeed(undefined)),
    Effect.catchDefect(() => Effect.succeed(undefined)),
  );
});

export function resolveGitFileChanges(
  cwd: string,
  trusted: boolean,
): Promise<GitFileChanges | undefined> {
  return Effect.runPromise(resolveGitFileChangesEffect(cwd, trusted));
}

export const resolveGitBranchEffect = Effect.fnUntraced(function* (
  cwd: string,
  trusted: boolean,
) {
  if (!trusted) return undefined;
  const attempt = Effect.gen(function* () {
    const branch = (yield* runPassiveGitEffect(
      cwd,
      ["rev-parse", "--abbrev-ref", "HEAD"],
      {
        stdoutLimit: 64 * 1024,
      },
    ))
      .toString("utf8")
      .trim();
    return branch === "HEAD" ? "detached" : branch || undefined;
  });
  return yield* attempt.pipe(
    Effect.catch(() => Effect.succeed(undefined)),
    Effect.catchDefect(() => Effect.succeed(undefined)),
  );
});
