import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "./support/EffectTest.ts";
import { goalState } from "./support/GoalFixtures.ts";
import { has, record } from "./support/JsonRecord.ts";
import { decide, say } from "./support/LocalProvider.ts";
import { scenarioRunner } from "./support/ScenarioPi.ts";

const run = scenarioRunner("killeros-goal-handoff-");
const settings = { compaction: { enabled: false } };
const killeros = { autoCompaction: { enabled: false } };
const progress = (turn: number) =>
  decide({
    status: "continue",
    evidence: `Progress on turn ${turn}`,
    nextAction: `Perform work on turn ${turn + 1}`,
  });
const settled = say("Settled.");

test("quoted Create rejects a missing file, then accepts file proof on resume", function* (t) {
  yield* run(t, { settings, killeros }, function* (pi) {
    const evidence = "Verified the requested artifact.";
    const complete = decide({ status: "complete", evidence });
    pi.provider.enqueue(complete, settled);
    yield* pi.settled(
      yield* pi.prompt(
        "/goal Create `./summary.md` describing this repository's entry points, verified against the source files",
      ),
    );
    const paused = pi.goal();
    has(paused, { status: "paused", stopReason: "no turn decision" });
    has(record(paused.verification), {
      kind: "file",
      baseline: { exists: false },
    });
    writeFileSync(path.join(pi.project, "summary.md"), "The entry points.");
    pi.provider.enqueue(complete, settled);
    yield* pi.settled(yield* pi.prompt("/goal resume"));
    has(pi.goal(), {
      status: "complete",
      lastDecision: {
        kind: "complete",
        turn: 2,
        evidence,
        verification: "file",
      },
    });
  });
});

test("editing a paused goal applies the shared Create inference without resetting counters", function* (t) {
  yield* run(t, { settings, killeros }, function* (pi) {
    yield* pi.switchTo(pi.seedGoal(goalState("paused", 4), "pause"));
    for (const [objective, inferred] of [
      ["Create `./summary.md` and review `./summary.md`", true],
      ["Create `./summary.md` and `./other.md`", false],
      ['Create "a concise summary"', false],
      ["Create `./reports/`", false],
      ["Create `https://example.com/summary.md`", false],
    ] as const) {
      yield* pi.prompt(`/goal edit ${objective}`);
      const goal = pi.goal();
      has(goal, { objective, status: "paused", turns: 4, maxTurns: 20 });
      assert.equal(record(goal.verification ?? {}).kind === "file", inferred);
    }
    pi.counts({ requests: 0 });
  });
});

test("saved turn-17 work stops at 20 and explicit resume finishes at 22", function* (t) {
  yield* run(t, { settings, killeros }, function* (pi) {
    pi.provider.enqueue(
      ...[18, 19, 20].flatMap((turn) => [progress(turn), settled]),
    );
    const before = pi.cursor();
    yield* pi.switchTo(pi.seedGoal(goalState("active", 17)));
    yield* pi.settled(before, 3);
    has(pi.goal(), { status: "paused", turns: 20, maxTurns: 20 });
    assert.equal(pi.goalEvents().at(-1), "limit");
    pi.provider.enqueue(
      progress(21),
      settled,
      decide({ status: "complete", evidence: "Verified the turn boundary." }),
      settled,
    );
    yield* pi.settled(yield* pi.prompt("/goal resume"), 2);
    has(pi.goal(), { status: "complete", turns: 22, maxTurns: 40 });
    pi.counts({ requests: 10 });
  });
});

test("blocker audits tell the model when to stop and what the user must do", function* (t) {
  yield* run(t, { settings, killeros }, function* (pi) {
    yield* pi.block("Finish the objective after verifying the service");
    assert.deepEqual(
      pi.toolResults().map(({ text }) => text),
      [
        ...[1, 2].map(
          (audit) =>
            `Blocker audit ${audit}/3 recorded; the goal remains active: Missing prerequisite ${audit}\nNext: do not call killeros_goal_update again in this request. End your response with a short status; if turns remain, KillerOS starts the next goal turn after this request settles.`,
        ),
        "Goal marked blocked: Missing prerequisite 3\nNext: automatic goal turns have stopped; do not call killeros_goal_update again. End this request by telling the user what blocks the goal and exactly what they must provide or do, then that /goal resume continues it.",
      ],
    );
  });
});
