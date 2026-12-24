import { statSync } from "node:fs";
import { join } from "node:path";
import { Cause, Effect, Exit, Option, Schema } from "./effect.ts";
import {
  CONFIG_DIR_NAME,
  getAgentDir,
  SettingsManager,
  type CompactionSettings,
  type ContextUsage,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { errorMessage } from "./errors.ts";
import { fileStamp } from "./file-identity.ts";
import { GOAL_CONTINUATION_TYPE } from "./goal-model.ts";
import {
  isAutomationMode,
  lastAssistantMessage,
  readContextUsage,
  wasAborted,
} from "./pi-context.ts";
import {
  createKillerosSettingsStore,
  type SettingsFailure,
} from "./settings.ts";

const DEFAULT_PERCENT_REMAINING = 25;
const DEFAULT_MAX_TOKENS_USED = 400_000;
const DEFAULT_THRESHOLD_LABEL = `${DEFAULT_PERCENT_REMAINING}% remaining or ${DEFAULT_MAX_TOKENS_USED / 1_000}K tokens used, whichever comes first`;
const MIN_FREED_RATIO = 0.1;
export const AUTO_COMPACT_COMMAND_SYNTAX =
  "/auto-compact [status|on|off|default|<percent>]";
const AUTO_COMPACT_DESCRIPTION = "Inspect or change automatic compaction";
const COMPACT_SETTLED_ARGUMENT = "settled";
const AUTO_COMPACTION_MESSAGE_TYPE = "killeros-auto-compaction";
const AUTO_COMPACTION_MESSAGE =
  "Continue the interrupted task from the compacted context.";
const SESSION_TOO_SMALL_COMPACTION_ERROR =
  "Nothing to compact (session too small)";

interface AutoCompactionPreference {
  enabled: boolean;
  percentRemaining: number | undefined;
}

export interface AutoCompactionGoalHandlers {
  isActive(ctx: ExtensionContext): boolean;
  ownsRequest(): boolean;
  isStarting(): boolean;
  hasAcceptedTerminalDecision(): boolean;
  onRequested(): void;
  onCompleted(ctx: ExtensionContext): void;
  onFailed(ctx: ExtensionContext, error: unknown): void;
  onSkipped(ctx: ExtensionContext): void;
}

interface AutoCompactionDependencies {
  onPreferenceChange: (
    preference: AutoCompactionPreference | undefined,
  ) => void;
  goal: AutoCompactionGoalHandlers;
}

type AutoCompactionRequest =
  | {
      phase: "compacting";
      goal: boolean;
      resume: boolean;
      token: symbol;
      turnSettled: boolean;
      compactionCompleted: boolean;
    }
  | {
      phase: "continuation-dispatched";
      goal: false;
    };

interface CompactionGuard {
  readonly threshold: number;
  readonly tokensBefore: number;
  readonly resumeAt?: number;
}

class AutoCompactionSettingsError extends Schema.TaggedError<AutoCompactionSettingsError>()(
  "AutoCompactionSettingsError",
  {
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

const autoCompactionRecordSchema = Schema.Record(Schema.String, Schema.Unknown);
const percentRemainingSchema = Schema.Number.check(
  Schema.isFinite(),
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(100),
);

const emptyAutoCompactionRecord: Readonly<Record<string, unknown>> = {};

function savedAutoCompactionRecord(
  settings: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  return Option.getOrElse(
    Schema.decodeUnknownOption(autoCompactionRecordSchema)(
      settings.autoCompaction,
    ),
    () => emptyAutoCompactionRecord,
  );
}

function readAutoCompactionPreference(
  settings: Readonly<Record<string, unknown>>,
): AutoCompactionPreference {
  const raw = savedAutoCompactionRecord(settings);
  const percentRemaining = Option.getOrUndefined(
    Schema.decodeUnknownOption(percentRemainingSchema)(raw.percentRemaining),
  );
  return {
    enabled: Option.getOrElse(
      Schema.decodeUnknownOption(Schema.Boolean)(raw.enabled),
      () => true,
    ),
    percentRemaining,
  };
}

const FULL_PATH_PATTERN = /^(?:[a-z]:[\\/]|\\\\)/iu;

function piSettingsStamp(
  cwd: string,
  agentDir: string,
  projectTrusted: boolean,
): string | undefined {
  const parts: string[] = [];
  for (const directory of projectTrusted
    ? [agentDir, join(cwd, CONFIG_DIR_NAME)]
    : [agentDir]) {
    if (!FULL_PATH_PATTERN.test(directory)) return undefined;
    const settingsPath = join(directory, "settings.json");
    const stamp = fileStamp(
      statSync(settingsPath, { bigint: true, throwIfNoEntry: false }),
    );
    if (stamp === undefined) return undefined;
    parts.push(settingsPath, stamp);
  }
  return parts.join("\n");
}

function createCompactionSettingsReader() {
  let cached:
    | { readonly stamp: string; readonly manager: SettingsManager }
    | undefined;
  return {
    read: (ctx: ExtensionContext): CompactionSettings => {
      const agentDir = getAgentDir();
      const projectTrusted = ctx.isProjectTrusted();
      const readStamp = (): string | undefined =>
        piSettingsStamp(ctx.cwd, agentDir, projectTrusted);
      const stamp = readStamp();
      if (stamp !== undefined && cached?.stamp === stamp)
        return cached.manager.getCompactionSettings(ctx.model);
      cached = undefined;
      const manager = SettingsManager.create(ctx.cwd, agentDir, {
        projectTrusted,
      });
      const settings = manager.getCompactionSettings(ctx.model);
      if (
        stamp !== undefined &&
        manager.drainErrors().length === 0 &&
        readStamp() === stamp
      )
        cached = { stamp, manager };
      return settings;
    },
    clear: (): void => {
      cached = undefined;
    },
  };
}

function reserveTokens(
  settings: Pick<CompactionSettings, "reserveTokens">,
): number {
  return typeof settings.reserveTokens === "number" &&
    Number.isFinite(settings.reserveTokens)
    ? Math.max(0, settings.reserveTokens)
    : 0;
}

function isSessionTooSmallCompactionError(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.message === SESSION_TOO_SMALL_COMPACTION_ERROR
  );
}

function measureThreshold(
  usage: Pick<ContextUsage, "tokens" | "contextWindow"> | undefined,
  preference: AutoCompactionPreference,
  settings: Pick<CompactionSettings, "reserveTokens">,
):
  | {
      readonly tokens: number;
      readonly contextWindow: number;
      readonly threshold: number;
      readonly piCompacts: boolean;
    }
  | undefined {
  if (
    usage?.tokens === undefined ||
    usage.tokens === null ||
    !Number.isFinite(usage.tokens) ||
    !Number.isFinite(usage.contextWindow) ||
    usage.contextWindow <= 0
  )
    return undefined;
  const { tokens, contextWindow } = usage;
  const { percentRemaining = DEFAULT_PERCENT_REMAINING } = preference;
  const piThreshold = contextWindow - reserveTokens(settings);
  const threshold = Math.min(
    contextWindow - (contextWindow * percentRemaining) / 100,
    piThreshold,
    preference.percentRemaining === undefined
      ? DEFAULT_MAX_TOKENS_USED
      : Infinity,
  );
  return {
    tokens,
    contextWindow,
    threshold: Math.max(0, threshold),
    piCompacts: tokens > piThreshold,
  };
}

function advanceGuard(
  guard: CompactionGuard | undefined,
  tokens: number,
  threshold: number,
  contextWindow: number,
): CompactionGuard | undefined {
  if (guard?.threshold !== threshold) return undefined;
  const minimum = threshold * MIN_FREED_RATIO;
  const belowThreshold = tokens < threshold;
  if (belowThreshold && guard.tokensBefore - tokens >= minimum)
    return undefined;
  const resumeAt =
    guard.resumeAt ??
    tokens + (belowThreshold ? minimum : contextWindow * MIN_FREED_RATIO);
  return tokens < resumeAt ? { ...guard, resumeAt } : undefined;
}

function describePreference(preference: AutoCompactionPreference): string {
  const { enabled, percentRemaining } = preference;
  if (percentRemaining === undefined)
    return enabled
      ? `Automatic compaction: on at ${DEFAULT_THRESHOLD_LABEL}`
      : `Automatic compaction: off (threshold ${DEFAULT_THRESHOLD_LABEL})`;
  return enabled
    ? `Automatic compaction: on at ${percentRemaining}% remaining`
    : `Automatic compaction: off (threshold ${percentRemaining}%)`;
}

export function registerAutoCompaction(
  pi: ExtensionAPI,
  { onPreferenceChange, goal: goalHandlers }: AutoCompactionDependencies,
): void {
  const settingsStore = createKillerosSettingsStore();
  const compactionSettings = createCompactionSettingsReader();
  let request: AutoCompactionRequest | undefined;
  let goalRequestOwned = false;
  let armed = true;
  let guard: CompactionGuard | undefined;
  let rearmOnNextLogicalRequest = false;
  let requestSettled = true;
  let rearmOnSettlement = false;
  let reportedSettingsFailure: "killeros" | "pi" | undefined;
  let checkAfterSettlement: symbol | undefined;

  const killerosSettingsRead = (): void => {
    if (reportedSettingsFailure === "killeros")
      reportedSettingsFailure = undefined;
  };

  const loadAndPublishPreferenceEffect = Effect.fnUntraced(
    function* (): Effect.fn.Return<AutoCompactionPreference, SettingsFailure> {
      const loadedExit = yield* Effect.exit(
        Effect.gen(function* (): Effect.fn.Return<
          AutoCompactionPreference,
          SettingsFailure
        > {
          const loaded = yield* settingsStore.loadEffect();
          killerosSettingsRead();
          const preference = readAutoCompactionPreference(loaded);
          onPreferenceChange(preference);
          return preference;
        }),
      );
      if (Exit.isFailure(loadedExit)) {
        yield* Effect.sync(() => onPreferenceChange(undefined));
        return yield* Effect.failCause(loadedExit.cause);
      }
      return loadedExit.value;
    },
  );

  const resetForLifecycle = (): void => {
    compactionSettings.clear();
    request = undefined;
    goalRequestOwned = false;
    armed = true;
    guard = undefined;
    rearmOnNextLogicalRequest = false;
    requestSettled = true;
    rearmOnSettlement = false;
    reportedSettingsFailure = undefined;
    checkAfterSettlement = undefined;
  };

  const autoCompactCommandEffect = Effect.fnUntraced(function* (
    args: string,
    ctx: ExtensionContext,
  ): Effect.fn.Return<void> {
    const argument = args.trim();
    if (!argument || argument === "status") {
      const statusExit = yield* Effect.exit(
        Effect.gen(function* (): Effect.fn.Return<void, SettingsFailure> {
          const preference = yield* loadAndPublishPreferenceEffect();
          ctx.ui.notify(describePreference(preference), "info");
        }),
      );
      if (Exit.isFailure(statusExit)) {
        ctx.ui.notify(
          `Automatic compaction setting could not be read: ${errorMessage(Cause.squash(statusExit.cause))}`,
          "error",
        );
      }
      return;
    }

    const percent = /^\d+$/u.test(argument) ? Number(argument) : undefined;
    if (
      argument !== "on" &&
      argument !== "off" &&
      argument !== "default" &&
      (percent === undefined || percent > 100)
    ) {
      ctx.ui.notify(
        "Usage: /auto-compact [status|on|off|default|<percent 0-100>]",
        "error",
      );
      return;
    }

    let updated: AutoCompactionPreference | undefined;
    const updateExit = yield* Effect.exit(
      settingsStore.updateEffect((current) => {
        const preference = readAutoCompactionPreference(current);
        updated =
          argument === "on" || argument === "off"
            ? { ...preference, enabled: argument === "on" }
            : { ...preference, percentRemaining: percent };
        return {
          autoCompaction: { ...savedAutoCompactionRecord(current), ...updated },
        };
      }),
    );
    if (Exit.isFailure(updateExit)) {
      ctx.ui.notify(
        `Automatic compaction setting could not be saved: ${errorMessage(Cause.squash(updateExit.cause))}`,
        "error",
      );
      return;
    }
    killerosSettingsRead();
    if (argument === "on" && !request) {
      armed = true;
      guard = undefined;
    }
    const updatedPreference = updated;
    if (!updatedPreference) {
      ctx.ui.notify(
        "Automatic compaction setting could not be saved: Settings update did not apply the preference",
        "error",
      );
      return;
    }
    const applyExit = yield* Effect.exit(
      Effect.gen(function* (): Effect.fn.Return<void> {
        onPreferenceChange(updatedPreference);
        ctx.ui.notify(
          argument === "on" || argument === "off"
            ? describePreference(updatedPreference)
            : `Automatic compaction threshold: ${percent === undefined ? DEFAULT_THRESHOLD_LABEL : `${percent}% remaining`} (${updatedPreference.enabled ? "on" : "off"})`,
          "info",
        );
      }),
    );
    if (Exit.isFailure(applyExit)) {
      ctx.ui.notify(
        `Automatic compaction setting could not be saved: ${errorMessage(Cause.squash(applyExit.cause))}`,
        "error",
      );
    }
  });

  pi.registerCommand("auto-compact", {
    description: AUTO_COMPACT_DESCRIPTION,
    handler: (args, ctx) =>
      Effect.runPromise(
        args === COMPACT_SETTLED_ARGUMENT
          ? Effect.sync(() => {
              if (checkAfterSettlement)
                compactSettledRequest(ctx, checkAfterSettlement);
            })
          : autoCompactCommandEffect(args, ctx),
      ),
  });

  const notifyFailure = (ctx: ExtensionContext, error: unknown): void => {
    ctx.ui.notify(
      `Automatic compaction failed: ${errorMessage(error)}`,
      "error",
    );
  };

  const finishFailureEffect = Effect.fnUntraced(function* (
    ctx: ExtensionContext,
    goal: boolean,
    error: unknown,
  ): Effect.fn.Return<void> {
    request = undefined;
    guard = undefined;
    if (requestSettled) armed = true;
    else rearmOnSettlement = true;
    if (goal) {
      const callbackExit = yield* Effect.exit(
        Effect.sync(() => goalHandlers.onFailed(ctx, error)),
      );
      if (Exit.isFailure(callbackExit)) {
        notifyFailure(ctx, Cause.squash(callbackExit.cause));
      }
      return;
    }
    notifyFailure(ctx, error);
  });

  const finishSkipEffect = Effect.fnUntraced(function* (
    ctx: ExtensionContext,
    goal: boolean,
  ): Effect.fn.Return<void> {
    request = undefined;
    guard = undefined;
    armed = true;
    if (!goal) return;
    const callbackExit = yield* Effect.exit(
      Effect.sync(() => goalHandlers.onSkipped(ctx)),
    );
    if (Exit.isFailure(callbackExit)) {
      notifyFailure(ctx, Cause.squash(callbackExit.cause));
    }
  });

  const finishRequestErrorEffect = Effect.fnUntraced(function* (
    ctx: ExtensionContext,
    token: symbol,
    goal: boolean,
    error: unknown,
  ): Effect.fn.Return<void> {
    if (request?.phase !== "compacting" || request.token !== token) return;
    if (isSessionTooSmallCompactionError(error)) {
      yield* finishSkipEffect(ctx, goal);
      return;
    }
    yield* finishFailureEffect(ctx, goal, error);
  });

  const finalizeOrdinaryContinuationEffect = Effect.fnUntraced(function* (
    ctx: ExtensionContext,
    token: symbol,
  ): Effect.fn.Return<void> {
    if (
      request?.phase !== "compacting" ||
      request.token !== token ||
      request.goal ||
      !request.turnSettled ||
      !request.compactionCompleted
    )
      return;
    if (!request.resume) {
      request = undefined;
      return;
    }
    request = { phase: "continuation-dispatched", goal: false };
    const sendExit = yield* Effect.exit(
      Effect.sync(() =>
        pi.sendMessage(
          {
            customType: AUTO_COMPACTION_MESSAGE_TYPE,
            content: AUTO_COMPACTION_MESSAGE,
            display: false,
          },
          { triggerTurn: true, deliverAs: "followUp" },
        ),
      ),
    );
    if (Exit.isFailure(sendExit)) {
      request = undefined;
      notifyFailure(ctx, Cause.squash(sendExit.cause));
    }
  });

  pi.on("agent_start", () => {
    goalRequestOwned = goalHandlers.ownsRequest();
    requestSettled = false;
    checkAfterSettlement = undefined;
  });

  const preserveTerminalGoalRequestOwnership = (): void => {
    if (!goalHandlers.hasAcceptedTerminalDecision()) return;
    goalRequestOwned = true;
    if (request?.phase === "compacting") {
      request.goal = true;
      if (request.compactionCompleted) request = undefined;
    }
  };
  pi.on("agent_end", ({ messages }, ctx) => {
    preserveTerminalGoalRequestOwnership();
    const stopReason = lastAssistantMessage(messages)?.stopReason;
    if (
      request?.phase === "compacting" &&
      (stopReason === "stop" || stopReason === "toolUse")
    )
      request.resume = false;
    if (
      request ||
      stopReason !== "toolUse" ||
      ctx.signal?.aborted ||
      ctx.hasPendingMessages()
    )
      return;
    if (goalHandlers.isActive(ctx))
      Effect.runSync(compactAtThresholdEffect(ctx, "goal-end"));
    else checkAfterSettlement = Symbol();
  });

  const compactCompleteEffect = Effect.fnUntraced(function* (
    ctx: ExtensionContext,
    token: symbol,
    goal: boolean,
    activeGoal: boolean,
    percentRemaining: number | undefined,
  ): Effect.fn.Return<void> {
    preserveTerminalGoalRequestOwnership();
    if (request?.phase !== "compacting" || request.token !== token) return;
    rearmOnNextLogicalRequest = percentRemaining === 100;
    const ordinaryRequest = goal || request.goal ? undefined : request;
    request = ordinaryRequest;
    if (activeGoal) {
      const callbackExit = yield* Effect.exit(
        Effect.sync(() => goalHandlers.onCompleted(ctx)),
      );
      if (Exit.isFailure(callbackExit)) {
        notifyFailure(ctx, Cause.squash(callbackExit.cause));
      }
    }
    if (ordinaryRequest === undefined) return;
    ordinaryRequest.compactionCompleted = true;
    yield* finalizeOrdinaryContinuationEffect(ctx, token);
  });

  const compactAtThresholdEffect = Effect.fnUntraced(function* (
    ctx: ExtensionContext,
    boundary: "turn" | "cancelled-turn" | "goal-end" | "settled",
  ): Effect.fn.Return<void> {
    if (!isAutomationMode(ctx) || request) return;

    const loadedExit = yield* Effect.exit(
      Effect.gen(function* (): Effect.fn.Return<
        | { preference: AutoCompactionPreference; settings: CompactionSettings }
        | undefined,
        SettingsFailure | AutoCompactionSettingsError
      > {
        const preference = yield* loadAndPublishPreferenceEffect();
        if (!preference.enabled) return undefined;
        const settings = yield* Effect.try({
          try: () => compactionSettings.read(ctx),
          catch: (cause) =>
            new AutoCompactionSettingsError({
              message: errorMessage(cause),
              cause,
            }),
        });
        return settings.enabled === true ? { preference, settings } : undefined;
      }),
    );
    if (Exit.isFailure(loadedExit)) {
      yield* Effect.sync(() => onPreferenceChange(undefined));
      const failure = Cause.squash(loadedExit.cause);
      const source =
        failure instanceof AutoCompactionSettingsError ? "pi" : "killeros";
      if (reportedSettingsFailure !== source) {
        reportedSettingsFailure = source;
        ctx.ui.notify(
          `Automatic compaction settings could not be read: ${errorMessage(failure)}`,
          "error",
        );
      }
      return;
    }
    reportedSettingsFailure = undefined;
    if (loadedExit.value === undefined) {
      armed = true;
      return;
    }
    const { preference, settings } = loadedExit.value;
    const measured = measureThreshold(
      readContextUsage(ctx),
      preference,
      settings,
    );
    if (!measured) return;
    const { tokens, contextWindow, threshold, piCompacts } = measured;
    const advanced = advanceGuard(guard, tokens, threshold, contextWindow);
    const atThreshold = tokens >= threshold;
    if (!atThreshold || (guard && !advanced)) armed = true;
    guard = advanced;
    if (!armed || !atThreshold || guard || boundary === "cancelled-turn")
      return;
    if (piCompacts && boundary === "turn") return;

    armed = false;
    guard = { threshold, tokensBefore: tokens };
    const token = Symbol();
    const activeGoal = goalHandlers.isActive(ctx);
    const goal = goalRequestOwned || goalHandlers.ownsRequest();
    request = {
      phase: "compacting",
      goal,
      resume: boundary === "turn",
      token,
      turnSettled: boundary === "settled",
      compactionCompleted: false,
    };
    if (activeGoal) {
      const requestedExit = yield* Effect.exit(
        Effect.sync(() => goalHandlers.onRequested()),
      );
      if (Exit.isFailure(requestedExit)) {
        yield* finishFailureEffect(
          ctx,
          true,
          Cause.squash(requestedExit.cause),
        );
        return;
      }
    }

    const compactExit = yield* Effect.exit(
      Effect.sync(() =>
        ctx.compact({
          onComplete: () => {
            Effect.runSync(
              compactCompleteEffect(
                ctx,
                token,
                goal,
                activeGoal,
                preference.percentRemaining,
              ),
            );
          },
          onError: (error) => {
            Effect.runSync(
              finishRequestErrorEffect(ctx, token, activeGoal, error),
            );
          },
        }),
      ),
    );
    if (Exit.isFailure(compactExit)) {
      yield* finishRequestErrorEffect(
        ctx,
        token,
        activeGoal,
        Cause.squash(compactExit.cause),
      );
    }
  });

  pi.on("turn_end", ({ message, toolResults }, ctx) => {
    preserveTerminalGoalRequestOwnership();
    const stopReason = lastAssistantMessage([message])?.stopReason;
    checkAfterSettlement =
      stopReason === "stop" &&
      toolResults.length === 0 &&
      !goalHandlers.isActive(ctx) &&
      !ctx.hasPendingMessages()
        ? Symbol()
        : undefined;
    if (checkAfterSettlement) return;
    Effect.runSync(
      compactAtThresholdEffect(
        ctx,
        stopReason === "aborted" || ctx.signal?.aborted
          ? "cancelled-turn"
          : "turn",
      ),
    );
  });

  const agentSettledEffect = Effect.fnUntraced(function* (
    event: { aborted?: boolean },
    ctx: ExtensionContext,
  ): Effect.fn.Return<void> {
    goalRequestOwned = false;
    requestSettled = true;
    if (rearmOnSettlement) {
      armed = true;
      rearmOnSettlement = false;
    }
    if (wasAborted(event) && request?.phase !== "compacting") {
      request = undefined;
      return;
    }
    if (request?.phase === "continuation-dispatched") {
      request = undefined;
      notifyFailure(ctx, new Error("continuation was not accepted"));
      return;
    }
    if (request?.phase !== "compacting" || request.goal) return;
    request.turnSettled = true;
    yield* finalizeOrdinaryContinuationEffect(ctx, request.token);
  });

  const compactSettledRequest = (
    ctx: ExtensionContext,
    check: symbol,
  ): void => {
    setImmediate(() => {
      if (checkAfterSettlement !== check) return;
      checkAfterSettlement = undefined;
      if (!ctx.isIdle() || goalHandlers.isStarting()) return;
      Effect.runSync(compactAtThresholdEffect(ctx, "settled"));
    });
  };

  pi.on("agent_settled", (event, ctx) => {
    Effect.runSync(agentSettledEffect(event, ctx));
    if (wasAborted(event)) checkAfterSettlement = undefined;
    if (!checkAfterSettlement) return;
    const command = pi
      .getCommands()
      .find(
        ({ name, source, description }) =>
          source === "extension" &&
          /^auto-compact(?::\d+)?$/u.test(name) &&
          description === AUTO_COMPACT_DESCRIPTION,
      );
    if (!command) return;
    pi.sendUserMessage(`/${command.name} ${COMPACT_SETTLED_ARGUMENT}`, {
      expandPromptTemplates: true,
    });
  });
  pi.on("message_start", (event) => {
    const isOrdinaryContinuation =
      event.message.role === "custom" &&
      event.message.customType === AUTO_COMPACTION_MESSAGE_TYPE;
    if (request?.phase === "continuation-dispatched" && isOrdinaryContinuation)
      request = undefined;
    const startsNewLogicalRequest =
      event.message.role === "user" ||
      (event.message.role === "custom" &&
        event.message.customType === GOAL_CONTINUATION_TYPE);
    if (rearmOnNextLogicalRequest && startsNewLogicalRequest) {
      armed = true;
      guard = undefined;
      rearmOnNextLogicalRequest = false;
    }
  });

  pi.on("session_start", (_event, ctx) => {
    resetForLifecycle();
    if (ctx.mode !== "tui") return;
    Effect.runSync(
      loadAndPublishPreferenceEffect().pipe(
        Effect.catchCause(() => Effect.void),
      ),
    );
  });
  pi.on("session_shutdown", resetForLifecycle);
  pi.on("session_tree", resetForLifecycle);
}
