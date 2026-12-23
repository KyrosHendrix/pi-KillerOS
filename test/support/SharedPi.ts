import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { after } from "node:test";
import { isDeepStrictEqual } from "node:util";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { removeDirectoryEventually } from "./FileCleanup.ts";
import { PiRpcProcess } from "./PiRpcProcess.ts";

type LaunchOptions = ConstructorParameters<typeof PiRpcProcess>[0];

export const closeNaturally = Effect.fnUntraced(function* (rpc: PiRpcProcess) {
  const result = yield* Effect.promise(() => rpc.close());
  assert.deepEqual(
    result,
    { exit: { code: 0, signal: null }, forced: false },
    rpc.diagnostics(),
  );
});

export function sharedPi(prefix: string) {
  let directory: string | undefined;
  let scenarios = 0;
  const idle = new Map<string, PiRpcProcess>();
  const keys = new WeakMap<PiRpcProcess, string>();

  after(() =>
    Effect.runPromise(
      Effect.gen(function* () {
        const closed = yield* Effect.forEach([...idle.values()], (rpc) =>
          Effect.exit(closeNaturally(rpc)),
        );
        for (const exit of closed) yield* exit;
      }).pipe(
        Effect.ensuring(
          Effect.promise(async () => {
            if (directory) await removeDirectoryEventually(directory);
          }),
        ),
      ),
    ),
  );

  return {
    folders() {
      if (directory === undefined) {
        directory = realpathSync(
          mkdtempSync(path.join(realpathSync(os.tmpdir()), prefix)),
        );
        for (let parent = directory; ; parent = path.dirname(parent)) {
          assert.equal(
            existsSync(path.join(parent, ".git")),
            false,
            "Fixtures must not discover an ancestor Git repository",
          );
          if (path.dirname(parent) === parent) break;
        }
      }
      const scenario = path.join(directory, `scenario-${++scenarios}`);
      const folders = {
        home: directory,
        agent: path.join(directory, "agent"),
        temporary: path.join(directory, "tmp"),
        directory: scenario,
        project: path.join(scenario, "project"),
        sessions: path.join(directory, "sessions"),
      };
      for (const folder of [folders.agent, folders.sessions])
        rmSync(folder, { recursive: true, force: true });
      for (const folder of Object.values(folders))
        mkdirSync(folder, { recursive: true });
      return folders;
    },

    open: Effect.fnUntraced(function* (
      options: LaunchOptions,
      sessionFile: string,
      signal: AbortSignal,
    ) {
      const key = JSON.stringify([
        options.args.filter((argument) => argument !== sessionFile),
        options.env,
      ]);
      const reused = idle.get(key);
      if (reused) {
        idle.delete(key);
        reused.startOver();
        const switched = yield* Effect.exit(
          Effect.promise(() =>
            reused.command(
              "switch_session",
              { sessionPath: sessionFile },
              { signal },
            ),
          ),
        );
        if (
          Exit.isSuccess(switched) &&
          isDeepStrictEqual(switched.value.data, { cancelled: false })
        )
          return reused;
        if (Exit.isFailure(switched)) {
          yield* Effect.exit(Effect.promise(() => reused.close()));
          return yield* Effect.failCause(switched.cause);
        }
        yield* closeNaturally(reused);
      }
      const launched = new PiRpcProcess(options);
      keys.set(launched, key);
      return launched;
    }),

    release: Effect.fnUntraced(function* (rpc: PiRpcProcess) {
      const key = keys.get(rpc);
      if (key !== undefined && !idle.has(key)) {
        const { data } = yield* Effect.promise(() =>
          rpc.command("get_state"),
        ).pipe(
          Effect.onError(() => Effect.exit(Effect.promise(() => rpc.close()))),
        );
        assert.ok(typeof data === "object" && data !== null);
        const state: Record<string, unknown> = { ...data };
        if (
          state.isStreaming === false &&
          state.isCompacting === false &&
          state.pendingMessageCount === 0
        ) {
          idle.set(key, rpc);
          return;
        }
      }
      yield* closeNaturally(rpc);
    }),
  };
}
