import { lstat } from "node:fs/promises";
import path from "node:path";
import { Clock, Effect, Option, Result, Schema } from "./effect.ts";
import { errorMessage } from "./errors.ts";
import type {
  GoalBlockerAudit,
  GoalPendingDecision,
  GoalState,
  GoalStateCommon,
  GoalStatus,
  GoalTurnDecision,
} from "./goal-model.ts";
import { safeTerminalText } from "./safe-terminal-text.ts";

export const DEFAULT_GOAL_MAX_TURNS = 20;
const GOAL_OBJECTIVE_LIMIT = 4_000;
export const GOAL_EVIDENCE_LIMIT = 2_000;
export const GOAL_MAX_TURNS = 10_000;
export const GOAL_VERSION = 1;
export const GOAL_BLOCKER_KEY_PATTERN = /^[a-z0-9][a-z0-9._-]{0,119}$/u;
export const GOAL_FILE_LIMIT = 10;
const FILE_CLOCK_TOLERANCE_MILLISECONDS = 1_000;
const graphemeSegmenter = new Intl.Segmenter(undefined, {
  granularity: "grapheme",
});

type GoalTurnHold = "manual-compaction" | "automatic-compaction";

type GoalTurnResume = "same-turn" | "next-turn";

export interface GoalTransitionOptions {
  resetBlockedAudit?: boolean;
  blockerAudit?: GoalBlockerAudit;
  decision?: GoalTurnDecision;
  hold?: GoalTurnHold;
  resume?: GoalTurnResume;
  maxTurns?: number;
}

const IncrementableNaturalSchema = Schema.Natural.check(
  Schema.isLessThan(Number.MAX_SAFE_INTEGER),
);
const PositiveIntSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
const BlockerKeySchema = Schema.String.check(
  Schema.isPattern(GOAL_BLOCKER_KEY_PATTERN),
);
const isIncrementable = Schema.is(IncrementableNaturalSchema);

function advanceCounter(
  value: number,
  amount: number,
  message: string,
): number {
  const next = value + amount;
  if (!isIncrementable(next)) throw new Error(message);
  return next;
}

function omitUndefined<T extends object>(value: T): T {
  let defined: T | undefined;
  for (const key in value) {
    if (value[key] !== undefined) continue;
    defined ??= { ...value };
    delete defined[key];
  }
  return defined ?? value;
}

function codePointCount(value: string): number {
  let length = 0;
  for (const _ of value) length += 1;
  return length;
}

function fitsCodePoints(value: string, limit: number): boolean {
  return (
    value.length <= limit ||
    (value.length <= limit * 2 && codePointCount(value) <= limit)
  );
}

function persistedTextSchema(limit: number) {
  return Schema.String.check(
    Schema.makeFilter<string>(
      (value) =>
        value === value.trim() &&
        fitsCodePoints(value, limit) &&
        safeTerminalText(value) === value,
    ),
  );
}

const PersistedResultSchema = persistedTextSchema(GOAL_EVIDENCE_LIMIT);
const PersistedEvidenceSchema = PersistedResultSchema.check(
  Schema.isNonEmpty(),
);
const GoalFileSchema = persistedTextSchema(GOAL_OBJECTIVE_LIMIT).check(
  Schema.isNonEmpty(),
);
const GoalFilesSchema = Schema.Array(GoalFileSchema).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(GOAL_FILE_LIMIT),
);
const isGoalFiles = Schema.is(GoalFilesSchema);
const ObjectiveSchema = Schema.String.check(
  Schema.makeFilter<string>((value) => {
    const objective = value.trim();
    return (
      objective !== "" &&
      fitsCodePoints(objective, GOAL_OBJECTIVE_LIMIT) &&
      safeTerminalText(value) === value
    );
  }),
);

export function normalizeGoalText(
  value: string,
  limit: number,
  label: string,
): string {
  if (!fitsCodePoints(value, limit))
    throw new Error(`${label} must not exceed ${limit} characters`);
  const normalized = safeTerminalText(value).trim();
  if (!normalized) throw new Error(`${label} must not be empty`);
  return normalized;
}

const ContinueReportSchema = Schema.Struct({
  turn: PositiveIntSchema,
  evidence: PersistedEvidenceSchema,
  nextAction: PersistedEvidenceSchema,
});
const ContinueDecisionSchema = Schema.Struct({
  kind: Schema.Literal("continue"),
  ...ContinueReportSchema.fields,
});
const BlockerAuditDecisionSchema = Schema.Struct({
  kind: Schema.Literal("blocker-audit"),
  turn: PositiveIntSchema,
  blockerKey: BlockerKeySchema,
  streak: Schema.Literals([1, 2]),
  evidence: PersistedEvidenceSchema,
});
const PendingDecisionSchema = Schema.Union([
  ContinueDecisionSchema,
  BlockerAuditDecisionSchema,
]);
const TurnDecisionSchema = Schema.Union([
  ContinueDecisionSchema,
  BlockerAuditDecisionSchema,
  Schema.Struct({
    kind: Schema.Literal("blocked"),
    turn: PositiveIntSchema,
    blockerKey: BlockerKeySchema,
    streak: Schema.Literal(3),
    evidence: PersistedEvidenceSchema,
  }),
  Schema.Struct({
    kind: Schema.Literal("complete"),
    turn: PositiveIntSchema,
    evidence: PersistedEvidenceSchema,
    verification: Schema.Literals(["file", "model-reported"]),
    files: Schema.optional(GoalFilesSchema),
  }),
]);

const SavedGoalSchema = Schema.Struct({
  version: Schema.Literal(GOAL_VERSION),
  revision: IncrementableNaturalSchema.check(Schema.isGreaterThanOrEqualTo(1)),
  objective: ObjectiveSchema,
  createdAt: Schema.Natural,
  updatedAt: Schema.Natural,
  activeMilliseconds: IncrementableNaturalSchema,
  turns: IncrementableNaturalSchema,
  blockedAuditStartTurn: Schema.optional(Schema.Natural),
  baselineTokens: Schema.Natural,
  verification: Schema.optional(Schema.Struct({ path: GoalFileSchema })),
  maxTurns: Schema.optional(
    PositiveIntSchema.check(Schema.isLessThanOrEqualTo(GOAL_MAX_TURNS)),
  ),
  turnPhase: Schema.optional(
    Schema.Literals(["ready", "in-flight", "authorized"]),
  ),
  turnDecision: Schema.optional(PendingDecisionSchema),
  lastDecision: Schema.optional(TurnDecisionSchema),
  lastContinueReport: Schema.optional(ContinueReportSchema),
  stopReason: Schema.optional(PersistedEvidenceSchema),
  status: Schema.Literals(["active", "paused", "blocked", "complete"]),
  activeStartedAt: Schema.optional(Schema.Natural),
  result: Schema.optional(PersistedResultSchema),
  blockerAudit: Schema.optional(
    Schema.Struct({
      key: BlockerKeySchema,
      streak: Schema.Literals([1, 2, 3]),
      lastTurn: PositiveIntSchema,
      evidence: Schema.optional(PersistedEvidenceSchema),
    }),
  ),
  resumeAfterManualCompaction: Schema.optional(Schema.Literal(true)),
});
type SavedGoal = typeof SavedGoalSchema.Type;
const decodeSavedGoal = Schema.decodeUnknownOption(SavedGoalSchema);

function hasConsistentTurns(saved: SavedGoal): boolean {
  const { turns, turnPhase, turnDecision } = saved;
  return (
    (saved.blockedAuditStartTurn ?? 0) <= turns &&
    (saved.blockerAudit?.lastTurn ?? 0) <= turns &&
    (saved.lastDecision?.turn ?? 0) <= turns &&
    (saved.lastContinueReport?.turn ?? 0) <= turns &&
    (turnDecision === undefined || turnDecision.turn === turns) &&
    (turnPhase === "authorized") === (turnDecision !== undefined)
  );
}

function hasConsistentStatus(saved: SavedGoal): saved is SavedGoal & GoalState {
  const { status, lastDecision, blockerAudit } = saved;
  if (
    (status === "active") !== (saved.activeStartedAt !== undefined) ||
    (status !== "paused" &&
      (saved.stopReason !== undefined ||
        saved.resumeAfterManualCompaction !== undefined)) ||
    ((status === "blocked" || status === "complete") &&
      (saved.turnPhase !== undefined || saved.result === undefined)) ||
    (blockerAudit !== undefined &&
      (status === "complete" ||
        (blockerAudit.streak === 3) !== (status === "blocked")))
  )
    return false;
  if (lastDecision?.kind === "blocked") return status === "blocked";
  if (lastDecision?.kind === "complete")
    return (
      status === "complete" &&
      (lastDecision.verification === "file") ===
        (lastDecision.files !== undefined)
    );
  return true;
}

function withCompletionFiles({
  verification,
  ...saved
}: SavedGoal): Omit<SavedGoal, "verification"> {
  const { lastDecision } = saved;
  return verification !== undefined &&
    lastDecision?.kind === "complete" &&
    lastDecision.verification === "file" &&
    lastDecision.files === undefined
    ? {
        ...saved,
        lastDecision: { ...lastDecision, files: [verification.path] },
      }
    : saved;
}

export function parseGoalState(value: unknown): GoalState | undefined {
  const saved = Option.getOrUndefined(
    Option.map(decodeSavedGoal(value), withCompletionFiles),
  );
  if (
    saved === undefined ||
    !hasConsistentTurns(saved) ||
    !hasConsistentStatus(saved)
  )
    return undefined;
  return omitUndefined({
    ...saved,
    objective: saved.objective.trim(),
    blockedAuditStartTurn: saved.blockedAuditStartTurn ?? 0,
  });
}

class GoalFileError extends Schema.TaggedError<GoalFileError>()(
  "GoalFileError",
  {
    message: Schema.String,
  },
) {}

const inspectGoalFileEffect = Effect.fnUntraced(function* (
  file: string,
  state: GoalState,
): Effect.fn.Return<void, GoalFileError> {
  const found = yield* Effect.result(
    Effect.tryPromise({ try: () => lstat(file), catch: errorMessage }),
  );
  if (Result.isFailure(found) || !found.success.isFile())
    return yield* new GoalFileError({
      message: `No regular file could be checked at ${file}. Create the file, correct its path, or leave it out of files${Result.isFailure(found) ? `. ${found.failure}` : ""}`,
    });
  const { mtimeMs, birthtimeMs } = found.success;
  const now = yield* Clock.currentTimeMillis;
  if (
    ![mtimeMs, birthtimeMs].some(
      (time) =>
        time >= state.createdAt &&
        time <= now + FILE_CLOCK_TOLERANCE_MILLISECONDS,
    )
  )
    return yield* new GoalFileError({
      message: `The file has not been written since the goal was set: ${file}. Finish the work, or leave it out of files if it needed no change`,
    });
});

export const checkGoalFilesEffect = Effect.fn("goal-state.checkGoalFiles")(
  function* (
    named: readonly string[],
    cwd: string,
    state: GoalState,
  ): Effect.fn.Return<readonly string[], GoalFileError> {
    const files = [
      ...new Set(named.map((file) => path.resolve(cwd, file.trim()))),
    ];
    if (files.length === 0) return files;
    if (!isGoalFiles(files))
      return yield* new GoalFileError({
        message: `A goal update can name at most ${GOAL_FILE_LIMIT} files with printable paths. Correct files or leave it out`,
      });
    for (const file of files) yield* inspectGoalFileEffect(file, state);
    return files;
  },
);

export function boundGoalText(
  value: string,
  limit = GOAL_EVIDENCE_LIMIT,
): string {
  const text = safeTerminalText(value).trim();
  if (fitsCodePoints(text, limit)) return text;
  let remaining = limit;
  let bounded = "";
  for (const { segment } of graphemeSegmenter.segment(text)) {
    remaining -= codePointCount(segment);
    if (remaining < 0) break;
    bounded += segment;
  }
  return bounded.trimEnd();
}

export function validateGoalObjective(input: string): string | undefined {
  const objective = input.trim();
  return objective !== "" &&
    fitsCodePoints(objective, GOAL_OBJECTIVE_LIMIT) &&
    safeTerminalText(objective) === objective
    ? objective
    : undefined;
}

export function goalElapsedMilliseconds(state: GoalState, now: number): number {
  const activeInterval =
    state.status === "active" ? Math.max(0, now - state.activeStartedAt) : 0;
  return advanceCounter(
    state.activeMilliseconds,
    activeInterval,
    "Goal active duration exceeds the safe integer range",
  );
}

function stoppedGoalFields(state: GoalState, now: number): GoalStateCommon {
  const {
    status: _status,
    activeStartedAt: _startedAt,
    result: _result,
    blockerAudit: _audit,
    resumeAfterManualCompaction: _resume,
    turnPhase: _phase,
    turnDecision: _decision,
    stopReason: _reason,
    ...common
  } = state;
  return {
    ...common,
    activeMilliseconds: goalElapsedMilliseconds(state, now),
  };
}

function pausedGoalFields(
  current: GoalState,
  result: string | undefined,
  hold: GoalTurnHold | undefined,
) {
  return {
    status: "paused" as const,
    turnPhase: hold ? current.turnPhase : ("ready" as const),
    turnDecision: hold ? current.turnDecision : undefined,
    result,
    stopReason: result === undefined ? undefined : boundGoalText(result),
    resumeAfterManualCompaction:
      hold === "manual-compaction" ? (true as const) : undefined,
  };
}

export function createNewGoalState(
  objective: string,
  baselineTokens: number,
  now: number,
  controls: { maxTurns?: number } = {},
): GoalState {
  return omitUndefined({
    version: GOAL_VERSION,
    revision: 1,
    objective,
    status: "active",
    createdAt: now,
    updatedAt: now,
    activeMilliseconds: 0,
    activeStartedAt: now,
    turns: 0,
    blockedAuditStartTurn: 0,
    baselineTokens,
    turnPhase: "ready",
    maxTurns: controls.maxTurns,
  });
}

function nextRevision(current: GoalState): number {
  return advanceCounter(
    current.revision,
    1,
    "Goal revision cannot advance safely",
  );
}

export function beginGoalTurnState(
  current: Extract<GoalState, { status: "active" }>,
  now: number,
): Extract<GoalState, { status: "active" }> {
  return omitUndefined({
    ...current,
    turns: advanceCounter(
      current.turns,
      1,
      "Goal turn counter cannot advance safely",
    ),
    revision: nextRevision(current),
    updatedAt: now,
    turnPhase: "in-flight",
    turnDecision: undefined,
    lastDecision: current.turnDecision ?? current.lastDecision,
  });
}

export function checkpointActiveGoalState(
  current: Extract<GoalState, { status: "active" }>,
  now: number,
): GoalState {
  return {
    ...current,
    activeMilliseconds: goalElapsedMilliseconds(current, now),
    revision: nextRevision(current),
    updatedAt: now,
    activeStartedAt: now,
  };
}

export function pauseGoalState(
  current: GoalState,
  result: string | undefined,
  now: number,
  hold?: GoalTurnHold,
): GoalState {
  return omitUndefined({
    ...stoppedGoalFields(current, now),
    ...pausedGoalFields(current, result, hold),
    blockerAudit: current.blockerAudit,
  });
}

export function checkpointWithoutManualRecovery(
  current: Extract<GoalState, { status: "paused" }>,
  now: number,
): GoalState {
  const { resumeAfterManualCompaction: _resume, ...paused } = current;
  return { ...paused, revision: nextRevision(current), updatedAt: now };
}

export function recordGoalDecision(
  state: Extract<GoalState, { status: "active" }>,
  decision: GoalPendingDecision,
  now: number,
): Extract<GoalState, { status: "active" }> {
  if (decision.turn !== state.turns)
    throw new Error("Goal decision does not match the active turn");
  return {
    ...state,
    revision: nextRevision(state),
    updatedAt: now,
    turnPhase: "authorized",
    turnDecision: decision,
    lastDecision: decision,
    ...(decision.kind === "continue"
      ? {
          lastContinueReport: {
            turn: decision.turn,
            evidence: decision.evidence,
            nextAction: decision.nextAction,
          },
        }
      : {}),
  };
}

export function editGoalState(
  current: GoalState,
  objective: string,
  now: number,
  keepManualRecovery = false,
): GoalState {
  if (current.status !== "active" && current.status !== "paused") {
    throw new Error("Only an active or paused goal can be edited");
  }
  const common = {
    version: current.version,
    revision: nextRevision(current),
    objective,
    createdAt: current.createdAt,
    updatedAt: now,
    activeMilliseconds: current.activeMilliseconds,
    turns: current.turns,
    blockedAuditStartTurn: current.turns,
    baselineTokens: current.baselineTokens,
    turnPhase: "ready" as const,
    maxTurns: current.maxTurns,
    result: current.result,
  };
  return current.status === "active"
    ? omitUndefined({
        ...common,
        status: current.status,
        activeStartedAt: current.activeStartedAt,
      })
    : omitUndefined({
        ...common,
        status: current.status,
        resumeAfterManualCompaction: keepManualRecovery
          ? current.resumeAfterManualCompaction
          : undefined,
      });
}

export function transitionGoalState(
  current: GoalState,
  status: GoalStatus,
  result: string | undefined,
  options: GoalTransitionOptions,
  now: number,
): GoalState {
  const stopped = stoppedGoalFields(current, now);
  const common: GoalStateCommon = {
    ...stopped,
    revision: nextRevision(current),
    updatedAt: now,
    blockedAuditStartTurn: options.resetBlockedAudit
      ? stopped.turns
      : stopped.blockedAuditStartTurn,
  };
  const blockerAudit = options.resetBlockedAudit
    ? undefined
    : (options.blockerAudit ?? current.blockerAudit);
  switch (status) {
    case "active": {
      const turnDecision =
        options.resume === "next-turn" ? current.turnDecision : undefined;
      const undecidedPhase =
        options.resume === "same-turn" ? "in-flight" : "ready";
      return omitUndefined({
        ...common,
        status,
        activeStartedAt: now,
        turnPhase: turnDecision === undefined ? undecidedPhase : "authorized",
        turnDecision,
        lastDecision:
          current.status === "blocked" ? undefined : common.lastDecision,
        maxTurns: options.maxTurns ?? common.maxTurns,
        blockerAudit,
      });
    }
    case "paused":
      return omitUndefined({
        ...common,
        ...pausedGoalFields(current, result, options.hold),
        blockerAudit,
      });
    case "blocked":
    case "complete": {
      if (result === undefined)
        throw new Error(`A ${status} goal requires a result`);
      const settled = {
        ...common,
        result,
        lastDecision: options.decision ?? common.lastDecision,
      };
      return status === "blocked"
        ? omitUndefined({ ...settled, status, blockerAudit })
        : omitUndefined({ ...settled, status });
    }
  }
}
