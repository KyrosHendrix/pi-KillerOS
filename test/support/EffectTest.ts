import nodeTest, { type TestContext } from "node:test";
import * as Effect from "effect/Effect";

type Scenario = Generator<Effect.Effect<unknown, unknown>, unknown, never>;

export function test(
  title: string,
  body: (t: TestContext) => Scenario | Promise<void> | void,
  timeout = 60_000,
): void {
  void nodeTest(title, { timeout }, (t) => {
    const running = body(t);
    return running && "next" in running
      ? Effect.runPromise(Effect.asVoid(Effect.gen(() => running)))
      : running;
  });
}

export function wait<A>(promise: Promise<A>): Effect.Effect<A> {
  return Effect.promise(() => promise);
}
