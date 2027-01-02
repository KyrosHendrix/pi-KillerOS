import {
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  type BigIntStats,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  getAgentDir,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { Cause, Effect, Exit } from "./effect.ts";
import { hasErrorCode } from "./errors.ts";
import { fileStamp } from "./file-identity.ts";
import { attemptEffect } from "./pi-context.ts";
import { safeTerminalText } from "./safe-terminal-text.ts";
import { containsLikelySecret } from "./secret-detector.ts";

const PERSONAL_INSTRUCTIONS_FILE = "AGENTS.local.md";
const PERSONAL_INSTRUCTIONS_LIMIT = 32 * 1024;

interface UnlinkedFileContent {
  readonly text: string | undefined;
  readonly truncated: boolean;
}

type InstructionsCache = Map<
  string,
  { readonly stamp: string; readonly content: UnlinkedFileContent }
>;

function sameFileIdentity(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function decodeUtf8(bytes: Buffer, truncated: boolean): string | undefined {
  if (bytes.includes(0)) return undefined;
  return Effect.runSync(
    attemptEffect(
      () =>
        new TextDecoder("utf-8", { fatal: true }).decode(bytes, {
          stream: truncated,
        }),
      undefined,
    ),
  );
}

function readUnlinkedFile(filePath: string): UnlinkedFileContent {
  const linked = lstatSync(filePath, { bigint: true });
  if (!linked.isFile() || linked.nlink !== 1n)
    throw new Error("File must be a regular, non-linked file");
  return Effect.runSync(
    Effect.acquireUseRelease(
      Effect.sync(() => openSync(filePath, "r")),
      (descriptor) =>
        Effect.sync(() => {
          const opened = fstatSync(descriptor, { bigint: true });
          if (!opened.isFile() || opened.nlink !== 1n)
            throw new Error("File must be a regular, non-linked file");
          if (!sameFileIdentity(opened, linked))
            throw new Error("File changed while being opened");
          const buffer = Buffer.alloc(PERSONAL_INSTRUCTIONS_LIMIT + 1);
          let bytesRead = 0;
          while (bytesRead < buffer.length) {
            const count = readSync(
              descriptor,
              buffer,
              bytesRead,
              buffer.length - bytesRead,
              null,
            );
            if (count === 0) break;
            bytesRead += count;
          }
          const truncated = bytesRead > PERSONAL_INSTRUCTIONS_LIMIT;
          const content = buffer.subarray(
            0,
            Math.min(bytesRead, PERSONAL_INSTRUCTIONS_LIMIT),
          );
          return { text: decodeUtf8(content, truncated), truncated };
        }),
      (descriptor) => Effect.sync(() => closeSync(descriptor)),
    ),
  );
}

function readContent(
  cache: InstructionsCache,
  filePath: string,
): UnlinkedFileContent {
  const readStamp = (): string | undefined =>
    fileStamp(lstatSync(filePath, { bigint: true, throwIfNoEntry: false }));
  const stamp = readStamp();
  const cached = cache.get(filePath);
  if (stamp !== undefined && cached?.stamp === stamp) return cached.content;
  cache.delete(filePath);
  const content = readUnlinkedFile(filePath);
  if (stamp !== undefined && readStamp() === stamp)
    cache.set(filePath, { stamp, content });
  return content;
}

function pathInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    Boolean(relative) &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

function readImportedText(
  cache: InstructionsCache,
  filePath: string,
): string | undefined {
  const allowedPath = path.resolve(getAgentDir());
  const requestedPath = path.resolve(filePath);
  if (
    !pathInside(allowedPath, requestedPath) ||
    path.extname(requestedPath).toLowerCase() !== ".md" ||
    !pathInside(realpathSync(allowedPath), realpathSync(requestedPath))
  )
    return undefined;

  let current = allowedPath;
  for (const segment of path
    .relative(allowedPath, requestedPath)
    .split(path.sep)) {
    current = path.join(current, segment);
    if (lstatSync(current).isSymbolicLink()) return undefined;
  }

  const { text, truncated } = readContent(cache, requestedPath);
  return text?.trim() && !truncated && !containsLikelySecret(text)
    ? text
    : undefined;
}

function resolvePersonalInstructions(
  cache: InstructionsCache,
  cwd: string,
): { prompt?: string; warning?: string } {
  const localExit = Effect.runSyncExit(
    Effect.sync(() =>
      readContent(cache, path.join(cwd, PERSONAL_INSTRUCTIONS_FILE)),
    ),
  );
  if (Exit.isFailure(localExit))
    return hasErrorCode(Cause.squash(localExit.cause), "ENOENT")
      ? {}
      : {
          warning: `Personal instructions were not loaded from ${PERSONAL_INSTRUCTIONS_FILE}. Make it a regular file that you can read, not a link or a folder.`,
        };
  const local = localExit.value;
  if (local.text === undefined)
    return {
      warning: `Personal instructions were not loaded from ${PERSONAL_INSTRUCTIONS_FILE}. Save it as UTF-8 text.`,
    };
  if (!local.text.trim()) return {};

  let content = local.truncated
    ? `${local.text}\n\n[Personal instructions truncated by KillerOS]`
    : local.text;
  const importMatch = content.trim().match(/^@(.+)$/u);
  if (importMatch) {
    const requestedPath = importMatch[1].trim();
    const importedPath =
      requestedPath.startsWith("~/") || requestedPath.startsWith("~\\")
        ? path.join(os.homedir(), requestedPath.slice(2))
        : path.resolve(cwd, requestedPath);
    const imported = Effect.runSync(
      attemptEffect(() => readImportedText(cache, importedPath), undefined),
    );
    if (!imported)
      return {
        warning: `Personal instructions were not loaded from ${safeTerminalText(truncateToWidth(requestedPath, 200, "…"))}. Import an unlinked UTF-8 .md file of up to 32 KiB inside Pi's agent directory, without text that looks like a credential.`,
      };
    content = imported;
  }
  return {
    prompt: `<personal_instructions>\n${content}\n</personal_instructions>`,
  };
}

export function registerPersonalInstructions(pi: ExtensionAPI): void {
  const cache: InstructionsCache = new Map();
  let reportedWarning: string | undefined;
  const clearCache = (): void => {
    cache.clear();
    reportedWarning = undefined;
  };
  pi.on("session_start", clearCache);
  pi.on("session_shutdown", clearCache);
  pi.on("before_agent_start", (event, ctx) => {
    if (!ctx.isProjectTrusted()) {
      clearCache();
      return;
    }
    const { prompt, warning } = resolvePersonalInstructions(cache, ctx.cwd);
    if (warning !== undefined && warning !== reportedWarning)
      ctx.ui.notify(warning, "warning");
    reportedWarning = warning;
    if (prompt === undefined) return;
    return {
      systemPrompt: [event.systemPrompt, "", prompt].join("\n"),
    };
  });
}
