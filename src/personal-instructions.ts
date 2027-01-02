import { lstatSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  getAgentDir,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { Cause, Effect, Option } from "./effect.ts";
import { hasErrorCode } from "./errors.ts";
import { fileStamp, readUnlinkedFileEffect } from "./file-identity.ts";
import { safeTerminalText } from "./safe-terminal-text.ts";
import { containsLikelySecret } from "./secret-detector.ts";

const PERSONAL_INSTRUCTIONS_FILE = "AGENTS.local.md";
const PERSONAL_INSTRUCTIONS_LIMIT = 32 * 1024;

interface UnlinkedFileContent {
  readonly text: string;
  readonly truncated: boolean;
  readonly notUtf8: boolean;
}

type InstructionsCache = Map<
  string,
  { readonly stamp: string; readonly content: UnlinkedFileContent }
>;

const decodeUtf8Effect = (bytes: Buffer, truncated: boolean) =>
  bytes.includes(0)
    ? Effect.succeedNone
    : Effect.option(
        Effect.try({
          try: () =>
            new TextDecoder("utf-8", { fatal: true }).decode(bytes, {
              stream: truncated,
            }),
          catch: (cause) => cause,
        }),
      );

const readContentEffect = Effect.fnUntraced(function* (
  cache: InstructionsCache,
  filePath: string,
) {
  const readStamp = Effect.try({
    try: () =>
      fileStamp(lstatSync(filePath, { bigint: true, throwIfNoEntry: false })),
    catch: (cause) => cause,
  });
  const stamp = yield* readStamp;
  const cached = cache.get(filePath);
  if (stamp !== undefined && cached?.stamp === stamp) return cached.content;
  cache.delete(filePath);
  const file = yield* readUnlinkedFileEffect(
    filePath,
    PERSONAL_INSTRUCTIONS_LIMIT,
  );
  const decoded = yield* decodeUtf8Effect(file.content, file.truncated);
  const content: UnlinkedFileContent = {
    text: Option.getOrElse(decoded, () => ""),
    truncated: file.truncated,
    notUtf8: Option.isNone(decoded),
  };
  if (stamp !== undefined && (yield* readStamp) === stamp)
    cache.set(filePath, { stamp, content });
  return content;
});

type LocalFile =
  | { readonly kind: "missing" | "not-utf8" | "unreadable" }
  | {
      readonly kind: "text";
      readonly text: string;
      readonly truncated: boolean;
    };

const readLocalFileEffect = Effect.fnUntraced(
  function* (
    cache: InstructionsCache,
    filePath: string,
  ): Effect.fn.Return<LocalFile, unknown> {
    const file = yield* readContentEffect(cache, filePath);
    if (file.notUtf8) return { kind: "not-utf8" };
    if (!file.text.trim()) return { kind: "missing" };
    return {
      kind: "text",
      text: file.truncated
        ? `${file.text}\n\n[Personal instructions truncated by KillerOS]`
        : file.text,
      truncated: file.truncated,
    };
  },
  Effect.catchCause((cause) =>
    Effect.succeed<LocalFile>({
      kind: hasErrorCode(Cause.squash(cause), "ENOENT")
        ? "missing"
        : "unreadable",
    }),
  ),
);

function pathInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    Boolean(relative) &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

const readImportedTextEffect = Effect.fnUntraced(
  function* (cache: InstructionsCache, filePath: string) {
    const allowedPath = path.resolve(getAgentDir());
    const requestedPath = path.resolve(filePath);
    if (!pathInside(allowedPath, requestedPath)) return undefined;
    if (path.extname(requestedPath).toLowerCase() !== ".md") return undefined;

    const allowedRealPath = yield* Effect.try({
      try: () => realpathSync(allowedPath),
      catch: (cause) => cause,
    });
    const requestedRealPath = yield* Effect.try({
      try: () => realpathSync(requestedPath),
      catch: (cause) => cause,
    });
    if (!pathInside(allowedRealPath, requestedRealPath)) return undefined;

    let current = allowedPath;
    for (const segment of path
      .relative(allowedPath, requestedPath)
      .split(path.sep)) {
      current = path.join(current, segment);
      const symbolicLink = yield* Effect.try({
        try: () => lstatSync(current).isSymbolicLink(),
        catch: (cause) => cause,
      });
      if (symbolicLink) return undefined;
    }

    const file = yield* readContentEffect(cache, requestedPath);
    const { text } = file;
    return !file.notUtf8 &&
      !file.truncated &&
      text.trim() &&
      !containsLikelySecret(text)
      ? text
      : undefined;
  },
  Effect.catchCause(() => Effect.succeed(undefined)),
);

const resolvePersonalInstructionsEffect = Effect.fnUntraced(function* (
  cache: InstructionsCache,
  cwd: string,
): Effect.fn.Return<{ prompt?: string; warning?: string }> {
  const local = yield* readLocalFileEffect(
    cache,
    path.join(cwd, PERSONAL_INSTRUCTIONS_FILE),
  );
  if (local.kind === "missing") return {};
  if (local.kind !== "text")
    return {
      warning: `Personal instructions were not loaded from ${PERSONAL_INSTRUCTIONS_FILE}. ${
        local.kind === "not-utf8"
          ? "Save it as UTF-8 text."
          : "Make it a regular file that you can read, not a link or a folder."
      }`,
    };

  const importMatch = local.text.trim().match(/^@(.+)$/u);
  let content = local.text;
  if (importMatch) {
    const requestedPath = importMatch[1].trim();
    const importedPath =
      requestedPath.startsWith("~/") || requestedPath.startsWith("~\\")
        ? path.join(os.homedir(), requestedPath.slice(2))
        : path.resolve(cwd, requestedPath);
    const imported = yield* readImportedTextEffect(cache, importedPath);
    if (!imported)
      return {
        warning: `Personal instructions were not loaded from ${safeTerminalText(truncateToWidth(requestedPath, 200, "…"))}. Import an unlinked UTF-8 .md file of up to 32 KiB inside Pi's agent directory, without text that looks like a credential.`,
      };
    content = imported;
  }
  return {
    ...(local.truncated
      ? {
          warning: `${PERSONAL_INSTRUCTIONS_FILE} is larger than 32 KiB. The model gets only the first 32 KiB. Shorten the file.`,
        }
      : {}),
    prompt: `<personal_instructions>\n${content}\n</personal_instructions>`,
  };
});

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
    const { prompt, warning } = Effect.runSync(
      resolvePersonalInstructionsEffect(cache, ctx.cwd),
    );
    if (warning !== undefined && warning !== reportedWarning)
      ctx.ui.notify(warning, "warning");
    reportedWarning = warning;
    if (prompt === undefined) return;
    return {
      systemPrompt: [event.systemPrompt, "", prompt].join("\n"),
    };
  });
}
