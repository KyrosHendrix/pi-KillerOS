import { rmSync } from "node:fs";
import { Cause, Effect, Exit } from "effect";

export function removeDirectoryEventually(directory: string): Promise<void> {
  return Effect.runPromise(
    Effect.gen(function* () {
      const remove = Effect.try({
        try: () => rmSync(directory, { recursive: true, force: true }),
        catch: (cause) => cause,
      });
      for (let attempt = 0; attempt < 20; attempt += 1) {
        const outcome = yield* Effect.exit(remove);
        if (Exit.isSuccess(outcome)) return;
        const error = Cause.squash(outcome.cause);
        if (
          !(error instanceof Error) ||
          !("code" in error) ||
          !["EPERM", "EBUSY"].includes(String(error.code))
        )
          return yield* Effect.fail(error);
        yield* Effect.sleep("100 millis");
      }
      yield* remove;
    }),
  );
}
