import {
  type ExtensionAPI,
  type ExtensionContext,
  type ThemeColor,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { Cause, Clock, Effect, Exit, Predicate, Schema } from "effect";
import { BoundedText } from "./bounded-text.ts";
import { errorMessage } from "./errors.ts";
import { isAutomationMode } from "./pi-context.ts";
import {
  GOAL_ENTRY_TYPE,
  GOAL_UPDATE_TOOL,
  isSavedSession,
  pauseFailedGoalEffect,
  pauseGoalAfterFailureEffect,
  recordGoalProgressEffect,
  syncGoalUpdateTool,
  transitionGoalEffect,
  type GoalEntryData,
  type GoalPersistenceError,
  type GoalTransitionError,
} from "./goal-runtime.ts";
import {
  GOAL_BLOCKER_KEY_PATTERN,
  GOAL_EVIDENCE_LIMIT,
  GOAL_VERSION,
  normalizeGoalText,
  parseGoalState,
  recordGoalDecision,
  verifyGoalDeliverableEffect,
} from "./goal-state.ts";
import type { GoalRuntime } from "./goal-model.ts";
import { safeTerminalText } from "./safe-terminal-text.ts";

const GoalUpdateParams = Type.Object({
  status: Type.Enum(["complete", "continue", "blocked"], {
    type: "string",
    description:
      "Record an active-goal decision, or complete a blocked goal during an eligible later ordinary request",
  }),
  evidence: Type.String({
    minLength: 1,
    maxLength: GOAL_EVIDENCE_LIMIT,
    description:
      "Concrete current-turn evidence for completion, progress, or the repeated blocker. For a blocker, name what the user must provide or do to remove it",
  }),
  nextAction: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: GOAL_EVIDENCE_LIMIT,
      description:
        "One concrete action toward the unchanged objective when status is continue",
    }),
  ),
  blockerKey: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 120,
      pattern: GOAL_BLOCKER_KEY_PATTERN.source,
      description: "Stable lowercase key identifying the repeated blocker",
    }),
  ),
});

const COMPLETE_NEXT_STEP =
  "Next: do not call killeros_goal_update again. End this request with a brief summary for the user: what changed, which checks ran and their results, and what remains. Report only what tool results in this session show.";
const CONTINUE_NEXT_STEP =
  "Next: do not call killeros_goal_update again in this request. End your response with a short status; if turns remain, KillerOS starts the next goal turn after this request settles.";
const BLOCKED_NEXT_STEP =
  "Next: automatic goal turns have stopped; do not call killeros_goal_update again. End this request by telling the user what blocks the goal and exactly what they must provide or do, then that /goal resume continues it.";

interface GoalUpdateDetails {
  status: "complete" | "continue" | "blocked" | "blocker-audit";
  evidence: string;
  nextAction?: string;
  verification?: "file" | "model-reported";
  blockerKey?: string;
  streak?: number;
}

export class GoalUpdateError extends Schema.TaggedError<GoalUpdateError>()(
  "GoalUpdateError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

type GoalSaveFailure =
  | GoalPersistenceError
  | GoalTransitionError
  | GoalUpdateError;

type GoalUpdateToolResult = {
  content: Array<{ type: "text"; text: string }>;
  details: GoalUpdateDetails;
};

function updateErrorFromCause(cause: unknown): GoalUpdateError {
  return new GoalUpdateError({ message: errorMessage(cause), cause });
}

const saveDecisionEffect = Effect.fnUntraced(function* (
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  ctx: ExtensionContext,
  label: string,
  save: Effect.Effect<void, GoalSaveFailure>,
): Effect.fn.Return<void, GoalSaveFailure | GoalTransitionError> {
  const saved = yield* Effect.exit(save);
  if (Exit.isSuccess(saved)) return;
  yield* pauseGoalAfterFailureEffect(
    pi,
    runtime,
    ctx,
    `${label} could not be saved: ${errorMessage(Cause.squash(saved.cause))}`,
  );
  return yield* Effect.failCause(saved.cause);
});

const executeGoalUpdateEffect = Effect.fnUntraced(function* (
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  params: {
    status: "complete" | "continue" | "blocked";
    evidence: string;
    nextAction?: string;
    blockerKey?: string;
  },
  signal: AbortSignal | undefined,
  ctx: ExtensionContext,
): Effect.fn.Return<
  GoalUpdateToolResult,
  GoalSaveFailure | GoalTransitionError
> {
  const throwIfAborted = (): Effect.Effect<void, GoalUpdateError> =>
    Effect.try({
      try: () => signal?.throwIfAborted(),
      catch: updateErrorFromCause,
    });
  yield* throwIfAborted();
  if (!isAutomationMode(ctx))
    return yield* new GoalUpdateError({
      message: "KillerOS goals require TUI or RPC mode",
    });
  if (!isSavedSession(ctx))
    return yield* new GoalUpdateError({
      message: "KillerOS goals require a saved session",
    });
  const state = runtime.state;
  if (!state || (state.status !== "active" && state.status !== "blocked"))
    return yield* new GoalUpdateError({
      message: "There is no active KillerOS goal to update",
    });
  const generation = runtime.lifecycleGeneration;
  const permission = runtime.blockedCompletion;
  const ownsDecision = (): boolean =>
    runtime.state === state &&
    runtime.lifecycleGeneration === generation &&
    (state.status === "blocked"
      ? permission?.kind === "eligible" &&
        runtime.blockedCompletion === permission &&
        permission.state === state &&
        permission.generation === generation
      : runtime.goalTurnInFlight &&
        runtime.goalTurn?.turn === state.turns &&
        runtime.goalTurn.revision === state.revision &&
        state.turnDecision === undefined);
  if (state.status === "blocked") {
    if (!ownsDecision())
      return yield* new GoalUpdateError({
        message:
          "A blocked goal can only be completed during an eligible later ordinary request",
      });
    if (params.status !== "complete")
      return yield* new GoalUpdateError({
        message:
          "A blocked goal accepts only complete; automatic continuation remains stopped",
      });
    if (state.turns === 0)
      return yield* new GoalUpdateError({
        message:
          "A zero-turn blocked goal cannot record completion; no accounted goal turn exists",
      });
  } else {
    if (state.turnDecision !== undefined)
      return yield* new GoalUpdateError({
        message: "Only one goal decision may be accepted per logical goal turn",
      });
    if (!ownsDecision())
      return yield* new GoalUpdateError({
        message:
          "A goal decision can only be recorded during an active KillerOS goal turn",
      });
  }
  if (
    params.status !== "complete" &&
    params.status !== "continue" &&
    params.status !== "blocked"
  ) {
    return yield* new GoalUpdateError({
      message: "Goal update status is invalid",
    });
  }
  if (!Predicate.isString(params.evidence))
    return yield* new GoalUpdateError({
      message: "Goal evidence must be text",
    });
  const evidence = yield* Effect.try({
    try: () =>
      normalizeGoalText(params.evidence, GOAL_EVIDENCE_LIMIT, "Goal evidence"),
    catch: updateErrorFromCause,
  });

  if (params.status === "complete") {
    if (state.verification) {
      const deliverable = state.verification;
      yield* verifyGoalDeliverableEffect(deliverable).pipe(
        Effect.catchCause((cause) =>
          Effect.fail(updateErrorFromCause(Cause.squash(cause))),
        ),
      );
    }
    yield* throwIfAborted();
    if (!ownsDecision())
      return yield* new GoalUpdateError({
        message: "Goal changed while completion was being verified",
      });
    const verification: "file" | "model-reported" = state.verification
      ? "file"
      : "model-reported";
    const decision = {
      kind: "complete" as const,
      turn: state.turns,
      evidence,
      verification,
    };
    yield* saveDecisionEffect(
      pi,
      runtime,
      ctx,
      "goal completion",
      transitionGoalEffect(pi, runtime, "complete", "complete", evidence, {
        resetBlockedAudit: true,
        decision,
      }),
    );
    if (state.status === "blocked")
      runtime.blockedCompletion = { kind: "accepted", generation };
    const text = `${
      state.verification
        ? `Goal verified complete at ${safeTerminalText(state.verification.path)}: ${evidence}`
        : `Goal marked complete (model-reported): ${evidence}`
    }\n${COMPLETE_NEXT_STEP}`;
    return {
      content: [{ type: "text", text }],
      details: { status: "complete", evidence, verification },
    };
  }

  if (state.status !== "active")
    return yield* new GoalUpdateError({
      message: "A blocked goal accepts only complete",
    });
  if (params.status === "continue") {
    if (!Predicate.isString(params.nextAction))
      return yield* new GoalUpdateError({
        message: "A continue decision requires a nextAction",
      });
    const rawNextAction = params.nextAction;
    const nextAction = yield* Effect.try({
      try: () =>
        normalizeGoalText(
          rawNextAction,
          GOAL_EVIDENCE_LIMIT,
          "Goal nextAction",
        ),
      catch: updateErrorFromCause,
    });
    const previous = state.lastContinueReport;
    if (
      previous?.turn === state.turns - 1 &&
      previous.evidence === evidence &&
      previous.nextAction === nextAction
    ) {
      yield* pauseFailedGoalEffect(pi, runtime, "repeated continue report");
      ctx.ui.notify(
        `Goal paused: repeated continue report on turns ${previous.turn} and ${state.turns}\nRun /goal resume only after choosing a different next action.`,
        "error",
      );
      return yield* new GoalUpdateError({
        message: "repeated continue report",
      });
    }
    const decision = {
      kind: "continue" as const,
      turn: state.turns,
      evidence,
      nextAction,
    };
    yield* saveDecisionEffect(
      pi,
      runtime,
      ctx,
      "goal decision",
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const recorded = yield* Effect.try({
          try: () => recordGoalDecision(state, decision, now),
          catch: updateErrorFromCause,
        });
        yield* recordGoalProgressEffect(pi, runtime, "continue", recorded);
      }),
    );
    return {
      content: [
        {
          type: "text",
          text: `Model-reported progress recorded; the goal remains active: ${evidence}\n${CONTINUE_NEXT_STEP}`,
        },
      ],
      details: { status: "continue", evidence, nextAction },
    };
  }

  const blockerKey = params.blockerKey;
  if (!blockerKey || !GOAL_BLOCKER_KEY_PATTERN.test(blockerKey)) {
    return yield* new GoalUpdateError({
      message: "A blocked goal update requires a stable lowercase blockerKey",
    });
  }
  const previous = state.blockerAudit;
  if (previous?.lastTurn === state.turns) {
    return yield* new GoalUpdateError({
      message: "Only one goal decision may be accepted per logical goal turn",
    });
  }
  const consecutive =
    previous?.key === blockerKey && previous.lastTurn === state.turns - 1;
  const streak = consecutive ? previous.streak + 1 : 1;
  const blockerAudit = {
    key: blockerKey,
    streak,
    lastTurn: state.turns,
    evidence,
  };
  if (streak < 3) {
    const decision = {
      kind: "blocker-audit" as const,
      turn: state.turns,
      blockerKey,
      streak,
      evidence,
    };
    yield* saveDecisionEffect(
      pi,
      runtime,
      ctx,
      "blocker decision",
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const recorded = yield* Effect.try({
          try: () => recordGoalDecision(state, decision, now),
          catch: updateErrorFromCause,
        });
        yield* recordGoalProgressEffect(pi, runtime, "blocker-audit", {
          ...recorded,
          blockerAudit,
        });
      }),
    );
    return {
      content: [
        {
          type: "text",
          text: `Blocker audit ${streak}/3 recorded; the goal remains active: ${evidence}\n${CONTINUE_NEXT_STEP}`,
        },
      ],
      details: { status: "blocker-audit", evidence, blockerKey, streak },
    };
  }
  const decision = {
    kind: "blocked" as const,
    turn: state.turns,
    blockerKey,
    streak: 3 as const,
    evidence,
  };
  yield* saveDecisionEffect(
    pi,
    runtime,
    ctx,
    "blocked decision",
    transitionGoalEffect(pi, runtime, "blocked", "blocked", evidence, {
      blockerAudit,
      decision,
    }),
  );
  return {
    content: [
      {
        type: "text",
        text: `Goal marked blocked: ${evidence}\n${BLOCKED_NEXT_STEP}`,
      },
    ],
    details: { status: "blocked", evidence, blockerKey, streak },
  };
});

export function registerGoalInterface(
  pi: ExtensionAPI,
  runtime: GoalRuntime,
): void {
  pi.registerEntryRenderer<GoalEntryData>(
    GOAL_ENTRY_TYPE,
    (entry, options, theme) => {
      const data = entry.data;
      if (!data || data.version !== GOAL_VERSION) return undefined;
      if (data.event === "clear" || data.state === null)
        return new Text(theme.fg("dim", "Goal cleared"), 0, 0);
      const event = data.event;
      if (
        event !== "set" &&
        event !== "replace" &&
        event !== "edit" &&
        event !== "pause" &&
        event !== "resume" &&
        event !== "limit" &&
        event !== "error"
      )
        return undefined;
      const state = parseGoalState(data.state);
      if (!state) return undefined;
      const reason = state.stopReason ?? state.result;
      const objective = safeTerminalText(state.objective);
      let label: string;
      let detail: string;
      let color: ThemeColor;
      switch (event) {
        case "set":
          label = "Goal started";
          detail = objective;
          color = "customMessageLabel";
          break;
        case "replace":
          label = "Goal replaced";
          detail = objective;
          color = "customMessageLabel";
          break;
        case "edit":
          label = "Goal objective edited";
          detail = objective;
          color = "customMessageLabel";
          break;
        case "resume":
          label = "Goal resumed";
          detail = objective;
          color = "customMessageLabel";
          break;
        case "pause":
          label = "Goal paused";
          detail = reason ?? objective;
          color = "warning";
          break;
        case "limit":
          label = "Goal paused";
          detail = reason ?? "";
          color = "warning";
          break;
        case "error":
          label = "Goal paused";
          detail = reason ?? "";
          color = "error";
          break;
      }
      const safeDetail = safeTerminalText(detail);
      const status = theme.fg(color, label);
      if (!options.expanded) {
        return new BoundedText(
          safeDetail
            ? `${status}${theme.fg("dim", " · ")}${safeDetail}`
            : status,
          1,
        );
      }
      const lines = [status, objective];
      if (reason && reason !== objective)
        lines.push(theme.fg("muted", safeTerminalText(reason)));
      return new BoundedText(lines.join("\n"));
    },
  );

  pi.registerTool<typeof GoalUpdateParams, GoalUpdateDetails>({
    name: GOAL_UPDATE_TOOL,
    label: "Goal update",
    description:
      "Record exactly one active-goal decision: complete after verification, continue with evidence and one next action, or audit the same blocker before blocking it. During an eligible later ordinary request for a blocked goal, only verified completion of the whole unchanged objective is permitted; it does not resume work or grant turns.",
    parameters: GoalUpdateParams,
    exposure: "model-only",
    executionMode: "sequential",
    execute(_toolCallId, params, signal, _onUpdate, ctx) {
      return Effect.runPromise(
        executeGoalUpdateEffect(pi, runtime, params, signal, ctx),
      );
    },
    renderCall(args, theme) {
      return new Text(
        `${theme.fg("toolTitle", theme.bold("goal "))}${theme.fg("muted", safeTerminalText(args.status))}`,
        0,
        0,
      );
    },
    renderResult(result, options, theme, context) {
      if (context?.isError) {
        const first = result.content[0];
        const message =
          first?.type === "text"
            ? safeTerminalText(first.text)
            : "Goal update failed";
        return new BoundedText(
          theme.fg("error", message),
          options.expanded ? undefined : 1,
        );
      }
      const details = result.details;
      if (!details || !Predicate.isString(details.evidence))
        return new BoundedText(
          theme.fg("dim", "Goal updated"),
          options.expanded ? undefined : 1,
        );
      const label =
        details.status === "complete"
          ? "Goal completed"
          : details.status === "blocked"
            ? "Goal blocked"
            : details.status === "continue"
              ? "Progress recorded"
              : `Blocker audit ${details.streak}/3`;
      const color: ThemeColor =
        details.status === "complete"
          ? "success"
          : details.status === "blocked"
            ? "error"
            : details.status === "continue"
              ? "customMessageLabel"
              : "warning";
      const text = `${theme.fg(color, label)}${theme.fg("dim", " · ")}${safeTerminalText(details.evidence)}`;
      return new BoundedText(text, options.expanded ? undefined : 1);
    },
  });
  syncGoalUpdateTool(pi, runtime);
}
