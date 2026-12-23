import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "./support/EffectTest.ts";
import { goalState } from "./support/GoalFixtures.ts";
import { record } from "./support/JsonRecord.ts";
import { say, type ProviderRequest } from "./support/LocalProvider.ts";
import { declares, goalTool, scenarioRunner } from "./support/ScenarioPi.ts";

const run = scenarioRunner("killeros-print-json-");
const taskList = "killeros_task_list";
const personalMarker = "KILLEROS_PRINT_PERSONAL_INSTRUCTIONS";
const text = (request: ProviderRequest): string =>
  JSON.stringify(request.body.messages);

for (const mode of ["print", "json"] as const)
  for (const trusted of [true, false])
    test(`installed Pi ${mode} mode preserves trust and rejects interactive workflows (trusted: ${trusted})`, function* (t) {
      const killeros = {
        autoCompaction: { enabled: true, percentRemaining: 99 },
      };
      yield* run(t, { killeros }, function* (pi) {
        execFileSync("git", ["init", "--quiet", pi.project]);
        writeFileSync(path.join(pi.project, "AGENTS.local.md"), personalMarker);
        yield* pi.oneShot(mode, "/goal Unsupported goal", trusted);
        assert.deepEqual(pi.goals(), []);
        pi.counts({ requests: 0 });

        const steps = [
          { text: "Verify the restrictions", status: "completed" },
        ];
        pi.provider.enqueue(
          {
            kind: "calls",
            calls: [
              {
                name: taskList,
                arguments: { steps, explanation: "Check the restrictions" },
              },
            ],
            usageTokens: 2_000,
          },
          say("Noninteractive workflow verified", 2_000),
        );
        const output = yield* pi.oneShot(mode, "Verify restrictions", trusted);
        assert.match(output, /Noninteractive workflow verified/u);
        const [first, second] = pi.provider.requests;
        assert.equal(text(first).split(personalMarker).length - 1, +trusted);
        assert.ok(declares(first, taskList) && !declares(first, goalTool));
        assert.match(text(second), /Task list updated: 1\/1 completed\./u);
        assert.deepEqual(pi.events("session_before_compact"), []);
        if (mode === "json")
          assert.ok(
            output
              .trim()
              .split("\n")
              .map((line) => record(JSON.parse(line)))
              .some(
                ({ type, aborted }) =>
                  type === "agent_settled" && aborted === false,
              ),
          );
      });
    });

test("legacy saved goals stay inactive in print and JSON modes", function* (t) {
  yield* run(t, {}, function* (pi) {
    const legacy: Record<string, unknown> = goalState("active", 1);
    for (const field of ["blockedAuditStartTurn", "maxTurns", "turnPhase"])
      delete legacy[field];
    const file = pi.seedGoal(legacy, "turn");
    const seeded = pi.sessionFile;
    for (const [index, mode] of (["print", "json"] as const).entries()) {
      pi.sessionFile = file;
      pi.provider.enqueue(say("The saved goal is inspected."));
      yield* pi.oneShot(mode, "Inspect the saved goal");
      const request = pi.provider.requests[index];
      assert.ok(!declares(request, goalTool));
      assert.doesNotMatch(text(request), /Active KillerOS goal/u);
      assert.deepEqual(pi.goals(), [legacy]);
    }
    pi.sessionFile = seeded;
  });
});
