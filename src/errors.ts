import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Effect, Option, Predicate } from "./effect.ts";
import { safeTerminalText } from "./safe-terminal-text.ts";

export function hasErrorCode(error: unknown, code: string): boolean {
  return (
    Predicate.isObjectOrArray(error) && "code" in error && error.code === code
  );
}

export function errorMessage(error: unknown): string {
  return Option.getOrElse(
    Effect.runSync(
      Effect.option(
        Effect.try({
          try: () =>
            safeTerminalText(
              error instanceof Error ? error.message : String(error),
            ),
          catch: () => undefined,
        }),
      ),
    ),
    () => "Unknown error",
  );
}

export function reportError(
  ctx: ExtensionContext,
  area: string,
  error: unknown,
): void {
  ctx.ui.notify(`${area}: ${errorMessage(error)}`, "error");
}
