import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Cause, Effect, Exit } from "./effect.ts";
import type { SlashCommandResolver } from "./commands.ts";
import { reportError } from "./errors.ts";
import { createShellUi, type ShellUi } from "./shell-ui-view.ts";

export function registerShellUi(
  pi: ExtensionAPI,
  commandResolver: SlashCommandResolver,
  refreshTitle: (ctx: ExtensionContext) => void,
): void {
  let shellUi: ShellUi | undefined;

  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    const shown = Effect.runSyncExit(
      Effect.sync(() => {
        shellUi = createShellUi(pi, commandResolver, refreshTitle);
        shellUi.show(ctx);
      }),
    );
    if (Exit.isFailure(shown))
      reportError(
        ctx,
        "Killeros UI failed to initialize",
        Cause.squash(shown.cause),
      );
  });

  pi.on("session_shutdown", () => {
    shellUi?.dispose();
    shellUi = undefined;
  });
}
