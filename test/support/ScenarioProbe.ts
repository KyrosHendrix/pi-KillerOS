import fs from "node:fs";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as Schema from "effect/Schema";

const ScenarioPlan = Schema.Struct({
  actions: Schema.optional(
    Schema.Array(
      Schema.Literals(["custom", "default", "cancel", "cancel-on-abort"]),
    ),
  ),
  held: Schema.optional(Schema.Array(Schema.Number)),
  compactionEndDelay: Schema.optional(Schema.Number),
  heldFiles: Schema.optional(
    Schema.Array(Schema.Struct({ path: Schema.String, call: Schema.Number })),
  ),
  holdAtAgentEnd: Schema.optional(Schema.Boolean),
  settledPrompt: Schema.optional(Schema.String),
  toolOutputLength: Schema.optional(Schema.Number),
  toolWaitsForCancel: Schema.optional(Schema.Boolean),
  rivalCommand: Schema.optional(Schema.Boolean),
});
export type ScenarioPlan = typeof ScenarioPlan.Type;
export const lateSettlement = `export default (pi) => pi.on("agent_settled", (event, ctx) =>
  pi.events.emit("probe-settled", { aborted: event.aborted === true, idle: ctx.isIdle(), pending: ctx.hasPendingMessages() }));`;
const readPlan = Schema.decodeUnknownSync(Schema.fromJsonString(ScenarioPlan));

export default function scenarioProbe(pi: ExtensionAPI): void {
  const directory = fs.readFileSync(
    path.join(process.env.PI_CODING_AGENT_DIR ?? "", "probe-directory"),
    "utf8",
  );
  const inDirectory = (name: string): string => path.join(directory, name);
  const lstat = fsp.lstat.bind(fsp);
  const inspected = new Map<string, number>();
  const append = fs.appendFileSync.bind(fs);
  const armed = new Set<string>();
  let goalWrites = 0;
  let settledPromptSent = false;

  const readLines = (): string[] =>
    fs
      .readFileSync(inDirectory("probe.jsonl"), "utf8")
      .split("\n")
      .slice(0, -1);
  const compactionCount = (): number =>
    readLines().filter((line) =>
      line.includes('"type":"session_before_compact"'),
    ).length;
  const report = (type: string, details: object = {}): void => {
    const event = { sequence: readLines().length + 1, type, ...details };
    append(inDirectory("probe.jsonl"), `${JSON.stringify(event)}\n`);
  };
  const plan = (): ScenarioPlan =>
    readPlan(fs.readFileSync(inDirectory("plan.json"), "utf8"));
  const released = async (token: string): Promise<void> => {
    report("held", { token });
    const deadline = Date.now() + 60_000;
    while (!fs.existsSync(inDirectory(`${token}.release`))) {
      if (Date.now() > deadline) throw new Error(`${token} was not released`);
      await sleep(5);
    }
  };
  const arm = (kind: string) => (): { cancel: true } | undefined => {
    report(`session_before_${kind}`, { cancelledByProbe: armed.has(kind) });
    return armed.has(kind) ? { cancel: true } : undefined;
  };

  fs.appendFileSync = (file, data, options) => {
    if (String(data).includes('"customType":"killeros-goal"')) {
      const mode = fs.existsSync(inDirectory("fault-mode"))
        ? fs.readFileSync(inDirectory("fault-mode"), "utf8")
        : "";
      if (
        mode === "deny-next" ||
        (mode === "deny-one" && ++goalWrites === 1) ||
        (mode === "allow-one" && ++goalWrites > 1)
      ) {
        report("append_fault", { pid: process.pid, file: String(file) });
        throw new Error("session storage unavailable");
      }
    }
    append(file, data, options);
  };
  const holdingLstat = async (...args: Parameters<typeof lstat>) => {
    const { heldFiles = [] } = plan();
    const sought = path.resolve(String(args[0])).toLowerCase();
    const index = heldFiles.findIndex(
      (held) => path.resolve(held.path).toLowerCase() === sought,
    );
    const call = (inspected.get(sought) ?? 0) + 1;
    inspected.set(sought, call);
    if (heldFiles[index]?.call === call) await released(`file-${index}`);
    return lstat(...args);
  };
  Object.assign(fsp, { lstat: holdingLstat });
  syncBuiltinESMExports();
  const goalTool = (): boolean =>
    pi.getActiveTools().includes("killeros_goal_update");

  pi.registerTool({
    name: "fixture_tool",
    label: "Fixture tool",
    description: "Finishes the request",
    parameters: { type: "object", properties: {} },
    execute: async (_id, _params, signal) => {
      const { toolWaitsForCancel, toolOutputLength = 0 } = plan();
      if (toolWaitsForCancel) {
        report("tool_waiting");
        await new Promise((resolve) => {
          signal?.addEventListener("abort", resolve, { once: true });
        });
      }
      return {
        content: [
          { type: "text", text: "Finished.".padEnd(toolOutputLength, ".") },
        ],
        details: {},
        terminate: true,
      };
    },
  });
  pi.registerCommand("probe-cancel", {
    description: "Cancel the next switch, fork, or tree navigation",
    handler: async (kind) => {
      armed.clear();
      armed.add(kind.trim());
      report("cancel_armed", { kind: kind.trim() });
    },
  });
  pi.registerCommand("probe-navigate", {
    description: "Navigate the session tree to a supplied entry id",
    handler: async (targetId, ctx) => {
      try {
        const { cancelled } = await ctx.navigateTree(targetId.trim(), {
          summarize: false,
        });
        report("navigation_result", { cancelled });
      } catch (error) {
        report("navigation_result", {
          failed: error instanceof Error ? error.message : String(error),
        });
      }
    },
  });
  pi.registerCommand("probe-reload", {
    description: "Reload the extension runtime",
    handler: async (_args, ctx) => {
      try {
        await ctx.reload();
      } catch (error) {
        report("reload_refused", {
          message: error instanceof Error ? error.message : String(error),
        });
      }
    },
  });
  pi.registerCommand("probe-abort", {
    description: "Abort the active agent run",
    handler: async (_args, ctx) => {
      ctx.abort();
      report("abort_requested");
    },
  });

  pi.on("session_start", ({ reason }, ctx) => {
    const commands = pi.getCommands().map(({ name }) => name);
    report("session_start", { mode: ctx.mode, reason, commands });
  });
  pi.on("agent_start", () => {
    report("agent_start");
    if (plan().rivalCommand)
      pi.registerCommand("auto-compact", {
        description: "Rival command",
        handler: async () => {},
      });
  });
  pi.on("message_start", ({ message }) =>
    report(
      "message_start",
      message.role === "custom"
        ? { customType: message.customType, display: message.display }
        : { role: message.role },
    ),
  );
  pi.on("tool_execution_start", ({ toolName }, { signal }) => {
    report("tool_started", { toolName });
    signal?.addEventListener(
      "abort",
      () => report("tool_aborted", { toolName }),
      { once: true },
    );
  });
  pi.on("turn_end", (_event, ctx) =>
    report("turn_end", { usage: ctx.getContextUsage() ?? null }),
  );
  pi.on("agent_end", async ({ messages }) => {
    const answer = [...messages]
      .reverse()
      .find(({ role }) => role === "assistant");
    report("agent_end", {
      goalTool: goalTool(),
      ...(answer?.role === "assistant"
        ? { stopReason: answer.stopReason, errorMessage: answer.errorMessage }
        : {}),
    });
    if (
      plan().holdAtAgentEnd &&
      !fs.existsSync(inDirectory("agent-end.release"))
    )
      await released("agent-end");
  });
  const settled = (state: unknown): void =>
    report("agent_settled", {
      goalTool: goalTool(),
      ...(state instanceof Object ? state : {}),
    });
  const stopListening = pi.events.on("probe-settled", settled);
  pi.on("agent_settled", async (event, ctx) => {
    const { settledPrompt } = plan();
    if (!fs.existsSync(inDirectory("settled.mjs")))
      settled({
        aborted: event.aborted === true,
        idle: ctx.isIdle(),
        pending: ctx.hasPendingMessages(),
      });
    if (!settledPrompt || settledPromptSent) return;
    settledPromptSent = true;
    await sleep(200);
    pi.sendUserMessage(settledPrompt);
  });
  pi.on("session_before_switch", arm("switch"));
  pi.on("session_before_fork", arm("fork"));
  pi.on("session_before_tree", arm("tree"));
  pi.on("session_tree", ({ newLeafId, oldLeafId }) =>
    report("session_tree", { newLeafId, oldLeafId }),
  );
  pi.on("session_before_compact", async (event) => {
    const { actions, held } = plan();
    const index = compactionCount() + 1;
    const { preparation, reason, signal, willRetry } = event;
    const { tokensBefore, firstKeptEntryId } = preparation;
    report("session_before_compact", {
      index,
      reason,
      willRetry,
    });
    const aborted = new Promise<void>((resolve) => {
      const abort = (): void => {
        report("compaction_aborted", { index });
        resolve();
      };
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
    });
    if (held?.includes(index)) await released(`summary-${index}`);
    const action = actions?.[index - 1];
    if (action === "cancel-on-abort") await aborted;
    if (action === "cancel" || action === "cancel-on-abort")
      return { cancel: true };
    if (action !== "custom") return undefined;
    const summary =
      "Fixture summary. Preserve the current goal state and next authorized step.";
    return { compaction: { summary, firstKeptEntryId, tokensBefore } };
  });
  pi.on(
    "session_compact",
    async ({ compactionEntry, fromExtension, reason }) => {
      report("session_compact", {
        index: compactionCount(),
        reason,
        fromExtension,
        summary: compactionEntry.summary,
      });
      const { compactionEndDelay } = plan();
      if (compactionEndDelay) await sleep(compactionEndDelay);
    },
  );
  pi.on("session_compact_failed", (event) =>
    report("session_compact_failed", {
      reason: event.reason,
      errorMessage: event.errorMessage,
      aborted: event.aborted,
      willRetry: event.willRetry,
      fromExtension: event.fromExtension,
    }),
  );
  pi.on("session_shutdown", ({ reason }) => {
    stopListening();
    fs.appendFileSync = append;
    fsp.lstat = lstat;
    syncBuiltinESMExports();
    report("session_shutdown", { reason });
  });
}
