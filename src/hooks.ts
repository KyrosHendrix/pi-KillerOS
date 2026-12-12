import { spawn, type SpawnOptionsWithStdioTuple } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  CONFIG_DIR_NAME,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Cause, Deferred, Effect, Exit, Predicate, Schema } from "effect";
import { errorMessage, reportError } from "./errors.ts";
import { readUnlinkedFileEffect, UnstableFileError } from "./file-identity.ts";
import { safeTerminalText } from "./safe-terminal-text.ts";

type KillerosHookEvent = "tool_call" | "tool_result" | "agent_settled";

interface KillerosHook {
  matcher?: string;
  command: string;
  timeoutMs?: number;
}

interface KillerosHookConfig {
  hooks?: Partial<Record<KillerosHookEvent, KillerosHook[]>>;
}

interface HookExecutionResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  cancelled: boolean;
  exitUnconfirmed: boolean;
}

class HookConfigError extends Schema.TaggedError<HookConfigError>()(
  "HookConfigError",
  {
    message: Schema.String,
  },
) {}

interface HookOutputStream {
  on(event: "data", listener: (chunk: Buffer | string) => void): unknown;
}

interface HookChildProcess {
  readonly pid?: number;
  readonly stdout: HookOutputStream;
  readonly stderr: HookOutputStream;
  kill(signal?: NodeJS.Signals | number): boolean;
  on(event: "error", listener: (error: Error) => void): unknown;
  once(event: "close", listener: (code: number | null) => void): unknown;
}
type HookSpawnOptions = SpawnOptionsWithStdioTuple<"ignore", "pipe", "pipe">;
export type HookSpawnProcess = (
  command: string,
  options: HookSpawnOptions,
) => HookChildProcess;

export interface ExecuteHookOptions {
  command: string;
  cwd: string;
  environment: Record<string, string>;
  timeoutMs?: number;
  spawnProcess?: HookSpawnProcess;
  signal?: AbortSignal;
}

const HOOK_EVENTS: readonly KillerosHookEvent[] = [
  "tool_call",
  "tool_result",
  "agent_settled",
];
const HOOK_CONFIG_FILE = "killeros-hooks.json";
const HOOK_CONFIG_LIMIT = 64 * 1024;
const HOOK_OUTPUT_LIMIT = 16 * 1024;
const HOOK_PAYLOAD_LIMIT = 8_000;
const HOOK_TIMEOUT_DEFAULT_MS = 30_000;
const HOOK_TIMEOUT_MAX_MS = 300_000;

function runPromiseOrThrow<A, E>(effect: Effect.Effect<A, E>): Promise<A> {
  return Effect.runPromiseExit(effect).then((exit) => {
    if (Exit.isSuccess(exit)) return exit.value;
    const squashed = Cause.squash(exit.cause);
    if (squashed instanceof Error) throw squashed;
    throw new Error(String(squashed));
  });
}

const readHookConfigEffect = Effect.fnUntraced(function* (
  configPath: string,
  projectRoot: string,
) {
  const actualPath = yield* Effect.try({
    try: () => realpathSync(configPath),
    catch: (cause) => cause,
  });
  const expectedPath = path.join(
    yield* Effect.try({
      try: () => realpathSync(projectRoot),
      catch: (cause) => cause,
    }),
    CONFIG_DIR_NAME,
    HOOK_CONFIG_FILE,
  );
  const samePath = actualPath.toLowerCase() === expectedPath.toLowerCase();
  if (!samePath) {
    return yield* new HookConfigError({
      message: "Hook config must be stored in the real project .pi directory",
    });
  }

  const read = yield* readUnlinkedFileEffect(
    configPath,
    HOOK_CONFIG_LIMIT,
  ).pipe(
    Effect.catchTag("UnstableFileError", (error: UnstableFileError) =>
      Effect.fail(
        new HookConfigError({
          message:
            error.reason === "changed"
              ? "Hook config changed while being opened"
              : "Hook config must be a regular, non-linked file",
        }),
      ),
    ),
  );
  if (read.truncated) {
    return yield* new HookConfigError({
      message: `Hook config exceeds ${HOOK_CONFIG_LIMIT} bytes`,
    });
  }
  return read.content.toString("utf8");
});

const parseHookConfigEffect = Effect.fnUntraced(function* (
  ctx: ExtensionContext,
  configPath: string,
  displayPath: string,
) {
  const configText = yield* readHookConfigEffect(configPath, ctx.cwd);
  const parsed: unknown = yield* Effect.try({
    try: (): unknown => JSON.parse(configText),
    catch: (cause) => cause,
  });
  if (!Predicate.isObject(parsed))
    return yield* new HookConfigError({
      message: "Hook config must contain a JSON object",
    });
  const parsedHooks = parsed.hooks;
  if (parsedHooks !== undefined && !Predicate.isObject(parsedHooks)) {
    return yield* new HookConfigError({
      message: "Hook config hooks must contain a JSON object",
    });
  }

  const hooks: KillerosHookConfig["hooks"] = {};
  for (const event of HOOK_EVENTS) {
    const candidates = parsedHooks?.[event];
    if (!Array.isArray(candidates)) continue;
    const accepted: KillerosHook[] = [];
    for (const [index, candidate] of candidates.entries()) {
      if (!Predicate.isObject(candidate)) {
        yield* Effect.sync(() =>
          ctx.ui.notify(
            `Ignored invalid ${event} hook ${index + 1} in ${displayPath}`,
            "warning",
          ),
        );
        continue;
      }
      const { command, matcher, timeoutMs } = candidate;
      if (event === "agent_settled" && matcher !== undefined) {
        yield* Effect.sync(() =>
          ctx.ui.notify(
            `Ignored ${event} hook ${index + 1}: matchers are only valid for tool events`,
            "warning",
          ),
        );
        continue;
      }
      if (
        timeoutMs !== undefined &&
        (typeof timeoutMs !== "number" ||
          !Number.isSafeInteger(timeoutMs) ||
          timeoutMs <= 0 ||
          timeoutMs > HOOK_TIMEOUT_MAX_MS)
      ) {
        yield* Effect.sync(() =>
          ctx.ui.notify(
            `Ignored ${event} hook ${index + 1}: timeoutMs must be an integer from 1 to ${HOOK_TIMEOUT_MAX_MS}`,
            "warning",
          ),
        );
        continue;
      }
      if (
        !Predicate.isString(command) ||
        command.trim().length === 0 ||
        (matcher !== undefined && !Predicate.isString(matcher))
      ) {
        yield* Effect.sync(() =>
          ctx.ui.notify(
            `Ignored invalid ${event} hook ${index + 1} in ${displayPath}`,
            "warning",
          ),
        );
        continue;
      }
      if (matcher && matcher !== "*") {
        const matcherValid = yield* Effect.try(() => {
          new RegExp(matcher, "u");
          return true;
        }).pipe(Effect.orElseSucceed(() => false));
        if (!matcherValid) {
          yield* Effect.sync(() =>
            ctx.ui.notify(
              `Ignored ${event} hook ${index + 1}: invalid matcher ${JSON.stringify(matcher)}`,
              "warning",
            ),
          );
          continue;
        }
      }
      accepted.push({
        command,
        ...(matcher === undefined ? {} : { matcher }),
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
      });
    }
    hooks[event] = accepted;
  }

  return { hooks };
});

const loadKillerosConfigEffect = Effect.fnUntraced(function* (
  ctx: ExtensionContext,
) {
  const configPath = path.join(ctx.cwd, CONFIG_DIR_NAME, HOOK_CONFIG_FILE);
  const exists = yield* Effect.sync(() => existsSync(configPath));
  if (!exists) return {};
  const displayPath = safeTerminalText(configPath).replaceAll("\n", "");
  const trusted = yield* Effect.sync(() => ctx.isProjectTrusted());
  if (!trusted) {
    yield* Effect.sync(() =>
      ctx.ui.notify(
        `Ignored untrusted project hooks in ${displayPath}`,
        "warning",
      ),
    );
    return {};
  }

  return yield* parseHookConfigEffect(ctx, configPath, displayPath).pipe(
    Effect.catchCause((cause) =>
      Effect.sync(() => {
        reportError(
          ctx,
          `Invalid ${CONFIG_DIR_NAME}/${HOOK_CONFIG_FILE}`,
          Cause.squash(cause),
        );
        return {};
      }),
    ),
  );
});

function loadKillerosConfig(ctx: ExtensionContext): KillerosHookConfig {
  return Effect.runSync(loadKillerosConfigEffect(ctx));
}

const matchesHookEffect = Effect.fnUntraced(function* (
  hook: KillerosHook,
  value: string,
) {
  if (!hook.matcher || hook.matcher === "*") return true;
  return yield* Effect.try(() =>
    new RegExp(hook.matcher ?? "", "u").test(value),
  ).pipe(Effect.orElseSucceed(() => false));
});

interface HookOutputBuffer {
  bytes: number;
  decoder: StringDecoder;
  text: string;
}

function appendBounded(output: HookOutputBuffer, chunk: Buffer | string): void {
  const remaining = HOOK_OUTPUT_LIMIT - output.bytes;
  if (remaining <= 0) return;
  const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
  const captured = bytes.subarray(0, remaining);
  output.bytes += captured.length;
  output.text += output.decoder.write(captured);
}

const terminateWindowsHookTreeEffect = Effect.fnUntraced(function* (
  child: HookChildProcess,
) {
  const spawnExit = yield* Effect.exit(
    Effect.try({
      try: () => {
        const taskkill = process.env.SystemRoot
          ? path.join(process.env.SystemRoot, "System32", "taskkill.exe")
          : "taskkill";
        return spawn(taskkill, ["/pid", String(child.pid), "/T", "/F"], {
          shell: false,
          stdio: "ignore",
          windowsHide: true,
        });
      },
      catch: (cause) => cause,
    }),
  );
  if (Exit.isFailure(spawnExit)) return false;
  const killer = spawnExit.value;
  return yield* Effect.callback<boolean>((resume) => {
    let settled = false;
    const done = (confirmed: boolean): void => {
      if (settled) return;
      settled = true;
      resume(Effect.succeed(confirmed));
    };
    killer.once("error", () => done(false));
    killer.once("close", (code) => done(code === 0));
  });
});

function terminateHookProcessEffect(
  child: HookChildProcess,
  force: boolean,
): Effect.Effect<void> {
  return Effect.try({
    try: () => {
      child.kill(force ? "SIGKILL" : "SIGTERM");
    },
    catch: (cause) => cause,
  }).pipe(Effect.ignore);
}

export const executeHookEffect = Effect.fn("hooks.executeHook")(function* (
  options: ExecuteHookOptions,
) {
  const {
    command,
    cwd,
    environment,
    timeoutMs = HOOK_TIMEOUT_DEFAULT_MS,
    spawnProcess = spawn,
    signal,
  } = options;
  if (signal?.aborted) {
    return {
      code: 130,
      stdout: "",
      stderr: "",
      timedOut: false,
      cancelled: true,
      exitUnconfirmed: false,
    };
  }
  const spawnExit = yield* Effect.exit(
    Effect.try({
      try: () =>
        spawnProcess(command, {
          cwd,
          env: { ...process.env, ...environment },
          shell: true,
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        }),
      catch: (cause) => cause,
    }),
  );
  if (Exit.isFailure(spawnExit)) {
    return {
      code: 1,
      stdout: "",
      stderr: errorMessage(Cause.squash(spawnExit.cause)),
      timedOut: false,
      cancelled: false,
      exitUnconfirmed: false,
    };
  }
  const child: HookChildProcess = spawnExit.value;
  const stdoutBuffer: HookOutputBuffer = {
    bytes: 0,
    decoder: new StringDecoder("utf8"),
    text: "",
  };
  const stderrBuffer: HookOutputBuffer = {
    bytes: 0,
    decoder: new StringDecoder("utf8"),
    text: "",
  };
  const executionState: {
    termination: "timeout" | "cancelled" | undefined;
    windowsCleanupPending: boolean;
  } = { termination: undefined, windowsCleanupPending: false };
  const terminationCode = (): number =>
    executionState.termination === "cancelled" ? 130 : 124;
  const buildResult = (
    code: number,
    exitUnconfirmed = false,
  ): HookExecutionResult => {
    stdoutBuffer.text += stdoutBuffer.decoder.end();
    stderrBuffer.text += stderrBuffer.decoder.end();
    return {
      code,
      stdout: stdoutBuffer.text,
      stderr: stderrBuffer.text,
      timedOut: executionState.termination === "timeout",
      cancelled: executionState.termination === "cancelled",
      exitUnconfirmed,
    };
  };
  const completion = yield* Deferred.make<{ code: number }>();
  yield* Effect.sync(() => {
    child.stdout.on("data", (chunk) => appendBounded(stdoutBuffer, chunk));
    child.stderr.on("data", (chunk) => appendBounded(stderrBuffer, chunk));
    const captureStreamError = (error: Error): void =>
      appendBounded(stderrBuffer, error.message);
    if (child.stdout instanceof EventEmitter)
      child.stdout.on("error", captureStreamError);
    if (child.stderr instanceof EventEmitter)
      child.stderr.on("error", captureStreamError);
    child.on("error", (error) => {
      appendBounded(stderrBuffer, error.message);
      if (!executionState.windowsCleanupPending) {
        Deferred.doneUnsafe(
          completion,
          Effect.succeed({
            code: executionState.termination ? terminationCode() : 1,
          }),
        );
      }
    });
    child.once("close", (code) => {
      if (!executionState.windowsCleanupPending) {
        Deferred.doneUnsafe(
          completion,
          Effect.succeed({
            code: executionState.termination ? terminationCode() : (code ?? 1),
          }),
        );
      }
    });
  });
  const boundedTimeoutMs = Number.isNaN(timeoutMs)
    ? HOOK_TIMEOUT_DEFAULT_MS
    : Math.max(1, Math.min(timeoutMs, HOOK_TIMEOUT_MAX_MS));
  const childEffect: Effect.Effect<{ kind: "child"; code: number }> =
    Deferred.await(completion).pipe(
      Effect.map((outcome): { kind: "child"; code: number } => ({
        kind: "child",
        code: outcome.code,
      })),
    );
  const abortEffect: Effect.Effect<"cancelled"> = signal
    ? Effect.callback<"cancelled">((resume) => {
        if (signal.aborted) {
          resume(Effect.succeed("cancelled"));
          return;
        }
        const handler = (): void => {
          resume(Effect.succeed("cancelled"));
        };
        signal.addEventListener("abort", handler, { once: true });
        return Effect.sync(() => {
          signal.removeEventListener("abort", handler);
        });
      })
    : Effect.never;
  const timeoutEffect: Effect.Effect<"timeout"> = Effect.sleep(
    boundedTimeoutMs,
  ).pipe(Effect.as("timeout"));
  const triggerEffect: Effect.Effect<{
    kind: "trigger";
    reason: "timeout" | "cancelled";
  }> = Effect.race(
    abortEffect.pipe(
      Effect.map((reason): { kind: "trigger"; reason: "cancelled" } => ({
        kind: "trigger",
        reason,
      })),
    ),
    timeoutEffect.pipe(
      Effect.map((reason): { kind: "trigger"; reason: "timeout" } => ({
        kind: "trigger",
        reason,
      })),
    ),
  );
  const first = yield* Effect.race(childEffect, triggerEffect);
  if (first.kind === "child") return buildResult(first.code);
  executionState.termination = first.reason;
  const code = terminationCode();
  if (child.pid) {
    executionState.windowsCleanupPending = true;
    const taskkillEffect: Effect.Effect<{
      kind: "confirmed";
      confirmed: boolean;
    }> = terminateWindowsHookTreeEffect(child).pipe(
      Effect.map((confirmed): { kind: "confirmed"; confirmed: boolean } => ({
        kind: "confirmed",
        confirmed,
      })),
    );
    const settleEffect: Effect.Effect<{ kind: "settle" }> = Effect.sleep(
      2_000,
    ).pipe(Effect.map((): { kind: "settle" } => ({ kind: "settle" })));
    const settled = yield* Effect.race(taskkillEffect, settleEffect);
    if (settled.kind === "settle") {
      yield* terminateHookProcessEffect(child, true);
      const result = buildResult(code, true);
      executionState.windowsCleanupPending = false;
      return result;
    }
    if (!settled.confirmed) {
      yield* terminateHookProcessEffect(child, true);
    }
    const result = buildResult(code, !settled.confirmed);
    executionState.windowsCleanupPending = false;
    return result;
  }
  yield* terminateHookProcessEffect(child, false);
  const forceEffect: Effect.Effect<{ kind: "force" }> = Effect.sleep(
    1_000,
  ).pipe(Effect.map((): { kind: "force" } => ({ kind: "force" })));
  const graceFirst = yield* Effect.race(childEffect, forceEffect);
  if (graceFirst.kind === "child") return buildResult(graceFirst.code);
  yield* terminateHookProcessEffect(child, true);
  const settleEffect: Effect.Effect<{ kind: "settle" }> = Effect.sleep(
    1_000,
  ).pipe(Effect.map((): { kind: "settle" } => ({ kind: "settle" })));
  const graceSecond = yield* Effect.race(childEffect, settleEffect);
  if (graceSecond.kind === "child") return buildResult(graceSecond.code);
  return buildResult(code, true);
});

export function executeHook(
  options: ExecuteHookOptions,
): Promise<HookExecutionResult>;
export function executeHook(
  command: string,
  cwd: string,
  environment: Record<string, string>,
  timeoutMs?: number,
  spawnProcess?: HookSpawnProcess,
  signal?: AbortSignal,
): Promise<HookExecutionResult>;
export function executeHook(
  optionsOrCommand: ExecuteHookOptions | string,
  legacyCwd?: string,
  legacyEnvironment?: Record<string, string>,
  legacyTimeoutMs?: number,
  legacySpawnProcess?: HookSpawnProcess,
  legacySignal?: AbortSignal,
): Promise<HookExecutionResult> {
  const options: ExecuteHookOptions =
    typeof optionsOrCommand === "string"
      ? {
          command: optionsOrCommand,
          cwd: legacyCwd ?? process.cwd(),
          environment: legacyEnvironment ?? {},
          ...(legacyTimeoutMs === undefined
            ? {}
            : { timeoutMs: legacyTimeoutMs }),
          ...(legacySpawnProcess === undefined
            ? {}
            : { spawnProcess: legacySpawnProcess }),
          ...(legacySignal === undefined ? {} : { signal: legacySignal }),
        }
      : optionsOrCommand;
  return runPromiseOrThrow(executeHookEffect(options));
}

const serializeHookPayloadEffect = Effect.fnUntraced(function* (
  payload: unknown,
) {
  const serialized = yield* Effect.try(
    () => JSON.stringify(payload) ?? "null",
  ).pipe(Effect.orElseSucceed(() => undefined));
  if (serialized === undefined)
    return JSON.stringify({ serializationError: true });
  if (serialized.length <= HOOK_PAYLOAD_LIMIT) return serialized;
  const previewLength = Math.floor((HOOK_PAYLOAD_LIMIT - 64) / 2);
  return JSON.stringify({
    truncated: true,
    preview: serialized.slice(0, previewLength),
  });
});

const hookEnvironmentEffect = Effect.fnUntraced(function* (
  event: KillerosHookEvent,
  toolName: string = "",
  payload: unknown = {},
) {
  return {
    KILLEROS_EVENT: event,
    KILLEROS_TOOL: toolName,
    KILLEROS_PAYLOAD: yield* serializeHookPayloadEffect(payload),
  };
});

function hookFailureMessage(result: HookExecutionResult): string {
  const detail =
    result.stderr.trim() || result.stdout.trim() || `exit code ${result.code}`;
  return safeTerminalText(
    `Hook failed${result.timedOut ? " (timed out)" : ""}${result.exitUnconfirmed ? " (process exit unconfirmed)" : ""}\n${detail}`,
  );
}

const runHookEffect = Effect.fnUntraced(function* (
  hook: KillerosHook,
  ctx: ExtensionContext,
  environment: Record<string, string>,
) {
  return yield* executeHookEffect({
    command: hook.command,
    cwd: ctx.cwd,
    environment,
    timeoutMs: hook.timeoutMs,
    signal: ctx.signal,
  });
});

const runObserverHooksEffect = Effect.fnUntraced(function* (
  hooks: readonly KillerosHook[],
  ctx: ExtensionContext,
  environment: Record<string, string>,
) {
  for (const hook of hooks) {
    const result = yield* runHookEffect(hook, ctx, environment);
    if (result.cancelled) break;
    if (result.code !== 0)
      yield* Effect.sync(() =>
        ctx.ui.notify(hookFailureMessage(result), "error"),
      );
  }
});

export function registerLifecycleHooks(pi: ExtensionAPI): () => void {
  let config: KillerosHookConfig = {};
  pi.on("session_start", (_event, ctx) => {
    config = loadKillerosConfig(ctx);
  });

  pi.on("tool_call", (event, ctx) =>
    runPromiseOrThrow(
      Effect.gen(function* () {
        for (const hook of config.hooks?.tool_call ?? []) {
          if (!(yield* matchesHookEffect(hook, event.toolName))) continue;
          const result = yield* runHookEffect(
            hook,
            ctx,
            yield* hookEnvironmentEffect(
              "tool_call",
              event.toolName,
              event.input,
            ),
          );
          if (result.cancelled)
            return {
              block: true,
              reason: "Hook cancelled because the parent request was aborted",
            };
          if (result.code !== 0) {
            const reason = hookFailureMessage(result);
            yield* Effect.sync(() => ctx.ui.notify(reason, "error"));
            return { block: true, reason };
          }
        }
        return undefined;
      }),
    ),
  );

  pi.on("tool_result", (event, ctx) =>
    runPromiseOrThrow(
      Effect.gen(function* () {
        const hooks: KillerosHook[] = [];
        for (const hook of config.hooks?.tool_result ?? []) {
          if (yield* matchesHookEffect(hook, event.toolName)) hooks.push(hook);
        }
        if (hooks.length === 0) return;
        yield* runObserverHooksEffect(
          hooks,
          ctx,
          yield* hookEnvironmentEffect("tool_result", event.toolName, {
            input: event.input,
            isError: event.isError,
          }),
        );
      }),
    ),
  );

  return () => {
    pi.on("agent_settled", (_event, ctx) =>
      runPromiseOrThrow(
        Effect.gen(function* () {
          const hooks = config.hooks?.agent_settled ?? [];
          if (hooks.length > 0)
            yield* runObserverHooksEffect(
              hooks,
              ctx,
              yield* hookEnvironmentEffect("agent_settled"),
            );
        }),
      ),
    );
  };
}
