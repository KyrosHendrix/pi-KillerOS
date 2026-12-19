import { basename } from "node:path";
import type { StopReason } from "@earendil-works/pi-ai";
import {
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Effect, Schema } from "./effect.ts";
import { errorMessage } from "./errors.ts";
import { lastAssistantMessage, wasAborted } from "./pi-context.ts";
import { safeTerminalText } from "./safe-terminal-text.ts";
import { createKillerosSettingsStore } from "./settings.ts";

export interface NotificationPreferenceStore {
  load(): boolean;
  save(enabled: boolean): void;
}

export interface CompletionNotificationDependencies {
  store: NotificationPreferenceStore;
  ring(): void;
}

class CompletionSoundSelectError extends Schema.TaggedError<CompletionSoundSelectError>()(
  "CompletionSoundSelectError",
  {
    cause: Schema.Defect(),
  },
) {}

class CompletionSoundSaveError extends Schema.TaggedError<CompletionSoundSaveError>()(
  "CompletionSoundSaveError",
  {
    cause: Schema.Defect(),
  },
) {}

class CompletionSoundLoadError extends Schema.TaggedError<CompletionSoundLoadError>()(
  "CompletionSoundLoadError",
  {
    cause: Schema.Defect(),
  },
) {}

class CompletionSoundRingError extends Schema.TaggedError<CompletionSoundRingError>()(
  "CompletionSoundRingError",
  {
    cause: Schema.Defect(),
  },
) {}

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
  applyTitle: (ctx: ExtensionContext) => void;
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

  const applyTitle = (ctx: ExtensionContext): void => {
    if (ctx.mode !== "tui") return;
    ctx.ui.setTitle(
      formatNotificationTitle(ctx.cwd, pi.getSessionName(), enabled),
    );
  };

  const saveCompletionSound = Effect.fnUntraced(function* (
    nextEnabled: boolean,
    ctx: ExtensionContext,
  ): Effect.fn.Return<boolean> {
    return yield* Effect.try({
      try: () => {
        runtime.store.save(nextEnabled);
      },
      catch: (cause) => new CompletionSoundSaveError({ cause }),
    }).pipe(
      Effect.as(true),
      Effect.catchTag("CompletionSoundSaveError", (error) =>
        Effect.sync(() => {
          ctx.ui.notify(
            `Completion sound setting could not be saved: ${errorMessage(error.cause)}`,
            "error",
          );
        }).pipe(Effect.as(false)),
      ),
    );
  });

  const loadCompletionSound = Effect.fnUntraced(function* (
    ctx: ExtensionContext,
  ): Effect.fn.Return<boolean> {
    return yield* Effect.try({
      try: () => runtime.store.load(),
      catch: (cause) => new CompletionSoundLoadError({ cause }),
    }).pipe(
      Effect.catchTag("CompletionSoundLoadError", (error) =>
        Effect.sync(() => {
          ctx.ui.notify(
            `Completion sound settings could not be read: ${errorMessage(error.cause)}`,
            "error",
          );
        }).pipe(Effect.as(false)),
      ),
    );
  });

  const ringCompletionSound = Effect.fnUntraced(function* (
    ctx: ExtensionContext,
  ): Effect.fn.Return<void> {
    yield* Effect.try({
      try: () => {
        runtime.ring();
      },
      catch: (cause) => new CompletionSoundRingError({ cause }),
    }).pipe(
      Effect.catchTag("CompletionSoundRingError", (error) =>
        Effect.sync(() => {
          ctx.ui.notify(
            `Completion sound failed: ${errorMessage(error.cause)}`,
            "error",
          );
        }),
      ),
    );
  });

  const notificationCommand = Effect.fn("notifications.notificationCommand")(
    function* (
      ctx: ExtensionContext,
    ): Effect.fn.Return<void, CompletionSoundSelectError> {
      if (ctx.mode !== "tui") {
        ctx.ui.notify("/notification requires TUI mode", "error");
        return;
      }
      const selected = yield* Effect.tryPromise({
        try: () =>
          ctx.ui.select("Completion sound", [
            enabled ? "On ← current" : "On",
            enabled ? "Off" : "Off ← current",
          ]),
        catch: (cause) => new CompletionSoundSelectError({ cause }),
      });
      if (!selected) return;
      const nextEnabled = selected.startsWith("On");
      const saved = yield* saveCompletionSound(nextEnabled, ctx);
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
    enabled = yield* loadCompletionSound(ctx);
    applyTitle(ctx);
  });

  const register = (): void => {
    pi.registerCommand("notification", {
      description: "Configure the completion sound",
      handler: (_args, ctx) =>
        Effect.runPromise(
          notificationCommand(ctx).pipe(
            Effect.catchTag("CompletionSoundSelectError", (error) =>
              Effect.die(error.cause),
            ),
          ),
        ),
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
          if (!enabled || wasAborted(event) || lastStopReason === "aborted")
            return;
          yield* ringCompletionSound(ctx);
        }),
      );
    });

    pi.on("session_shutdown", () => {
      requestPending = false;
      lastStopReason = undefined;
    });
  };

  return { applyTitle, register };
}
