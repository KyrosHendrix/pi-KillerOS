import type { GoalState } from "../../src/goal-model.ts";
import type { Json } from "./JsonRecord.ts";

export function providerBodyIncludes(body: Json, text: string): boolean {
  const raw = JSON.stringify(body);
  return raw.includes(text) || raw.includes(JSON.stringify(text).slice(1, -1));
}

export function goalState(
  status: "active" | "paused" | "blocked" | "complete" = "paused",
  turns = 0,
) {
  const now = Date.now();
  const common = {
    version: 1,
    revision: 1,
    objective: "Old objective before the user edit",
    createdAt: now,
    updatedAt: now,
    activeMilliseconds: 0,
    turns,
    blockedAuditStartTurn: 0,
    baselineTokens: 0,
    maxTurns: 20,
  } satisfies Partial<GoalState>;
  if (status === "active")
    return {
      ...common,
      status,
      activeStartedAt: now,
      turnPhase: "ready" as const,
    };
  return status === "paused"
    ? { ...common, status, turnPhase: "ready" as const }
    : { ...common, status, result: `The goal is ${status}` };
}
