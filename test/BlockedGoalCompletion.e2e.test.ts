import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import * as Effect from "effect/Effect";
import { test, wait } from "./support/EffectTest.ts";
import {
  fileBaseline,
  goalState,
  providerBodyIncludes,
} from "./support/GoalFixtures.ts";
import { has, numberField, record, type Json } from "./support/JsonRecord.ts";
import {
  decide,
  fail,
  say,
  type ProviderReply,
} from "./support/LocalProvider.ts";
import {
  declares,
  goalContinuation,
  goalTool,
  scenarioRunner,
  type ScenarioPi,
} from "./support/ScenarioPi.ts";

const run = scenarioRunner("killeros-blocked-goal-");
const settings = { compaction: { enabled: false } };
const done = say("The request is finished.");
const verify =
  "Verify the deliverable and record completion if the whole objective is done.";
const calls = (...decisions: Json[]): ProviderReply => ({
  kind: "calls",
  calls: decisions.map((decision) => ({ name: goalTool, arguments: decision })),
});
const completing = (evidence: unknown): ProviderReply =>
  decide({ status: "complete", evidence });

const ask = Effect.fnUntraced(function* (
  pi: ScenarioPi,
  message: string,
  ...replies: ProviderReply[]
) {
  pi.provider.enqueue(...replies);
  yield* pi.settled(yield* pi.prompt(message));
});

function assertCompleted(pi: ScenarioPi, blocked: Json, decision: Json): void {
  const {
    objective,
    createdAt,
    baselineTokens,
    verification,
    turns,
    maxTurns,
    activeMilliseconds,
  } = blocked;
  has(pi.goal(), {
    status: "complete",
    blockerAudit: undefined,
    revision: numberField(blocked, "revision") + 1,
    result: decision.evidence,
    lastDecision: { kind: "complete", turn: turns, ...decision },
    ...{
      objective,
      createdAt,
      baselineTokens,
      verification,
      turns,
      maxTurns,
      activeMilliseconds,
    },
  });
}

test("a later ordinary TUI request completes the same blocked goal once", function* (t) {
  yield* run(t, { mode: "tui", settings }, function* (pi) {
    const target = path.join(pi.project, "target.md");
    writeFileSync(target, "Original baseline\n");
    const objective = "Fix `target.md`";
    const evidence = "Checked every acceptance criterion";
    const early = { status: "complete", evidence: "Too early" };
    const blocker = (attempt: number) => ({
      status: "blocked",
      blockerKey: "external",
      evidence: `Missing prerequisite ${attempt}`,
    });
    pi.provider.enqueue(
      decide(blocker(1)),
      done,
      decide(blocker(2)),
      done,
      calls(blocker(3), early),
      done,
    );
    yield* pi.settled(yield* pi.prompt(`/goal ${objective}`), 3);
    yield* pi.screen("Goal blocked", "/goal blocked");
    has(pi.toolResults().at(-1) ?? {}, { isError: true });
    assert.match(
      String(pi.toolResults().at(-1)?.text),
      /later ordinary request/iu,
    );
    const blocked = pi.goal();
    has(record(blocked.verification), {
      path: target,
      baseline: fileBaseline(target),
    });

    writeFileSync(target, "Changed original deliverable\n");
    yield* ask(
      pi,
      verify,
      calls(
        { status: "complete", evidence },
        { status: "complete", evidence: "Duplicate" },
      ),
      done,
    );
    const request = yield* pi.request(7);
    assert.ok(declares(request, goalTool));
    for (const text of ["Status: blocked", objective])
      assert.ok(providerBodyIncludes(request.body, text));
    yield* pi.screenUntil(
      (screen) =>
        screen.includes("Goal completed") && !screen.includes("/goal blocked"),
    );
    assert.deepEqual(pi.goalEvents(), [
      "set",
      "turn",
      "blocker-audit",
      "turn",
      "blocker-audit",
      "turn",
      "blocked",
      "complete",
    ]);
    assertCompleted(pi, blocked, { verification: "file", evidence });
    assert.match(String(pi.toolResults().at(-1)?.text), /no active/iu);
    has(pi.events("agent_settled").at(-1) ?? {}, { goalTool: false });
    pi.counts({ requests: 8, goalMessages: 3 });
  });
}, 240_000);

test("ordinary requests complete a blocked goal only with a valid complete decision", function* (t) {
  yield* run(t, { settings }, function* (pi) {
    const blocked = yield* pi.block("Audit the whole objective");
    const history = pi.goals();
    yield* ask(
      pi,
      "Continue the blocked goal if you can now.",
      fail(500, "The provider failed"),
    );
    assert.match(
      JSON.stringify((yield* pi.request(7)).body),
      /Status: blocked[^]*Audit the whole objective|Audit the whole objective[^]*Status: blocked/u,
    );
    has(pi.events("agent_end").at(-1) ?? {}, {
      stopReason: "error",
      goalTool: true,
    });
    has(pi.events("agent_settled").at(-1) ?? {}, { goalTool: false });
    yield* ask(pi, "Summarize the weather.", done);
    assert.deepEqual(pi.goals(), history);

    const attempt = { evidence: "Attempt" };
    const invalid: Json[] = [
      { ...attempt, status: "continue" },
      { ...attempt, status: "blocked", blockerKey: "external" },
      ...["pause", "resume", "clear", "replace", "unknown"].map((status) => ({
        ...attempt,
        status,
      })),
      ...["", "  ", "x".repeat(2_001)].map((evidence) => ({
        status: "complete",
        evidence,
      })),
    ];
    const raw = "  Audited\x1b[31m all criteria\u0007\nChecked results  ";
    const normalized = "Audited all criteria\nChecked results";
    yield* ask(
      pi,
      "Validate and complete the blocked goal.",
      calls(...invalid, { status: "complete", evidence: raw }),
      done,
    );
    const results = pi.toolResults().slice(3);
    const rejected = (pattern: RegExp) =>
      results.filter(({ isError, text }) => isError && pattern.test(text))
        .length;
    assert.equal(rejected(/A blocked goal accepts only complete/u), 2);
    assert.equal(rejected(/Goal evidence must not be empty/u), 1);
    assert.equal(
      rejected(/Validation failed for tool "killeros_goal_update"/u),
      7,
    );
    has(results.at(-1)?.details ?? {}, {
      status: "complete",
      verification: "model-reported",
      evidence: normalized,
    });
    assert.deepEqual(pi.goals().slice(0, -1), history);
    assertCompleted(pi, blocked, {
      verification: "model-reported",
      evidence: normalized,
    });
    yield* pi.notices();
    yield* pi.prompt("/goal");
    const status = String((yield* pi.notices()).at(-1)?.message);
    assert.ok(
      status.includes("Goal complete") &&
        status.includes(normalized) &&
        status.includes("3/20 turns"),
    );
    pi.counts({ requests: 10, goalMessages: 3 });

    yield* pi.switchTo(pi.seedGoal(blocked, "blocked"));
    yield* ask(
      pi,
      "Record completion with the numeric evidence.",
      completing(42),
      done,
    );
    assertCompleted(pi, blocked, {
      verification: "model-reported",
      evidence: "42",
    });
  });
}, 120_000);

const parkVerification = Effect.fnUntraced(function* (pi: ScenarioPi) {
  const target = path.join(pi.project, "target.md");
  writeFileSync(target, "Original baseline\n");
  const verification = {
    kind: "file",
    path: target,
    baseline: fileBaseline(target),
  };
  const blocked: Json = {
    ...goalState("blocked", 3),
    activeMilliseconds: 1_234,
    verification,
  };
  yield* pi.switchTo(pi.seedGoal(blocked, "blocked"));
  writeFileSync(target, "Changed original deliverable\n");
  pi.plan({ heldFiles: [{ path: target, call: 1 }] });
  pi.provider.enqueue(completing("Old snapshot"));
  const before = yield* pi.prompt(verify);
  yield* pi.event("held", { token: "file-0" });
  return { blocked, before };
});

function assertRejected(pi: ScenarioPi, pattern: RegExp): void {
  assert.ok(!pi.goalEvents().includes("complete"));
  assert.ok(
    pi.toolResults().some(({ isError, text }) => isError && pattern.test(text)),
  );
}

const changedGoal = /Goal changed while completion was being verified/u;

test("a blocked goal without a counted turn cannot be completed", function* (t) {
  yield* run(t, { settings }, function* (pi) {
    const blocked = goalState("blocked", 0);
    yield* pi.switchTo(pi.seedGoal(blocked, "blocked"));
    yield* ask(pi, verify, completing("Audited objective"), done);
    assert.match(
      JSON.stringify(pi.provider.requests[1].body.messages),
      /A zero-turn blocked goal cannot record completion/u,
    );
    assert.deepEqual(pi.goals(), [blocked]);
    pi.counts({ requests: 2 });
  });
});

test("blocked completion lands before a confirmed replacement starts as a new goal", function* (t) {
  yield* run(t, { settings, probeFirst: true }, function* (pi) {
    const { blocked, before } = yield* parkVerification(pi);
    pi.provider.enqueue(done, done);
    yield* pi.confirm(
      "/goal Replacement objective",
      Effect.sync(() => pi.release("file-0")),
    );
    yield* pi.settled(before, 2);
    assert.deepEqual(pi.goalEvents().slice(0, 3), [
      "blocked",
      "complete",
      "set",
    ]);
    has(record(pi.goals()[1]), {
      status: "complete",
      objective: blocked.objective,
      result: "Old snapshot",
    });
    has(pi.goal(), {
      objective: "Replacement objective",
      status: "paused",
      turns: 1,
      result: "no turn decision",
    });
    yield* pi.idle();
    pi.counts({ requests: 3 });
  });
}, 120_000);

test("clearing a blocked goal rejects its pending completion", function* (t) {
  yield* run(t, { settings, probeFirst: true }, function* (pi) {
    const { before } = yield* parkVerification(pi);
    pi.provider.enqueue(done);
    yield* pi.prompt("/goal clear");
    assert.deepEqual(yield* pi.notices(), [
      { message: "Goal cleared", type: "info" },
    ]);
    pi.release("file-0");
    yield* pi.settled(before);
    assertRejected(pi, changedGoal);
    assert.deepEqual(pi.goalEvents(), ["blocked", "clear"]);
    pi.counts({ requests: 2 });
  });
}, 120_000);

test("resuming a blocked goal rejects its pending completion and runs one turn", function* (t) {
  yield* run(t, { settings, probeFirst: true }, function* (pi) {
    const { before } = yield* parkVerification(pi);
    pi.provider.enqueue(done, done);
    yield* pi.prompt("/goal resume");
    pi.release("file-0");
    yield* pi.settled(before, 2);
    yield* pi.idle();
    assertRejected(pi, changedGoal);
    has(pi.goal(), {
      status: "paused",
      turns: 4,
      maxTurns: 20,
      result: "no turn decision",
    });
    pi.counts({ requests: 3, goalMessages: 1 });
  });
}, 120_000);

test("refused navigation and reload leave a cancelled blocked completion blocked", function* (t) {
  yield* run(t, { settings, probeFirst: true }, function* (pi) {
    const { blocked, before } = yield* parkVerification(pi);
    yield* pi.prompt(`/probe-navigate ${String(pi.branch().at(-1)?.id)}`);
    assert.match(
      String((yield* pi.event("navigation_result")).failed),
      /^Wait for the current response/u,
    );
    yield* pi.prompt("/probe-reload");
    yield* pi.event("reload_refused", {
      message: "Wait for the current response to finish before reloading.",
    });
    const aborting = pi.background("abort");
    yield* pi.event("tool_aborted", { toolName: goalTool });
    pi.release("file-0");
    assert.equal(yield* wait(aborting), undefined);
    yield* pi.settled(before);
    assertRejected(pi, /This operation was aborted/u);
    yield* pi.prompt("/probe-reload");
    const shutdown = yield* pi.event("session_shutdown", { reason: "reload" });
    yield* pi.event("session_start", { reason: "reload" }, shutdown.sequence);
    assert.equal(pi.events("session_tree").length, 0);
    assert.deepEqual(pi.goals(), [blocked]);
    pi.counts({ requests: 1 });
  });
}, 120_000);

test("a blocked completion that cannot be saved is retried in the same process", function* (t) {
  yield* run(t, { settings }, function* (pi) {
    const target = path.join(pi.project, "target.md");
    writeFileSync(target, "Original baseline\n");
    const blocked = yield* pi.block(`Fix \`${target}\``);
    const history = pi.goals();
    writeFileSync(target, "Changed original deliverable\n");
    pi.failGoalWrites("deny-next");
    yield* ask(pi, verify, completing("Not saved"), done);
    yield* pi.event("append_fault");
    assertRejected(pi, /Session storage unavailable/iu);
    assert.deepEqual(pi.goals(), history);
    has(pi.events("agent_end").at(-1) ?? {}, { goalTool: true });
    pi.failGoalWrites("off");
    const evidence = "Rechecked after storage recovery";
    yield* ask(
      pi,
      "Storage recovered. Recheck the same blocked objective.",
      completing(evidence),
      done,
    );
    assertCompleted(pi, blocked, { verification: "file", evidence });
    assert.deepEqual(
      pi
        .toolResults()
        .slice(-2)
        .map(({ isError }) => isError),
      [true, false],
    );
    assert.equal(pi.saved({ customType: goalContinuation }), 3);
    pi.counts({ requests: 10 });
  });
}, 120_000);
