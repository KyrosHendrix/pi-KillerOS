import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Effect, Schema } from "./effect.ts";
import type { SlashCommandResolver } from "./commands.ts";
import { reportErrorEffect } from "./errors.ts";
import type { ShellUi } from "./shell-ui-view.ts";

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
  let session: symbol | undefined;
  let shellUi: ShellUi | undefined;

  const initializeShellUi = Effect.fnUntraced(function* (
    ctx: ExtensionContext,
    current: symbol,
  ): Effect.fn.Return<void> {
    yield* Effect.tryPromise({
      try: () => import("./shell-ui-view.ts"),
      catch: (cause) => new ShellUiInitializationError({ cause }),
    }).pipe(
      Effect.flatMap(({ createShellUi }) =>
        Effect.try({
          try: () => {
            if (session !== current) return;
            shellUi = createShellUi(pi, commandResolver, refreshTitle);
            shellUi.show(ctx);
          },
          catch: (cause) => new ShellUiInitializationError({ cause }),
        }),
      ),
      Effect.catchTag("ShellUiInitializationError", (error) =>
        session === current
          ? reportErrorEffect(
              ctx,
              "Killeros UI failed to initialize",
              error.cause,
            )
          : Effect.void,
      ),
    );
  });

  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    session = Symbol();
    return Effect.runPromise(initializeShellUi(ctx, session));
  });

  pi.on("session_shutdown", () => {
    session = undefined;
    shellUi?.dispose();
    shellUi = undefined;
  });
}
