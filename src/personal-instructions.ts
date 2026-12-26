import { lstatSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  getAgentDir,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { Effect } from "./effect.ts";
import { fileStamp, readUnlinkedFileEffect } from "./file-identity.ts";
import { safeTerminalText } from "./safe-terminal-text.ts";
import { containsLikelySecret } from "./secret-detector.ts";

const PERSONAL_INSTRUCTIONS_FILE = "AGENTS.local.md";
const PERSONAL_INSTRUCTIONS_LIMIT = 32 * 1024;

interface UnlinkedFileContent {
  readonly text: string;
  readonly truncated: boolean;
  readonly utf16: boolean;
}

type InstructionsCache = Map<
  string,
  { readonly stamp: string; readonly content: UnlinkedFileContent }
>;

function isUtf16Bytes(bytes: Buffer): boolean {
  return (
    (bytes.length >= 2 &&
      ((bytes[0] === 0xff && bytes[1] === 0xfe) ||
        (bytes[0] === 0xfe && bytes[1] === 0xff))) ||
    bytes.includes(0)
  );
}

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
  const content: UnlinkedFileContent = {
    text: new StringDecoder("utf8").write(file.content),
    truncated: file.truncated,
    utf16: isUtf16Bytes(file.content),
  };
  if (stamp !== undefined && (yield* readStamp) === stamp)
    cache.set(filePath, { stamp, content });
  return content;
});

const readLocalFileEffect = Effect.fnUntraced(
  function* (cache: InstructionsCache, filePath: string) {
    const file = yield* readContentEffect(cache, filePath);
    if (file.utf16) return { utf16: true as const };
    if (!file.text.trim()) return undefined;
    return {
      utf16: false as const,
      text: file.truncated
        ? `${file.text}\n\n[Personal instructions truncated by KillerOS]`
        : file.text,
    };
  },
  Effect.catchCause(() => Effect.succeed(undefined)),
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
    const text = file.text.replace(/^\uFEFF/u, "");
    return !file.utf16 &&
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
  if (!local) return {};
  if (local.utf16)
    return {
      warning: `Personal instructions were not loaded from ${PERSONAL_INSTRUCTIONS_FILE}. Save it as UTF-8 text.`,
    };

  const importMatch = local.text.trim().match(/^@(.+)$/u);
  let content = local.text;
  if (importMatch) {
    const requestedPath = (importMatch[1] ?? "").trim();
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
