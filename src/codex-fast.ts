import { Effect, Predicate } from "./effect.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  isCodexFastEnabled,
  isCodexFastModel,
  toggleCodexFast,
} from "./codex-fast-state.ts";

export const CODEX_FAST_COMMAND_SYNTAX = "/codex-fast [status]";

export function registerCodexFastMode(pi: ExtensionAPI): void {
  pi.registerCommand("codex-fast", {
    description: "Toggle or report Codex fast mode",
    getArgumentCompletions: (prefix) =>
      "status".startsWith(prefix.trimStart().toLowerCase())
        ? [{ value: "status", label: "status", description: "Check fast mode" }]
        : [],
    handler: (args, ctx) =>
      Effect.runPromise(
        Effect.sync(() => {
          const action = args.trim();
          if (action === "status")
            ctx.ui.notify(
              `Codex fast mode: ${isCodexFastEnabled() ? "enabled" : "disabled"}`,
              "info",
            );
          else if (action)
            ctx.ui.notify("Usage: /codex-fast [status]", "error");
          else
            ctx.ui.notify(
              `Fast ${toggleCodexFast() ? "enabled" : "disabled"}`,
              "info",
            );
        }),
      ),
  });

  pi.on("before_provider_request", (event, ctx) => {
    if (
      !isCodexFastEnabled() ||
      !isCodexFastModel(ctx.model) ||
      !Predicate.isObject(event.payload)
    ) {
      return event.payload;
    }
    if (
      ctx.model?.provider === "openai" &&
      event.payload.model !== ctx.model.id
    )
      return event.payload;
    return { ...event.payload, service_tier: "priority" };
  });
}
