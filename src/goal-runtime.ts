import type {
  BeforeAgentStartEvent,
  ContextEvent,
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  Cause,
  Clock,
  Effect,
  Exit,
  Option,
  Predicate,
  Result,
  Schema,
} from "./effect.ts";
import { errorMessage, reportError } from "./errors.ts";
import {
  entryUsage,
  isAutomationMode,
  lastAssistantMessage,
} from "./pi-context.ts";
import {
  beginGoalTurnState,
  boundGoalText,
  checkpointActiveGoalState,
  checkpointWithoutManualRecovery,
  GOAL_VERSION,
  parseGoalState,
  pauseGoalState,
  transitionGoalState,
  type GoalTransitionOptions,
} from "./goal-state.ts";
import {
  GOAL_CONTINUATION_TYPE,
  GOAL_TURN_TYPE,
  notifyGoalChange,
  onGoalChange,
  type GoalRuntime,
  type GoalState,
  type GoalStatus,
} from "./goal-model.ts";
import { safeTerminalText } from "./safe-terminal-text.ts";

export const GOAL_ENTRY_TYPE = "killeros-goal";
export const GOAL_UPDATE_TOOL = "killeros_goal_update";
const GOAL_STATUS_KEY = "killeros-goal";

export class GoalPersistenceError extends Schema.TaggedError<GoalPersistenceError>()(
  "GoalPersistenceError",
  {
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

export class GoalTransitionError extends Schema.TaggedError<GoalTransitionError>()(
  "GoalTransitionError",
  {
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

class GoalStopError extends Schema.TaggedError<GoalStopError>()(
  "GoalStopError",
  {
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

class GoalContinuationError extends Schema.TaggedError<GoalContinuationError>()(
  "GoalContinuationError",
  {
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

function persistenceError(cause: unknown): GoalPersistenceError {
  return new GoalPersistenceError({ message: errorMessage(cause), cause });
}

function transitionError(cause: unknown): GoalTransitionError {
  return new GoalTransitionError({ message: errorMessage(cause), cause });
}

function stopError(cause: unknown): GoalStopError {
  return new GoalStopError({ message: errorMessage(cause), cause });
}

function continuationError(cause: unknown): GoalContinuationError {
  return new GoalContinuationError({ message: errorMessage(cause), cause });
}

type GoalEntryEvent =
  | "set"
  | "replace"
  | "edit"
  | "limit"
  | "turn"
  | "continue"
  | "pause"
  | "resume"
  | "blocked"
  | "complete"
  | "error"
  | "clear"
  | "checkpoint"
  | "blocker-audit";
type GoalChangeEvent = Exclude<
  GoalEntryEvent,
  "continue" | "blocker-audit" | "clear"
>;

export interface GoalEntryData {
  version: 1;
  event: GoalEntryEvent;
  state: GoalState | null;
}

type GoalBranchEntries = ReturnType<
  ExtensionContext["sessionManager"]["getBranch"]
>;

const GoalEntryEnvelope = Schema.Struct({
  version: Schema.Literal(GOAL_VERSION),
  event: Schema.optional(Schema.Unknown),
  state: Schema.optional(Schema.Unknown),
});

const goalBranchEntriesEffect = Effect.fnUntraced(function* (
  ctx: ExtensionContext,
): Effect.fn.Return<GoalBranchEntries> {
  return yield* Effect.try({
    try: () => ctx.sessionManager.getBranch(),
    catch: (cause: unknown) => cause,
  }).pipe(
    Effect.catch(() => {
      const empty: GoalBranchEntries = [];
      return Effect.succeed(empty);
    }),
  );
});

function goalBranchEntries(ctx: ExtensionContext): GoalBranchEntries {
  return Effect.runSync(goalBranchEntriesEffect(ctx));
}

function parseGoalEntry(data: unknown): GoalState | undefined {
  const decoded = Schema.decodeUnknownOption(GoalEntryEnvelope)(data);
  if (Option.isNone(decoded) || decoded.value.state === null) return undefined;
  const { event, state } = decoded.value;
  const legacyActiveCheckpoint =
    event === "checkpoint" &&
    Predicate.isObject(state) &&
    state.status === "active" &&
    state.activeStartedAt === undefined;
  return parseGoalState(
    legacyActiveCheckpoint ? { ...state, activeStartedAt: Date.now() } : state,
  );
}

function restoreGoalState(ctx: ExtensionContext): GoalState | undefined {
  const entries = goalBranchEntries(ctx);
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry?.type !== "custom" || entry.customType !== GOAL_ENTRY_TYPE)
      continue;
    const restored = parseGoalEntry(entry.data);
    if (!restored) return undefined;
    if (restored.status === "active") {
      return { ...restored, activeStartedAt: Date.now() };
    }
    if (restored.status === "paused") {
      const { resumeAfterManualCompaction: _resume, ...stateWithoutResume } =
        restored;
      return stateWithoutResume;
    }
    return restored;
  }
  return undefined;
}

type SessionEntry = GoalBranchEntries[number];

interface GoalTokenCount {
  readonly createdAt: number;
  readonly branchTokens: number;
  readonly goalTokens: number;
  readonly saved: GoalState | undefined;
  readonly goalOwned: boolean;
}

const tokenCounts = new WeakMap<SessionEntry, GoalTokenCount>();

function countEntryTokens(
  count: GoalTokenCount,
  entry: SessionEntry,
): GoalTokenCount {
  const { createdAt, branchTokens, goalTokens, saved } = count;
  if (entry.type === "custom" && entry.customType === GOAL_ENTRY_TYPE) {
    const state = parseGoalEntry(entry.data);
    if (state?.createdAt !== createdAt)
      return { ...count, saved: undefined, goalOwned: false };
    return {
      ...count,
      goalTokens:
        saved === undefined
          ? Math.max(0, branchTokens - state.baselineTokens)
          : goalTokens,
      saved: state,
      goalOwned: count.goalOwned || isGoalTurnOpen(state),
    };
  }
  const startsRequest =
    entry.type === "custom_message" ||
    (entry.type === "message" && entry.message.role === "user");
  const goalOwned = startsRequest
    ? saved !== undefined && isGoalTurnOpen(saved)
    : count.goalOwned;
  const tokens = entryUsage(entry)?.totalTokens ?? 0;
  const interruptsGoalTurn =
    saved?.turnPhase === "in-flight" || saved?.turnPhase === "authorized";
  return {
    ...count,
    goalOwned,
    branchTokens: branchTokens + tokens,
    goalTokens:
      goalOwned && (entry.type !== "compaction" || interruptsGoalTurn)
        ? goalTokens + tokens
        : goalTokens,
  };
}

const goalTokensUsedEffect = Effect.fnUntraced(function* (
  ctx: ExtensionContext,
  { createdAt }: GoalState,
): Effect.fn.Return<number> {
  return yield* Effect.try({
    try: () => {
      const session = ctx.sessionManager;
      const leaf = session.getLeafEntry();
      if (leaf === undefined) return 0;
      const uncounted: SessionEntry[] = [];
      let count: GoalTokenCount = {
        createdAt,
        branchTokens: 0,
        goalTokens: 0,
        saved: undefined,
        goalOwned: false,
      };
      let entry: SessionEntry | undefined = leaf;
      while (entry !== undefined) {
        const counted = tokenCounts.get(entry);
        if (counted?.createdAt === createdAt) {
          count = counted;
          break;
        }
        uncounted.push(entry);
        entry =
          entry.parentId === null
            ? undefined
            : session.getEntry(entry.parentId);
      }
      for (const next of uncounted.reverse())
        count = countEntryTokens(count, next);
      tokenCounts.set(leaf, count);
      return count.goalTokens;
    },
    catch: (cause: unknown) => cause,
  }).pipe(Effect.catch(() => Effect.succeed(0)));
});

export function goalTokensUsed(ctx: ExtensionContext, goal: GoalState): number {
  return Effect.runSync(goalTokensUsedEffect(ctx, goal));
}

function isGoalTurnOpen(state: GoalState): boolean {
  return state.status === "active" && state.turnPhase !== "ready";
}

export function sumBranchTokens(ctx: ExtensionContext): number {
  let total = 0;
  for (const entry of goalBranchEntries(ctx)) {
    total += entryUsage(entry)?.totalTokens ?? 0;
  }
  return total;
}

const setGoalUpdateToolActiveEffect = Effect.fnUntraced(function* (
  pi: ExtensionAPI,
  active: boolean,
) {
  yield* Effect.try({
    try: () => {
      const activeTools = pi.getActiveTools();
      const isActive = activeTools.includes(GOAL_UPDATE_TOOL);
      if (active === isActive) return;
      pi.setActiveTools(
        active
          ? [...activeTools, GOAL_UPDATE_TOOL]
          : activeTools.filter((name) => name !== GOAL_UPDATE_TOOL),
      );
    },
    catch: (cause: unknown) => cause,
  }).pipe(Effect.catch(() => Effect.void));
});

const syncGoalUpdateToolEffect = Effect.fnUntraced(function* (
  pi: ExtensionAPI,
  runtime: GoalRuntime,
) {
  const permission = runtime.blockedCompletion;
  yield* setGoalUpdateToolActiveEffect(
    pi,
    runtime.state?.status === "active" ||
      (permission?.kind === "eligible" &&
        permission.state === runtime.state &&
        permission.generation === runtime.lifecycleGeneration),
  );
});

export function syncGoalUpdateTool(
  pi: ExtensionAPI,
  runtime: GoalRuntime,
): void {
  Effect.runSync(syncGoalUpdateToolEffect(pi, runtime));
}

const goalUpdateToolIsAvailableEffect = Effect.fnUntraced(function* (
  pi: ExtensionAPI,
): Effect.fn.Return<boolean> {
  return yield* Effect.try({
    try: () => {
      const active = pi.getActiveTools();
      if (!active.includes(GOAL_UPDATE_TOOL))
        pi.setActiveTools([...active, GOAL_UPDATE_TOOL]);
      return pi.getActiveTools().includes(GOAL_UPDATE_TOOL);
    },
    catch: (cause: unknown) => cause,
  }).pipe(Effect.catch(() => Effect.succeed(false)));
});

function goalUpdateToolIsAvailable(pi: ExtensionAPI): boolean {
  return Effect.runSync(goalUpdateToolIsAvailableEffect(pi));
}

const saveGoalEntryEffect = Effect.fnUntraced(function* (
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  event: GoalEntryEvent,
  state: GoalState | undefined,
): Effect.fn.Return<void, GoalPersistenceError> {
  const data: GoalEntryData = {
    version: GOAL_VERSION,
    event,
    state: state ?? null,
  };
  yield* Effect.try({
    try: () => pi.appendEntry(GOAL_ENTRY_TYPE, data),
    catch: persistenceError,
  });
  runtime.state = state;
  runtime.blockedCompletion = undefined;
  yield* syncGoalUpdateToolEffect(pi, runtime);
  runtime.persistenceRetryNeeded = false;
  notifyGoalChange(runtime);
});

export const persistGoalStateEffect = Effect.fnUntraced(function* (
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  event: GoalChangeEvent,
  state: GoalState,
): Effect.fn.Return<void, GoalPersistenceError> {
  yield* saveGoalEntryEffect(pi, runtime, event, state);
  runtime.mutation = Symbol();
});

export const recordGoalProgressEffect = Effect.fnUntraced(function* (
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  event: "continue" | "blocker-audit",
  state: Extract<GoalState, { status: "active" }>,
): Effect.fn.Return<void, GoalPersistenceError> {
  yield* saveGoalEntryEffect(pi, runtime, event, state);
  runtime.goalTurn = { turn: state.turns, revision: state.revision };
});

export const clearGoalStateEffect = Effect.fnUntraced(function* (
  pi: ExtensionAPI,
  runtime: GoalRuntime,
): Effect.fn.Return<void, GoalPersistenceError> {
  yield* saveGoalEntryEffect(pi, runtime, "clear", undefined);
  runtime.mutation = Symbol();
  runtime.lifecycleGeneration += 1;
  runtime.continuationHeld = undefined;
});

export const transitionGoalEffect = Effect.fnUntraced(function* (
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  event: GoalChangeEvent,
  status: GoalStatus,
  result?: string,
  options: GoalTransitionOptions = {},
): Effect.fn.Return<GoalState, GoalTransitionError | GoalPersistenceError> {
  const current = runtime.state;
  if (!current) {
    return yield* new GoalTransitionError({
      message: "No goal is set",
      cause: new Error("No goal is set"),
    });
  }
  const now = yield* Clock.currentTimeMillis;
  const next = yield* Effect.try({
    try: () => transitionGoalState(current, status, result, options, now),
    catch: transitionError,
  });
  yield* persistGoalStateEffect(pi, runtime, event, next);
  settleExecutionFlags(runtime, status, options);
  return next;
});

export function transitionGoal(
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  event: GoalChangeEvent,
  status: GoalStatus,
  result?: string,
  options: GoalTransitionOptions = {},
): GoalState {
  return Effect.runSync(
    transitionGoalEffect(pi, runtime, event, status, result, options),
  );
}

export function endGoalTurn(runtime: GoalRuntime): void {
  runtime.goalTurn = undefined;
  runtime.goalTurnInFlight = false;
  runtime.agentEndObserved = false;
}

function settleExecutionFlags(
  runtime: GoalRuntime,
  status: GoalStatus,
  options: GoalTransitionOptions,
): void {
  runtime.continuationScheduled = false;
  if (status !== "active") {
    runtime.automaticCompaction = undefined;
    if (!options.hold) endGoalTurn(runtime);
  } else if (options.resume !== "same-turn") {
    endGoalTurn(runtime);
  }
}

export const holdUnsavedGoalEffect = Effect.fnUntraced(function* (
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  state: GoalState | undefined,
) {
  runtime.state = state;
  yield* syncGoalUpdateToolEffect(pi, runtime);
  runtime.persistenceRetryNeeded = true;
  notifyGoalChange(runtime);
});

function holdUnsavedGoal(
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  state: GoalState | undefined,
): void {
  Effect.runSync(holdUnsavedGoalEffect(pi, runtime, state));
}

const pauseGoalUnsavedEffect = Effect.fnUntraced(function* (
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  reason: string | undefined,
  options: GoalTransitionOptions = {},
): Effect.fn.Return<void, GoalTransitionError> {
  const current = runtime.state;
  const now = yield* Clock.currentTimeMillis;
  const paused = current
    ? yield* Effect.try({
        try: () => pauseGoalState(current, reason, now, options.hold),
        catch: transitionError,
      })
    : undefined;
  settleExecutionFlags(runtime, "paused", options);
  runtime.lastStopReason = undefined;
  runtime.lastError = undefined;
  yield* holdUnsavedGoalEffect(pi, runtime, paused);
});

export function pauseGoalUnsaved(
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  reason: string | undefined,
  options: GoalTransitionOptions = {},
): void {
  Effect.runSync(pauseGoalUnsavedEffect(pi, runtime, reason, options));
}

const pauseGoalEffect = Effect.fnUntraced(function* (
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  event: GoalChangeEvent,
  reason: string | undefined,
  options: GoalTransitionOptions = {},
): Effect.fn.Return<void, GoalTransitionError> {
  yield* transitionGoalEffect(
    pi,
    runtime,
    event,
    "paused",
    reason,
    options,
  ).pipe(
    Effect.catchCause(() =>
      pauseGoalUnsavedEffect(pi, runtime, reason, options),
    ),
  );
});

export function pauseGoal(
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  event: GoalChangeEvent,
  reason: string | undefined,
  options: GoalTransitionOptions = {},
): void {
  Effect.runSync(pauseGoalEffect(pi, runtime, event, reason, options));
}

const pauseGoalAtTurnLimitEffect = Effect.fnUntraced(function* (
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  ctx: ExtensionContext,
): Effect.fn.Return<boolean, GoalTransitionError | GoalPersistenceError> {
  const state = runtime.state;
  if (
    state?.status !== "active" ||
    state.maxTurns === undefined ||
    state.turns < state.maxTurns
  )
    return false;
  const result = `Turn limit reached (${state.turns}/${state.maxTurns}).`;
  const transitioned = yield* Effect.result(
    transitionGoalEffect(pi, runtime, "limit", "paused", result),
  );
  if (Result.isFailure(transitioned)) {
    yield* pauseGoalAfterFailureEffect(
      pi,
      runtime,
      ctx,
      `turn limit pause could not be saved: ${transitioned.failure.message}`,
    );
  }
  return true;
});

export function pauseGoalAtTurnLimit(
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  ctx: ExtensionContext,
): boolean {
  return Effect.runSync(pauseGoalAtTurnLimitEffect(pi, runtime, ctx));
}

function clearGoalExecutionFlags(runtime: GoalRuntime): void {
  runtime.continuationScheduled = false;
  endGoalTurn(runtime);
  runtime.automaticCompaction = undefined;
  runtime.lastStopReason = undefined;
  runtime.lastError = undefined;
}

export const stopGoalRunEffect = Effect.fnUntraced(function* (
  runtime: GoalRuntime,
  ctx: ExtensionCommandContext,
  shouldStop: boolean,
): Effect.fn.Return<void, GoalStopError> {
  if (!shouldStop) return;
  yield* Effect.gen(function* () {
    yield* Effect.try({ try: () => ctx.abort(), catch: stopError });
    yield* Effect.tryPromise({
      try: () => ctx.waitForIdle(),
      catch: stopError,
    });
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        clearGoalExecutionFlags(runtime);
      }),
    ),
  );
});

function safeFailureReason(reason: string): string {
  return boundGoalText(reason) || "an unspecified goal failure";
}

export const pauseFailedGoalEffect = Effect.fnUntraced(function* (
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  reason: string,
): Effect.fn.Return<string | undefined, GoalTransitionError> {
  if (runtime.state?.status !== "active") return undefined;
  const safeReason = safeFailureReason(reason);
  yield* pauseGoalEffect(pi, runtime, "error", safeReason);
  return safeReason;
});

export const pauseGoalAfterFailureEffect = Effect.fnUntraced(function* (
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  ctx: ExtensionContext,
  reason: string,
  recoveryInstruction: string = "Run /goal resume after resolving the problem.",
): Effect.fn.Return<void, GoalTransitionError> {
  const safeReason = yield* pauseFailedGoalEffect(pi, runtime, reason);
  if (safeReason !== undefined)
    ctx.ui.notify(
      `Goal paused: ${safeReason}\n${safeTerminalText(recoveryInstruction)}`,
      "error",
    );
});

export function pauseGoalAfterFailure(
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  ctx: ExtensionContext,
  reason: string,
  recoveryInstruction = "Run /goal resume after resolving the problem.",
): void {
  Effect.runSync(
    pauseGoalAfterFailureEffect(pi, runtime, ctx, reason, recoveryInstruction),
  );
}

export function notifyGoalWithoutDecision(ctx: ExtensionContext): void {
  ctx.ui.notify(
    "Goal paused: the turn ended without a goal update.\nRun /goal resume to continue.",
    "warning",
  );
}

const pauseGoalWithoutDecisionEffect = Effect.fnUntraced(function* (
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  ctx: ExtensionContext,
): Effect.fn.Return<void, GoalTransitionError> {
  const paused = yield* pauseFailedGoalEffect(pi, runtime, "no turn decision");
  if (paused !== undefined) notifyGoalWithoutDecision(ctx);
});

export function pauseGoalWithoutDecision(
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  ctx: ExtensionContext,
): void {
  Effect.runSync(pauseGoalWithoutDecisionEffect(pi, runtime, ctx));
}

const pauseGoalBeforeTurnEffect = Effect.fnUntraced(function* (
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  ctx: ExtensionContext,
): Effect.fn.Return<void, GoalTransitionError> {
  const state = runtime.state;
  if (state?.status !== "active") return;
  const nextTurn = state.turns + 1;
  const reason = "killeros_goal_update is unavailable";
  yield* pauseGoalEffect(pi, runtime, "error", reason);
  ctx.ui.notify(
    `Goal paused before turn ${nextTurn}: ${reason}\nEnable the goal tool, then run /goal resume.`,
    "error",
  );
});

function pauseGoalBeforeTurn(
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  ctx: ExtensionContext,
): void {
  Effect.runSync(pauseGoalBeforeTurnEffect(pi, runtime, ctx));
}

const abortGoalRequestEffect = Effect.fnUntraced(function* (
  ctx: ExtensionContext,
) {
  yield* Effect.try({
    try: () => ctx.abort(),
    catch: (cause: unknown) => cause,
  }).pipe(Effect.catch(() => Effect.void));
});

function abortGoalRequest(ctx: ExtensionContext): void {
  Effect.runSync(abortGoalRequestEffect(ctx));
}

const beginGoalTurnEffect = Effect.fnUntraced(function* (
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  ctx: ExtensionContext,
  current: Extract<GoalState, { status: "active" }>,
): Effect.fn.Return<
  Extract<GoalState, { status: "active" }> | undefined,
  GoalTransitionError
> {
  const attempt = yield* Effect.result(
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const next = yield* Effect.try({
        try: () => beginGoalTurnState(current, now),
        catch: transitionError,
      });
      yield* persistGoalStateEffect(pi, runtime, "turn", next);
      return next;
    }),
  );
  if (Result.isFailure(attempt)) {
    yield* pauseGoalAfterFailureEffect(
      pi,
      runtime,
      ctx,
      `turn state could not be saved: ${attempt.failure.message}`,
    );
    return undefined;
  }
  const next = attempt.success;
  runtime.goalTurn = { revision: next.revision, turn: next.turns };
  runtime.goalTurnInFlight = true;
  runtime.agentEndObserved = false;
  runtime.lastStopReason = undefined;
  runtime.lastError = undefined;
  return next;
});

function beginGoalTurn(
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  ctx: ExtensionContext,
  current: Extract<GoalState, { status: "active" }>,
): Extract<GoalState, { status: "active" }> | undefined {
  return Effect.runSync(beginGoalTurnEffect(pi, runtime, ctx, current));
}

const sendGoalTurnEffect = Effect.fnUntraced(function* (
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  ctx: ExtensionContext,
  state: Extract<GoalState, { status: "active" }>,
): Effect.fn.Return<boolean, GoalTransitionError> {
  runtime.continuationScheduled = true;
  const sent = yield* Effect.result(
    Effect.try({
      try: () =>
        pi.sendMessage(
          {
            customType: GOAL_CONTINUATION_TYPE,
            ...goalTurnMessage(state),
          },
          { triggerTurn: true, deliverAs: "followUp" },
        ),
      catch: continuationError,
    }),
  );
  if (Result.isSuccess(sent)) return true;
  runtime.continuationScheduled = false;
  endGoalTurn(runtime);
  yield* pauseGoalAfterFailureEffect(
    pi,
    runtime,
    ctx,
    `continuation could not start: ${sent.failure.message}`,
  );
  return false;
});

const resumeInterruptedGoalTurnEffect = Effect.fnUntraced(function* (
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  ctx: ExtensionContext,
): Effect.fn.Return<boolean, GoalTransitionError> {
  const state = runtime.state;
  if (
    state?.status !== "active" ||
    (state.turnPhase !== "in-flight" && state.turnPhase !== "authorized") ||
    !runtime.goalTurnInFlight
  )
    return false;
  if (!(yield* goalUpdateToolIsAvailableEffect(pi))) {
    yield* pauseGoalBeforeTurnEffect(pi, runtime, ctx);
    return false;
  }
  return yield* sendGoalTurnEffect(pi, runtime, ctx, state);
});

export function resumeInterruptedGoalTurn(
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  ctx: ExtensionContext,
): boolean {
  return Effect.runSync(resumeInterruptedGoalTurnEffect(pi, runtime, ctx));
}

export const scheduleGoalContinuationEffect = Effect.fnUntraced(function* (
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  ctx: ExtensionContext,
  guard?: { generation: number; state: GoalState },
): Effect.fn.Return<boolean, GoalTransitionError | GoalPersistenceError> {
  if (
    guard &&
    (guard.generation !== runtime.lifecycleGeneration ||
      runtime.state !== guard.state)
  )
    return false;
  const automation = isAutomationMode(ctx);
  const saved = automation ? yield* isSavedSessionEffect(ctx) : false;
  if (
    automation &&
    saved &&
    (yield* pauseGoalAtTurnLimitEffect(pi, runtime, ctx))
  )
    return false;
  if (
    !automation ||
    !saved ||
    runtime.state?.status !== "active" ||
    runtime.continuationScheduled ||
    runtime.continuationHeld ||
    runtime.goalTurnInFlight ||
    !ctx.isIdle() ||
    ctx.hasPendingMessages()
  )
    return false;

  const current = runtime.state;
  const phase = current.turnPhase;
  const canStart =
    phase === "ready" ||
    phase === "authorized" ||
    (phase === undefined && current.turns === 0);
  if (
    !canStart ||
    (phase === "authorized" && current.turnDecision === undefined)
  )
    return false;
  if (!(yield* goalUpdateToolIsAvailableEffect(pi))) {
    yield* pauseGoalBeforeTurnEffect(pi, runtime, ctx);
    return false;
  }
  const next = yield* beginGoalTurnEffect(pi, runtime, ctx, current);
  if (next === undefined) return false;
  return yield* sendGoalTurnEffect(pi, runtime, ctx, next);
});

export function scheduleGoalContinuation(
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  ctx: ExtensionContext,
  guard?: { generation: number; state: GoalState },
): boolean {
  return Effect.runSync(
    scheduleGoalContinuationEffect(pi, runtime, ctx, guard),
  );
}

function goalInstructions(state: GoalState): string {
  return [
    "# Active KillerOS goal",
    "Objective:",
    state.objective,
    "",
    "Treat the exact objective above from /goal as authoritative; a compaction summary may describe it but does not replace it.",
    "If earlier messages contain a different objective, the objective above replaces them.",
    "The user's own messages outrank this goal. Follow any correction, constraint, or question the user sends while it runs, even when it narrows or contradicts the objective.",
    "If the user asks you to stop or wait, do that instead of the steps below: start no further work, reply briefly, and end without calling killeros_goal_update, which pauses the goal. That request stays in force in later goal turns until the user starts, resumes, or edits the goal after making it. Earlier corrections and constraints always apply.",
    "If the current context contains a compaction summary, take its first concrete next step after checking the current repository state.",
    "Otherwise continue making concrete progress toward this objective. Re-check repository state and prior results instead of repeating work.",
    "Before ending this turn, choose exactly one accepted goal decision unless the user asked you to stop or wait, or a killeros_goal_update result in this request already accepted one. After an accepted decision, never call killeros_goal_update again in this request; follow the next step its result gives, even though this prompt still describes the turn as active.",
    "After auditing and verifying the whole objective, call killeros_goal_update with status complete and concise evidence.",
    "If useful work remains, call killeros_goal_update with status continue, concrete evidence from this turn, and one concrete nextAction toward the unchanged objective.",
    "If one external impasse persists, call killeros_goal_update with status blocked, the same lowercase blockerKey, and current evidence that names the impasse and what the user must provide or do to remove it; attempts one and two record audits and attempt three marks the goal blocked.",
    "A normal response without one accepted decision pauses the goal. Do not restate a previous result as progress.",
    "Goal evidence and nextAction are model-reported; KillerOS does not verify progress from prose or tool activity.",
    "Never use the goal tool to pause, resume, edit, replace, or clear the objective. Those transitions belong to the user.",
  ].join("\n");
}

const GoalTurnDetails = Schema.Struct({
  createdAt: Schema.Number,
  turn: Schema.Number,
});
const decodeGoalTurnDetails = Schema.decodeUnknownOption(GoalTurnDetails);

function goalTurnMessage(state: GoalState) {
  const previous = state.lastDecision;
  const audit =
    state.turnDecision === undefined &&
    state.blockerAudit?.lastTurn === state.turns - 1
      ? state.blockerAudit
      : undefined;
  const details: typeof GoalTurnDetails.Type = {
    createdAt: state.createdAt,
    turn: state.turns,
  };
  return {
    content: [
      "# KillerOS long-running goal turn",
      `Status: active · Turn: ${state.turns}`,
      `The user last started, resumed, or edited this goal just before turn ${state.blockedAuditStartTurn + 1}.`,
      ...(previous?.kind === "continue"
        ? [
            "The previous turn's accepted next action was model-reported (not independently verified):",
            previous.nextAction,
          ]
        : []),
      ...(audit
        ? [
            `Blocker audit ${audit.streak}/3 is recorded under blockerKey ${audit.key}.`,
            ...(audit.evidence === undefined
              ? []
              : [
                  "Its evidence was model-reported (not independently verified):",
                  audit.evidence,
                ]),
            "Check whether that impasse still exists. If it does, report it with exactly that blockerKey.",
          ]
        : []),
      state.turnDecision === undefined
        ? "Follow the goal instructions and exact objective already in this context."
        : "This logical turn already has one accepted decision. Do not call killeros_goal_update again; finish the interrupted request, then let KillerOS start the authorized next turn after settlement.",
    ].join("\n"),
    display: false,
    details,
  };
}

function isCurrentGoalTurn(
  message: ContextEvent["messages"][number],
  state: GoalState,
): boolean {
  if (
    message.role !== "custom" ||
    (message.customType !== GOAL_CONTINUATION_TYPE &&
      message.customType !== GOAL_TURN_TYPE)
  )
    return false;
  const details = decodeGoalTurnDetails(message.details);
  return (
    Option.isSome(details) &&
    details.value.createdAt === state.createdAt &&
    details.value.turn === state.turns
  );
}

function restoreGoalContext(
  messages: ContextEvent["messages"],
  systemPrompt: string,
  state: GoalState,
) {
  const turnIndex = messages.findIndex((message) =>
    isCurrentGoalTurn(message, state),
  );
  const instructions = goalInstructions(state);
  const missing = [
    ...(systemPrompt.includes(instructions) ? [] : [instructions]),
    ...(turnIndex === -1 ? [goalTurnMessage(state).content] : []),
  ];
  const position =
    turnIndex === -1
      ? messages.findIndex((message) => message.role === "compactionSummary") +
        1
      : turnIndex;
  if (missing.length === 0 || (turnIndex === -1 && position === 0))
    return undefined;
  return {
    messages: [
      ...messages.slice(0, position),
      {
        role: "custom" as const,
        customType: GOAL_TURN_TYPE,
        content: missing.join("\n\n"),
        display: false,
        timestamp: Date.now(),
      },
      ...messages.slice(position),
    ],
  };
}

function blockedGoalSystemPrompt(
  state: Extract<GoalState, { status: "blocked" }>,
): string {
  return [
    "# Blocked KillerOS goal",
    "Status: blocked",
    "Objective:",
    state.objective,
    "",
    "Treat the exact saved objective above as authoritative. Automatic goal continuation remains stopped; this ordinary request grants no goal turns.",
    "If killeros_goal_update is available, you may call it only with status complete and current evidence after auditing and verifying the whole unchanged objective.",
    "File proof checks only the persisted deliverable against its original baseline, not every acceptance criterion. General-objective completion is model-reported.",
    "The disappearance of a blocker alone does not prove completion. If useful work remains or this request is unrelated, finish normally without a goal update. No decision is mandatory.",
    "Never use the goal tool to continue, audit a blocker, pause, resume, edit, replace, or clear this goal. User controls remain unchanged.",
  ].join("\n");
}

function goalTurnStart(event: BeforeAgentStartEvent, state: GoalState) {
  const systemPrompt = `${event.systemPrompt}\n\n${goalInstructions(state)}`;
  return event.messageType === "custom" &&
    event.message.customType === GOAL_CONTINUATION_TYPE
    ? { systemPrompt }
    : {
        systemPrompt,
        message: { customType: GOAL_TURN_TYPE, ...goalTurnMessage(state) },
      };
}

const isSavedSessionEffect = Effect.fnUntraced(function* (
  ctx: ExtensionContext,
): Effect.fn.Return<boolean> {
  return yield* Effect.try({
    try: () => Boolean(ctx.sessionManager.getSessionFile()),
    catch: (cause: unknown) => cause,
  }).pipe(Effect.catch(() => Effect.succeed(false)));
});

export function isSavedSession(ctx: ExtensionContext): boolean {
  return Effect.runSync(isSavedSessionEffect(ctx));
}

export function registerGoalRuntime(
  pi: ExtensionAPI,
  runtime: GoalRuntime,
): void {
  let rpcUi: ExtensionContext["ui"] | undefined;
  let lastRpcStatus: string | null | undefined;
  onGoalChange(runtime, () => {
    if (!rpcUi) return;
    const state = runtime.state;
    const status = state
      ? `Goal ${state.status} · ${state.objective.replace(/\s+/gu, " ")}`
      : null;
    if (status === lastRpcStatus) return;
    rpcUi.setStatus(GOAL_STATUS_KEY, status ?? undefined);
    lastRpcStatus = status;
  });

  const restoreGoal = (ctx: ExtensionContext): void => {
    rpcUi = ctx.mode === "rpc" ? ctx.ui : undefined;
    lastRpcStatus = undefined;
    runtime.lifecycleGeneration += 1;
    const generation = runtime.lifecycleGeneration;
    const restored = restoreGoalState(ctx);
    runtime.state = isAutomationMode(ctx) ? restored : undefined;
    runtime.blockedCompletion = undefined;
    syncGoalUpdateTool(pi, runtime);
    clearGoalExecutionFlags(runtime);
    runtime.continuationHeld = undefined;
    runtime.persistenceRetryNeeded = false;
    notifyGoalChange(runtime);
    const state = runtime.state;
    if (state?.status !== "active") return;
    if (
      state.turnPhase === "in-flight" ||
      (state.turnPhase === undefined && state.turns > 0)
    ) {
      pauseGoalWithoutDecision(pi, runtime, ctx);
      return;
    }
    setImmediate(() => {
      if (runtime.lifecycleGeneration !== generation || runtime.state !== state)
        return;
      scheduleGoalContinuation(pi, runtime, ctx, { generation, state });
    });
  };

  pi.on("session_start", (_event, ctx) => restoreGoal(ctx));
  pi.on("session_tree", (_event, ctx) => restoreGoal(ctx));

  pi.on("session_shutdown", (_event, ctx) => {
    rpcUi = undefined;
    runtime.lifecycleGeneration += 1;
    runtime.blockedCompletion = undefined;
    if (runtime.state?.status === "active") {
      const checkpoint = checkpointActiveGoalState(runtime.state, Date.now());
      const persisted = Effect.runSyncExit(
        persistGoalStateEffect(pi, runtime, "checkpoint", checkpoint),
      );
      if (Exit.isFailure(persisted)) {
        reportError(
          ctx,
          "Goal state could not be checkpointed",
          Cause.squash(persisted.cause),
        );
      }
    }
    runtime.state = undefined;
    syncGoalUpdateTool(pi, runtime);
    clearGoalExecutionFlags(runtime);
    runtime.continuationHeld = undefined;
    runtime.persistenceRetryNeeded = false;
  });

  pi.on("before_agent_start", (event, ctx) => {
    runtime.continuationScheduled = false;
    if (
      !runtime.goalTurnInFlight &&
      isAutomationMode(ctx) &&
      isSavedSession(ctx) &&
      pauseGoalAtTurnLimit(pi, runtime, ctx)
    )
      return;
    const current = runtime.state;
    if (!isAutomationMode(ctx) || !isSavedSession(ctx) || !current) return;
    if (
      current.status === "paused" &&
      current.resumeAfterManualCompaction === true
    ) {
      const checkpoint = checkpointWithoutManualRecovery(current, Date.now());
      const persisted = Effect.runSyncExit(
        persistGoalStateEffect(pi, runtime, "checkpoint", checkpoint),
      );
      if (Exit.isFailure(persisted)) {
        holdUnsavedGoal(pi, runtime, checkpoint);
      }
      return;
    }
    if (current.status === "blocked") {
      runtime.blockedCompletion ??= {
        kind: "eligible",
        state: current,
        generation: runtime.lifecycleGeneration,
      };
      syncGoalUpdateTool(pi, runtime);
      return {
        systemPrompt: `${event.systemPrompt}\n\n${blockedGoalSystemPrompt(current)}`,
      };
    }
    if (current.status !== "active") return;
    if (runtime.goalTurnInFlight) {
      if (!goalUpdateToolIsAvailable(pi)) {
        pauseGoalBeforeTurn(pi, runtime, ctx);
        abortGoalRequest(ctx);
        return;
      }
      return goalTurnStart(event, current);
    }
    if (current.turnPhase === "in-flight") {
      pauseGoalWithoutDecision(pi, runtime, ctx);
      return;
    }
    if (!goalUpdateToolIsAvailable(pi)) {
      pauseGoalBeforeTurn(pi, runtime, ctx);
      abortGoalRequest(ctx);
      return;
    }
    const next = beginGoalTurn(pi, runtime, ctx, current);
    if (!next) return;
    return goalTurnStart(event, next);
  });

  pi.on("context", (event, ctx) => {
    const state = runtime.state;
    if (state?.status !== "active" || !runtime.goalTurnInFlight) return;
    return restoreGoalContext(event.messages, ctx.getSystemPrompt(), state);
  });

  pi.on("agent_end", (event) => {
    if (!runtime.goalTurnInFlight) return;
    const finalAssistant = lastAssistantMessage(event.messages);
    runtime.agentEndObserved = finalAssistant !== undefined;
    runtime.lastStopReason = finalAssistant?.stopReason;
    runtime.lastError = finalAssistant?.errorMessage;
  });
}
