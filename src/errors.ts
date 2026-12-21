import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Effect, Predicate } from "./effect.ts";
import { safeTerminalText } from "./safe-terminal-text.ts";

export function hasErrorCode(error: unknown, code: string): boolean {
  return (
    Predicate.isObjectOrArray(error) && "code" in error && error.code === code
  );
}

export function errorMessage(error: unknown): string {
  return safeTerminalText(
    error instanceof Error ? error.message : String(error),
  );
}

export function reportError(
  ctx: ExtensionContext,
  area: string,
  error: unknown,
): void {
  ctx.ui.notify(`${area}: ${errorMessage(error)}`, "error");
}

export const reportErrorEffect = Effect.fn("errors.reportErrorEffect")(
  function* (
    ctx: ExtensionContext,
    area: string,
    error: unknown,
  ): Effect.fn.Return<void> {
    yield* Effect.sync(() => {
      reportError(ctx, area, error);
    });
  },
);
