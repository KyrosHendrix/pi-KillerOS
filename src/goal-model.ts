import { Schema } from "./effect.ts";
import { errorMessage } from "./errors.ts";

export const GOAL_CONTINUATION_TYPE = "killeros-goal-continuation";

export const GOAL_TURN_TYPE = "killeros-goal-turn";

export class GoalError extends Schema.TaggedError<GoalError>()("GoalError", {
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

export function goalError(cause: unknown): GoalError {
  return new GoalError({ message: errorMessage(cause), cause });
}

export type GoalStatus = "active" | "paused" | "blocked" | "complete";

type GoalTurnPhase = "ready" | "in-flight" | "authorized";

interface GoalContinueReport {
  turn: number;
  evidence: string;
  nextAction: string;
}

export type GoalTurnDecision =
  | ({ kind: "continue" } & GoalContinueReport)
  | {
      kind: "blocker-audit";
      turn: number;
      blockerKey: string;
      streak: number;
      evidence: string;
    }
  | {
      kind: "blocked";
      turn: number;
      blockerKey: string;
      streak: 3;
      evidence: string;
    }
  | {
      kind: "complete";
      turn: number;
      evidence: string;
      verification: "file" | "model-reported";
      files?: readonly string[];
    };

export type GoalPendingDecision = Extract<
  GoalTurnDecision,
  { kind: "continue" | "blocker-audit" }
>;

export interface GoalBlockerAudit {
  key: string;
  streak: number;
  lastTurn: number;
  evidence?: string;
}

export interface GoalStateCommon {
  version: 1;
  revision: number;
  objective: string;
  createdAt: number;
  updatedAt: number;
  activeMilliseconds: number;
  turns: number;
  blockedAuditStartTurn: number;
  baselineTokens: number;
  maxTurns?: number;
  turnPhase?: GoalTurnPhase;
  turnDecision?: GoalPendingDecision;
  lastDecision?: GoalTurnDecision;
  lastContinueReport?: GoalContinueReport;
  stopReason?: string;
}

export type GoalState = GoalStateCommon &
  (
    | {
        status: "active";
        activeStartedAt: number;
        result?: string;
        blockerAudit?: GoalBlockerAudit;
        resumeAfterManualCompaction?: never;
      }
    | {
        status: "paused";
        activeStartedAt?: never;
        result?: string;
        blockerAudit?: GoalBlockerAudit;
        resumeAfterManualCompaction?: true;
      }
    | {
        status: "blocked";
        activeStartedAt?: never;
        result: string;
        blockerAudit?: GoalBlockerAudit;
        resumeAfterManualCompaction?: never;
      }
    | {
        status: "complete";
        activeStartedAt?: never;
        result: string;
        blockerAudit?: never;
        resumeAfterManualCompaction?: never;
      }
  );

interface AutomaticGoalCompaction {
  pausedRevision: number;
  outcome: "pending" | "ended";
  turnSettled: boolean;
  turn: number;
  resumeUndecidedTurn: boolean;
  ownsRequest: boolean;
}

interface GoalTurnExecution {
  turn: number;
  revision: number;
}

type BlockedGoalCompletion =
  | {
      kind: "eligible";
      state: Extract<GoalState, { status: "blocked" }>;
      generation: number;
    }
  | { kind: "accepted"; generation: number };

export interface ContinuationHold {
  readonly keepsManualRecovery: boolean;
}

export interface GoalRuntime {
  state?: GoalState;
  continuationScheduled: boolean;
  continuationHeld?: ContinuationHold;
  goalTurnInFlight: boolean;
  agentEndObserved: boolean;
  stoppingRun: boolean;
  compacting: boolean;
  goalTurn?: GoalTurnExecution;
  blockedCompletion?: BlockedGoalCompletion;
  automaticCompaction?: AutomaticGoalCompaction;
  persistenceRetryNeeded: boolean;
  lastStopReason?: string;
  lastError?: string;
  lifecycleGeneration: number;
  commandEpoch: number;
  readonly changeListeners: Set<() => void>;
}

export function createGoalRuntime(): GoalRuntime {
  return {
    continuationScheduled: false,
    goalTurnInFlight: false,
    agentEndObserved: false,
    stoppingRun: false,
    compacting: false,
    persistenceRetryNeeded: false,
    lifecycleGeneration: 0,
    commandEpoch: 0,
    changeListeners: new Set(),
  };
}

export function onGoalChange(runtime: GoalRuntime, listener: () => void): void {
  runtime.changeListeners.add(listener);
}

export function notifyGoalChange(runtime: GoalRuntime): void {
  for (const listener of runtime.changeListeners) listener();
}
