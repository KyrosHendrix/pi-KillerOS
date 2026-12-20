import assert from "node:assert/strict";
import { isRecord } from "./JsonRecord.ts";
import type { GoalState } from "../../src/goal-model.ts";

type RecordValue = Record<string, unknown>;
export type SavedGoalEntry = {
  id: string;
  event: string;
  state: RecordValue | null;
};

export function record(value: unknown, label = "JSON object"): RecordValue {
  if (!isRecord(value))
    throw new Error(`Expected ${label} to be a JSON object`);
  return value;
}

export function records(value: unknown, label = "JSON array"): RecordValue[] {
  if (!Array.isArray(value))
    throw new Error(`Expected ${label} to be a JSON array`);
  return value.map((entry) => record(entry, label));
}

export function parseJson(value: string): unknown {
  return JSON.parse(value);
}

export function stringField(value: RecordValue, name: string): string {
  const field = value[name];
  if (typeof field !== "string")
    throw new Error(`Expected string field ${name}`);
  return field;
}

export function numberField(value: RecordValue, name: string): number {
  const field = value[name];
  if (typeof field !== "number" || !Number.isFinite(field))
    throw new Error(`Expected numeric field ${name}`);
  return field;
}

export function savedGoalEntries(entries: RecordValue[]): SavedGoalEntry[] {
  return entries.flatMap((entry) => {
    if (entry.type !== "custom" || entry.customType !== "killeros-goal")
      return [];
    const data = record(entry.data, "saved goal entry data");
    const state =
      data.state === null ? null : record(data.state, "saved goal state");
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

export function assertGoalIdle(state: RecordValue, label: string): void {
  assert.equal(
    state.isStreaming,
    false,
    `${label}: Pi must not still be streaming`,
  );
  assert.equal(
    state.isCompacting,
    false,
    `${label}: Pi must not still be compacting`,
  );
  assert.equal(
    state.pendingMessageCount,
    0,
    `${label}: no follow-up may remain queued`,
  );
}

export function probeEventCount(events: RecordValue[], type: string): number {
  return events.filter((event) => event.type === type).length;
}

export function goalState(status: "active" | "paused" = "paused", turns = 0) {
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
    turnPhase: "ready",
  } satisfies Partial<GoalState>;
  return status === "active"
    ? { ...common, status, activeStartedAt: now }
    : { ...common, status };
}
