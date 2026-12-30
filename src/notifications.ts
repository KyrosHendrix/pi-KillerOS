import { basename } from "node:path";
import type { StopReason } from "@earendil-works/pi-ai";
import {
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Effect } from "./effect.ts";
import { errorMessage } from "./errors.ts";
import { lastAssistantMessage } from "./pi-context.ts";
import { safeTerminalText } from "./safe-terminal-text.ts";
import { createKillerosSettingsStore } from "./settings.ts";

interface NotificationPreferenceStore {
  load(): boolean;
  save(enabled: boolean): void;
}

export interface CompletionNotificationDependencies {
  store: NotificationPreferenceStore;
  ring(): void;
}

const TITLE_RESEND_MILLISECONDS = 1_000;
const COMPLETION_BELL_GLYPH = "󰂚";

function createNotificationPreferenceStore(): NotificationPreferenceStore {
  const settings = createKillerosSettingsStore();
  return {
    load: () => settings.load().completionSound === true,
    save: (enabled) => {
      settings.update({ completionSound: enabled });
    },
  };
}

function formatNotificationTitle(
  cwd: string,
  sessionName: string | undefined,
  enabled: boolean,
): string {
  const directory = basename(cwd) || cwd;
  const base = sessionName
    ? `π - ${sessionName} - ${directory}`
    : `π - ${directory}`;
  return safeTerminalText(
    enabled ? `${base} ${COMPLETION_BELL_GLYPH}` : base,
  ).replaceAll("\n", "");
}

interface CompletionNotifications {
  refreshTitle: (ctx: ExtensionContext) => void;
  register: () => void;
}

export function createCompletionNotifications(
  pi: ExtensionAPI,
  dependencies?: CompletionNotificationDependencies,
): CompletionNotifications {
  const runtime = dependencies ?? {
    store: createNotificationPreferenceStore(),
    ring: () => {
      process.stdout.write("\x07");
    },
  };
  let enabled = false;
  let requestPending = false;
  let lastStopReason: StopReason | undefined;

  let sentTitle: { readonly text: string; readonly at: number } | undefined;
  let resend: NodeJS.Timeout | undefined;

  const currentTitle = (ctx: ExtensionContext): string =>
    formatNotificationTitle(ctx.cwd, pi.getSessionName(), enabled);

  const forgetTitle = (): void => {
    clearTimeout(resend);
    resend = undefined;
    sentTitle = undefined;
  };

  const applyTitle = (ctx: ExtensionContext): void => {
    if (ctx.mode !== "tui") return;
    forgetTitle();
    const text = currentTitle(ctx);
    ctx.ui.setTitle(text);
    sentTitle = { text, at: Date.now() };
  };

  const refreshTitle = (ctx: ExtensionContext): void => {
    if (ctx.mode !== "tui") return;
    const age = Date.now() - (sentTitle?.at ?? 0);
    if (
      sentTitle?.text !== currentTitle(ctx) ||
      age < 0 ||
      age >= TITLE_RESEND_MILLISECONDS
    ) {
      applyTitle(ctx);
      return;
    }
    resend ??= setTimeout(
      () => applyTitle(ctx),
      TITLE_RESEND_MILLISECONDS - age,
    ).unref();
  };

  const attempt = <A>(
    ctx: ExtensionContext,
    failure: string,
    fallback: A,
    run: () => A,
  ): Effect.Effect<A> =>
    Effect.try({ try: run, catch: errorMessage }).pipe(
      Effect.catch((message) =>
        Effect.sync(() => {
          ctx.ui.notify(`${failure}: ${message}`, "error");
          return fallback;
        }),
      ),
    );

  const notificationCommand = Effect.fn("notifications.notificationCommand")(
    function* (ctx: ExtensionContext): Effect.fn.Return<void> {
      if (ctx.mode !== "tui") {
        ctx.ui.notify("/notification requires TUI mode", "error");
        return;
      }
      const selected = yield* Effect.promise(() =>
        ctx.ui.select("Completion sound", [
          enabled ? "On ← current" : "On",
          enabled ? "Off" : "Off ← current",
        ]),
      );
      if (!selected) return;
      const nextEnabled = selected.startsWith("On");
      const saved = yield* attempt(
        ctx,
        "Completion sound setting could not be saved",
        false,
        () => {
          runtime.store.save(nextEnabled);
          return true;
        },
      );
      if (!saved) return;
      enabled = nextEnabled;
      applyTitle(ctx);
      ctx.ui.notify(`Completion sound: ${enabled ? "On" : "Off"}`, "info");
    },
  );

  const sessionStarted = Effect.fnUntraced(function* (
    ctx: ExtensionContext,
  ): Effect.fn.Return<void> {
    requestPending = false;
    lastStopReason = undefined;
    if (ctx.mode !== "tui") return;
    enabled = yield* attempt(
      ctx,
      "Completion sound settings could not be read",
      false,
      () => runtime.store.load(),
    );
    applyTitle(ctx);
  });

  const register = (): void => {
    pi.registerCommand("notification", {
      description: "Configure the completion sound",
      handler: (_args, ctx) => Effect.runPromise(notificationCommand(ctx)),
    });

    pi.on("session_start", (_event, ctx) => {
      Effect.runSync(sessionStarted(ctx));
    });

    pi.on("session_info_changed", (_event, ctx) => applyTitle(ctx));

    pi.on("agent_start", (_event, ctx) => {
      if (ctx.mode !== "tui") return;
      requestPending = true;
      lastStopReason = undefined;
    });

    pi.on("agent_end", (event, ctx) => {
      if (ctx.mode !== "tui" || !requestPending) return;
      lastStopReason = lastAssistantMessage(event.messages)?.stopReason;
    });

    pi.on("agent_settled", (event, ctx) => {
      Effect.runSync(
        Effect.gen(function* () {
          if (!requestPending || ctx.mode !== "tui") return;
          if (!ctx.isIdle() || ctx.hasPendingMessages()) return;
          requestPending = false;
          if (!enabled || event.aborted || lastStopReason === "aborted") return;
          yield* attempt(ctx, "Completion sound failed", undefined, () =>
            runtime.ring(),
          );
        }),
      );
    });

    pi.on("session_shutdown", () => {
      forgetTitle();
      requestPending = false;
      lastStopReason = undefined;
    });
  };

  return { refreshTitle, register };
}
