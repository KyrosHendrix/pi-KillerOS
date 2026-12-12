import { randomUUID } from "node:crypto";
import {
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { Cause, Clock, Effect, Exit, Option, Schema, type Scope } from "effect";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { errorMessage, hasErrorCode } from "./errors.ts";

export type KillerosSettings = Record<string, unknown>;
type KillerosSettingsUpdate =
  | Readonly<Record<string, unknown>>
  | ((
      current: Readonly<KillerosSettings>,
    ) => Readonly<Record<string, unknown>>);

export class SettingsOperationError extends Schema.TaggedError<SettingsOperationError>()(
  "SettingsOperationError",
  {
    path: Schema.String,
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

export class SettingsShapeError extends Schema.TaggedError<SettingsShapeError>()(
  "SettingsShapeError",
  {
    path: Schema.String,
    message: Schema.String,
  },
) {}

export class SettingsLockTimeoutError extends Schema.TaggedError<SettingsLockTimeoutError>()(
  "SettingsLockTimeoutError",
  {
    lockPath: Schema.String,
    message: Schema.String,
  },
) {}

export type SettingsFailure =
  | SettingsOperationError
  | SettingsShapeError
  | SettingsLockTimeoutError;

interface KillerosSettingsStore {
  load(): KillerosSettings;
  loadEffect(): Effect.Effect<KillerosSettings, SettingsFailure>;
  update(patch: KillerosSettingsUpdate): void;
  updateEffect(
    patch: KillerosSettingsUpdate,
  ): Effect.Effect<void, SettingsFailure>;
}

const settingsRecordSchema = Schema.Record(Schema.String, Schema.Unknown);
const lockOwnerSchema = Schema.Struct({
  pid: Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0)),
});

function settingsOperationError(
  path: string,
  cause: unknown,
): SettingsOperationError {
  return new SettingsOperationError({
    path,
    message: errorMessage(cause),
    cause,
  });
}

const readStoredSettingsEffect = Effect.fnUntraced(function* (
  settingsPath: string,
): Effect.fn.Return<KillerosSettings, SettingsFailure> {
  const text = yield* Effect.try({
    try: () => readFileSync(settingsPath, "utf8"),
    catch: (cause) => settingsOperationError(settingsPath, cause),
  }).pipe(
    Effect.catchTag("SettingsOperationError", (failure) =>
      hasErrorCode(failure.cause, "ENOENT")
        ? Effect.succeed(undefined)
        : Effect.fail(failure),
    ),
  );
  if (text === undefined) return {};
  const parsed: unknown = yield* Effect.try({
    try: (): unknown => JSON.parse(text),
    catch: (cause) => settingsOperationError(settingsPath, cause),
  });
  const decoded = Schema.decodeUnknownOption(settingsRecordSchema)(parsed);
  if (Option.isNone(decoded)) {
    return yield* new SettingsShapeError({
      path: settingsPath,
      message: "KillerOS settings must contain a JSON object",
    });
  }
  return decoded.value;
});

const LOCK_RETRY_MILLISECONDS = 10;
const LOCK_TIMEOUT_MILLISECONDS = 10_000;
const LOCK_RETRYABLE_CODES = ["EACCES", "EBUSY", "EPERM"] as const;

const lockRetryWaitEffect = Effect.sync(() =>
  Atomics.wait(
    new Int32Array(new SharedArrayBuffer(4)),
    0,
    0,
    LOCK_RETRY_MILLISECONDS,
  ),
);

const readLockOwnerPidEffect = Effect.fnUntraced(function* (
  lockPath: string,
): Effect.fn.Return<number | undefined> {
  const parsedExit = yield* Effect.exit(
    Effect.try({
      try: (): unknown => JSON.parse(readFileSync(lockPath, "utf8")),
      catch: (cause) => cause,
    }),
  );
  if (Exit.isFailure(parsedExit)) return undefined;
  const decoded = Schema.decodeUnknownOption(lockOwnerSchema)(parsedExit.value);
  return Option.getOrUndefined(Option.map(decoded, (value) => value.pid));
});

const isProcessRunningEffect = Effect.fnUntraced(function* (
  pid: number,
): Effect.fn.Return<boolean> {
  return yield* Effect.try({
    try: () => {
      process.kill(pid, 0);
      return true;
    },
    catch: (cause) => cause,
  }).pipe(
    Effect.catch((cause) => Effect.succeed(!hasErrorCode(cause, "ESRCH"))),
  );
});

const moveLockAsideEffect = Effect.fnUntraced(function* (
  lockPath: string,
): Effect.fn.Return<boolean, SettingsOperationError> {
  const stalePath = `${lockPath}.${process.pid}.${randomUUID()}.stale`;
  const deadline = (yield* Clock.currentTimeMillis) + LOCK_TIMEOUT_MILLISECONDS;
  for (;;) {
    const outcome = yield* Effect.try({
      try: () => renameSync(lockPath, stalePath),
      catch: (cause) => settingsOperationError(lockPath, cause),
    }).pipe(
      Effect.map(() => "moved" as const),
      Effect.catchTag("SettingsOperationError", (failure) =>
        Effect.gen(function* (): Effect.fn.Return<
          "missing" | "retry",
          SettingsOperationError
        > {
          if (hasErrorCode(failure.cause, "ENOENT")) return "missing";
          const now = yield* Clock.currentTimeMillis;
          if (
            now >= deadline ||
            !LOCK_RETRYABLE_CODES.some((code) =>
              hasErrorCode(failure.cause, code),
            )
          )
            return yield* Effect.fail(failure);
          yield* lockRetryWaitEffect;
          return "retry";
        }),
      ),
    );
    if (outcome === "moved") break;
    if (outcome === "missing") return false;
  }
  yield* Effect.try({
    try: () => rmSync(stalePath, { force: true }),
    catch: (cause) => settingsOperationError(stalePath, cause),
  });
  return true;
});

const tryRecoverDeadOwnerLockEffect = Effect.fnUntraced(function* (
  lockPath: string,
  expectedPid: number,
): Effect.fn.Return<boolean, SettingsOperationError> {
  const exclusiveRecoveryDirectory = `${lockPath}.recovery`;
  const mkdirOutcome = yield* Effect.try({
    try: () => mkdirSync(exclusiveRecoveryDirectory),
    catch: (cause) => settingsOperationError(exclusiveRecoveryDirectory, cause),
  }).pipe(
    Effect.catchTag("SettingsOperationError", (failure) =>
      hasErrorCode(failure.cause, "EEXIST")
        ? Effect.succeed(false)
        : Effect.fail(failure),
    ),
  );
  if (mkdirOutcome === false) return false;
  const body = Effect.gen(function* (): Effect.fn.Return<
    boolean,
    SettingsOperationError
  > {
    const ownerPid = yield* readLockOwnerPidEffect(lockPath);
    if (ownerPid !== expectedPid) return false;
    if (yield* isProcessRunningEffect(expectedPid)) return false;
    return yield* moveLockAsideEffect(lockPath);
  });
  const bodyExit = yield* Effect.exit(body);
  const releaseExit = yield* Effect.exit(
    Effect.try({
      try: () => rmdirSync(exclusiveRecoveryDirectory),
      catch: (cause) =>
        settingsOperationError(exclusiveRecoveryDirectory, cause),
    }),
  );
  if (Exit.isFailure(releaseExit))
    return yield* Effect.failCause(releaseExit.cause);
  if (Exit.isFailure(bodyExit)) return yield* Effect.failCause(bodyExit.cause);
  return bodyExit.value;
});

const acquireSettingsLockEffect = Effect.fnUntraced(function* (
  settingsPath: string,
): Effect.fn.Return<string, SettingsFailure> {
  const lockPath = `${settingsPath}.lock`;
  const ownerPath = `${lockPath}.${process.pid}.${randomUUID()}.tmp`;
  const deadline = (yield* Clock.currentTimeMillis) + LOCK_TIMEOUT_MILLISECONDS;
  yield* Effect.try({
    try: () =>
      writeFileSync(ownerPath, JSON.stringify({ pid: process.pid }), {
        encoding: "utf8",
        mode: 0o600,
        flag: "wx",
      }),
    catch: (cause) => settingsOperationError(ownerPath, cause),
  });
  const linkLoop = Effect.gen(function* (): Effect.fn.Return<
    void,
    SettingsFailure
  > {
    for (;;) {
      const linked = yield* Effect.try({
        try: () => linkSync(ownerPath, lockPath),
        catch: (cause) => settingsOperationError(lockPath, cause),
      }).pipe(
        Effect.catchTag("SettingsOperationError", (failure) =>
          hasErrorCode(failure.cause, "EEXIST")
            ? Effect.succeed(false)
            : Effect.fail(failure),
        ),
      );
      if (linked !== false) return;
      const currentOwnerPid = yield* readLockOwnerPidEffect(lockPath);
      if (
        currentOwnerPid !== undefined &&
        !(yield* isProcessRunningEffect(currentOwnerPid)) &&
        (yield* tryRecoverDeadOwnerLockEffect(lockPath, currentOwnerPid))
      )
        continue;
      const now = yield* Clock.currentTimeMillis;
      if (now >= deadline) {
        return yield* new SettingsLockTimeoutError({
          lockPath,
          message: `Timed out waiting for KillerOS settings lock: ${lockPath}`,
        });
      }
      yield* lockRetryWaitEffect;
    }
  });
  const loopExit = yield* Effect.exit(linkLoop);
  const cleanupExit = yield* Effect.exit(
    Effect.try({
      try: () => rmSync(ownerPath, { force: true }),
      catch: (cause) => settingsOperationError(ownerPath, cause),
    }),
  );
  if (Exit.isFailure(cleanupExit))
    return yield* Effect.failCause(cleanupExit.cause);
  if (Exit.isFailure(loopExit)) return yield* Effect.failCause(loopExit.cause);
  return lockPath;
});

const updateStoredSettingsEffect = Effect.fnUntraced(function* (
  settingsPath: string,
  patch: KillerosSettingsUpdate,
): Effect.fn.Return<void, SettingsFailure> {
  yield* Effect.scoped(
    Effect.gen(function* (): Effect.fn.Return<
      void,
      SettingsFailure,
      Scope.Scope
    > {
      yield* Effect.try({
        try: () => mkdirSync(dirname(settingsPath), { recursive: true }),
        catch: (cause) => settingsOperationError(settingsPath, cause),
      });
      yield* Effect.acquireRelease(
        acquireSettingsLockEffect(settingsPath),
        (acquiredLockPath) =>
          moveLockAsideEffect(acquiredLockPath).pipe(
            Effect.asVoid,
            Effect.catchCause((cause) => {
              const squashed: unknown = Cause.squash(cause);
              return Effect.die(
                squashed instanceof SettingsOperationError
                  ? squashed.cause
                  : squashed,
              );
            }),
          ),
      );
      const temporaryPath = `${settingsPath}.${process.pid}.${randomUUID()}.tmp`;
      yield* Effect.addFinalizer(() =>
        Effect.try({
          try: () => rmSync(temporaryPath, { force: true }),
          catch: (cause) => settingsOperationError(temporaryPath, cause),
        }).pipe(
          Effect.catchTag("SettingsOperationError", (error) =>
            Effect.die(error.cause),
          ),
        ),
      );
      const current = yield* readStoredSettingsEffect(settingsPath);
      const changes = yield* Effect.try({
        try: () => (typeof patch === "function" ? patch(current) : patch),
        catch: (cause) => settingsOperationError(settingsPath, cause),
      });
      yield* Effect.try({
        try: () =>
          writeFileSync(
            temporaryPath,
            `${JSON.stringify({ ...current, ...changes }, null, 2)}\n`,
            { encoding: "utf8", mode: 0o600 },
          ),
        catch: (cause) => settingsOperationError(temporaryPath, cause),
      });
      yield* Effect.try({
        try: () => renameSync(temporaryPath, settingsPath),
        catch: (cause) => settingsOperationError(temporaryPath, cause),
      });
    }),
  );
});

function runSettingsSync<A>(effect: Effect.Effect<A, SettingsFailure>): A {
  return Effect.runSync(
    effect.pipe(
      Effect.catchTags({
        SettingsOperationError: (error) => Effect.die(error.cause),
        SettingsShapeError: (error) => Effect.die(new Error(error.message)),
        SettingsLockTimeoutError: (error) =>
          Effect.die(new Error(error.message)),
      }),
    ),
  );
}

export function createKillerosSettingsStore(): KillerosSettingsStore {
  const settingsPath = join(getAgentDir(), "killeros.json");
  const loadEffect = (): Effect.Effect<KillerosSettings, SettingsFailure> =>
    readStoredSettingsEffect(settingsPath);
  const updateEffect = (
    patch: KillerosSettingsUpdate,
  ): Effect.Effect<void, SettingsFailure> =>
    updateStoredSettingsEffect(settingsPath, patch);
  return {
    load: () => runSettingsSync(loadEffect()),
    loadEffect,
    update: (patch) => runSettingsSync(updateEffect(patch)),
    updateEffect,
  };
}
