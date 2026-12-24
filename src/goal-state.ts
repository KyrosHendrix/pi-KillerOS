import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { lstat, open, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { Effect, Option, Schema } from "./effect.ts";
import { sameFileIdentity } from "./file-identity.ts";
import type {
  GoalBlockerAudit,
  GoalFileBaseline,
  GoalFileVerification,
  GoalPendingDecision,
  GoalState,
  GoalStateCommon,
  GoalStatus,
  GoalTurnDecision,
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

const IncrementableNaturalSchema = Schema.Natural.check(
  Schema.isLessThan(Number.MAX_SAFE_INTEGER),
);
const PositiveIntSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
const FiniteNonNegativeSchema = Schema.Finite.check(
  Schema.isGreaterThanOrEqualTo(0),
);
const BlockerKeySchema = Schema.String.check(
  Schema.isPattern(GOAL_BLOCKER_KEY_PATTERN),
);
const ContentHashSchema = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{64}$/u),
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
  }),
]);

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

const URL_PREFIX_PATTERN = /^(?:https?|file):\/\//iu;
const TRAILING_SEPARATOR_PATTERN = /[\\/]$/u;
const CONTROL_CHARACTER_PATTERN = /\p{Cc}/u;
const CLOSING_BRACKETS = new Map([
  [")", "("],
  ["]", "["],
  ["}", "{"],
]);

function isAbsoluteFilePath(value: string): boolean {
  return (
    path.win32.isAbsolute(value) &&
    !URL_PREFIX_PATTERN.test(value) &&
    !TRAILING_SEPARATOR_PATTERN.test(value)
  );
}

function stripUnquotedPathPunctuation(value: string): string {
  let stripped = value;
  while (true) {
    stripped = stripped.replace(/[.,;:!?]+$/u, "");
    const closer = stripped.at(-1);
    if (closer === undefined) return stripped;
    const opener = CLOSING_BRACKETS.get(closer);
    if (
      opener === undefined ||
      stripped.split(closer).length <= stripped.split(opener).length
    )
      return stripped;
    stripped = stripped.slice(0, -1);
  }
}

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
  verification: Schema.optional(
    Schema.Struct({
      kind: Schema.Literal("file"),
      path: persistedTextSchema(GOAL_OBJECTIVE_LIMIT).check(
        Schema.makeFilter<string>(isAbsoluteFilePath),
      ),
      baseline: GoalFileBaselineSchema,
    }),
  ),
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
        (saved.verification !== undefined)
    );
  return true;
}

export function parseGoalState(value: unknown): GoalState | undefined {
  const saved = Option.getOrUndefined(decodeSavedGoal(value));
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

class GoalVerificationError extends Schema.TaggedError<GoalVerificationError>()(
  "GoalVerificationError",
  {
    message: Schema.String,
  },
) {}

function goalFileError(cause: unknown): GoalFileError {
  return new GoalFileError({
    message: cause instanceof Error ? cause.message : String(cause),
    cause,
  });
}

function changedError(): GoalDeliverableChangedError {
  return new GoalDeliverableChangedError({
    message: "Goal deliverable changed while it was being inspected",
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
    catch: goalFileError,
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
      catch: goalFileError,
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

const inspectGoalFileEffect = Effect.fnUntraced(function* (
  filePath: string,
): Effect.fn.Return<BigIntStats | undefined, GoalFileError> {
  return yield* Effect.tryPromise({
    try: () => lstat(filePath, { bigint: true }),
    catch: goalFileError,
  }).pipe(
    Effect.catchTag("GoalFileError", (error) =>
      ["ENOENT", "ENOTDIR", "ENAMETOOLONG"].some((code) =>
        hasErrorCode(error.cause, code),
      )
        ? Effect.succeed(undefined)
        : Effect.fail(error),
    ),
  );
});

const captureGoalFileBaselineEffect = Effect.fnUntraced(function* (
  filePath: string,
  inspected: BigIntStats | undefined,
): Effect.fn.Return<
  GoalFileBaseline,
  GoalDeliverableChangedError | GoalFileError
> {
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
      catch: goalFileError,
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

const GOAL_DESTINATION_PATTERN =
  /\b(?:create|write|save|generate)\b[^\r\n]{0,160}?\b(?:file|document|markdown|report|spreadsheet|presentation|image)\b\s+(?:to|at|as|destination(?:\s+is)?|output(?:\s+(?:to|at))?)\b\s*(?:`([^`\r\n]+)`|"([^"\r\n]+)"|'([^'\r\n]+)'|([A-Za-z]:\\[^\s,;]+|\/[^\s,;]+))/giu;
const GOAL_DIRECT_PATTERN =
  /\b(?:create\s*,?\s*(?:or|and|\/)\s*)?(?:create|update|edit|fix|refactor|migrate)\s+(?:`([^`\r\n]+)`|"([^"\r\n]+)"|'([^'\r\n]+)')/giu;

const GOAL_NEW_FILE_PATTERN =
  /(?:^|[\\/])(?:[^\\/]*\.(?=[^\\/.]*[a-z])[a-z0-9]{1,12}|\.[^\\/]+|bin[\\/][^\\/]+)$/iu;
const GOAL_NAMED_FILE_PATTERN =
  /(?:^|[\\/])(?:Makefile|Dockerfile|LICENSE|NOTICE|README|CHANGELOG|CODEOWNERS|(?:pre|post|commit|prepare-commit)-(?:commit|push|merge|checkout|rebase|rewrite|receive|msg))$/iu;
const GOAL_CODE_SYMBOL_PATTERN = /^[\w$]+(?:\.[\w$]+)+(?:\(\))?$/u;
const GOAL_FILE_EXTENSION_PATTERN =
  /\.(?:[cm]?[jt]sx?|json[5cl]?|md|mdx|txt|rst|adoc|log|csv|tsv|ya?ml|toml|ini|cfg|conf|config|env|properties|lock|xml|xsl|xsd|html?|css|s[ac]ss|less|vue|svelte|astro|py|pyi|ipynb|rb|php|go|rs|java|kts?|swift|dart|lua|pl|r|jl|scala|clj|exs?|erl|hs|zig|cs|fs|vb|csproj|sln|c|h|cc|cpp|cxx|hpp|m|mm|asm|wasm|sh|bash|zsh|fish|ps[dm]?1|bat|cmd|reg|exe|dll|sql|db|sqlite|prisma|graphql|gql|proto|tf|tfvars|hcl|nix|svg|png|jpe?g|gif|webp|avif|ico|bmp|tiff?|psd|mp[34]|wav|ogg|webm|mov|woff2?|ttf|otf|pdf|docx?|xlsx?|pptx?|odt|rtf|epub|tex|bib|zip|tar|t?gz|7z|patch|diff|snap|pem|crt|tmpl|tpl|hbs|ejs|bak|tmp)$/iu;
const GOAL_CREATE_IF_MISSING_PATTERN =
  /(?:^|[.,;(]\s*|\bor\s+)creat(?:e|ing)\s+(?:it|(?:the|this|that)\s+file|if|when)\b/iu;
const GOAL_GIT_REF_PATTERN = /^\s+(?:branch|tag)\b/iu;
const GOAL_FILE_NOUN_PATTERN = /^\s+(?:file|script|executable|binary)\b/iu;

function quotedText(match: RegExpExecArray): string | undefined {
  return match[1] ?? match[2] ?? match[3];
}

function isQuotedGoalFileMention(raw: string): boolean {
  const value = raw.trim();
  return (
    /[\\/.:]/u.test(value) &&
    !URL_PREFIX_PATTERN.test(value) &&
    !TRAILING_SEPARATOR_PATTERN.test(value)
  );
}

function isGoalCodeSymbol(value: string): boolean {
  return (
    GOAL_CODE_SYMBOL_PATTERN.test(value) &&
    !GOAL_FILE_EXTENSION_PATTERN.test(value)
  );
}

function isNewGoalFile(value: string, following: string): boolean {
  if (GOAL_FILE_NOUN_PATTERN.test(following)) return true;
  if (GOAL_GIT_REF_PATTERN.test(following)) return false;
  return (
    GOAL_NAMED_FILE_PATTERN.test(value) ||
    (GOAL_NEW_FILE_PATTERN.test(value) && !isGoalCodeSymbol(value))
  );
}

function isPathShapedGoalCandidate(value: string): boolean {
  if (TRAILING_SEPARATOR_PATTERN.test(value)) return false;
  return (
    /[\\/]/u.test(value) ||
    (value.startsWith(".") && value !== "." && value !== "..") ||
    /\.[A-Za-z0-9]{1,12}$/u.test(value) ||
    GOAL_NAMED_FILE_PATTERN.test(value)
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
  if (path.win32.isAbsolute(value)) return value;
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
  if (
    !value ||
    CONTROL_CHARACTER_PATTERN.test(value) ||
    (!quoted && /\s/u.test(value))
  )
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
  otherText: ReadonlySet<string>,
): number {
  const source = objective.replace(GOAL_URL_PATTERN, " ");
  const prose = source
    .replace(GOAL_QUOTED_PATTERN, " ")
    .replace(GOAL_VERSION_PROSE_PATTERN, " ")
    .replace(GOAL_NODE_JS_PROSE_PATTERN, " ");
  const mentions = new Set<string>();
  const add = (raw: string, quoted = false): void => {
    const normalized = normalizeGoalFileMention(raw, cwd, quoted);
    if (
      normalized &&
      !otherText.has(normalized) &&
      !isGoalCodeSymbol(raw.trim())
    )
      mentions.add(normalized);
  };
  add(target, targetQuoted);
  mentions.add(goalPathIdentity(target));
  for (const match of source.matchAll(GOAL_QUOTED_PATTERN)) {
    const quoted = quotedText(match);
    if (quoted !== undefined && isQuotedGoalFileMention(quoted))
      add(quoted, true);
  }
  for (const match of source.matchAll(GOAL_LIST_FILE_PATTERN)) {
    const quoted = quotedText(match);
    if (quoted !== undefined) add(quoted, true);
  }
  for (const match of prose.matchAll(GOAL_ABSOLUTE_PATTERN)) {
    if (match[1]) add(match[1]);
  }
  for (const match of prose.matchAll(GOAL_LIST_FILE_PATTERN)) {
    const raw = match[4] ?? match[5];
    if (raw !== undefined) add(raw);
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
  const candidates: Array<{
    raw: string;
    quoted: boolean;
    destination: boolean;
    mayBeMissing: boolean;
  }> = [];
  for (const match of objective.matchAll(GOAL_DESTINATION_PATTERN)) {
    const quoted = quotedText(match);
    candidates.push({
      raw: quoted ?? stripUnquotedPathPunctuation(match[4] ?? ""),
      quoted: quoted !== undefined,
      destination: true,
      mayBeMissing: true,
    });
  }
  for (const match of objective.matchAll(GOAL_DIRECT_PATTERN)) {
    const quoted = quotedText(match);
    if (quoted !== undefined)
      candidates.push({
        raw: quoted,
        quoted: true,
        destination: false,
        mayBeMissing:
          isNewGoalFile(
            quoted.trim(),
            objective.slice(match.index + match[0].length),
          ) &&
          (/^create/iu.test(match[0]) ||
            GOAL_CREATE_IF_MISSING_PATTERN.test(objective)),
      });
  }
  const operands = new Set<string>();
  const otherText = new Set<string>();
  const resolved = new Map<
    string,
    {
      filePath: string;
      quoted: boolean;
      destination: boolean;
      mayBeMissing: boolean;
    }
  >();
  for (const candidate of candidates) {
    const value = candidate.raw.trim();
    if (
      !value ||
      CONTROL_CHARACTER_PATTERN.test(value) ||
      (!path.win32.isAbsolute(value) && URL.canParse(value))
    )
      continue;
    const absolute = absoluteGoalFilePath(value, cwd);
    const identity = goalPathIdentity(absolute);
    if (
      candidates.length > 1 &&
      !candidate.destination &&
      !candidate.mayBeMissing
    ) {
      const isFile = yield* inspectGoalFileEffect(absolute).pipe(
        Effect.map((inspected) => inspected?.isFile() === true),
        Effect.catchTag("GoalFileError", () => Effect.succeed(true)),
      );
      if (!isFile) {
        otherText.add(identity);
        continue;
      }
    }
    operands.add(identity);
    if (!isPathShapedGoalCandidate(value) || !isAbsoluteFilePath(absolute))
      continue;
    const existing = resolved.get(identity);
    resolved.set(identity, {
      filePath: existing?.filePath ?? absolute,
      quoted: candidate.quoted || existing?.quoted === true,
      destination: candidate.destination || existing?.destination === true,
      mayBeMissing: candidate.mayBeMissing || existing?.mayBeMissing === true,
    });
  }
  if (operands.size !== 1 || resolved.size !== 1) return undefined;
  const [target] = resolved.values();
  if (
    target === undefined ||
    countGoalTargetFiles(
      objective,
      cwd,
      target.filePath,
      target.quoted,
      otherText,
    ) > 1
  )
    return undefined;
  const { filePath } = target;
  const baseline = yield* Effect.gen(function* () {
    const inspected = yield* inspectGoalFileEffect(filePath);
    const isDeliverable =
      target.destination ||
      (inspected === undefined ? target.mayBeMissing : inspected.isFile());
    if (!isDeliverable) return undefined;
    return yield* captureGoalFileBaselineEffect(filePath, inspected);
  }).pipe(
    Effect.catchTag("GoalFileError", ({ message, cause }) =>
      Effect.fail(
        new GoalFileError({
          message: `The goal's file could not be read: ${filePath}. Close any program that is using it or check its permissions, then try again. ${message}`,
          cause,
        }),
      ),
    ),
  );
  return baseline && { kind: "file", path: filePath, baseline };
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
  const { baseline } = verification;
  if (!baseline.exists) return;
  if (baseline.contentHash === null) {
    return yield* new GoalVerificationError({ message: cannotVerifyMessage });
  }
  if (baseline.contentHash === undefined) {
    if (
      artifact.size === baseline.size &&
      artifact.mtimeMs === baseline.mtimeMs
    ) {
      return yield* new GoalVerificationError({ message: notChangedMessage });
    }
    return;
  }
  const current = yield* inspectGoalFileEffect(verification.path).pipe(
    Effect.flatMap((inspected) =>
      captureGoalFileBaselineEffect(verification.path, inspected),
    ),
    Effect.catchTag("GoalFileError", () =>
      Effect.fail(new GoalVerificationError({ message: cannotVerifyMessage })),
    ),
  );
  if (!current.exists) {
    return yield* new GoalVerificationError({ message: cannotVerifyMessage });
  }
  if (current.contentHash === baseline.contentHash) {
    return yield* new GoalVerificationError({ message: notChangedMessage });
  }
});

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
  verification: GoalFileVerification | undefined,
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
    verification,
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
  verification: GoalFileVerification | undefined,
  now: number,
  keepManualRecovery = false,
): GoalState {
  if (current.status !== "active" && current.status !== "paused") {
    throw new Error("Only an active or paused goal can be edited");
  }
  const previous = current.verification;
  const keepsBaseline =
    previous !== undefined &&
    verification !== undefined &&
    goalPathIdentity(previous.path) === goalPathIdentity(verification.path) &&
    !(previous.baseline.exists && previous.baseline.contentHash === null);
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
    verification: keepsBaseline ? previous : verification,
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
