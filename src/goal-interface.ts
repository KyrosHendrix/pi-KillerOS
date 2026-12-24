import {
  type ExtensionAPI,
  type ExtensionContext,
  type ThemeColor,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { Cause, Clock, Effect, Exit, Predicate, Schema } from "./effect.ts";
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
  checkGoalFilesEffect,
  GOAL_BLOCKER_KEY_PATTERN,
  GOAL_EVIDENCE_LIMIT,
  GOAL_FILE_LIMIT,
  GOAL_VERSION,
  normalizeGoalText,
  parseGoalState,
  recordGoalDecision,
} from "./goal-state.ts";
import type {
  GoalBlockerAudit,
  GoalPendingDecision,
  GoalRuntime,
  GoalState,
} from "./goal-model.ts";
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
      "Concrete current-turn evidence. For a blocker, name what the user must provide or do to remove it",
  }),
  nextAction: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: GOAL_EVIDENCE_LIMIT,
      description:
        "Required for continue: one concrete action toward the unchanged objective",
    }),
  ),
  blockerKey: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 120,
      pattern: GOAL_BLOCKER_KEY_PATTERN.source,
      description:
        "Required for blocked: the same lowercase key for the same blocker",
    }),
  ),
  files: Type.Optional(
    Type.Array(Type.String({ minLength: 1 }), {
      maxItems: GOAL_FILE_LIMIT,
      description:
        "For complete only: paths of the main files the objective asked for and this goal created or changed. KillerOS checks that each exists and was written since the goal was set. Leave it out when the objective asked for no file",
    }),
  ),
});

const COMPLETE_NEXT_STEP =
  "Next: do not call killeros_goal_update again. End this request with a brief summary for the user: what changed, which checks ran and their results, and what remains. Report only what tool results in this session show.";
const CONTINUE_NEXT_STEP =
  "Next: do not call killeros_goal_update again in this request. End your response with a short status; if turns remain, KillerOS starts the next goal turn after this request settles.";
const BLOCKED_NEXT_STEP =
  "Next: automatic goal turns have stopped; do not call killeros_goal_update again. End this request by telling the user what blocks the goal and exactly what they must provide or do, then that /goal resume continues it.";

interface GoalUpdateRequest {
  status: "complete" | "continue" | "blocked";
  evidence: string;
  nextAction?: string;
  blockerKey?: string;
  files?: readonly string[];
}

interface GoalUpdateDetails {
  status: "complete" | "continue" | "blocked" | "blocker-audit";
  evidence: string;
  nextAction?: string;
  verification?: "file" | "model-reported";
  blockerKey?: string;
  streak?: number;
}

class GoalUpdateError extends Schema.TaggedError<GoalUpdateError>()(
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

function updateError(message: string): GoalUpdateError {
  return new GoalUpdateError({ message });
}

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

const recordPendingDecisionEffect = Effect.fnUntraced(function* (
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  state: Extract<GoalState, { status: "active" }>,
  decision: GoalPendingDecision,
  blockerAudit?: GoalBlockerAudit,
): Effect.fn.Return<void, GoalSaveFailure> {
  const now = yield* Clock.currentTimeMillis;
  const recorded = yield* Effect.try({
    try: () => recordGoalDecision(state, decision, now),
    catch: updateErrorFromCause,
  });
  yield* recordGoalProgressEffect(
    pi,
    runtime,
    decision.kind,
    blockerAudit ? { ...recorded, blockerAudit } : recorded,
  );
});

function normalizeUpdateText(
  value: string,
  label: string,
): Effect.Effect<string, GoalUpdateError> {
  return Effect.try({
    try: () => normalizeGoalText(value, GOAL_EVIDENCE_LIMIT, label),
    catch: updateErrorFromCause,
  });
}

function goalUpdateResult(
  text: string,
  details: GoalUpdateDetails,
): GoalUpdateToolResult {
  return { content: [{ type: "text", text }], details };
}

function goalUpdateRejection(
  state: Extract<GoalState, { status: "active" | "blocked" }>,
  params: GoalUpdateRequest,
  ownsDecision: boolean,
): string | undefined {
  if (state.status === "blocked") {
    if (!ownsDecision)
      return "A blocked goal can only be completed during an eligible later ordinary request";
    if (params.status !== "complete")
      return "A blocked goal accepts only complete; automatic continuation remains stopped";
    if (state.turns === 0)
      return "A zero-turn blocked goal cannot record completion; no accounted goal turn exists";
  } else {
    if (state.turnDecision !== undefined)
      return "Only one goal decision may be accepted per logical goal turn";
    if (!ownsDecision)
      return "A goal decision can only be recorded during an active KillerOS goal turn";
  }
  if (
    params.status !== "complete" &&
    params.status !== "continue" &&
    params.status !== "blocked"
  )
    return "Goal update status is invalid";
  if (!Predicate.isString(params.evidence)) return "Goal evidence must be text";
  return undefined;
}

const executeGoalUpdateEffect = Effect.fnUntraced(function* (
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  params: GoalUpdateRequest,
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
    return yield* updateError("KillerOS goals require TUI or RPC mode");
  if (!isSavedSession(ctx))
    return yield* updateError("KillerOS goals require a saved session");
  const state = runtime.state;
  if (!state || (state.status !== "active" && state.status !== "blocked"))
    return yield* updateError("There is no active KillerOS goal to update");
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
  const rejection = goalUpdateRejection(state, params, ownsDecision());
  if (rejection !== undefined) return yield* updateError(rejection);
  const evidence = yield* normalizeUpdateText(params.evidence, "Goal evidence");
  const turn = state.turns;

  if (params.status === "complete") {
    const files = yield* checkGoalFilesEffect(
      params.files ?? [],
      ctx.cwd,
      state,
    ).pipe(Effect.mapError(updateErrorFromCause));
    yield* throwIfAborted();
    if (!ownsDecision())
      return yield* updateError(
        "Goal changed while completion was being checked",
      );
    const verification = files.length > 0 ? "file" : "model-reported";
    yield* saveDecisionEffect(
      pi,
      runtime,
      ctx,
      "goal completion",
      transitionGoalEffect(pi, runtime, "complete", "complete", evidence, {
        resetBlockedAudit: true,
        decision: {
          kind: "complete",
          turn,
          evidence,
          verification,
          ...(files.length > 0 ? { files } : {}),
        },
      }),
    );
    if (state.status === "blocked")
      runtime.blockedCompletion = { kind: "accepted", generation };
    const proof =
      files.length > 0 ? `file proof: ${files.join(", ")}` : "model-reported";
    return goalUpdateResult(
      `Goal marked complete (${proof}): ${evidence}\n${COMPLETE_NEXT_STEP}`,
      { status: "complete", evidence, verification },
    );
  }

  if (state.status !== "active")
    return yield* updateError("A blocked goal accepts only complete");
  if (params.status === "continue") {
    if (!Predicate.isString(params.nextAction))
      return yield* updateError("A continue decision requires a nextAction");
    const nextAction = yield* normalizeUpdateText(
      params.nextAction,
      "Goal nextAction",
    );
    const previous = state.lastContinueReport;
    if (
      previous?.turn === turn - 1 &&
      previous.evidence === evidence &&
      previous.nextAction === nextAction
    ) {
      yield* pauseFailedGoalEffect(pi, runtime, "repeated continue report");
      ctx.ui.notify(
        `Goal paused: repeated continue report on turns ${previous.turn} and ${turn}\nRun /goal resume only after choosing a different next action.`,
        "error",
      );
      return yield* updateError("repeated continue report");
    }
    yield* saveDecisionEffect(
      pi,
      runtime,
      ctx,
      "goal decision",
      recordPendingDecisionEffect(pi, runtime, state, {
        kind: "continue",
        turn,
        evidence,
        nextAction,
      }),
    );
    return goalUpdateResult(
      `Model-reported progress recorded; the goal remains active: ${evidence}\n${CONTINUE_NEXT_STEP}`,
      { status: "continue", evidence, nextAction },
    );
  }

  const blockerKey = params.blockerKey;
  if (!blockerKey || !GOAL_BLOCKER_KEY_PATTERN.test(blockerKey))
    return yield* updateError(
      "A blocked goal update requires a stable lowercase blockerKey",
    );
  const previous = state.blockerAudit;
  if (previous?.lastTurn === turn)
    return yield* updateError(
      "Only one goal decision may be accepted per logical goal turn",
    );
  const streak =
    previous?.key === blockerKey && previous.lastTurn === turn - 1
      ? previous.streak + 1
      : 1;
  const blockerAudit = { key: blockerKey, streak, lastTurn: turn, evidence };
  if (streak < 3) {
    yield* saveDecisionEffect(
      pi,
      runtime,
      ctx,
      "blocker decision",
      recordPendingDecisionEffect(
        pi,
        runtime,
        state,
        { kind: "blocker-audit", turn, blockerKey, streak, evidence },
        blockerAudit,
      ),
    );
    return goalUpdateResult(
      `Blocker audit ${streak}/3 recorded; the goal remains active: ${evidence}\n${CONTINUE_NEXT_STEP}`,
      { status: "blocker-audit", evidence, blockerKey, streak },
    );
  }
  yield* saveDecisionEffect(
    pi,
    runtime,
    ctx,
    "blocked decision",
    transitionGoalEffect(pi, runtime, "blocked", "blocked", evidence, {
      blockerAudit,
      decision: { kind: "blocked", turn, blockerKey, streak: 3, evidence },
    }),
  );
  return goalUpdateResult(
    `Goal marked blocked: ${evidence}\n${BLOCKED_NEXT_STEP}`,
    { status: "blocked", evidence, blockerKey, streak },
  );
});

interface GoalDisplay {
  label: string;
  color: ThemeColor;
}

const GOAL_ENTRY_DISPLAYS: ReadonlyMap<GoalEntryData["event"], GoalDisplay> =
  new Map([
    ["set", { label: "Goal started", color: "customMessageLabel" }],
    ["replace", { label: "Goal replaced", color: "customMessageLabel" }],
    ["edit", { label: "Goal objective edited", color: "customMessageLabel" }],
    ["resume", { label: "Goal resumed", color: "customMessageLabel" }],
    ["pause", { label: "Goal paused", color: "warning" }],
    ["limit", { label: "Goal paused", color: "warning" }],
    ["error", { label: "Goal paused", color: "error" }],
  ]);

function goalUpdateDisplay(details: GoalUpdateDetails): GoalDisplay {
  switch (details.status) {
    case "complete":
      return {
        label:
          details.verification === "file"
            ? "Goal completed (file proof)"
            : "Goal completed (model-reported)",
        color: "success",
      };
    case "blocked":
      return { label: "Goal blocked", color: "error" };
    case "continue":
      return { label: "Progress recorded", color: "customMessageLabel" };
    case "blocker-audit":
      return { label: `Blocker audit ${details.streak}/3`, color: "warning" };
  }
}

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
      const display = GOAL_ENTRY_DISPLAYS.get(data.event);
      if (!display) return undefined;
      const state = parseGoalState(data.state);
      if (!state) return undefined;
      const reason = state.stopReason ?? state.result;
      const objective = safeTerminalText(state.objective);
      const detail =
        data.event === "pause"
          ? (reason ?? objective)
          : data.event === "limit" || data.event === "error"
            ? (reason ?? "")
            : objective;
      const safeDetail = safeTerminalText(detail);
      const status = theme.fg(display.color, display.label);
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
      "Record exactly one active-goal decision: complete after verification, continue, or blocked to audit a blocker. In an eligible later ordinary request for a blocked goal, only verified completion of the whole unchanged objective is permitted; it does not resume work or grant turns.",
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
      const maxLines = options.expanded ? undefined : 1;
      if (context?.isError) {
        const first = result.content[0];
        const message =
          first?.type === "text"
            ? safeTerminalText(first.text)
            : "Goal update failed";
        return new BoundedText(theme.fg("error", message), maxLines);
      }
      const details = result.details;
      if (!details || !Predicate.isString(details.evidence))
        return new BoundedText(theme.fg("dim", "Goal updated"), maxLines);
      const { label, color } = goalUpdateDisplay(details);
      return new BoundedText(
        `${theme.fg(color, label)}${theme.fg("dim", " · ")}${safeTerminalText(details.evidence)}`,
        maxLines,
      );
    },
  });
  syncGoalUpdateTool(pi, runtime);
}
