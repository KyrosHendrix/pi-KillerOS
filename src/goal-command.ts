import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Cause, Clock, Effect, Exit, Result, Schema } from "./effect.ts";
import { formatTime, formatTokens } from "./display.ts";
import { errorMessage, reportError } from "./errors.ts";
import type {
  ContinuationHold,
  GoalFileVerification,
  GoalRuntime,
  GoalState,
  GoalStatus,
} from "./goal-model.ts";
import {
  clearGoalStateEffect,
  endGoalTurn,
  goalTokensUsed,
  holdUnsavedGoalEffect,
  isSavedSession,
  pauseFailedGoalEffect,
  pauseGoalAfterFailureEffect,
  persistGoalStateEffect,
  scheduleGoalContinuationEffect,
  stopGoalRunEffect,
  sumBranchTokens,
  transitionGoalEffect,
  type GoalPersistenceError,
  type GoalTransitionError,
} from "./goal-runtime.ts";
import { releaseContinuationHold } from "./goal-settlement.ts";
import {
  checkpointWithoutManualRecovery,
  createNewGoalState,
  DEFAULT_GOAL_MAX_TURNS,
  editGoalState,
  GOAL_MAX_TURNS,
  goalElapsedMilliseconds,
  inferGoalVerificationEffect,
  validateGoalObjective,
  type GoalTransitionOptions,
} from "./goal-state.ts";
import { isAutomationMode } from "./pi-context.ts";
import { safeTerminalText } from "./safe-terminal-text.ts";

export const GOAL_COMMAND_SYNTAX = "/goal [objective|edit|pause|resume|clear]";

class GoalUiError extends Schema.TaggedError<GoalUiError>()("GoalUiError", {
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

class GoalWaitError extends Schema.TaggedError<GoalWaitError>()(
  "GoalWaitError",
  {
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

class GoalVerificationError extends Schema.TaggedError<GoalVerificationError>()(
  "GoalVerificationError",
  {
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

class GoalEditStateError extends Schema.TaggedError<GoalEditStateError>()(
  "GoalEditStateError",
  {
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

function uiError(cause: unknown): GoalUiError {
  return new GoalUiError({ message: errorMessage(cause), cause });
}

function waitError(cause: unknown): GoalWaitError {
  return new GoalWaitError({ message: errorMessage(cause), cause });
}

function verificationError(cause: unknown): GoalVerificationError {
  return new GoalVerificationError({ message: errorMessage(cause), cause });
}

function inferVerification(objective: string, cwd: string) {
  return inferGoalVerificationEffect(objective, cwd).pipe(
    Effect.catchCause((cause) =>
      Effect.fail(verificationError(Cause.squash(cause))),
    ),
  );
}

function editStateError(cause: unknown): GoalEditStateError {
  return new GoalEditStateError({ message: errorMessage(cause), cause });
}

type GoalCommandFailure =
  | GoalUiError
  | GoalPersistenceError
  | GoalTransitionError;

type GoalCommand =
  | { kind: "status" }
  | { kind: "objective"; objective: string }
  | { kind: "edit"; objective: string }
  | { kind: "pause" }
  | { kind: "resume" }
  | { kind: "clear" }
  | { kind: "invalid"; message: string };

function parseGoalObjectiveText(
  input: string,
): Extract<GoalCommand, { kind: "objective" } | { kind: "invalid" }> {
  const objective = validateGoalObjective(input);
  if (objective) return { kind: "objective", objective };
  if (safeTerminalText(input) !== input) {
    return {
      kind: "invalid",
      message: "A goal objective contains unsupported content",
    };
  }
  return {
    kind: "invalid",
    message: "A goal objective may not exceed 4,000 characters",
  };
}

function parseGoalCommand(args: string): GoalCommand {
  const input = args.trim();
  if (!input) return { kind: "status" };
  const lowered = input.toLowerCase();
  if (lowered === "pause") return { kind: "pause" };
  if (lowered === "resume") return { kind: "resume" };
  if (lowered === "clear") return { kind: "clear" };
  if (lowered === "edit")
    return {
      kind: "invalid",
      message: "Provide the new objective: /goal edit <objective>",
    };
  if (/^edit\s/iu.test(input)) {
    const objective = validateGoalObjective(input.replace(/^edit\s+/iu, ""));
    if (objective) return { kind: "edit", objective };
  }
  return parseGoalObjectiveText(input);
}

function goalPanelActions(
  status: GoalStatus,
): Array<{ label: string; control: "pause" | "resume" | "clear" }> {
  if (status === "active")
    return [
      { label: "Pause goal", control: "pause" },
      { label: "Clear goal", control: "clear" },
    ];
  if (status === "paused" || status === "blocked") {
    return [
      { label: "Resume goal", control: "resume" },
      { label: "Clear goal", control: "clear" },
    ];
  }
  return [{ label: "Clear goal", control: "clear" }];
}

function goalStatusSummary(state: GoalState, ctx: ExtensionContext): string {
  const usedTokens = goalTokensUsed(ctx, state);
  const turns =
    state.maxTurns === undefined
      ? `${state.turns} turn${state.turns === 1 ? "" : "s"}`
      : `${state.turns}/${state.maxTurns} turns`;
  const lines = [
    `Goal ${state.status} · ${turns} · ${formatTime(goalElapsedMilliseconds(state, Date.now()))} · ${formatTokens(usedTokens)} tokens`,
    state.objective,
    ...(state.verification === undefined
      ? []
      : [`Deliverable · ${state.verification.path}`]),
  ];
  const decision = state.turnDecision ?? state.lastDecision;
  if (decision?.kind === "continue") {
    lines.push(`Progress · model-reported on turn ${decision.turn}`);
    lines.push(`Next · ${decision.nextAction}`);
  } else if (decision?.kind === "blocker-audit") {
    lines.push(`Blocker audit · ${decision.streak}/3 on turn ${decision.turn}`);
    lines.push(`Evidence · ${decision.evidence}`);
  } else if (decision?.kind === "blocked") {
    lines.push(`Evidence · ${decision.evidence}`);
  } else if (decision?.kind === "complete") {
    lines.push(
      `Completion · ${decision.verification === "file" ? `verified file ${state.verification?.path ?? "deliverable"}` : "model-reported"}`,
    );
    lines.push(`Evidence · ${decision.evidence}`);
  }
  if (state.status === "paused") {
    lines.push(
      state.turns === 0
        ? "Paused at · before turn 1"
        : `Paused at · turn ${state.turns}`,
    );
    const reason = state.stopReason ?? state.result;
    if (reason) lines.push(`Reason · ${reason}`);
    if (
      state.stopReason === "repeated continue report" &&
      state.lastContinueReport
    ) {
      lines.push(
        `Repeated turns · ${state.lastContinueReport.turn} and ${state.turns}`,
      );
    }
  } else if (
    state.result &&
    decision?.kind !== "complete" &&
    decision?.kind !== "blocked"
  ) {
    lines.push(`Result · ${state.result}`);
  }
  return safeTerminalText(lines.join("\n"));
}

interface GoalCommandScope {
  pi: ExtensionAPI;
  runtime: GoalRuntime;
  ctx: ExtensionCommandContext;
  generation: number;
  ownsGoal: () => boolean;
  ownsCommand: () => boolean;
}

const showGoalStatusEffect = Effect.fnUntraced(function* (
  scope: GoalCommandScope,
  rerun: (
    control: "pause" | "resume" | "clear",
  ) => Effect.Effect<void, GoalCommandFailure>,
): Effect.fn.Return<void, GoalCommandFailure> {
  const { runtime, ctx, ownsGoal } = scope;
  if (!runtime.state) {
    ctx.ui.notify(
      "No goal is set. Use /goal <objective> to start a long-running task.",
      "info",
    );
    return;
  }
  const state = runtime.state;
  if (ctx.mode !== "tui") {
    ctx.ui.notify(goalStatusSummary(state, ctx), "info");
    return;
  }
  const actions = goalPanelActions(state.status);
  const selected = yield* Effect.tryPromise({
    try: () =>
      ctx.ui.select(
        goalStatusSummary(state, ctx),
        actions.map((action) => action.label),
      ),
    catch: uiError,
  });
  if (!ownsGoal()) return;
  const action = actions.find((candidate) => candidate.label === selected);
  if (!action) return;
  if (action.control === "clear") {
    const confirmed = yield* Effect.tryPromise({
      try: () =>
        ctx.ui.confirm("Clear goal?", safeTerminalText(state.objective)),
      catch: uiError,
    });
    if (!confirmed) return;
  }
  if (!ownsGoal()) return;
  yield* rerun(action.control);
});

const clearGoalEffect = Effect.fnUntraced(function* (
  scope: GoalCommandScope,
): Effect.fn.Return<void, GoalCommandFailure> {
  const { pi, runtime, ctx } = scope;
  if (!runtime.state) {
    ctx.ui.notify("No goal is set", "info");
    return;
  }
  const shouldStopGoalRun =
    runtime.goalTurnInFlight || runtime.continuationScheduled;
  let saved = false;
  const cleared = yield* Effect.result(clearGoalStateEffect(pi, runtime));
  if (Result.isSuccess(cleared)) {
    saved = true;
  } else if (runtime.state?.status === "active") {
    yield* pauseFailedGoalEffect(
      pi,
      runtime,
      `the requested clear could not be saved: ${cleared.failure.message}`,
    );
  } else {
    reportError(ctx, "Goal could not be cleared", cleared.failure);
    return;
  }
  const stopped = yield* Effect.result(
    stopGoalRunEffect(runtime, ctx, shouldStopGoalRun),
  );
  if (Result.isFailure(stopped)) {
    reportError(
      ctx,
      saved
        ? "Goal cleared, but the active goal turn could not be confirmed stopped"
        : "Goal paused, but the active goal turn could not be confirmed stopped",
      stopped.failure,
    );
    return;
  }
  if (saved) {
    if (ctx.mode !== "tui") ctx.ui.notify("Goal cleared", "info");
  } else {
    ctx.ui.notify(
      "Goal paused: the requested clear could not be saved\nAutomatic continuation is stopped. Retry /goal clear to remove the goal.",
      "error",
    );
  }
  return;
});

const pauseGoalCommandEffect = Effect.fnUntraced(function* (
  scope: GoalCommandScope,
): Effect.fn.Return<void, GoalCommandFailure> {
  const { pi, runtime, ctx } = scope;
  if (!runtime.state) {
    ctx.ui.notify("No goal is set", "info");
    return;
  }
  if (runtime.state.status === "paused") {
    if (
      !runtime.persistenceRetryNeeded &&
      runtime.state.resumeAfterManualCompaction !== true &&
      runtime.automaticCompaction === undefined
    ) {
      ctx.ui.notify("Goal is already paused", "info");
      return;
    }
    const now = yield* Clock.currentTimeMillis;
    const checkpoint = checkpointWithoutManualRecovery(runtime.state, now);
    const persisted = yield* Effect.result(
      persistGoalStateEffect(pi, runtime, "pause", checkpoint),
    );
    if (Result.isSuccess(persisted)) {
      ctx.ui.notify(
        "Goal pause saved. Goal remains paused. Automatic compaction recovery is off.",
        "info",
      );
    } else {
      runtime.continuationScheduled = false;
      yield* holdUnsavedGoalEffect(pi, runtime, checkpoint);
      reportError(
        ctx,
        "Goal pause still could not be saved",
        persisted.failure,
      );
    }
    return;
  }
  if (runtime.state.status !== "active") {
    ctx.ui.notify(
      `Goal is ${runtime.state.status}; only an active goal can be paused`,
      "warning",
    );
    return;
  }
  const shouldStopGoalRun =
    runtime.goalTurnInFlight || runtime.continuationScheduled;
  let saved = false;
  let failureReason: string | undefined;
  const transitioned = yield* Effect.result(
    transitionGoalEffect(pi, runtime, "pause", "paused"),
  );
  if (Result.isSuccess(transitioned)) {
    saved = true;
  } else {
    failureReason = safeTerminalText(
      `the requested pause could not be saved: ${transitioned.failure.message}`,
    );
    yield* pauseFailedGoalEffect(pi, runtime, failureReason);
  }
  const stopped = yield* Effect.result(
    stopGoalRunEffect(runtime, ctx, shouldStopGoalRun),
  );
  if (Result.isFailure(stopped)) {
    reportError(
      ctx,
      "Goal paused, but the active goal turn could not be confirmed stopped",
      stopped.failure,
    );
    return;
  }
  if (saved) {
    if (ctx.mode !== "tui")
      ctx.ui.notify("Goal paused. Run /goal resume to continue.", "info");
  } else {
    ctx.ui.notify(
      `Goal paused: ${failureReason}\nAutomatic continuation is stopped. If session storage is still unavailable, retry /goal pause after it recovers.`,
      "error",
    );
  }
  return;
});

const resumeGoalCommandEffect = Effect.fnUntraced(function* (
  scope: GoalCommandScope,
): Effect.fn.Return<void, GoalCommandFailure> {
  const { pi, runtime, ctx } = scope;
  if (!runtime.state) {
    ctx.ui.notify("No goal is set", "info");
    return;
  }
  if (runtime.state.status === "complete") {
    ctx.ui.notify("The goal is complete. Set a new objective.", "info");
    return;
  }
  if (runtime.state.status === "active") {
    ctx.ui.notify("Goal is already active", "info");
    return;
  }
  const currentMax = runtime.state.maxTurns;
  const exhausted =
    currentMax !== undefined && runtime.state.turns >= currentMax;
  if (exhausted && runtime.state.turns >= GOAL_MAX_TURNS) {
    ctx.ui.notify(
      `Goal reached the lifetime limit (${runtime.state.turns}/${GOAL_MAX_TURNS}). Set a new objective.`,
      "warning",
    );
    return;
  }
  const options: GoalTransitionOptions = {
    resetBlockedAudit: true,
    ...(exhausted
      ? {
          maxTurns: Math.min(
            Math.max(currentMax, runtime.state.turns) + DEFAULT_GOAL_MAX_TURNS,
            GOAL_MAX_TURNS,
          ),
        }
      : {}),
  };
  const resumed = yield* Effect.result(
    Effect.gen(function* () {
      yield* transitionGoalEffect(
        pi,
        runtime,
        "resume",
        "active",
        undefined,
        options,
      );
      const scheduled = yield* scheduleGoalContinuationEffect(pi, runtime, ctx);
      if (scheduled && ctx.mode !== "tui")
        ctx.ui.notify("Goal resumed", "info");
    }),
  );
  if (Result.isFailure(resumed)) {
    reportError(ctx, "Goal could not be resumed", resumed.failure);
  }
  return;
});

const COMPACTION_RETRY_MILLISECONDS = 10;

const prepareGoalEditEffect = Effect.fnUntraced(function* (
  scope: GoalCommandScope,
  objective: string,
  ownsEdit: () => boolean,
): Effect.fn.Return<
  { verification: GoalFileVerification | undefined } | undefined,
  GoalWaitError | GoalVerificationError
> {
  const { runtime, ctx } = scope;
  for (;;) {
    yield* Effect.tryPromise({
      try: () => ctx.waitForIdle(),
      catch: waitError,
    });
    if (!ownsEdit()) return undefined;
    if (runtime.automaticCompaction?.outcome === "pending") {
      yield* Effect.sleep(COMPACTION_RETRY_MILLISECONDS);
      if (!ownsEdit()) return undefined;
      continue;
    }
    const state = runtime.state;
    if (state?.status !== "active" && state?.status !== "paused")
      return { verification: undefined };
    const verification = yield* inferVerification(objective, ctx.cwd);
    if (!ownsEdit()) return undefined;
    if (runtime.state === state && ctx.isIdle()) return { verification };
  }
});

const editGoalEffect = Effect.fnUntraced(function* (
  scope: GoalCommandScope,
  objective: string,
): Effect.fn.Return<void, GoalCommandFailure> {
  const { pi, runtime, ctx, generation } = scope;
  const hold: ContinuationHold = {
    keepsManualRecovery:
      runtime.state?.status === "active" ||
      runtime.continuationHeld?.keepsManualRecovery === true,
  };
  runtime.continuationHeld = hold;
  const ownsEdit = (): boolean =>
    runtime.lifecycleGeneration === generation &&
    runtime.continuationHeld === hold;
  const prepared = yield* Effect.result(
    prepareGoalEditEffect(scope, objective, ownsEdit),
  );
  if (!ownsEdit()) return;
  releaseContinuationHold(pi, runtime, ctx, hold);
  if (Result.isFailure(prepared)) {
    reportError(ctx, "Goal objective could not be updated", prepared.failure);
    yield* scheduleGoalContinuationEffect(pi, runtime, ctx);
    return;
  }
  if (prepared.success === undefined) return;
  const { verification } = prepared.success;
  const state = runtime.state;
  if (!state || (state.status !== "active" && state.status !== "paused")) {
    ctx.ui.notify(
      `Goal objective was not updated: the goal is ${state?.status ?? "cleared"}`,
      "warning",
    );
    return;
  }
  const edited = yield* Effect.result(
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const next = yield* Effect.try({
        try: () =>
          editGoalState(
            state,
            objective,
            verification,
            now,
            hold.keepsManualRecovery,
          ),
        catch: editStateError,
      });
      yield* persistGoalStateEffect(pi, runtime, "edit", next);
      endGoalTurn(runtime);
      runtime.continuationScheduled = false;
      if (next.status === "paused") {
        if (ctx.mode !== "tui")
          ctx.ui.notify(
            next.resumeAfterManualCompaction === true
              ? "Goal objective updated. The goal is paused. If /compact is running, KillerOS will continue the goal after Pi saves the summary. Otherwise, run /goal resume to continue."
              : "Goal objective updated. The goal is paused; run /goal resume to continue.",
            "info",
          );
      } else {
        const scheduled = yield* scheduleGoalContinuationEffect(
          pi,
          runtime,
          ctx,
        );
        if (scheduled && ctx.mode !== "tui")
          ctx.ui.notify("Goal objective updated.", "info");
      }
    }),
  );
  if (Result.isFailure(edited)) {
    if (runtime.state?.status === "active") {
      yield* pauseGoalAfterFailureEffect(
        pi,
        runtime,
        ctx,
        `Goal objective could not be updated: ${edited.failure.message}`,
        "Automatic continuation is stopped. Retry /goal edit after session storage recovers.",
      );
    } else {
      reportError(ctx, "Goal objective could not be updated", edited.failure);
    }
  }
  return;
});

const startGoalEffect = Effect.fnUntraced(function* (
  scope: GoalCommandScope,
  objective: string,
): Effect.fn.Return<void, GoalCommandFailure> {
  const { pi, runtime, ctx, generation, ownsCommand } = scope;
  const unfinished = runtime.state && runtime.state.status !== "complete";
  if (unfinished) {
    if (!ctx.hasUI) {
      ctx.ui.notify(
        "Clear the current goal before replacing it outside TUI mode",
        "error",
      );
      return;
    }
    const replace = yield* Effect.tryPromise({
      try: () =>
        ctx.ui.confirm(
          "Replace active goal",
          "Replace the current unfinished goal and discard its continuation state?",
        ),
      catch: uiError,
    });
    if (!replace || !ownsCommand()) return;
  }

  const hold: ContinuationHold = { keepsManualRecovery: false };
  runtime.continuationHeld = hold;
  const body = Effect.gen(function* () {
    const waitOutcome = yield* Effect.result(
      Effect.tryPromise({
        try: () => ctx.waitForIdle(),
        catch: waitError,
      }),
    );
    if (!ownsCommand()) return;
    if (Result.isFailure(waitOutcome)) {
      reportError(
        ctx,
        "Goal could not wait for the active turn",
        waitOutcome.failure,
      );
      return;
    }
    const verificationOutcome = yield* Effect.result(
      inferVerification(objective, ctx.cwd),
    );
    if (Result.isFailure(verificationOutcome)) {
      if (!ownsCommand()) return;
      if (!unfinished) {
        reportError(
          ctx,
          "Goal could not be started",
          verificationOutcome.failure,
        );
      } else {
        reportError(
          ctx,
          "Goal could not be replaced",
          verificationOutcome.failure,
        );
      }
      return;
    }
    if (!ownsCommand()) return;
    const verification = verificationOutcome.success;
    const created = yield* Effect.result(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const state = createNewGoalState(
          objective,
          sumBranchTokens(ctx),
          verification,
          now,
          {
            maxTurns: DEFAULT_GOAL_MAX_TURNS,
          },
        );
        const replaced =
          runtime.state !== undefined && runtime.state.status !== "complete";
        yield* persistGoalStateEffect(
          pi,
          runtime,
          replaced ? "replace" : "set",
          state,
        );
        endGoalTurn(runtime);
        runtime.continuationScheduled = false;
        if (unfinished) runtime.automaticCompaction = undefined;
        if (runtime.continuationHeld === hold)
          runtime.continuationHeld = undefined;
        const scheduled = yield* scheduleGoalContinuationEffect(
          pi,
          runtime,
          ctx,
        );
        if (scheduled && ctx.mode !== "tui") {
          ctx.ui.notify(
            `${replaced ? "Goal replaced" : "Goal started"}. Each turn must record continue, complete, or a blocker decision before another turn starts.`,
            "info",
          );
        }
      }),
    );
    if (Result.isFailure(created)) {
      if (!unfinished) {
        reportError(ctx, "Goal could not be started", created.failure);
      } else if (runtime.state?.status === "active") {
        yield* pauseGoalAfterFailureEffect(
          pi,
          runtime,
          ctx,
          `Goal could not be replaced: ${created.failure.message}`,
          "Automatic continuation is stopped. Retry replacement after session storage recovers.",
        );
      } else {
        reportError(ctx, "Goal could not be replaced", created.failure);
      }
    }
  });
  const bodyExit = yield* Effect.exit(body);
  const released = releaseContinuationHold(pi, runtime, ctx, hold);
  if (released && runtime.lifecycleGeneration === generation) {
    const scheduled = yield* Effect.result(
      scheduleGoalContinuationEffect(pi, runtime, ctx),
    );
    if (Result.isFailure(scheduled))
      return yield* Effect.fail(scheduled.failure);
  }
  if (Exit.isFailure(bodyExit)) return yield* Effect.failCause(bodyExit.cause);
  return;
});

export function registerGoalCommand(
  pi: ExtensionAPI,
  runtime: GoalRuntime,
): void {
  const handleGoalCommandEffect = Effect.fnUntraced(function* (
    args: string,
    ctx: ExtensionCommandContext,
  ): Effect.fn.Return<void, GoalCommandFailure> {
    let command = parseGoalCommand(args);
    if (!isAutomationMode(ctx)) {
      ctx.ui.notify("/goal requires TUI or RPC mode", "error");
      return;
    }
    if (command.kind === "invalid") {
      ctx.ui.notify(command.message, "error");
      return;
    }
    if (!isSavedSession(ctx)) {
      ctx.ui.notify("/goal requires a saved session", "error");
      return;
    }
    const generation = runtime.lifecycleGeneration;
    const initiatingState = runtime.state;
    const ownsGoal = (): boolean =>
      runtime.lifecycleGeneration === generation &&
      runtime.state === initiatingState;
    if (command.kind !== "status") runtime.commandEpoch += 1;
    const epoch = runtime.commandEpoch;
    const ownsCommand = (): boolean =>
      runtime.lifecycleGeneration === generation &&
      runtime.commandEpoch === epoch;

    if (
      command.kind === "edit" &&
      initiatingState?.status !== "active" &&
      initiatingState?.status !== "paused"
    ) {
      const fallback = parseGoalObjectiveText(args.trim());
      if (fallback.kind === "invalid") {
        ctx.ui.notify(fallback.message, "error");
        return;
      }
      command = fallback;
    }
    const scope: GoalCommandScope = {
      pi,
      runtime,
      ctx,
      generation,
      ownsGoal,
      ownsCommand,
    };
    switch (command.kind) {
      case "status":
        yield* showGoalStatusEffect(scope, (control) =>
          handleGoalCommandEffect(control, ctx),
        );
        return;
      case "clear":
        yield* clearGoalEffect(scope);
        return;
      case "pause":
        yield* pauseGoalCommandEffect(scope);
        return;
      case "resume":
        yield* resumeGoalCommandEffect(scope);
        return;
      case "edit":
        yield* editGoalEffect(scope, command.objective);
        return;
      case "objective":
        yield* startGoalEffect(scope, command.objective);
        return;
      default: {
        const unhandled: never = command;
        return unhandled;
      }
    }
  });

  pi.registerCommand("goal", {
    description: "Set a non-command objective or view the current goal",
    getArgumentCompletions: (prefix) => {
      const normalized = prefix.trimStart().toLowerCase();
      const actions = [
        { value: "clear", description: "Remove the current goal" },
        {
          value: "edit",
          description: "Update the objective without resetting the goal",
        },
        { value: "pause", description: "Stop automatic continuation" },
        { value: "resume", description: "Resume automatic continuation" },
      ];
      return actions
        .filter((action) => action.value.startsWith(normalized))
        .map((action) => ({ ...action, label: action.value.trimEnd() }));
    },
    handler: (args, ctx) =>
      Effect.runPromise(handleGoalCommandEffect(args, ctx)),
  });
}
