import { Cause, Clock, Effect, Exit } from "./effect.ts";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { AutoCompactionGoalHandlers } from "./auto-compaction.ts";
import { errorMessage, reportError } from "./errors.ts";
import { isAutomationMode, wasAborted } from "./pi-context.ts";
import {
  dropManualRecoveryEffect,
  isSavedSession,
  notifyGoalWithoutDecision,
  pauseGoal,
  pauseGoalAfterFailure,
  pauseGoalUnsaved,
  pauseGoalWithoutDecision,
  pauseGoalAtTurnLimit,
  resumeInterruptedGoalTurn,
  scheduleGoalContinuation,
  syncGoalUpdateTool,
  transitionGoalEffect,
  type GoalPersistenceError,
  type GoalTransitionError,
} from "./goal-runtime.ts";
import { boundGoalText } from "./goal-state.ts";
import type { ContinuationHold, GoalRuntime, GoalState } from "./goal-model.ts";
import { safeTerminalText } from "./safe-terminal-text.ts";

const IDLE_RETRY_MILLISECONDS = 10;
const COMPACT_AFTER_ABORT_MILLISECONDS = 2_000;

const deferGoalTurnWorkEffect = (work: () => void): Effect.Effect<void> =>
  Effect.sync(() => {
    setImmediate(work);
  });

const deferUntilCompactionEndsEffect = (
  runtime: GoalRuntime,
  ctx: ExtensionContext,
  work: () => void,
): Effect.Effect<void> => {
  const { lifecycleGeneration, state } = runtime;
  const runWhenReady = Effect.fnUntraced(function* () {
    for (;;) {
      if (
        runtime.lifecycleGeneration !== lifecycleGeneration ||
        runtime.state !== state
      )
        return;
      const editWaits = runtime.continuationHeld !== undefined;
      if (!editWaits && (ctx.signal !== undefined || ctx.isIdle())) {
        work();
        return;
      }
      yield* Effect.sleep(IDLE_RETRY_MILLISECONDS);
    }
  });
  return deferGoalTurnWorkEffect(() => {
    Effect.runFork(runWhenReady());
  });
};

const continueGoalAfterCompactionEffect = (
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  ctx: ExtensionContext,
  notice: string,
): Effect.Effect<void> =>
  deferUntilCompactionEndsEffect(runtime, ctx, () => {
    if (scheduleGoalContinuation(pi, runtime, ctx) && ctx.mode !== "tui")
      ctx.ui.notify(notice, "info");
  });

function pauseGoalForPossibleManualCompaction(
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  ctx: ExtensionContext,
  reason: string,
): void {
  if (runtime.state?.status !== "active") return;
  const safeReason = boundGoalText(reason) || "the agent turn was aborted";
  pauseGoal(pi, runtime, "error", safeReason, {
    hold: "manual-compaction",
  });
  ctx.ui.notify(
    "Goal paused because the turn was aborted. If /compact is running, KillerOS will resume the same goal turn after Pi saves the summary. Run /goal pause to keep it paused.",
    "warning",
  );
}

const resumePausedGoalEffect = Effect.fnUntraced(function* (
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  ctx: ExtensionContext,
  undecidedTurn: number | undefined,
  failure: string,
): Effect.fn.Return<GoalState | undefined> {
  const resumed = yield* Effect.exit(
    transitionGoalEffect(pi, runtime, "resume", "active", undefined, {
      resume: undecidedTurn === undefined ? "next-turn" : "same-turn",
    }),
  );
  if (Exit.isFailure(resumed)) {
    runtime.persistenceRetryNeeded = true;
    reportError(ctx, failure, Cause.squash(resumed.cause));
    return undefined;
  }
  if (undecidedTurn !== undefined) {
    runtime.goalTurn = {
      turn: undecidedTurn,
      revision: resumed.value.revision,
    };
    runtime.agentEndObserved = false;
  }
  return resumed.value;
});

const keepStoppedGoalPausedEffect = Effect.fnUntraced(function* (
  pi: ExtensionAPI,
  runtime: GoalRuntime,
): Effect.fn.Return<void> {
  const state = runtime.state;
  if (state?.status !== "paused" || state.resumeAfterManualCompaction !== true)
    return;
  const now = yield* Clock.currentTimeMillis;
  if (now - state.updatedAt > COMPACT_AFTER_ABORT_MILLISECONDS)
    yield* dropManualRecoveryEffect(pi, runtime, state);
});

const recoverGoalAfterManualCompactionEffect = Effect.fnUntraced(function* (
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  ctx: ExtensionContext,
): Effect.fn.Return<void> {
  const state = runtime.state;
  if (state?.status !== "paused" || state.resumeAfterManualCompaction !== true)
    return;
  const undecidedTurn =
    state.turnDecision === undefined && state.turnPhase !== "ready"
      ? (runtime.goalTurn?.turn ?? state.turns)
      : undefined;
  const resumed = yield* resumePausedGoalEffect(
    pi,
    runtime,
    ctx,
    undecidedTurn,
    "Manual compaction succeeded, but the goal could not be resumed",
  );
  if (resumed === undefined) return;
  if (undecidedTurn === undefined) {
    yield* continueGoalAfterCompactionEffect(
      pi,
      runtime,
      ctx,
      "Manual compaction complete. Goal resumed.",
    );
    return;
  }
  runtime.goalTurnInFlight = true;
  if (ctx.mode !== "tui")
    ctx.ui.notify(
      "Manual compaction complete. The interrupted goal turn resumed.",
      "info",
    );
  yield* deferUntilCompactionEndsEffect(runtime, ctx, () => {
    resumeInterruptedGoalTurn(pi, runtime, ctx);
  });
});

const finalizeAutomaticCompactionEffect = Effect.fnUntraced(function* (
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  ctx: ExtensionContext,
): Effect.fn.Return<void> {
  const recovery = runtime.automaticCompaction;
  if (
    !recovery ||
    recovery.outcome === "pending" ||
    !recovery.turnSettled ||
    runtime.continuationHeld
  )
    return;
  runtime.automaticCompaction = undefined;
  if (
    runtime.state?.status !== "paused" ||
    runtime.state.revision !== recovery.pausedRevision
  )
    return;
  const generation = runtime.lifecycleGeneration;
  const state = yield* resumePausedGoalEffect(
    pi,
    runtime,
    ctx,
    recovery.resumeUndecidedTurn ? recovery.turn : undefined,
    recovery.resumeUndecidedTurn
      ? "Automatic compaction succeeded, but the interrupted goal turn could not be resumed"
      : "Automatic compaction succeeded, but the goal could not be resumed",
  );
  if (state === undefined) return;
  if (recovery.resumeUndecidedTurn) {
    runtime.goalTurnInFlight = true;
    yield* deferUntilCompactionEndsEffect(runtime, ctx, () => {
      resumeInterruptedGoalTurn(pi, runtime, ctx);
    });
    return;
  }
  if (pauseGoalAtTurnLimit(pi, runtime, ctx)) return;
  yield* deferGoalTurnWorkEffect(() => {
    scheduleGoalContinuation(pi, runtime, ctx, { generation, state });
  });
});

const finishAutomaticCompactionEffect = Effect.fnUntraced(function* (
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  ctx: ExtensionContext,
  outcome: "completed" | "skipped",
): Effect.fn.Return<void> {
  if (!runtime.automaticCompaction) return;
  runtime.automaticCompaction.outcome = outcome;
  yield* finalizeAutomaticCompactionEffect(pi, runtime, ctx);
});

function stopAutomaticCompactionRecovery(
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  ctx: ExtensionContext,
  reason?: string,
): void {
  const recovery = runtime.automaticCompaction;
  runtime.automaticCompaction = undefined;
  if (
    runtime.state?.status !== "paused" ||
    runtime.state.revision !== recovery?.pausedRevision
  )
    return;
  if (reason === undefined) {
    pauseGoal(pi, runtime, "error", "no turn decision");
    notifyGoalWithoutDecision(ctx);
    return;
  }
  const safeReason = boundGoalText(reason) || "automatic compaction failed";
  pauseGoal(pi, runtime, "error", safeReason);
  ctx.ui.notify(
    `Goal paused: ${safeReason}\nAutomatic continuation is stopped. Run /goal resume after resolving the compaction problem.`,
    "error",
  );
}

function failAutomaticCompaction(
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  ctx: ExtensionContext,
  error: unknown,
): void {
  const reason = errorMessage(error);
  if (!runtime.automaticCompaction) {
    if (runtime.persistenceRetryNeeded) {
      ctx.ui.notify(`Automatic compaction did not start: ${reason}`, "error");
    }
    return;
  }
  stopAutomaticCompactionRecovery(
    pi,
    runtime,
    ctx,
    `automatic compaction failed: ${reason}`,
  );
}

export function releaseContinuationHold(
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  ctx: ExtensionContext,
  hold: ContinuationHold,
): boolean {
  if (runtime.continuationHeld !== hold) return false;
  runtime.continuationHeld = undefined;
  Effect.runSync(finalizeAutomaticCompactionEffect(pi, runtime, ctx));
  return true;
}

const onRequestedEffect = Effect.fnUntraced(function* (
  pi: ExtensionAPI,
  runtime: GoalRuntime,
): Effect.fn.Return<void, GoalTransitionError | GoalPersistenceError> {
  if (runtime.state?.status !== "active") return;
  const current = runtime.state;
  const ownsRequest = runtime.goalTurnInFlight;
  const resumeUndecidedTurn = ownsRequest && current.turnDecision === undefined;
  const transitionExit = yield* Effect.exit(
    transitionGoalEffect(pi, runtime, "pause", "paused", undefined, {
      hold: "automatic-compaction",
    }),
  );
  if (Exit.isFailure(transitionExit)) {
    pauseGoalUnsaved(
      pi,
      runtime,
      boundGoalText(
        `automatic compaction pause could not be saved: ${errorMessage(Cause.squash(transitionExit.cause))}`,
      ),
    );
    return yield* Effect.failCause(transitionExit.cause);
  }
  runtime.automaticCompaction = {
    pausedRevision: transitionExit.value.revision,
    outcome: "pending",
    turnSettled: false,
    turn: current.turns,
    resumeUndecidedTurn,
    ownsRequest,
  };
});

interface SettledRequest {
  readonly wasGoalTurn: boolean;
  readonly continuationWasScheduled: boolean;
  readonly agentEndObserved: boolean;
  readonly turn: number | undefined;
  readonly stopReason: string | undefined;
  readonly error: string | undefined;
}

function takeSettledRequest(runtime: GoalRuntime): SettledRequest {
  const request: SettledRequest = {
    wasGoalTurn: runtime.goalTurnInFlight,
    continuationWasScheduled: runtime.continuationScheduled,
    agentEndObserved: runtime.agentEndObserved,
    turn: runtime.goalTurn?.turn,
    stopReason: runtime.lastStopReason,
    error: runtime.lastError,
  };
  runtime.goalTurnInFlight = false;
  runtime.continuationScheduled = false;
  runtime.agentEndObserved = false;
  runtime.lastStopReason = undefined;
  runtime.lastError = undefined;
  return request;
}

const settleDuringAutomaticCompactionEffect = Effect.fnUntraced(function* (
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  ctx: ExtensionContext,
  request: SettledRequest,
  recovery: NonNullable<GoalRuntime["automaticCompaction"]>,
): Effect.fn.Return<void> {
  const { turn, stopReason } = request;
  const alreadySettled =
    recovery.turnSettled && (turn === undefined || turn === recovery.turn);
  if (alreadySettled) return;
  if (!recovery.ownsRequest) {
    recovery.turnSettled = true;
    yield* finalizeAutomaticCompactionEffect(pi, runtime, ctx);
    return;
  }
  const stop = (reason?: string): void =>
    stopAutomaticCompactionRecovery(pi, runtime, ctx, reason);
  if (!request.wasGoalTurn || !request.agentEndObserved)
    return stop("the goal turn ended without an agent result");
  const error = safeTerminalText(request.error ?? "");
  const interrupted =
    stopReason === "aborted" ||
    (stopReason === "error" && error === "This operation was aborted");
  if (stopReason === "error" && !interrupted)
    return stop(error || "the agent turn failed");
  if (!interrupted && recovery.resumeUndecidedTurn) return stop();
  if (turn !== recovery.turn)
    return stop("the goal turn identity changed during compaction");
  recovery.turnSettled = true;
  yield* finalizeAutomaticCompactionEffect(pi, runtime, ctx);
});

function settleRequestWithoutGoalTurn(
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  ctx: ExtensionContext,
  request: SettledRequest,
): void {
  if (request.continuationWasScheduled) {
    pauseGoalAfterFailure(
      pi,
      runtime,
      ctx,
      "the goal continuation ended before an agent turn started",
    );
    return;
  }
  const phase = runtime.state?.turnPhase;
  if (phase === "ready" || phase === "authorized")
    scheduleGoalContinuation(pi, runtime, ctx);
}

function settleActiveGoalTurn(
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  ctx: ExtensionContext,
  request: SettledRequest,
): void {
  const fail = (reason: string): void =>
    pauseGoalAfterFailure(pi, runtime, ctx, reason);
  if (request.turn === undefined)
    return fail("the goal turn identity was lost");
  if (!request.agentEndObserved)
    return fail("the goal turn ended without an agent result");
  if (request.stopReason === "aborted")
    return pauseGoalForPossibleManualCompaction(
      pi,
      runtime,
      ctx,
      request.error || "the agent turn was aborted",
    );
  if (request.stopReason === "error")
    return fail(request.error || "the agent turn failed");
  if (runtime.state?.turnDecision?.turn !== request.turn)
    return pauseGoalWithoutDecision(pi, runtime, ctx);
  scheduleGoalContinuation(pi, runtime, ctx);
}

const agentSettledEffect = Effect.fnUntraced(function* (
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  event: object,
  ctx: ExtensionContext,
): Effect.fn.Return<void> {
  runtime.blockedCompletion = undefined;
  syncGoalUpdateTool(pi, runtime);
  const request = takeSettledRequest(runtime);
  const stoppedByCommand = runtime.stoppingRun;
  runtime.stoppingRun = false;
  const recovery = runtime.automaticCompaction;
  if (recovery) {
    yield* settleDuringAutomaticCompactionEffect(
      pi,
      runtime,
      ctx,
      request,
      recovery,
    );
    return;
  }
  if (runtime.state?.status !== "active") return;
  if (
    wasAborted(event) &&
    request.stopReason !== "aborted" &&
    !stoppedByCommand
  ) {
    pauseGoalAfterFailure(pi, runtime, ctx, "the agent request was cancelled");
    return;
  }
  if (request.wasGoalTurn) settleActiveGoalTurn(pi, runtime, ctx, request);
  else settleRequestWithoutGoalTurn(pi, runtime, ctx, request);
});

const continueActiveGoalAfterCompactionEffect = Effect.fnUntraced(function* (
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  ctx: ExtensionContext,
): Effect.fn.Return<void> {
  if (runtime.state?.status !== "active" || runtime.goalTurnInFlight) return;
  yield* continueGoalAfterCompactionEffect(
    pi,
    runtime,
    ctx,
    "Compaction ended. Goal continues.",
  );
});

const sessionCompactEffect = Effect.fnUntraced(function* (
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  event: { reason: string },
  ctx: ExtensionContext,
): Effect.fn.Return<void> {
  if (runtime.state?.status === "active") {
    yield* continueActiveGoalAfterCompactionEffect(pi, runtime, ctx);
    return;
  }
  if (runtime.automaticCompaction !== undefined) return;
  if (event.reason !== "manual") return;
  yield* recoverGoalAfterManualCompactionEffect(pi, runtime, ctx);
});

export function registerGoalSettlement(
  pi: ExtensionAPI,
  runtime: GoalRuntime,
): AutoCompactionGoalHandlers {
  pi.on("agent_settled", (event, ctx) => {
    Effect.runSync(agentSettledEffect(pi, runtime, event, ctx));
  });

  pi.on("session_before_compact", () => {
    runtime.compacting = true;
    Effect.runSync(keepStoppedGoalPausedEffect(pi, runtime));
  });

  pi.on("session_compact", (event, ctx) => {
    runtime.compacting = false;
    Effect.runSync(sessionCompactEffect(pi, runtime, event, ctx));
  });

  pi.on("session_compact_failed", (_event, ctx) => {
    runtime.compacting = false;
    Effect.runSync(continueActiveGoalAfterCompactionEffect(pi, runtime, ctx));
  });

  return {
    hasAcceptedTerminalDecision: (): boolean =>
      runtime.blockedCompletion?.kind === "accepted" &&
      runtime.blockedCompletion.generation === runtime.lifecycleGeneration,
    isActive: (ctx: ExtensionContext): boolean =>
      isAutomationMode(ctx) &&
      isSavedSession(ctx) &&
      runtime.state?.status === "active",
    ownsRequest: (): boolean =>
      runtime.state?.status === "active" && runtime.goalTurnInFlight,
    isStarting: (): boolean => runtime.continuationHeld !== undefined,
    onRequested: (): void => {
      Effect.runSync(onRequestedEffect(pi, runtime));
    },
    onCompleted: (ctx: ExtensionContext): void =>
      Effect.runSync(
        finishAutomaticCompactionEffect(pi, runtime, ctx, "completed"),
      ),
    onFailed: (ctx: ExtensionContext, error: unknown): void =>
      failAutomaticCompaction(pi, runtime, ctx, error),
    onSkipped: (ctx: ExtensionContext): void =>
      Effect.runSync(
        finishAutomaticCompactionEffect(pi, runtime, ctx, "skipped"),
      ),
  };
}
