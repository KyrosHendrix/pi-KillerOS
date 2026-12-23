import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { lstat, open, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { Effect, Option, Predicate, Schema } from "./effect.ts";
import { sameFileIdentity } from "./file-identity.ts";
import type {
  GoalBlockerAudit,
  GoalContinueReport,
  GoalFileBaseline,
  GoalFileVerification,
  GoalPendingDecision,
  GoalState,
  GoalStateCommon,
  GoalStatus,
  GoalTurnDecision,
  GoalTurnPhase,
} from "./goal-model.ts";
import { safeTerminalText } from "./safe-terminal-text.ts";
import { hasErrorCode } from "./errors.ts";

export const DEFAULT_GOAL_MAX_TURNS = 20;
const GOAL_OBJECTIVE_LIMIT = 4_000;
export const GOAL_EVIDENCE_LIMIT = 2_000;
export const GOAL_MAX_TURNS = 10_000;
export const GOAL_VERSION = 1;
export const GOAL_BLOCKER_KEY_PATTERN = /^[a-z0-9][a-z0-9._-]{0,119}$/u;
const FILE_HASH_CHUNK_SIZE = 64 * 1024;
const FILE_HASH_LIMIT = 64 * 1024 * 1024;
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

const GoalStatusSchema = Schema.Literals([
  "active",
  "paused",
  "blocked",
  "complete",
]);
const GoalTurnPhaseSchema = Schema.Literals([
  "ready",
  "in-flight",
  "authorized",
]);
const IncrementableNaturalSchema = Schema.Natural.check(
  Schema.isLessThan(Number.MAX_SAFE_INTEGER),
);
const FiniteNonNegativeSchema = Schema.Finite.check(
  Schema.isGreaterThanOrEqualTo(0),
);
const BlockerKeySchema = Schema.String.check(
  Schema.isPattern(GOAL_BLOCKER_KEY_PATTERN),
);
const ContentHashSchema = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{64}$/u),
);
const MaxTurnsSchema = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(1),
  Schema.isLessThanOrEqualTo(GOAL_MAX_TURNS),
);

function decodeNatural(value: unknown): number | undefined {
  return Option.getOrUndefined(
    Schema.decodeUnknownOption(Schema.Natural)(value),
  );
}

function decodeIncrementable(value: unknown): number | undefined {
  return Option.getOrUndefined(
    Schema.decodeUnknownOption(IncrementableNaturalSchema)(value),
  );
}

function decodeGoalStatus(value: unknown): GoalStatus | undefined {
  return Option.getOrUndefined(
    Schema.decodeUnknownOption(GoalStatusSchema)(value),
  );
}

function decodeGoalTurnPhase(value: unknown): GoalTurnPhase | undefined {
  return Option.getOrUndefined(
    Schema.decodeUnknownOption(GoalTurnPhaseSchema)(value),
  );
}

function decodeMaxTurns(value: unknown): number | undefined {
  return Option.getOrUndefined(
    Schema.decodeUnknownOption(MaxTurnsSchema)(value),
  );
}

function addGoalMilliseconds(accumulated: number, interval: number): number {
  const total = accumulated + interval;
  if (decodeNatural(total) === undefined)
    throw new Error("Goal active duration exceeds the safe integer range");
  return total;
}

function codePointCount(value: string): number {
  let length = 0;
  for (const _ of value) length += 1;
  return length;
}

function persistedTextSchema(limit: number, required = true) {
  return Schema.String.check(
    Schema.makeFilter<string>((value) =>
      (required ? Boolean(value.trim()) : true) &&
      value === value.trim() &&
      safeTerminalText(value) === value &&
      codePointCount(value) <= limit
        ? undefined
        : "invalid persisted text",
    ),
  );
}

const PersistedEvidenceSchema = persistedTextSchema(GOAL_EVIDENCE_LIMIT);
const PersistedResultSchema = persistedTextSchema(GOAL_EVIDENCE_LIMIT, false);
const PersistedPathSchema = persistedTextSchema(GOAL_OBJECTIVE_LIMIT);
const ObjectiveSchema = Schema.String.check(
  Schema.makeFilter<string>((value) =>
    Boolean(value.trim()) &&
    safeTerminalText(value) === value &&
    codePointCount(value.trim()) <= GOAL_OBJECTIVE_LIMIT
      ? undefined
      : "invalid objective",
  ),
);

function decodePersistedText(
  schema: ReturnType<typeof persistedTextSchema>,
  value: unknown,
): string | undefined {
  return Option.getOrUndefined(Schema.decodeUnknownOption(schema)(value));
}

export function normalizeGoalText(
  value: string,
  limit: number,
  label: string,
): string {
  if (codePointCount(value) > limit)
    throw new Error(`${label} must not exceed ${limit} characters`);
  const normalized = safeTerminalText(value).trim();
  if (!normalized) throw new Error(`${label} must not be empty`);
  if (codePointCount(normalized) > limit)
    throw new Error(`${label} must not exceed ${limit} characters`);
  return normalized;
}

const ContinueDecisionSchema = Schema.Struct({
  kind: Schema.Literal("continue"),
  turn: Schema.Int,
  evidence: PersistedEvidenceSchema,
  nextAction: PersistedEvidenceSchema,
});
const ContinueReportSchema = Schema.Struct({
  turn: Schema.Int,
  evidence: PersistedEvidenceSchema,
  nextAction: PersistedEvidenceSchema,
});
const BlockerAuditDecisionSchema = Schema.Struct({
  kind: Schema.Literal("blocker-audit"),
  turn: Schema.Int,
  blockerKey: BlockerKeySchema,
  streak: Schema.Int,
  evidence: PersistedEvidenceSchema,
});
const BlockedDecisionSchema = Schema.Struct({
  kind: Schema.Literal("blocked"),
  turn: Schema.Int,
  blockerKey: BlockerKeySchema,
  streak: Schema.Int,
  evidence: PersistedEvidenceSchema,
});
const CompleteDecisionSchema = Schema.Struct({
  kind: Schema.Literal("complete"),
  turn: Schema.Int,
  evidence: PersistedEvidenceSchema,
  verification: Schema.Literals(["file", "model-reported"]),
});
const PendingDecisionSchema = Schema.Union([
  ContinueDecisionSchema,
  BlockerAuditDecisionSchema,
]);
const TurnDecisionSchema = Schema.Union([
  ContinueDecisionSchema,
  BlockerAuditDecisionSchema,
  BlockedDecisionSchema,
  CompleteDecisionSchema,
]);

function turnInRange(turn: number, turns: number): boolean {
  return turn >= 1 && turn <= turns;
}

function decodeContinueReport(
  value: unknown,
  turns: number,
): GoalContinueReport | undefined {
  const decoded = Option.getOrUndefined(
    Schema.decodeUnknownOption(ContinueReportSchema)(value),
  );
  if (decoded === undefined || !turnInRange(decoded.turn, turns))
    return undefined;
  return decoded;
}

function decodePendingDecision(
  value: unknown,
  turns: number,
): GoalPendingDecision | undefined {
  const decoded = Option.getOrUndefined(
    Schema.decodeUnknownOption(PendingDecisionSchema)(value),
  );
  if (decoded === undefined || !turnInRange(decoded.turn, turns))
    return undefined;
  if (
    decoded.kind === "blocker-audit" &&
    !(decoded.streak >= 1 && decoded.streak < 3)
  )
    return undefined;
  return decoded;
}

function decodeTurnDecision(
  value: unknown,
  turns: number,
): GoalTurnDecision | undefined {
  const decoded = Option.getOrUndefined(
    Schema.decodeUnknownOption(TurnDecisionSchema)(value),
  );
  if (decoded === undefined || !turnInRange(decoded.turn, turns))
    return undefined;
  if (
    decoded.kind === "blocker-audit" &&
    !(decoded.streak >= 1 && decoded.streak < 3)
  )
    return undefined;
  if (decoded.kind === "blocked") {
    if (decoded.streak !== 3) return undefined;
    return {
      kind: "blocked",
      turn: decoded.turn,
      blockerKey: decoded.blockerKey,
      streak: 3,
      evidence: decoded.evidence,
    };
  }
  return decoded;
}

const GoalFileBaselineSchema = Schema.Union([
  Schema.Struct({
    exists: Schema.Literal(false),
    size: Schema.optional(Schema.Undefined),
    mtimeMs: Schema.optional(Schema.Undefined),
    contentHash: Schema.optional(Schema.Undefined),
  }),
  Schema.Struct({
    exists: Schema.Literal(true),
    size: FiniteNonNegativeSchema,
    mtimeMs: FiniteNonNegativeSchema,
    contentHash: Schema.optional(
      Schema.Union([Schema.Null, ContentHashSchema]),
    ),
  }),
]);

function isAbsoluteFilePath(value: string): boolean {
  if (!value || /^(?:https?|file):\/\//iu.test(value) || /[\\\/]$/u.test(value))
    return false;
  return path.isAbsolute(value) || path.win32.isAbsolute(value);
}

function stripUnquotedPathPunctuation(value: string): string {
  let stripped = value;
  while (true) {
    const withoutMarks = stripped.replace(/[.,;:!?]+$/u, "");
    if (withoutMarks !== stripped) {
      stripped = withoutMarks;
      continue;
    }
    const closer = stripped.at(-1);
    const opener =
      closer === ")"
        ? "("
        : closer === "]"
          ? "["
          : closer === "}"
            ? "{"
            : undefined;
    if (
      closer === undefined ||
      opener === undefined ||
      stripped.split(closer).length <= stripped.split(opener).length
    )
      return stripped;
    stripped = stripped.slice(0, -1);
  }
}

const GoalFileVerificationSchema = Schema.Struct({
  kind: Schema.Literal("file"),
  path: PersistedPathSchema,
  baseline: GoalFileBaselineSchema,
});

function decodeGoalFileVerification(
  value: unknown,
): GoalFileVerification | undefined {
  const decoded = Option.getOrUndefined(
    Schema.decodeUnknownOption(GoalFileVerificationSchema)(value),
  );
  if (decoded === undefined || !isAbsoluteFilePath(decoded.path))
    return undefined;
  return decoded;
}

const GoalBlockerAuditSchema = Schema.Struct({
  key: BlockerKeySchema,
  streak: Schema.Int,
  lastTurn: Schema.Int,
  evidence: Schema.optional(PersistedEvidenceSchema),
});

function decodeGoalBlockerAudit(
  value: unknown,
  turns: number,
  status: GoalStatus,
): GoalBlockerAudit | undefined {
  const decoded = Option.getOrUndefined(
    Schema.decodeUnknownOption(GoalBlockerAuditSchema)(value),
  );
  if (
    decoded === undefined ||
    decoded.streak < 1 ||
    decoded.streak > 3 ||
    decoded.lastTurn < 1 ||
    decoded.lastTurn > turns
  )
    return undefined;
  if (status === "complete") return undefined;
  return status === "blocked"
    ? decoded.streak === 3
      ? decoded
      : undefined
    : decoded.streak < 3
      ? decoded
      : undefined;
}

export function parseGoalState(value: unknown): GoalState | undefined {
  if (!Predicate.isObject(value)) return undefined;
  const {
    version,
    revision,
    objective,
    status,
    createdAt,
    updatedAt,
    activeMilliseconds,
    activeStartedAt,
    turns,
    blockedAuditStartTurn,
    baselineTokens,
    result,
    resumeAfterManualCompaction,
    blockerAudit,
    verification,
    maxTurns,
    turnPhase,
    turnDecision,
    lastDecision,
    lastContinueReport,
    stopReason,
  } = value;
  if (version !== GOAL_VERSION) return undefined;
  const revisionDecoded = decodeIncrementable(revision);
  if (revisionDecoded === undefined || revisionDecoded < 1) return undefined;
  const objectiveDecoded = Option.getOrUndefined(
    Schema.decodeUnknownOption(ObjectiveSchema)(objective),
  );
  if (objectiveDecoded === undefined) return undefined;
  const statusDecoded = decodeGoalStatus(status);
  if (statusDecoded === undefined) return undefined;
  const createdAtDecoded = decodeNatural(createdAt);
  if (createdAtDecoded === undefined) return undefined;
  const updatedAtDecoded = decodeNatural(updatedAt);
  if (updatedAtDecoded === undefined) return undefined;
  const activeMillisecondsDecoded = decodeIncrementable(activeMilliseconds);
  if (activeMillisecondsDecoded === undefined) return undefined;
  const turnsDecoded = decodeIncrementable(turns);
  if (turnsDecoded === undefined) return undefined;
  const blockedAuditStartTurnDecoded =
    blockedAuditStartTurn === undefined
      ? undefined
      : decodeNatural(blockedAuditStartTurn);
  if (
    blockedAuditStartTurn !== undefined &&
    (blockedAuditStartTurnDecoded === undefined ||
      blockedAuditStartTurnDecoded > turnsDecoded)
  )
    return undefined;
  const baselineTokensDecoded = decodeNatural(baselineTokens);
  if (baselineTokensDecoded === undefined) return undefined;
  const resultDecoded =
    result === undefined
      ? undefined
      : decodePersistedText(PersistedResultSchema, result);
  if (result !== undefined && resultDecoded === undefined) return undefined;
  const verificationDecoded =
    verification === undefined
      ? undefined
      : decodeGoalFileVerification(verification);
  if (verification !== undefined && verificationDecoded === undefined)
    return undefined;
  const maxTurnsDecoded =
    maxTurns === undefined ? undefined : decodeMaxTurns(maxTurns);
  if (maxTurns !== undefined && maxTurnsDecoded === undefined) return undefined;
  if (
    resumeAfterManualCompaction !== undefined &&
    resumeAfterManualCompaction !== true
  )
    return undefined;
  const resumeAfterManualCompactionDecoded: true | undefined =
    resumeAfterManualCompaction === true ? true : undefined;
  const blockerAuditDecoded =
    blockerAudit === undefined
      ? undefined
      : decodeGoalBlockerAudit(blockerAudit, turnsDecoded, statusDecoded);
  if (blockerAudit !== undefined && blockerAuditDecoded === undefined)
    return undefined;
  const turnPhaseDecoded =
    turnPhase === undefined ? undefined : decodeGoalTurnPhase(turnPhase);
  if (turnPhase !== undefined && turnPhaseDecoded === undefined)
    return undefined;
  const pendingDecoded =
    turnDecision === undefined
      ? undefined
      : decodePendingDecision(turnDecision, turnsDecoded);
  if (turnDecision !== undefined && pendingDecoded === undefined)
    return undefined;
  const lastDecisionDecoded =
    lastDecision === undefined
      ? undefined
      : decodeTurnDecision(lastDecision, turnsDecoded);
  if (lastDecision !== undefined && lastDecisionDecoded === undefined)
    return undefined;
  const lastContinueReportDecoded =
    lastContinueReport === undefined
      ? undefined
      : decodeContinueReport(lastContinueReport, turnsDecoded);
  if (
    lastContinueReport !== undefined &&
    lastContinueReportDecoded === undefined
  )
    return undefined;
  const stopReasonDecoded =
    stopReason === undefined
      ? undefined
      : decodePersistedText(PersistedEvidenceSchema, stopReason);
  if (stopReason !== undefined && stopReasonDecoded === undefined)
    return undefined;

  const pending = pendingDecoded;
  if (pending !== undefined && pending.turn !== turnsDecoded) return undefined;
  if (lastDecisionDecoded !== undefined) {
    if (lastDecisionDecoded.kind === "complete") {
      if (statusDecoded !== "complete") return undefined;
      if (
        (lastDecisionDecoded.verification === "file") !==
        (verificationDecoded !== undefined)
      )
        return undefined;
    }
    if (lastDecisionDecoded.kind === "blocked" && statusDecoded !== "blocked")
      return undefined;
  }
  if (pending !== undefined && turnPhaseDecoded !== "authorized")
    return undefined;
  if (turnPhaseDecoded === "authorized" && pending === undefined)
    return undefined;
  if (turnPhaseDecoded === "ready" && pending !== undefined) return undefined;
  if (
    statusDecoded === "complete" &&
    (turnPhaseDecoded !== undefined || pending !== undefined)
  )
    return undefined;
  if (
    statusDecoded === "blocked" &&
    (turnPhaseDecoded !== undefined || pending !== undefined)
  )
    return undefined;
  if (
    statusDecoded === "paused" &&
    turnPhaseDecoded === "ready" &&
    pending !== undefined
  )
    return undefined;
  if (stopReasonDecoded !== undefined && statusDecoded !== "paused")
    return undefined;

  const common: GoalStateCommon = {
    version: GOAL_VERSION,
    revision: revisionDecoded,
    objective: objectiveDecoded.trim(),
    createdAt: createdAtDecoded,
    updatedAt: updatedAtDecoded,
    activeMilliseconds: activeMillisecondsDecoded,
    turns: turnsDecoded,
    blockedAuditStartTurn: blockedAuditStartTurnDecoded ?? 0,
    baselineTokens: baselineTokensDecoded,
    ...(verificationDecoded === undefined
      ? {}
      : { verification: verificationDecoded }),
    ...(maxTurnsDecoded === undefined ? {} : { maxTurns: maxTurnsDecoded }),
    ...(turnPhaseDecoded === undefined ? {} : { turnPhase: turnPhaseDecoded }),
    ...(pending === undefined ? {} : { turnDecision: pending }),
    ...(lastDecisionDecoded === undefined
      ? {}
      : { lastDecision: lastDecisionDecoded }),
    ...(lastContinueReportDecoded === undefined
      ? {}
      : { lastContinueReport: lastContinueReportDecoded }),
    ...(stopReasonDecoded === undefined
      ? {}
      : { stopReason: stopReasonDecoded }),
  };
  switch (statusDecoded) {
    case "active": {
      const activeStartedAtDecoded = decodeNatural(activeStartedAt);
      if (
        activeStartedAtDecoded === undefined ||
        resumeAfterManualCompaction !== undefined
      )
        return undefined;
      return {
        ...common,
        status: statusDecoded,
        activeStartedAt: activeStartedAtDecoded,
        ...(resultDecoded === undefined ? {} : { result: resultDecoded }),
        ...(blockerAuditDecoded === undefined
          ? {}
          : { blockerAudit: blockerAuditDecoded }),
      };
    }
    case "paused":
      if (activeStartedAt !== undefined) return undefined;
      return {
        ...common,
        status: statusDecoded,
        ...(resultDecoded === undefined ? {} : { result: resultDecoded }),
        ...(blockerAuditDecoded === undefined
          ? {}
          : { blockerAudit: blockerAuditDecoded }),
        ...(resumeAfterManualCompactionDecoded === undefined
          ? {}
          : {
              resumeAfterManualCompaction: resumeAfterManualCompactionDecoded,
            }),
      };
    case "blocked":
      if (
        activeStartedAt !== undefined ||
        resumeAfterManualCompaction !== undefined ||
        resultDecoded === undefined
      )
        return undefined;
      return {
        ...common,
        status: statusDecoded,
        result: resultDecoded,
        ...(blockerAuditDecoded === undefined
          ? {}
          : { blockerAudit: blockerAuditDecoded }),
      };
    case "complete":
      if (
        activeStartedAt !== undefined ||
        resumeAfterManualCompaction !== undefined ||
        resultDecoded === undefined ||
        blockerAudit !== undefined
      )
        return undefined;
      return { ...common, status: statusDecoded, result: resultDecoded };
  }
}

class GoalDeliverableChangedError extends Schema.TaggedError<GoalDeliverableChangedError>()(
  "GoalDeliverableChangedError",
  {
    message: Schema.String,
  },
) {}

class GoalFileError extends Schema.TaggedError<GoalFileError>()(
  "GoalFileError",
  {
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

class GoalFileMissingError extends Schema.TaggedError<GoalFileMissingError>()(
  "GoalFileMissingError",
  {},
) {}

class GoalVerificationError extends Schema.TaggedError<GoalVerificationError>()(
  "GoalVerificationError",
  {
    message: Schema.String,
  },
) {}

const GOAL_DELIVERABLE_CHANGED_MESSAGE =
  "Goal deliverable changed while it was being inspected";

function goalFileError(cause: unknown): GoalFileError {
  return new GoalFileError({
    message: cause instanceof Error ? cause.message : String(cause),
    cause,
  });
}

function changedError(): GoalDeliverableChangedError {
  return new GoalDeliverableChangedError({
    message: GOAL_DELIVERABLE_CHANGED_MESSAGE,
  });
}

function sameFile(left: BigIntStats, right: BigIntStats): boolean {
  return (
    sameFileIdentity(left, right) &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs
  );
}

const snapshotHandleEffect = Effect.fnUntraced(function* (
  handle: FileHandle,
): Effect.fn.Return<BigIntStats, GoalFileError> {
  return yield* Effect.tryPromise({
    try: () => handle.stat({ bigint: true }),
    catch: (cause) => goalFileError(cause),
  });
});

function legacyMtimeMs(snapshot: BigIntStats): number {
  const seconds = snapshot.mtimeNs / 1_000_000_000n;
  const nanoseconds = snapshot.mtimeNs % 1_000_000_000n;
  return Number(seconds) * 1_000 + Number(nanoseconds) / 1_000_000;
}

const hashFileEffect = Effect.fnUntraced(function* (
  handle: FileHandle,
  inspected: BigIntStats,
): Effect.fn.Return<string, GoalDeliverableChangedError | GoalFileError> {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(FILE_HASH_CHUNK_SIZE);
  const size = Number(inspected.size);
  let position = 0;
  while (position < size) {
    const length = Math.min(buffer.length, size - position);
    const { bytesRead } = yield* Effect.tryPromise({
      try: () => handle.read(buffer, 0, length, position),
      catch: (cause) => goalFileError(cause),
    });
    if (bytesRead === 0) return yield* changedError();
    hash.update(buffer.subarray(0, bytesRead));
    position += bytesRead;
  }
  const currentSnapshot = yield* snapshotHandleEffect(handle);
  if (!sameFile(inspected, currentSnapshot)) {
    return yield* changedError();
  }
  return hash.digest("hex");
});

const captureGoalFileBaselineEffect = Effect.fnUntraced(function* (
  filePath: string,
): Effect.fn.Return<
  GoalFileBaseline,
  GoalDeliverableChangedError | GoalFileError
> {
  const inspected: BigIntStats | undefined = yield* Effect.tryPromise({
    try: () => lstat(filePath, { bigint: true }),
    catch: (cause) =>
      hasErrorCode(cause, "ENOENT")
        ? new GoalFileMissingError({})
        : goalFileError(cause),
  }).pipe(
    Effect.catchTag("GoalFileMissingError", () => Effect.succeed(undefined)),
  );
  if (inspected === undefined) return { exists: false };
  const size = Number(inspected.size);
  const baseline = {
    exists: true as const,
    size,
    mtimeMs: legacyMtimeMs(inspected),
  };
  if (!inspected.isFile() || size > FILE_HASH_LIMIT) return baseline;

  return yield* Effect.acquireUseRelease(
    Effect.tryPromise({
      try: () => open(filePath, "r"),
      catch: (cause) => goalFileError(cause),
    }),
    (handle) =>
      Effect.gen(function* () {
        const openedSnapshot = yield* snapshotHandleEffect(handle);
        if (!sameFile(inspected, openedSnapshot)) {
          return yield* changedError();
        }
        const contentHash = yield* hashFileEffect(handle, inspected);
        return { ...baseline, contentHash };
      }),
    (handle) =>
      Effect.tryPromise({
        try: () => handle.close(),
        catch: (cause) => cause,
      }).pipe(Effect.orDie),
  ).pipe(
    Effect.catchTag("GoalFileError", () =>
      Effect.succeed({ ...baseline, contentHash: null }),
    ),
  );
});

const GOAL_URL_PATTERN = /(?:https?|file):\/\/[^\s"'`]+/giu;
const GOAL_QUOTED_PATTERN = /`([^`\r\n]+)`|"([^"\r\n]+)"|'([^'\r\n]+)'/gu;
const GOAL_ABSOLUTE_PATTERN =
  /(?:^|[\s"'`(\[{,;])([A-Za-z]:[\\/][^\s,;'"`]+|\/[^\s,;'"`]+)/gu;
const GOAL_LIST_FILE_PATTERN =
  /(?:\band\b|\bor\b|\bplus\b|\balong\s+with\b|[,;&+])\s*(?:`([^`\r\n]+)`|"([^"\r\n]+)"|'([^'\r\n]+)'|((?:\.{1,2}[\\/])*[A-Za-z0-9_][A-Za-z0-9_.-]*(?:[\\/][A-Za-z0-9_.-]+)*\.[A-Za-z0-9]{1,12})\b|(Makefile|Dockerfile|\.gitignore)\b)/giu;
const GOAL_RELATIVE_FILE_PATTERN =
  /(?:^|[\s"'`(\[{,;])((?:\.{1,2}[\\/])*[A-Za-z0-9_][A-Za-z0-9_.-]*(?:[\\/][A-Za-z0-9_.-]+)*\.[A-Za-z0-9]{1,12})\b/gu;

function isQuotedGoalFileMention(raw: string): boolean {
  const value = raw.trim();
  if (
    !value ||
    /\p{Cc}/u.test(value) ||
    /^(?:https?|file):\/\//iu.test(value) ||
    /[\\/]$/u.test(value)
  )
    return false;
  return /[\/\\.:]/u.test(value);
}

function isPathShapedGoalCandidate(raw: string): boolean {
  if (/\p{Cc}/u.test(raw)) return false;
  const value = raw.trim();
  if (!value || /[\\\/]$/u.test(value)) return false;
  if (path.isAbsolute(value) || path.win32.isAbsolute(value)) return true;
  if (URL.canParse(value)) return false;
  return (
    /[\\\/]/u.test(value) ||
    (value.startsWith(".") && value !== "." && value !== "..") ||
    /\.[A-Za-z0-9]{1,12}$/u.test(value)
  );
}

function goalPathIdentity(filePath: string): string {
  const nativePath = filePath.replaceAll("/", "\\");
  const normalized = nativePath.split(path.sep).includes("..")
    ? nativePath
    : path.normalize(nativePath);
  return normalized.toLowerCase();
}

function absoluteGoalFilePath(value: string, cwd: string): string {
  if (path.isAbsolute(value) || path.win32.isAbsolute(value)) return value;
  const nativePath = value.replaceAll("/", "\\");
  return nativePath.split(path.sep).includes("..")
    ? `${path.resolve(cwd)}${path.sep}${nativePath}`
    : path.resolve(cwd, value);
}

function normalizeGoalFileMention(
  raw: string,
  cwd: string,
  quoted = false,
): string | undefined {
  const trimmed = raw.trim();
  const value = quoted ? trimmed : stripUnquotedPathPunctuation(trimmed);
  if (!value || /\p{Cc}/u.test(value) || (!quoted && /\s/u.test(value)))
    return undefined;
  const absolute = absoluteGoalFilePath(value, cwd);
  if (!isAbsoluteFilePath(absolute)) return undefined;
  return goalPathIdentity(absolute);
}

const GOAL_VERSION_PROSE_PATTERN =
  /(?<![A-Za-z0-9_.\\/-])version\s+\d+(?:\.\d+)+(?=$|[\s,;:!?)\]}]|\.(?=$|[\s,;:!?)\]}]))/giu;
const GOAL_NODE_JS_PROSE_PATTERN =
  /(?<![A-Za-z0-9_.\\/-])for\s+Node\.js(?!\s+compatibility\.[A-Za-z0-9])(?=$|[\s,;:!?)\]}]|\.(?=$|[\s,;:!?)\]}]))|(?<![A-Za-z0-9_.\\/-])Node\.js\s+compatibility(?=$|[\s,;:!?)\]}]|\.(?=$|[\s,;:!?)\]}]))/giu;

function countGoalTargetFiles(
  objective: string,
  cwd: string,
  target: string,
  targetQuoted: boolean,
): number {
  const source = objective.replace(GOAL_URL_PATTERN, " ");
  const prose = source
    .replace(GOAL_QUOTED_PATTERN, " ")
    .replace(GOAL_VERSION_PROSE_PATTERN, " ")
    .replace(GOAL_NODE_JS_PROSE_PATTERN, " ");
  const mentions = new Set<string>();
  const add = (raw: string, quoted = false): void => {
    const normalized = normalizeGoalFileMention(raw, cwd, quoted);
    if (normalized) mentions.add(normalized);
  };
  add(target, targetQuoted);
  for (const match of source.matchAll(GOAL_QUOTED_PATTERN)) {
    const raw = match[1] ?? match[2] ?? match[3] ?? "";
    if (isQuotedGoalFileMention(raw)) add(raw, true);
  }
  for (const match of source.matchAll(GOAL_LIST_FILE_PATTERN)) {
    const quoted = match[1] ?? match[2] ?? match[3];
    if (quoted !== undefined) add(quoted, true);
  }
  for (const match of prose.matchAll(GOAL_ABSOLUTE_PATTERN)) {
    if (match[1]) add(stripUnquotedPathPunctuation(match[1].trim()));
  }
  for (const match of prose.matchAll(GOAL_LIST_FILE_PATTERN)) {
    if (match[4]) add(match[4]);
    if (match[5]) add(match[5]);
  }
  for (const match of prose.matchAll(GOAL_RELATIVE_FILE_PATTERN)) {
    if (match[1]) add(match[1]);
  }
  return mentions.size;
}

export const inferGoalVerificationEffect = Effect.fn(
  "goal-state.inferGoalVerification",
)(function* (
  objective: string,
  cwd: string,
): Effect.fn.Return<
  GoalFileVerification | undefined,
  GoalDeliverableChangedError | GoalFileError
> {
  const candidates: Array<{ raw: string; quoted: boolean }> = [];
  const destination =
    /\b(?:create|write|save|generate)\b[^\r\n]{0,160}?\b(?:file|document|markdown|report|spreadsheet|presentation|image)\b\s+(?:to|at|as|destination(?:\s+is)?|output(?:\s+(?:to|at))?)\b\s*(?:`([^`\r\n]+)`|"([^"\r\n]+)"|'([^'\r\n]+)'|([A-Za-z]:\\[^\s,;]+|\/[^\s,;]+))/giu;
  for (const match of objective.matchAll(destination)) {
    const quoted = match[1] ?? match[2] ?? match[3];
    candidates.push({
      raw:
        quoted !== undefined
          ? quoted
          : stripUnquotedPathPunctuation((match[4] ?? "").trim()),
      quoted: quoted !== undefined,
    });
  }
  const direct =
    /\b(?:create|update|edit|fix|refactor|migrate)\s+(`([^`\r\n]+)`|"([^"\r\n]+)"|'([^'\r\n]+)')/giu;
  for (const match of objective.matchAll(direct)) {
    const quoted = match[2] ?? match[3] ?? match[4];
    if (quoted !== undefined) candidates.push({ raw: quoted, quoted: true });
  }
  const operands = new Set<string>();
  const resolved = new Map<string, { filePath: string; quoted: boolean }>();
  for (const candidate of candidates) {
    const value = candidate.raw.trim();
    if (!value || /\p{Cc}/u.test(value)) continue;
    const alreadyAbsolute =
      path.isAbsolute(value) || path.win32.isAbsolute(value);
    if (!alreadyAbsolute && URL.canParse(value)) continue;
    const absolute = absoluteGoalFilePath(value, cwd);
    const identity = goalPathIdentity(absolute);
    operands.add(identity);
    if (
      !isPathShapedGoalCandidate(candidate.raw) ||
      !isAbsoluteFilePath(absolute)
    )
      continue;
    const existing = resolved.get(identity);
    resolved.set(identity, {
      filePath: existing?.filePath ?? absolute,
      quoted: candidate.quoted || existing?.quoted === true,
    });
  }
  if (operands.size !== 1 || resolved.size !== 1) return undefined;
  const target = resolved.values().next().value;
  if (
    target === undefined ||
    countGoalTargetFiles(objective, cwd, target.filePath, target.quoted) > 1
  )
    return undefined;
  return {
    kind: "file",
    path: target.filePath,
    baseline: yield* captureGoalFileBaselineEffect(target.filePath),
  };
});

export const verifyGoalDeliverableEffect = Effect.fn(
  "goal-state.verifyGoalDeliverable",
)(function* (verification: GoalFileVerification) {
  const notRegularMessage = `Goal deliverable is not a regular file at the required path: ${verification.path}`;
  const cannotVerifyMessage = `Goal deliverable content cannot be verified: ${verification.path}`;
  const notChangedMessage = `Goal deliverable has not changed since the goal started: ${verification.path}`;
  const artifact = yield* Effect.tryPromise({
    try: () => lstat(verification.path),
    catch: () => new GoalVerificationError({ message: notRegularMessage }),
  });
  if (!artifact.isFile()) {
    return yield* new GoalVerificationError({ message: notRegularMessage });
  }
  if (!verification.baseline.exists) return;
  if (verification.baseline.contentHash === null) {
    return yield* new GoalVerificationError({
      message: cannotVerifyMessage,
    });
  }
  if (verification.baseline.contentHash !== undefined) {
    const current = yield* captureGoalFileBaselineEffect(verification.path);
    if (!current.exists || current.contentHash === null) {
      return yield* new GoalVerificationError({
        message: cannotVerifyMessage,
      });
    }
    if (current.contentHash === verification.baseline.contentHash) {
      return yield* new GoalVerificationError({ message: notChangedMessage });
    }
  }
  if (
    verification.baseline.contentHash === undefined &&
    artifact.size === verification.baseline.size &&
    artifact.mtimeMs === verification.baseline.mtimeMs
  ) {
    return yield* new GoalVerificationError({ message: notChangedMessage });
  }
});

export function boundGoalText(
  value: string,
  limit = GOAL_EVIDENCE_LIMIT,
): string {
  let remaining = limit;
  let bounded = "";
  for (const { segment } of graphemeSegmenter.segment(
    safeTerminalText(value).trim(),
  )) {
    remaining -= codePointCount(segment);
    if (remaining < 0) break;
    bounded += segment;
  }
  return bounded.trimEnd();
}

export function validateGoalObjective(input: string): string | undefined {
  const objective = input.trim();
  if (!objective || safeTerminalText(objective) !== objective) return undefined;
  return codePointCount(objective) <= GOAL_OBJECTIVE_LIMIT
    ? objective
    : undefined;
}

export function goalElapsedMilliseconds(state: GoalState, now: number): number {
  const activeInterval =
    state.status === "active" ? Math.max(0, now - state.activeStartedAt) : 0;
  return addGoalMilliseconds(state.activeMilliseconds, activeInterval);
}

function commonGoalState(state: GoalState): GoalStateCommon {
  return {
    version: state.version,
    revision: state.revision,
    objective: state.objective,
    createdAt: state.createdAt,
    updatedAt: state.updatedAt,
    activeMilliseconds: state.activeMilliseconds,
    turns: state.turns,
    blockedAuditStartTurn: state.blockedAuditStartTurn,
    baselineTokens: state.baselineTokens,
    ...(state.verification === undefined
      ? {}
      : { verification: state.verification }),
    ...(state.maxTurns === undefined ? {} : { maxTurns: state.maxTurns }),
    ...(state.turnPhase === undefined ? {} : { turnPhase: state.turnPhase }),
    ...(state.turnDecision === undefined
      ? {}
      : { turnDecision: state.turnDecision }),
    ...(state.lastDecision === undefined
      ? {}
      : { lastDecision: state.lastDecision }),
    ...(state.lastContinueReport === undefined
      ? {}
      : { lastContinueReport: state.lastContinueReport }),
    ...(state.status === "paused" && state.stopReason !== undefined
      ? { stopReason: state.stopReason }
      : {}),
  };
}

function stopGoalClock(state: GoalState, now: number): GoalStateCommon {
  const common = commonGoalState(state);
  return state.status === "active"
    ? {
        ...common,
        activeMilliseconds: addGoalMilliseconds(
          common.activeMilliseconds,
          Math.max(0, now - state.activeStartedAt),
        ),
      }
    : common;
}

export function createNewGoalState(
  objective: string,
  baselineTokens: number,
  verification: GoalFileVerification | undefined,
  now: number,
  controls: { maxTurns?: number } = {},
): GoalState {
  return {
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
    ...(verification === undefined ? {} : { verification }),
    ...(controls.maxTurns === undefined ? {} : { maxTurns: controls.maxTurns }),
  };
}

function nextRevision(current: { revision: number }): number {
  if (decodeIncrementable(current.revision) === undefined) {
    throw new Error("Goal revision cannot advance safely");
  }
  return current.revision + 1;
}

export function beginGoalTurnState(
  current: Extract<GoalState, { status: "active" }>,
  now: number,
): Extract<GoalState, { status: "active" }> {
  if (decodeIncrementable(current.turns) === undefined)
    throw new Error("Goal turn counter cannot advance safely");
  const {
    turnDecision: _decision,
    turnPhase: _phase,
    ...withoutPending
  } = current;
  return {
    ...withoutPending,
    revision: nextRevision(current),
    turns: current.turns + 1,
    updatedAt: now,
    turnPhase: "in-flight",
    ...(current.turnDecision === undefined
      ? {}
      : { lastDecision: current.turnDecision }),
  };
}

export function checkpointActiveGoalState(
  current: Extract<GoalState, { status: "active" }>,
  now: number,
): GoalState {
  return {
    ...stopGoalClock(current, now),
    revision: nextRevision(current),
    status: "active",
    updatedAt: now,
    activeStartedAt: now,
    ...(current.result === undefined ? {} : { result: current.result }),
    ...(current.blockerAudit === undefined
      ? {}
      : { blockerAudit: current.blockerAudit }),
  };
}

export function pauseGoalState(
  current: GoalState,
  result: string | undefined,
  now: number,
  hold?: GoalTurnHold,
): GoalState {
  const common = stopGoalClock(current, now);
  const {
    turnDecision: _decision,
    turnPhase: _phase,
    ...withoutPending
  } = common;
  return {
    ...withoutPending,
    status: "paused",
    turnPhase: hold ? current.turnPhase : "ready",
    ...(hold && current.turnDecision !== undefined
      ? { turnDecision: current.turnDecision }
      : {}),
    ...(result === undefined ? {} : { result }),
    ...(result === undefined ? {} : { stopReason: boundGoalText(result) }),
    ...(current.blockerAudit === undefined
      ? {}
      : { blockerAudit: current.blockerAudit }),
    ...(hold === "manual-compaction"
      ? { resumeAfterManualCompaction: true as const }
      : {}),
  };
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
  verification: GoalFileVerification | undefined,
  now: number,
  keepManualRecovery = false,
): GoalState {
  if (current.status !== "active" && current.status !== "paused") {
    throw new Error("Only an active or paused goal can be edited");
  }
  const common: GoalStateCommon = {
    version: current.version,
    revision: nextRevision(current),
    objective,
    createdAt: current.createdAt,
    updatedAt: now,
    activeMilliseconds: current.activeMilliseconds,
    turns: current.turns,
    blockedAuditStartTurn: current.turns,
    baselineTokens: current.baselineTokens,
    turnPhase: "ready",
    ...(current.maxTurns === undefined ? {} : { maxTurns: current.maxTurns }),
    ...(verification === undefined ? {} : { verification }),
  };
  return current.status === "active"
    ? {
        ...common,
        status: "active",
        activeStartedAt: current.activeStartedAt,
        ...(current.result === undefined ? {} : { result: current.result }),
      }
    : {
        ...common,
        status: "paused",
        ...(current.result === undefined ? {} : { result: current.result }),
        ...(keepManualRecovery && current.resumeAfterManualCompaction === true
          ? { resumeAfterManualCompaction: true }
          : {}),
      };
}

export function transitionGoalState(
  current: GoalState,
  status: GoalStatus,
  result: string | undefined,
  options: GoalTransitionOptions,
  now: number,
): GoalState {
  const stopped = stopGoalClock(current, now);
  const common: GoalStateCommon = {
    ...stopped,
    revision: nextRevision(stopped),
    updatedAt: now,
    blockedAuditStartTurn: options.resetBlockedAudit
      ? stopped.turns
      : stopped.blockedAuditStartTurn,
  };
  const blockerAudit = options.resetBlockedAudit
    ? undefined
    : (options.blockerAudit ?? current.blockerAudit);
  const pending =
    options.resume === "next-turn" ? current.turnDecision : undefined;
  const {
    turnDecision: _decision,
    turnPhase: _phase,
    stopReason: _stopReason,
    ...withoutPending
  } = common;
  switch (status) {
    case "active":
      return {
        ...withoutPending,
        ...(current.status === "blocked" ? { lastDecision: undefined } : {}),
        status,
        activeStartedAt: now,
        turnPhase:
          pending !== undefined
            ? "authorized"
            : options.resume === "same-turn"
              ? "in-flight"
              : "ready",
        ...(options.maxTurns === undefined
          ? {}
          : { maxTurns: options.maxTurns }),
        ...(pending === undefined ? {} : { turnDecision: pending }),
        ...(blockerAudit === undefined ? {} : { blockerAudit }),
      };
    case "paused":
      return {
        ...withoutPending,
        status,
        turnPhase: options.hold ? current.turnPhase : "ready",
        ...(options.hold && current.turnDecision !== undefined
          ? { turnDecision: current.turnDecision }
          : {}),
        ...(result === undefined
          ? {}
          : { result, stopReason: boundGoalText(result) }),
        ...(blockerAudit === undefined ? {} : { blockerAudit }),
        ...(options.hold === "manual-compaction"
          ? { resumeAfterManualCompaction: true }
          : {}),
      };
    case "blocked":
      if (result === undefined)
        throw new Error("A blocked goal requires a result");
      return {
        ...withoutPending,
        status,
        result,
        ...(options.decision === undefined
          ? {}
          : { lastDecision: options.decision }),
        ...(blockerAudit === undefined ? {} : { blockerAudit }),
      };
    case "complete":
      if (result === undefined)
        throw new Error("A complete goal requires a result");
      return {
        ...withoutPending,
        status,
        result,
        ...(options.decision === undefined
          ? {}
          : { lastDecision: options.decision }),
      };
  }
}
