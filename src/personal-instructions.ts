import { lstatSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  getAgentDir,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { Effect } from "effect";
import { readUnlinkedFileEffect } from "./file-identity.ts";

const PERSONAL_INSTRUCTIONS_FILE = "AGENTS.local.md";
const PERSONAL_INSTRUCTIONS_LIMIT = 32 * 1024;

const readBoundedTextEffect = Effect.fnUntraced(
  function* (filePath: string) {
    const { content, truncated } = yield* readUnlinkedFileEffect(
      filePath,
      PERSONAL_INSTRUCTIONS_LIMIT,
    );
    const text = new StringDecoder("utf8").write(content);
    if (!text.trim()) return undefined;
    return truncated
      ? `${text}\n\n[Personal instructions truncated by KillerOS]`
      : text;
  },
  Effect.catchCause(() => Effect.succeed(undefined)),
);

function pathInside(root: string, candidate: string): boolean {
  const normalizedRoot = root.toLowerCase();
  const normalizedCandidate = candidate.toLowerCase();
  const relative = path.relative(normalizedRoot, normalizedCandidate);
  return (
    Boolean(relative) &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

const readImportedTextEffect = Effect.fnUntraced(
  function* (filePath: string) {
    const allowedPath = path.resolve(getAgentDir());
    const requestedPath = path.resolve(filePath);
    if (!pathInside(allowedPath, requestedPath)) return undefined;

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

    const { content, truncated } = yield* readUnlinkedFileEffect(
      requestedPath,
      PERSONAL_INSTRUCTIONS_LIMIT,
    );
    if (truncated) return undefined;
    const text = new StringDecoder("utf8").write(content);
    return text.trim() ? text : undefined;
  },
  Effect.catchCause(() => Effect.succeed(undefined)),
);

const resolvePersonalInstructionsEffect = Effect.fnUntraced(function* (
  cwd: string,
) {
  const local = yield* readBoundedTextEffect(
    path.join(cwd, PERSONAL_INSTRUCTIONS_FILE),
  );
  if (!local) return undefined;

  const importMatch = local.trim().match(/^@(.+)$/u);
  let content = local;
  if (importMatch) {
    const requestedPath = (importMatch[1] ?? "").trim();
    const importedPath =
      requestedPath.startsWith("~/") || requestedPath.startsWith("~\\")
        ? path.join(os.homedir(), requestedPath.slice(2))
        : path.resolve(cwd, requestedPath);
    const imported = yield* readImportedTextEffect(importedPath);
    if (!imported) return undefined;
    content = imported;
  }
  return `<personal_instructions>\n${content}\n</personal_instructions>`;
});

export function registerPersonalInstructions(pi: ExtensionAPI): void {
  pi.on("before_agent_start", (event, ctx) => {
    if (!ctx.isProjectTrusted()) return;
    const personal = Effect.runSync(resolvePersonalInstructionsEffect(ctx.cwd));
    if (!personal) return;
    return {
      systemPrompt: [event.systemPrompt, "", personal].join("\n"),
    };
  });
}
