import { Effect, Predicate } from "./effect.ts";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import {
  isCodexFastEnabled,
  isCodexFastModel,
  toggleCodexFast,
} from "./codex-fast-state.ts";

const codexFastCommandEffect = Effect.fnUntraced(function* (
  args: string,
  ctx: ExtensionCommandContext,
): Effect.fn.Return<void> {
  const trimmed = args.trim();
  if (trimmed === "status") {
    ctx.ui.notify(
      `Codex fast mode: ${isCodexFastEnabled() ? "enabled" : "disabled"}`,
      "info",
    );
    return;
  }
  if (trimmed) {
    ctx.ui.notify("Usage: /codex-fast [status]", "error");
    return;
  }

  const enabled = toggleCodexFast();
  ctx.ui.notify(`Fast ${enabled ? "enabled" : "disabled"}`, "info");
});

export function registerCodexFastMode(pi: ExtensionAPI): void {
  pi.registerCommand("codex-fast", {
    description: "Toggle or report Codex fast mode",
    handler: (args, ctx) =>
      Effect.runPromise(codexFastCommandEffect(args, ctx)),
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
