import { mkdtempSync, writeFileSync } from "node:fs";
import path from "node:path";
import { inspect } from "node:util";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { repositoryRoot } from "./PiLaunch.ts";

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
  const directory = mkdtempSync(
    path.join(repositoryRoot, "node_modules", ".killeros-failure-"),
  );
  const message = `${name} failed`;
  const details = inspect(new AggregateError(errors, message), {
    depth: 8,
    customInspect: false,
    maxArrayLength: 20,
    maxStringLength: 4_096,
  }).slice(0, 16_384);
  const state = observed || JSON.stringify(diagnostics(), null, 2);
  const report = `${details}\n${state.slice(0, 49_151)}`;
  try {
    writeFileSync(path.join(directory, "failure.txt"), report, "utf8");
  } catch (error) {
    throw new AggregateError(
      [...errors, error],
      `${message}\n${report}\nCould not save failure report: ${inspect(error).slice(0, 2_000)}`,
    );
  }
  throw new AggregateError(errors, `${message}\n${report}`);
});
