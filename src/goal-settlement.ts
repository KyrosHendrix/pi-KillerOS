import { Cause, Effect, Exit } from "./effect.ts";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { AutoCompactionGoalHandlers } from "./auto-compaction.ts";
import { errorMessage, reportError } from "./errors.ts";
import { isAutomationMode, wasAborted } from "./pi-context.ts";
import {
  GoalTransitionError,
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
  transitionGoal,
} from "./goal-runtime.ts";
import { boundGoalText } from "./goal-state.ts";
import type { GoalRuntime, GoalState } from "./goal-model.ts";
import { safeTerminalText } from "./safe-terminal-text.ts";

const IDLE_RETRY_MILLISECONDS = 10;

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
  const attempt = (): void => {
    if (
      runtime.lifecycleGeneration !== lifecycleGeneration ||
      runtime.state !== state
    )
      return;
    const editWaits = runtime.continuationHeld !== undefined;
    if (ctx.signal !== undefined || (ctx.isIdle() && !editWaits)) work();
    else setTimeout(attempt, IDLE_RETRY_MILLISECONDS);
  };
  return deferGoalTurnWorkEffect(attempt);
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

const recoverGoalAfterManualCompactionEffect = Effect.fnUntraced(function* (
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  ctx: ExtensionContext,
): Effect.fn.Return<boolean> {
  if (
    runtime.state?.status !== "paused" ||
    runtime.state.resumeAfterManualCompaction !== true
  )
    return false;
  const state = runtime.state;
  const resumeUndecidedTurn =
    state.turnDecision === undefined && state.turnPhase !== "ready";
  const turn = runtime.goalTurn?.turn ?? state.turns;
  const transitionExit = yield* Effect.exit(
    Effect.try({
      try: () =>
        transitionGoal(pi, runtime, "resume", "active", undefined, {
          resume: resumeUndecidedTurn ? "same-turn" : "next-turn",
        }),
      catch: (cause) =>
        new GoalTransitionError({
          message: errorMessage(cause),
          cause,
        }),
    }),
  );
  if (Exit.isFailure(transitionExit)) {
    runtime.persistenceRetryNeeded = true;
    reportError(
      ctx,
      "Manual compaction succeeded, but the goal could not be resumed",
      Cause.squash(transitionExit.cause),
    );
    return false;
  }
  runtime.automaticCompaction = undefined;
  if (resumeUndecidedTurn) {
    runtime.goalTurn = {
      turn,
      revision: runtime.state?.revision ?? state.revision,
    };
    runtime.goalTurnInFlight = true;
    runtime.agentEndObserved = false;
    if (ctx.mode !== "tui")
      ctx.ui.notify(
        "Manual compaction complete. The interrupted goal turn resumed.",
        "info",
      );
    yield* deferUntilCompactionEndsEffect(runtime, ctx, () => {
      resumeInterruptedGoalTurn(pi, runtime, ctx);
    });
  } else {
    yield* continueGoalAfterCompactionEffect(
      pi,
      runtime,
      ctx,
      "Manual compaction complete. Goal resumed.",
    );
  }
  return true;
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
  if (
    runtime.state?.status !== "paused" ||
    runtime.state.revision !== recovery.pausedRevision
  ) {
    runtime.automaticCompaction = undefined;
    return;
  }
  const state = runtime.state;
  const resumeUndecidedTurn = recovery.resumeUndecidedTurn;
  const generation = runtime.lifecycleGeneration;
  runtime.automaticCompaction = undefined;
  const transitionExit = yield* Effect.exit(
    Effect.try({
      try: () =>
        transitionGoal(pi, runtime, "resume", "active", undefined, {
          resume: resumeUndecidedTurn ? "same-turn" : "next-turn",
        }),
      catch: (cause) =>
        new GoalTransitionError({
          message: errorMessage(cause),
          cause,
        }),
    }),
  );
  if (Exit.isFailure(transitionExit)) {
    runtime.persistenceRetryNeeded = true;
    reportError(
      ctx,
      resumeUndecidedTurn
        ? "Automatic compaction succeeded, but the interrupted goal turn could not be resumed"
        : "Automatic compaction succeeded, but the goal could not be resumed",
      Cause.squash(transitionExit.cause),
    );
    return;
  }
  const resumed: GoalState = transitionExit.value;
  if (resumeUndecidedTurn) {
    runtime.goalTurn = {
      turn: recovery.turn,
      revision: runtime.state?.revision ?? state.revision,
    };
    runtime.goalTurnInFlight = false;
    runtime.agentEndObserved = false;
    yield* deferGoalTurnWorkEffect(() => {
      if (
        runtime.lifecycleGeneration !== generation ||
        runtime.state !== resumed ||
        runtime.goalTurn?.turn !== recovery.turn
      )
        return;
      runtime.goalTurnInFlight = true;
      resumeInterruptedGoalTurn(pi, runtime, ctx);
    });
    return;
  }
  if (pauseGoalAtTurnLimit(pi, runtime, ctx)) return;
  yield* deferGoalTurnWorkEffect(() => {
    scheduleGoalContinuation(pi, runtime, ctx, { generation, state: resumed });
  });
});

const completeAutomaticCompactionEffect = Effect.fnUntraced(function* (
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  ctx: ExtensionContext,
): Effect.fn.Return<void> {
  if (!runtime.automaticCompaction) return;
  runtime.automaticCompaction.outcome = "completed";
  yield* finalizeAutomaticCompactionEffect(pi, runtime, ctx);
});

const skipAutomaticCompactionEffect = Effect.fnUntraced(function* (
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  ctx: ExtensionContext,
): Effect.fn.Return<void> {
  if (!runtime.automaticCompaction) return;
  runtime.automaticCompaction.outcome = "skipped";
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

function settleGoalTurn(
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  ctx: ExtensionContext,
  settledTurn: number,
): void {
  const state = runtime.state;
  if (state?.status !== "active") return;
  const decision = state.turnDecision;
  if (!decision || decision.turn !== settledTurn) {
    pauseGoalWithoutDecision(pi, runtime, ctx);
    return;
  }
  if (pauseGoalAtTurnLimit(pi, runtime, ctx)) return;
  scheduleGoalContinuation(pi, runtime, ctx);
}

const releaseContinuationHoldEffect = Effect.fnUntraced(function* (
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  ctx: ExtensionContext,
  hold: symbol,
): Effect.fn.Return<boolean> {
  if (runtime.continuationHeld !== hold) return false;
  runtime.continuationHeld = undefined;
  yield* finalizeAutomaticCompactionEffect(pi, runtime, ctx);
  return true;
});

export function releaseContinuationHold(
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  ctx: ExtensionContext,
  hold: symbol,
): boolean {
  return Effect.runSync(releaseContinuationHoldEffect(pi, runtime, ctx, hold));
}

const onRequestedEffect = Effect.fnUntraced(function* (
  pi: ExtensionAPI,
  runtime: GoalRuntime,
): Effect.fn.Return<void, GoalTransitionError> {
  if (runtime.state?.status !== "active") return;
  const current = runtime.state;
  const resumeUndecidedTurn =
    runtime.goalTurnInFlight && current.turnDecision === undefined;
  const transitionExit = yield* Effect.exit(
    Effect.try({
      try: () =>
        transitionGoal(pi, runtime, "pause", "paused", undefined, {
          hold: "automatic-compaction",
        }),
      catch: (cause) =>
        new GoalTransitionError({
          message: errorMessage(cause),
          cause,
        }),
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
  const paused = transitionExit.value;
  runtime.automaticCompaction = {
    pausedRevision: paused.revision,
    outcome: "pending",
    turnSettled: false,
    turn: current.turns,
    resumeUndecidedTurn,
  };
});

const agentSettledEffect = Effect.fnUntraced(function* (
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  event: object,
  ctx: ExtensionContext,
): Effect.fn.Return<void> {
  runtime.blockedCompletion = undefined;
  syncGoalUpdateTool(pi, runtime);
  const wasGoalTurn = runtime.goalTurnInFlight;
  const continuationWasScheduled = runtime.continuationScheduled;
  const agentEndObserved = runtime.agentEndObserved;
  const settledTurn = runtime.goalTurn?.turn;
  runtime.goalTurnInFlight = false;
  runtime.agentEndObserved = false;
  runtime.continuationScheduled = false;

  if (
    wasAborted(event) &&
    !runtime.automaticCompaction &&
    runtime.lastStopReason !== "aborted"
  ) {
    runtime.lastStopReason = undefined;
    runtime.lastError = undefined;
    if (runtime.state?.status === "active") {
      pauseGoalAfterFailure(
        pi,
        runtime,
        ctx,
        "the agent request was cancelled",
      );
    }
    return;
  }

  if (runtime.automaticCompaction) {
    const stopReason = runtime.lastStopReason;
    const error = safeTerminalText(runtime.lastError ?? "");
    runtime.lastStopReason = undefined;
    runtime.lastError = undefined;
    const duplicateCompactionSettlement =
      runtime.automaticCompaction.turnSettled &&
      (settledTurn === undefined ||
        settledTurn === runtime.automaticCompaction.turn);
    if (duplicateCompactionSettlement) return;
    const expectedInterruption =
      stopReason === "aborted" ||
      (stopReason === "error" && error === "This operation was aborted");
    if (!wasGoalTurn || !agentEndObserved) {
      stopAutomaticCompactionRecovery(
        pi,
        runtime,
        ctx,
        "the goal turn ended without an agent result",
      );
      return;
    }
    if (
      (stopReason === "error" || stopReason === "aborted") &&
      !expectedInterruption
    ) {
      stopAutomaticCompactionRecovery(
        pi,
        runtime,
        ctx,
        error || "the agent turn failed",
      );
      return;
    }
    if (
      !expectedInterruption &&
      runtime.automaticCompaction.resumeUndecidedTurn
    ) {
      stopAutomaticCompactionRecovery(pi, runtime, ctx);
      return;
    }
    if (
      settledTurn !== undefined &&
      runtime.automaticCompaction.turn === settledTurn
    ) {
      runtime.automaticCompaction.turnSettled = true;
    } else {
      stopAutomaticCompactionRecovery(
        pi,
        runtime,
        ctx,
        "the goal turn identity changed during compaction",
      );
      return;
    }
    yield* finalizeAutomaticCompactionEffect(pi, runtime, ctx);
    return;
  }

  if (!wasGoalTurn || runtime.state?.status !== "active") {
    if (continuationWasScheduled && runtime.state?.status === "active") {
      pauseGoalAfterFailure(
        pi,
        runtime,
        ctx,
        "the goal continuation ended before an agent turn started",
      );
    } else if (
      runtime.state?.status === "active" &&
      (runtime.state.turnPhase === "ready" ||
        runtime.state.turnPhase === "authorized")
    ) {
      scheduleGoalContinuation(pi, runtime, ctx);
    }
    return;
  }
  if (settledTurn === undefined) {
    pauseGoalAfterFailure(pi, runtime, ctx, "the goal turn identity was lost");
    return;
  }
  if (!agentEndObserved) {
    pauseGoalAfterFailure(
      pi,
      runtime,
      ctx,
      "the goal turn ended without an agent result",
    );
    return;
  }
  if (runtime.lastStopReason === "aborted") {
    const reason = runtime.lastError || "the agent turn was aborted";
    runtime.lastStopReason = undefined;
    runtime.lastError = undefined;
    pauseGoalForPossibleManualCompaction(pi, runtime, ctx, reason);
    return;
  }
  if (runtime.lastStopReason === "error") {
    const reason = runtime.lastError || "the agent turn failed";
    runtime.lastStopReason = undefined;
    runtime.lastError = undefined;
    pauseGoalAfterFailure(pi, runtime, ctx, reason);
    return;
  }
  runtime.lastStopReason = undefined;
  runtime.lastError = undefined;
  settleGoalTurn(pi, runtime, ctx, settledTurn);
});

const continueGoalResumedDuringCompactionEffect = Effect.fnUntraced(function* (
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  event: { reason: string },
  ctx: ExtensionContext,
): Effect.fn.Return<void> {
  if (
    event.reason !== "manual" ||
    runtime.state?.status !== "active" ||
    runtime.goalTurnInFlight
  )
    return;
  yield* continueGoalAfterCompactionEffect(pi, runtime, ctx, "Goal resumed");
});

const sessionCompactEffect = Effect.fnUntraced(function* (
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  event: { reason: string },
  ctx: ExtensionContext,
): Effect.fn.Return<void> {
  if (runtime.state?.status === "active") {
    yield* continueGoalResumedDuringCompactionEffect(pi, runtime, event, ctx);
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

  pi.on("session_compact", (event, ctx) => {
    Effect.runSync(sessionCompactEffect(pi, runtime, event, ctx));
  });

  pi.on("session_compact_failed", (event, ctx) => {
    Effect.runSync(
      continueGoalResumedDuringCompactionEffect(pi, runtime, event, ctx),
    );
  });

  return {
    hasAcceptedTerminalDecision: (): boolean =>
      runtime.blockedCompletion?.kind === "accepted" &&
      runtime.blockedCompletion.generation === runtime.lifecycleGeneration,
    isActive: (ctx: ExtensionContext): boolean =>
      isAutomationMode(ctx) &&
      isSavedSession(ctx) &&
      runtime.state?.status === "active",
    isStarting: (): boolean => runtime.continuationHeld !== undefined,
    onRequested: (): void => {
      Effect.runSync(onRequestedEffect(pi, runtime));
    },
    onCompleted: (ctx: ExtensionContext): void =>
      Effect.runSync(completeAutomaticCompactionEffect(pi, runtime, ctx)),
    onFailed: (ctx: ExtensionContext, error: unknown): void =>
      failAutomaticCompaction(pi, runtime, ctx, error),
    onSkipped: (ctx: ExtensionContext): void =>
      Effect.runSync(skipAutomaticCompactionEffect(pi, runtime, ctx)),
  };
}
