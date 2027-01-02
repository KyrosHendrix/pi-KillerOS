import { Cause, Clock, Effect, Exit } from "./effect.ts";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { AutoCompactionGoalHandlers } from "./auto-compaction.ts";
import { errorMessage, reportError } from "./errors.ts";
import { isAutomationMode } from "./pi-context.ts";
import {
  dropManualRecoveryEffect,
  isSavedSession,
  notifyGoalWithoutDecision,
  pauseGoalAfterFailureEffect,
  pauseGoalAtTurnLimitEffect,
  pauseGoalEffect,
  pauseGoalUnsavedEffect,
  pauseGoalWithoutDecisionEffect,
  resumeInterruptedGoalTurnEffect,
  scheduleGoalContinuationEffect,
  syncGoalUpdateToolEffect,
  transitionGoalEffect,
} from "./goal-runtime.ts";
import { boundGoalText } from "./goal-state.ts";
import type {
  ContinuationHold,
  GoalError,
  GoalRuntime,
  GoalState,
} from "./goal-model.ts";
import { safeTerminalText } from "./safe-terminal-text.ts";

const IDLE_RETRY_MILLISECONDS = 10;
const COMPACT_AFTER_ABORT_MILLISECONDS = 2_000;

function deferUntilCompactionEnds(
  runtime: GoalRuntime,
  ctx: ExtensionContext,
  work: () => void,
): void {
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
  setImmediate(() => {
    Effect.runFork(runWhenReady());
  });
}

function continueGoalAfterCompaction(
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  ctx: ExtensionContext,
  notice: string,
): void {
  deferUntilCompactionEnds(runtime, ctx, () => {
    const scheduled = Effect.runSync(
      scheduleGoalContinuationEffect(pi, runtime, ctx),
    );
    if (scheduled && ctx.mode !== "tui") ctx.ui.notify(notice, "info");
  });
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
    continueGoalAfterCompaction(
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
  deferUntilCompactionEnds(runtime, ctx, () => {
    Effect.runSync(resumeInterruptedGoalTurnEffect(pi, runtime, ctx));
  });
});

const finalizeAutomaticCompactionEffect = Effect.fnUntraced(function* (
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  ctx: ExtensionContext,
): Effect.fn.Return<void, GoalError> {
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
    deferUntilCompactionEnds(runtime, ctx, () => {
      Effect.runSync(resumeInterruptedGoalTurnEffect(pi, runtime, ctx));
    });
    return;
  }
  if (yield* pauseGoalAtTurnLimitEffect(pi, runtime, ctx)) return;
  setImmediate(() => {
    Effect.runSync(
      scheduleGoalContinuationEffect(pi, runtime, ctx, { generation, state }),
    );
  });
});

const finishAutomaticCompactionEffect = Effect.fnUntraced(function* (
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  ctx: ExtensionContext,
): Effect.fn.Return<void, GoalError> {
  if (!runtime.automaticCompaction) return;
  runtime.automaticCompaction.outcome = "ended";
  yield* finalizeAutomaticCompactionEffect(pi, runtime, ctx);
});

const stopAutomaticCompactionRecoveryEffect = Effect.fnUntraced(function* (
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  ctx: ExtensionContext,
  reason?: string,
): Effect.fn.Return<void, GoalError> {
  const recovery = runtime.automaticCompaction;
  runtime.automaticCompaction = undefined;
  if (
    runtime.state?.status !== "paused" ||
    runtime.state.revision !== recovery?.pausedRevision
  )
    return;
  if (reason === undefined) {
    yield* pauseGoalEffect(pi, runtime, "error", "no turn decision");
    notifyGoalWithoutDecision(ctx);
    return;
  }
  const safeReason = boundGoalText(reason) || "automatic compaction failed";
  yield* pauseGoalEffect(pi, runtime, "error", safeReason);
  ctx.ui.notify(
    `Goal paused: ${safeReason}\nAutomatic continuation is stopped. Run /goal resume after resolving the compaction problem.`,
    "error",
  );
});

const failAutomaticCompactionEffect = Effect.fnUntraced(function* (
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  ctx: ExtensionContext,
  error: unknown,
): Effect.fn.Return<void, GoalError> {
  const reason = errorMessage(error);
  if (!runtime.automaticCompaction) {
    if (runtime.persistenceRetryNeeded) {
      ctx.ui.notify(`Automatic compaction did not start: ${reason}`, "error");
    }
    return;
  }
  yield* stopAutomaticCompactionRecoveryEffect(
    pi,
    runtime,
    ctx,
    `automatic compaction failed: ${reason}`,
  );
});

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
): Effect.fn.Return<void, GoalError> {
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
    yield* pauseGoalUnsavedEffect(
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

type SettledRequest = ReturnType<typeof takeSettledRequest>;

function takeSettledRequest(runtime: GoalRuntime) {
  const request = {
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
): Effect.fn.Return<void, GoalError> {
  const { turn, stopReason } = request;
  const alreadySettled =
    recovery.turnSettled && (turn === undefined || turn === recovery.turn);
  if (alreadySettled) return;
  if (!recovery.ownsRequest) {
    recovery.turnSettled = true;
    yield* finalizeAutomaticCompactionEffect(pi, runtime, ctx);
    return;
  }
  const stop = (reason?: string) =>
    stopAutomaticCompactionRecoveryEffect(pi, runtime, ctx, reason);
  if (!request.wasGoalTurn || !request.agentEndObserved)
    return yield* stop("the goal turn ended without an agent result");
  const error = safeTerminalText(request.error ?? "");
  const interrupted =
    stopReason === "aborted" ||
    (stopReason === "error" && error === "This operation was aborted");
  if (stopReason === "error" && !interrupted)
    return yield* stop(error || "the agent turn failed");
  if (!interrupted && recovery.resumeUndecidedTurn) return yield* stop();
  if (turn !== recovery.turn)
    return yield* stop("the goal turn identity changed during compaction");
  recovery.turnSettled = true;
  yield* finalizeAutomaticCompactionEffect(pi, runtime, ctx);
});

const settleRequestWithoutGoalTurnEffect = Effect.fnUntraced(function* (
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  ctx: ExtensionContext,
  request: SettledRequest,
): Effect.fn.Return<void, GoalError> {
  if (request.continuationWasScheduled) {
    yield* pauseGoalAfterFailureEffect(
      pi,
      runtime,
      ctx,
      "the goal continuation ended before an agent turn started",
    );
    return;
  }
  const phase = runtime.state?.turnPhase;
  if (phase === "ready" || phase === "authorized")
    yield* scheduleGoalContinuationEffect(pi, runtime, ctx);
});

const settleActiveGoalTurnEffect = Effect.fnUntraced(function* (
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  ctx: ExtensionContext,
  request: SettledRequest,
): Effect.fn.Return<void, GoalError> {
  const fail = (reason: string) =>
    pauseGoalAfterFailureEffect(pi, runtime, ctx, reason);
  if (!request.agentEndObserved)
    return yield* fail("the goal turn ended without an agent result");
  if (request.stopReason === "aborted") {
    const reason =
      boundGoalText(request.error ?? "") || "the agent turn was aborted";
    yield* pauseGoalEffect(pi, runtime, "error", reason, {
      hold: "manual-compaction",
    });
    ctx.ui.notify(
      "Goal paused because the turn was aborted. If /compact is running, KillerOS will resume the same goal turn after Pi saves the summary. Run /goal pause to keep it paused.",
      "warning",
    );
    return;
  }
  if (request.stopReason === "error")
    return yield* fail(request.error || "the agent turn failed");
  if (runtime.state?.turnDecision?.turn !== request.turn)
    return yield* pauseGoalWithoutDecisionEffect(pi, runtime, ctx);
  yield* scheduleGoalContinuationEffect(pi, runtime, ctx);
});

const agentSettledEffect = Effect.fnUntraced(function* (
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  event: { aborted: boolean },
  ctx: ExtensionContext,
): Effect.fn.Return<void, GoalError> {
  runtime.blockedCompletion = undefined;
  yield* syncGoalUpdateToolEffect(pi, runtime);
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
  if (event.aborted && request.stopReason !== "aborted" && !stoppedByCommand) {
    yield* pauseGoalAfterFailureEffect(
      pi,
      runtime,
      ctx,
      "the agent request was cancelled",
    );
    return;
  }
  if (request.wasGoalTurn)
    yield* settleActiveGoalTurnEffect(pi, runtime, ctx, request);
  else yield* settleRequestWithoutGoalTurnEffect(pi, runtime, ctx, request);
});

function continueActiveGoalAfterCompaction(
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  ctx: ExtensionContext,
): void {
  if (runtime.state?.status !== "active" || runtime.goalTurnInFlight) return;
  continueGoalAfterCompaction(
    pi,
    runtime,
    ctx,
    "Compaction ended. Goal continues.",
  );
}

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
    if (runtime.state?.status === "active")
      continueActiveGoalAfterCompaction(pi, runtime, ctx);
    else if (
      runtime.automaticCompaction === undefined &&
      event.reason === "manual"
    )
      Effect.runSync(recoverGoalAfterManualCompactionEffect(pi, runtime, ctx));
  });

  pi.on("session_compact_failed", (_event, ctx) => {
    runtime.compacting = false;
    continueActiveGoalAfterCompaction(pi, runtime, ctx);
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
    onEnded: (ctx: ExtensionContext): void =>
      Effect.runSync(finishAutomaticCompactionEffect(pi, runtime, ctx)),
    onFailed: (ctx: ExtensionContext, error: unknown): void =>
      Effect.runSync(failAutomaticCompactionEffect(pi, runtime, ctx, error)),
  };
}
