import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "./support/EffectTest.ts";
import { goalState } from "./support/GoalFixtures.ts";
import { has } from "./support/JsonRecord.ts";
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

test("a file the agent names must exist before the goal completes", function* (t) {
  yield* run(t, { settings, killeros }, function* (pi) {
    const evidence = "Checked the requested file.";
    const complete = decide({
      status: "complete",
      evidence,
      files: ["./summary.md"],
    });
    pi.provider.enqueue(complete, settled);
    yield* pi.settled(
      yield* pi.prompt(
        "/goal Create `./summary.md` describing this repository's entry points",
      ),
    );
    has(pi.goal(), { status: "paused", stopReason: "no turn decision" });
    const file = path.join(pi.project, "summary.md");
    writeFileSync(file, "The entry points.");
    pi.provider.enqueue(complete, settled);
    yield* pi.settled(yield* pi.prompt("/goal resume"));
    has(pi.goal(), {
      status: "complete",
      lastDecision: {
        kind: "complete",
        turn: 2,
        evidence,
        verification: "file",
        files: [file],
      },
    });
  });
});

test("editing a paused goal does not reset its counters", function* (t) {
  yield* run(t, { settings, killeros }, function* (pi) {
    yield* pi.switchTo(pi.seedGoal(goalState("paused", 4), "pause"));
    const objective = "Create `./summary.md` and `./other.md`";
    yield* pi.prompt(`/goal edit ${objective}`);
    has(pi.goal(), { objective, status: "paused", turns: 4, maxTurns: 20 });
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
