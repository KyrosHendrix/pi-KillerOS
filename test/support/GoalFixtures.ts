import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { record, stringField } from "./JsonRecord.ts";
import type { GoalState } from "../../src/goal-model.ts";

type RecordValue = Record<string, unknown>;
type SavedGoalEntry = {
  id: string;
  event: string;
  state: RecordValue | null;
};

export function savedGoalEntries(entries: RecordValue[]): SavedGoalEntry[] {
  return entries.flatMap((entry) => {
    if (entry.type !== "custom" || entry.customType !== "killeros-goal")
      return [];
    const data = record(entry.data);
    const state = data.state === null ? null : record(data.state);
    return [
      {
        id: stringField(entry, "id"),
        event: stringField(data, "event"),
        state,
      },
    ];
  });
}

export function providerBodyIncludes(body: RecordValue, text: string): boolean {
  const raw = JSON.stringify(body);
  return raw.includes(text) || raw.includes(JSON.stringify(text).slice(1, -1));
}

export function fileBaseline(file: string) {
  const content = readFileSync(file);
  return {
    exists: true,
    size: content.length,
    mtimeMs: statSync(file).mtimeMs,
    contentHash: createHash("sha256").update(content).digest("hex"),
  };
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
