import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerRequestActivity } from "./activity.ts";
import {
  AUTO_COMPACT_COMMAND_SYNTAX,
  registerAutoCompaction,
} from "./auto-compaction.ts";
import {
  createSlashCommandResolver,
  registerSlashAutocomplete,
} from "./commands.ts";
import { registerFooter } from "./footer.ts";
import { GOAL_COMMAND_SYNTAX, registerGoalCommand } from "./goal-command.ts";
import { registerGoalInterface } from "./goal-interface.ts";
import { registerGoalRuntime } from "./goal-runtime.ts";
import { registerGoalSettlement } from "./goal-settlement.ts";
import { HANDOFF_COMMAND_SYNTAX, registerHandoff } from "./handoff.ts";
import {
  createCompletionNotifications,
  type CompletionNotificationDependencies,
} from "./notifications.ts";
import {
  CODEX_FAST_COMMAND_SYNTAX,
  registerCodexFastMode,
} from "./codex-fast.ts";
import { registerPersonalInstructions } from "./personal-instructions.ts";
import { createGoalRuntime } from "./goal-model.ts";
import { registerShellUi } from "./shell-ui.ts";
import { registerTaskList } from "./task-list.ts";
import { registerWorkedFor } from "./worked-for.ts";

export {
  contextPercentRemaining,
  formatCost,
  formatContextProgress,
} from "./footer.ts";
export interface KillerosOptions {
  completionNotifications?: CompletionNotificationDependencies;
  handoffMaxTokens?: number;
}

export default function Killeros(
  pi: ExtensionAPI,
  options: KillerosOptions = {},
): void {
  if (process.platform !== "win32")
    throw new Error("KillerOS supports Windows only.");
  const goalRuntime = createGoalRuntime();
  const commandResolver = createSlashCommandResolver(pi, {
    "auto-compact": AUTO_COMPACT_COMMAND_SYNTAX,
    "codex-fast": CODEX_FAST_COMMAND_SYNTAX,
    goal: GOAL_COMMAND_SYNTAX,
    handoff: HANDOFF_COMMAND_SYNTAX,
  });
  const completionNotifications = createCompletionNotifications(
    pi,
    options.completionNotifications,
  );
  registerShellUi(pi, commandResolver, completionNotifications.applyTitle);
  registerGoalInterface(pi, goalRuntime);
  registerGoalCommand(pi, goalRuntime);
  registerGoalRuntime(pi, goalRuntime);
  registerPersonalInstructions(pi);
  const runningTaskListStep = registerTaskList(pi);
  registerHandoff(pi, goalRuntime, options.handoffMaxTokens);
  registerSlashAutocomplete(pi, commandResolver);
  const updateFooterPreference = registerFooter(pi, goalRuntime);
  registerCodexFastMode(pi);
  registerWorkedFor(pi);
  const goalCompaction = registerGoalSettlement(pi, goalRuntime);
  registerAutoCompaction(pi, {
    goal: goalCompaction,
    onPreferenceChange: updateFooterPreference,
  });
  registerRequestActivity(pi, runningTaskListStep);
  completionNotifications.register();
}
