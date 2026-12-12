import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerRequestActivity } from "./src/activity.ts";
import {
  AUTO_COMPACT_COMMAND_SYNTAX,
  registerAutoCompaction,
} from "./src/auto-compaction.ts";
import {
  createSlashCommandResolver,
  registerAliases,
  registerSlashAutocomplete,
} from "./src/commands.ts";
import { registerFooter } from "./src/footer.ts";
import {
  GOAL_COMMAND_SYNTAX,
  registerGoalCommand,
} from "./src/goal-command.ts";
import { registerGoalInterface } from "./src/goal-interface.ts";
import { registerGoalRuntime } from "./src/goal-runtime.ts";
import { registerGoalSettlement } from "./src/goal-settlement.ts";
import { HANDOFF_COMMAND_SYNTAX, registerHandoff } from "./src/handoff.ts";
import { registerLifecycleHooks } from "./src/hooks.ts";
import {
  createCompletionNotifications,
  type CompletionNotificationDependencies,
} from "./src/notifications.ts";
import { registerCodexFastMode } from "./src/codex-fast.ts";
import { registerPersonalInstructions } from "./src/personal-instructions.ts";
import { registerQuestionTool } from "./src/question.ts";
import { createGoalRuntime } from "./src/goal-model.ts";
import { registerShellUi } from "./src/shell-ui.ts";
import { registerTaskList } from "./src/task-list.ts";
import { registerWorkedFor } from "./src/worked-for.ts";

export {
  contextPercentRemaining,
  formatCost,
  formatContextProgress,
} from "./src/footer.ts";
export { executeHook } from "./src/hooks.ts";
export interface KillerosOptions {
  completionNotifications?: CompletionNotificationDependencies;
  /** Output-token budget for /handoff summaries; invalid values fall back to killeros.json, then the default. */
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
  registerQuestionTool(pi);
  registerTaskList(pi);
  registerAliases(pi);
  registerHandoff(pi, goalRuntime, options.handoffMaxTokens);
  registerSlashAutocomplete(pi, commandResolver);
  const updateFooterPreference = registerFooter(pi, goalRuntime);
  registerCodexFastMode(pi);
  const registerSettledHooks = registerLifecycleHooks(pi);
  registerWorkedFor(pi);
  const goalCompaction = registerGoalSettlement(pi, goalRuntime);
  registerAutoCompaction(pi, {
    goal: goalCompaction,
    onPreferenceChange: updateFooterPreference,
  });
  registerRequestActivity(pi);
  completionNotifications.register();
  registerSettledHooks();
}
