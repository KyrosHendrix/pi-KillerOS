import { mkdtempSync } from "node:fs";
import path from "node:path";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { repositoryRoot } from "./PiLaunch.ts";
import { throwScenarioFailure } from "./ScenarioFailure.ts";

export const supervised = Effect.fnUntraced(function* <A>(
  name: string,
  body: Effect.Effect<A>,
  cleanup: () => Effect.Effect<unknown>[],
  diagnostics: () => unknown,
) {
  const outcome = yield* Effect.exit(body);
  const errors: unknown[] = Exit.isFailure(outcome)
    ? [Cause.squash(outcome.cause)]
    : [];
  const observed =
    errors.length === 0 ? "" : JSON.stringify(diagnostics(), null, 2);
  for (const step of cleanup()) {
    const closed = yield* Effect.exit(step);
    if (Exit.isFailure(closed)) errors.push(Cause.squash(closed.cause));
  }
  if (Exit.isSuccess(outcome) && errors.length === 0) return outcome.value;
  return throwScenarioFailure({
    directory: mkdtempSync(
      path.join(repositoryRoot, "node_modules", ".killeros-failure-"),
    ),
    message: `${name} failed`,
    errors,
    diagnostics: observed || JSON.stringify(diagnostics(), null, 2),
  });
});
