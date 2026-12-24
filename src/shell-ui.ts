import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Effect, Schema } from "./effect.ts";
import type { SlashCommandResolver } from "./commands.ts";
import { reportErrorEffect } from "./errors.ts";
import { createShellUi, type ShellUi } from "./shell-ui-view.ts";

class ShellUiInitializationError extends Schema.TaggedError<ShellUiInitializationError>()(
  "ShellUiInitializationError",
  {
    cause: Schema.Defect(),
  },
) {}

export function registerShellUi(
  pi: ExtensionAPI,
  commandResolver: SlashCommandResolver,
  refreshTitle: (ctx: ExtensionContext) => void,
): void {
  let shellUi: ShellUi | undefined;

  const initializeShellUi = Effect.fnUntraced(function* (
    ctx: ExtensionContext,
  ): Effect.fn.Return<void> {
    yield* Effect.try({
      try: () => {
        shellUi = createShellUi(pi, commandResolver, refreshTitle);
        shellUi.show(ctx);
      },
      catch: (cause) => new ShellUiInitializationError({ cause }),
    }).pipe(
      Effect.catchTag("ShellUiInitializationError", (error) =>
        reportErrorEffect(ctx, "Killeros UI failed to initialize", error.cause),
      ),
    );
  });

  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    Effect.runSync(initializeShellUi(ctx));
  });

  pi.on("session_shutdown", () => {
    shellUi?.dispose();
    shellUi = undefined;
  });
}
