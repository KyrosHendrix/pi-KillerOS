import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  Cause,
  Clock,
  Effect,
  Exit,
  Option,
  Schema,
  type Scope,
} from "./effect.ts";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { errorMessage, hasErrorCode } from "./errors.ts";

export type KillerosSettings = Record<string, unknown>;
type KillerosSettingsUpdate =
  | Readonly<Record<string, unknown>>
  | ((
      current: Readonly<KillerosSettings>,
    ) => Readonly<Record<string, unknown>>);

class SettingsOperationError extends Schema.TaggedError<SettingsOperationError>()(
  "SettingsOperationError",
  {
    path: Schema.String,
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

class SettingsShapeError extends Schema.TaggedError<SettingsShapeError>()(
  "SettingsShapeError",
  {
    path: Schema.String,
    message: Schema.String,
  },
) {}

class SettingsLockTimeoutError extends Schema.TaggedError<SettingsLockTimeoutError>()(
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
  heldId: Schema.optionalKey(
    Schema.String.check(Schema.isPattern(/^[0-9a-f-]{36}$/u)),
  ),
});

const decodeLockOwner = Schema.decodeUnknownOption(
  Schema.fromJsonString(lockOwnerSchema),
);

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
    try: (): unknown => JSON.parse(text.replace(/^\uFEFF/u, "")),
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
const UNHELD_LOCK_MAX_AGE_MILLISECONDS = 60_000;
const WINDOWS_EXCLUSIVE_OPEN = 0x10000000;
const LOCK_RETRYABLE_CODES = ["EACCES", "EBUSY", "EPERM"] as const;

const lockRetryWaitEffect = Effect.sync(() =>
  Atomics.wait(
    new Int32Array(new SharedArrayBuffer(4)),
    0,
    0,
    LOCK_RETRY_MILLISECONDS,
  ),
);

interface LockFile {
  readonly pid: number | undefined;
  readonly heldId: string | undefined;
  readonly writtenAt: number;
  readonly identity: string;
}

const readLockFileEffect = Effect.fnUntraced(function* (
  lockPath: string,
): Effect.fn.Return<LockFile | undefined> {
  return yield* Effect.acquireUseRelease(
    Effect.try({
      try: () => openSync(lockPath, "r"),
      catch: (cause) => cause,
    }),
    (handle) =>
      Effect.try({
        try: () => {
          const { ino, mtimeNs } = fstatSync(handle, { bigint: true });
          const owner = Option.getOrUndefined(
            decodeLockOwner(readFileSync(handle, "utf8")),
          );
          return {
            pid: owner?.pid,
            heldId: owner?.heldId,
            writtenAt: Number(mtimeNs / 1_000_000n),
            identity: `${ino}-${mtimeNs}`,
          };
        },
        catch: (cause) => cause,
      }),
    (handle) =>
      Effect.try({
        try: () => closeSync(handle),
        catch: (cause) => cause,
      }),
  ).pipe(Effect.catch(() => Effect.succeed(undefined)));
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

const heldFilePath = (lockPath: string, pid: number, heldId: string): string =>
  `${lockPath}.${pid}.${heldId}.held`;

const ownerFilePath = (heldPath: string): string => `${heldPath}.owner.tmp`;
const newSettingsPath = (heldPath: string): string =>
  `${heldPath}.settings.tmp`;

const openHeldFileEffect = (
  heldPath: string,
): Effect.Effect<number, SettingsOperationError> =>
  Effect.try({
    try: () =>
      openSync(
        heldPath,
        constants.O_CREAT |
          constants.O_EXCL |
          constants.O_RDWR |
          WINDOWS_EXCLUSIVE_OPEN,
        0o600,
      ),
    catch: (cause) => settingsOperationError(heldPath, cause),
  });

const removeReleasedHeldFileEffect = (
  heldPath: string,
): Effect.Effect<boolean> =>
  Effect.try({
    try: () => {
      unlinkSync(heldPath);
      return true;
    },
    catch: (cause) => cause,
  }).pipe(
    Effect.catch((cause) => Effect.succeed(hasErrorCode(cause, "ENOENT"))),
  );

const isLockOwnerRunningEffect = Effect.fnUntraced(function* (
  lockPath: string,
  { pid, heldId, writtenAt }: LockFile,
): Effect.fn.Return<boolean> {
  if (pid === undefined || heldId === undefined) {
    const age = Math.abs((yield* Clock.currentTimeMillis) - writtenAt);
    return (
      age < UNHELD_LOCK_MAX_AGE_MILLISECONDS &&
      (pid === undefined || (yield* isProcessRunningEffect(pid)))
    );
  }
  const processRunning = yield* isProcessRunningEffect(pid);
  const released = yield* removeReleasedHeldFileEffect(
    heldFilePath(lockPath, pid, heldId),
  );
  return processRunning && !released;
});

const isLeftoverFileEffect = Effect.fnUntraced(function* (
  lockPath: string,
  filePath: string,
): Effect.fn.Return<boolean> {
  if (filePath.endsWith(".claim")) {
    const claim = yield* readLockFileEffect(filePath);
    return (
      claim !== undefined && !(yield* isLockOwnerRunningEffect(lockPath, claim))
    );
  }
  const heldName = /^.+\.held(?=\.|$)/u.exec(basename(filePath))?.[0];
  return (
    heldName !== undefined &&
    (yield* removeReleasedHeldFileEffect(join(dirname(lockPath), heldName)))
  );
});

const removeLeftoverFilesEffect = Effect.fnUntraced(function* (
  lockPath: string,
): Effect.fn.Return<void> {
  const directory = dirname(lockPath);
  const names = yield* Effect.try({
    try: () => readdirSync(directory),
    catch: (cause) => cause,
  }).pipe(Effect.catch(() => Effect.succeed<string[]>([])));
  for (const name of names) {
    if (!name.startsWith(`${basename(lockPath)}.`)) continue;
    const filePath = join(directory, name);
    if (yield* isLeftoverFileEffect(lockPath, filePath))
      yield* Effect.try({
        try: () => rmSync(filePath, { force: true }),
        catch: (cause) => cause,
      }).pipe(Effect.ignore);
  }
});

const moveLockAsideEffect = Effect.fnUntraced(function* (
  lockPath: string,
  heldPath: string,
): Effect.fn.Return<boolean, SettingsOperationError> {
  const stalePath = `${heldPath}.${randomUUID()}.stale`;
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

const linkLockEffect = Effect.fnUntraced(function* (
  ownerPath: string,
  lockPath: string,
): Effect.fn.Return<boolean, SettingsOperationError> {
  return yield* Effect.try({
    try: () => linkSync(ownerPath, lockPath),
    catch: (cause) => settingsOperationError(lockPath, cause),
  }).pipe(
    Effect.as(true),
    Effect.catchTag("SettingsOperationError", (failure) =>
      hasErrorCode(failure.cause, "EEXIST")
        ? Effect.succeed(false)
        : Effect.fail(failure),
    ),
  );
});

const claimDeadLockEffect = Effect.fnUntraced(function* (
  lockPath: string,
  ownerPath: string,
  deadLock: LockFile,
): Effect.fn.Return<string[] | undefined, SettingsOperationError> {
  const claimPaths: string[] = [];
  let dead = deadLock;
  for (;;) {
    const claimPath = `${lockPath}.${dead.identity}.claim`;
    claimPaths.push(claimPath);
    if (yield* linkLockEffect(ownerPath, claimPath)) return claimPaths;
    const claim = yield* readLockFileEffect(claimPath);
    if (!claim || (yield* isLockOwnerRunningEffect(lockPath, claim)))
      return undefined;
    dead = claim;
  }
});

const tryRecoverDeadOwnerLockEffect = Effect.fnUntraced(function* (
  lockPath: string,
  heldPath: string,
  deadLock: LockFile,
): Effect.fn.Return<boolean, SettingsOperationError> {
  const claimPaths = yield* claimDeadLockEffect(
    lockPath,
    ownerFilePath(heldPath),
    deadLock,
  );
  if (!claimPaths) return false;
  const deadLockGoneExit = yield* Effect.exit(
    Effect.gen(function* (): Effect.fn.Return<boolean, SettingsOperationError> {
      const current = yield* readLockFileEffect(lockPath);
      if (current === undefined) return false;
      if (current.identity === deadLock.identity)
        yield* moveLockAsideEffect(lockPath, heldPath);
      return true;
    }),
  );
  const deadLockGone =
    Exit.isSuccess(deadLockGoneExit) && deadLockGoneExit.value;
  const claimsNoLongerGuarding = deadLockGone
    ? claimPaths
    : claimPaths.slice(-1);
  for (const claimPath of claimsNoLongerGuarding)
    yield* moveLockAsideEffect(claimPath, heldPath);
  if (Exit.isFailure(deadLockGoneExit))
    return yield* Effect.failCause(deadLockGoneExit.cause);
  if (deadLockGone) yield* removeLegacyRecoveryDirectoryEffect(lockPath);
  return deadLockGone;
});

const removeLegacyRecoveryDirectoryEffect = (
  lockPath: string,
): Effect.Effect<void> =>
  Effect.try({
    try: () => rmdirSync(`${lockPath}.recovery`),
    catch: (cause) => cause,
  }).pipe(Effect.ignore);

const acquireSettingsLockEffect = Effect.fnUntraced(function* (
  lockPath: string,
  heldId: string,
): Effect.fn.Return<string, SettingsFailure> {
  const heldPath = heldFilePath(lockPath, process.pid, heldId);
  const ownerPath = ownerFilePath(heldPath);
  const deadline = (yield* Clock.currentTimeMillis) + LOCK_TIMEOUT_MILLISECONDS;
  yield* Effect.try({
    try: () =>
      writeFileSync(ownerPath, JSON.stringify({ pid: process.pid, heldId }), {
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
      if (yield* linkLockEffect(ownerPath, lockPath)) return;
      const current = yield* readLockFileEffect(lockPath);
      if (
        current !== undefined &&
        !(yield* isLockOwnerRunningEffect(lockPath, current)) &&
        (yield* tryRecoverDeadOwnerLockEffect(lockPath, heldPath, current))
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
      const lockPath = `${settingsPath}.lock`;
      const heldId = randomUUID();
      const heldPath = heldFilePath(lockPath, process.pid, heldId);
      yield* Effect.acquireRelease(openHeldFileEffect(heldPath), (handle) =>
        Effect.sync(() => {
          closeSync(handle);
        }).pipe(Effect.andThen(removeReleasedHeldFileEffect(heldPath))),
      );
      yield* Effect.acquireRelease(
        acquireSettingsLockEffect(lockPath, heldId),
        (acquiredLockPath) =>
          moveLockAsideEffect(acquiredLockPath, heldPath).pipe(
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
      yield* removeLeftoverFilesEffect(lockPath);
      const temporaryPath = newSettingsPath(heldPath);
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
