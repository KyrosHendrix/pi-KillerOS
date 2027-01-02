import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import * as Effect from "effect/Effect";
import {
  scenarioRunner,
  declares,
  goalContinuation,
  goalTool,
  type ScenarioPi,
} from "./support/ScenarioPi.ts";
import { test } from "./support/EffectTest.ts";
import { goalState } from "./support/GoalFixtures.ts";
import { has, numberField, type Json } from "./support/JsonRecord.ts";
import {
  decide,
  fail,
  say,
  working as overflowing,
  type ProviderReply,
} from "./support/LocalProvider.ts";

const run = scenarioRunner("killeros-compact-goals-");
const always = {
  killeros: { autoCompaction: { enabled: true, percentRemaining: 100 } },
};
const tooSmall = {
  ...always,
  seed: () => {},
  settings: {
    compaction: { enabled: true, reserveTokens: 1, keepRecentTokens: 100_000 },
  },
};
const noDecision = { status: "paused", result: "no turn decision" };

function goalDecision(
  status: "continue" | "complete" | "blocked",
  turn: number,
): Json {
  return {
    status,
    evidence: `Audited acceptance vector ${turn}.`,
    ...(status === "continue"
      ? { nextAction: `Run authorized step ${turn + 1}.` }
      : {}),
    ...(status === "blocked" ? { blockerKey: "missing-prerequisite" } : {}),
  };
}

function writing(
  pi: ScenarioPi,
  name: string,
  usageTokens?: number,
): ProviderReply {
  return {
    kind: "write",
    filePath: path.join(pi.project, name),
    content: "Written by the public tool.",
    usageTokens,
  };
}

const resumeThenAbort = Effect.fnUntraced(function* (pi: ScenarioPi) {
  const request = pi.provider.requestCount + 1;
  const retry = pi.provider.hold(
    say("Explicit recovery after the write fault.", 0),
  );
  const before = yield* pi.prompt("/goal resume");
  yield* pi.request(request);
  assert.equal(pi.goal().status, "active");
  yield* pi.command("abort");
  yield* pi.event("agent_settled", { aborted: true }, before);
  retry.release();
  yield* pi.idle();
});

test("Automatic compaction resumes the interrupted goal turn once and then rearms", function* (t) {
  yield* run(t, { ...always, actions: ["custom", "custom"] }, function* (pi) {
    pi.provider.enqueue(writing(pi, "result.txt", 90_000));
    const recovery = pi.provider.hold(
      say("The recovery stops without a new decision.", 0),
    );
    const before = yield* pi.prompt(
      "/goal Verify one same-turn recovery after automatic compaction.",
    );
    assert.ok(declares(yield* pi.request(1), goalTool));
    yield* pi.preparing(1, before);
    assert.ok(existsSync(path.join(pi.project, "result.txt")));
    const settled = yield* pi.settled(before);
    assert.equal(settled.aborted, true);
    const compacted = yield* pi.compacted(1);
    has(pi.events("agent_end")[0], {
      stopReason: "aborted",
      errorMessage: "This operation was aborted",
    });
    const resumed = yield* pi.request(2);
    const boundary = Math.max(settled.sequence, compacted.sequence);
    const message = yield* pi.event(
      "message_start",
      { customType: goalContinuation },
      boundary,
    );
    assert.match(
      JSON.stringify(resumed.body.messages),
      /Verify one same-turn recovery/u,
    );
    has(pi.goal(), { status: "active", turns: 1 });
    has(pi.goals().find((goal) => goal?.status === "paused") ?? {}, {
      turns: 1,
    });
    recovery.release();
    yield* pi.settled(message.sequence);
    yield* pi.compacted(2);
    yield* pi.idle();
    has(pi.goal(), { ...noDecision, turns: 1 });
    pi.counts({
      requests: 2,
      goalMessages: 2,
      ordinaryMessages: 0,
      compactions: 2,
    });
  });
}, 240_000);

test("/goal counts the tokens that compacting its interrupted turn uses", function* (t) {
  yield* run(t, { ...always, actions: ["default", "cancel"] }, function* (pi) {
    pi.provider.enqueue(
      writing(pi, "result.txt", 90_000),
      say("The earlier history.", 5_000),
      say("The interrupted turn.", 5_000),
      say("The recovery stops without a new decision.", 1_000),
    );
    const before = yield* pi.prompt("/goal Write the file.");
    yield* pi.compacted(1);
    yield* pi.settled(before, 2);
    yield* pi.idle();
    assert.match(yield* pi.goalStatus(), / · 101k tokens$/mu);
    pi.counts({ requests: 4, compactions: 1 });
  });
}, 240_000);

test("Automatic compaction between goal turns starts the authorized next turn once", function* (t) {
  yield* run(
    t,
    { mode: "tui", actions: ["custom"], held: [1] },
    function* (pi) {
      pi.provider.enqueue(
        decide(goalDecision("continue", 1), 20_000),
        say("The accepted first step reached compaction.", 90_000),
      );
      const next = pi.provider.hold(
        say("The next turn ends without another decision.", 0),
      );
      const before = yield* pi.prompt(
        "/goal Continue the same saved objective after compaction.",
      );
      yield* pi.preparing(1, before);
      yield* pi.settled(before);
      assert.equal(pi.goal().status, "paused");
      assert.equal(pi.messages(goalContinuation), 1);
      pi.release(1);
      const compacted = yield* pi.compacted(1);
      assert.match(
        JSON.stringify((yield* pi.request(3)).body.messages),
        /Run authorized step 2/u,
      );
      assert.equal(pi.goal().status, "active");
      next.release();
      yield* pi.settled(compacted.sequence);
      has(pi.goal(), {
        ...noDecision,
        turns: 2,
        turnDecision: undefined,
        lastDecision: {
          kind: "continue",
          turn: 1,
          evidence: "Audited acceptance vector 1.",
          nextAction: "Run authorized step 2.",
        },
      });
      pi.counts({
        requests: 3,
        goalMessages: 2,
        ordinaryMessages: 0,
        compactions: 1,
      });
    },
  );
}, 240_000);

for (const [status, mode, turns] of [
  ["blocked", "tui", 3],
  ["complete", "rpc", 1],
] as const)
  test(`Terminal goals preserve ownership across later ordinary compaction (${status}/${mode})`, function* (t) {
    yield* run(
      t,
      { mode, actions: ["custom", "custom", "custom"] },
      function* (pi) {
        for (let turn = 1; turn <= turns; turn += 1)
          pi.provider.enqueue(
            decide(goalDecision(status, turn), 10_000),
            say(
              `Terminal decision ${turn} was saved.`,
              turn === turns ? 90_000 : 10_000,
            ),
          );
        const before = yield* pi.prompt(
          `/goal Stop after the ${status} decision.`,
        );
        yield* pi.settled(before, turns);
        yield* pi.compacted(1);
        const terminal = pi.goal();
        has(terminal, { status, turns });
        if (mode === "tui")
          assert.doesNotMatch(
            pi.terminal.screen(),
            /Automatic compaction failed:|Goal paused:.*compaction/u,
          );
        else
          assert.deepEqual(
            (yield* pi.notices()).filter(({ type }) => type === "error"),
            [],
          );
        pi.counts({
          requests: turns * 2,
          goalMessages: turns,
          ordinaryMessages: 0,
        });

        pi.provider.enqueue(
          say("A low-usage ordinary request rearms the threshold.", 0),
          overflowing("An unrelated task starts ordinary compaction."),
          say("The ordinary continuation finished.", 0),
        );
        yield* pi.settled(
          yield* pi.prompt("Check the compacted context at low usage."),
        );
        assert.equal(pi.events("session_before_compact").length, 1);
        yield* pi.prompt("Work on an unrelated task after the terminal goal.");
        const compacted = yield* pi.compacted(2);
        yield* pi.request(turns * 2 + 3);
        yield* pi.settled(compacted.sequence);
        assert.deepEqual(pi.goal(), terminal);
        pi.counts({
          requests: turns * 2 + 3,
          goalMessages: turns,
          ordinaryMessages: 1,
        });
        if (status === "complete") return;

        pi.provider.enqueue(
          decide(goalDecision("complete", 4), 10_000),
          say("The later ordinary request completed the blocked goal.", 90_000),
        );
        const completing = yield* pi.prompt(
          "The prerequisite is resolved. Complete the original blocked objective.",
        );
        const request = yield* pi.request(turns * 2 + 4);
        assert.ok(declares(request, goalTool));
        assert.match(
          JSON.stringify(request.body.messages),
          /Blocked KillerOS goal/u,
        );
        yield* pi.compacted(3);
        yield* pi.settled(completing);
        has(pi.goal(), {
          status: "complete",
          turns,
          activeMilliseconds: terminal.activeMilliseconds,
        });
        pi.counts({
          requests: turns * 2 + 5,
          goalMessages: turns,
          ordinaryMessages: 1,
        });
      },
    );
  }, 120_000);

test("Decisionless goals remain paused after successful compaction", function* (t) {
  yield* run(t, { ...always, actions: ["custom"] }, function* (pi) {
    pi.provider.enqueue(
      say("The model stops without a goal decision.", 80_000),
    );
    yield* pi.settled(
      yield* pi.prompt("/goal Pause when there is no accepted decision."),
    );
    yield* pi.compacted(1);
    has(pi.goal(), {
      ...noDecision,
      turns: 1,
      maxTurns: 20,
      turnDecision: undefined,
    });
    assert.deepEqual((yield* pi.notices()).at(-1), {
      message:
        "Goal paused: the turn ended without a goal update.\nRun /goal resume to continue.",
      type: "warning",
    });
    yield* pi.idle();
    pi.counts({
      requests: 1,
      goalMessages: 1,
      ordinaryMessages: 0,
      compactions: 1,
    });
  });
});

test("Native threshold and overflow retries grant no goal decision", function* (t) {
  const options = {
    killeros: { autoCompaction: { enabled: true, percentRemaining: 1 } },
    settings: {
      compaction: { enabled: true, reserveTokens: 20_000, keepRecentTokens: 1 },
    },
    actions: ["custom", "default", "custom", "custom", "custom"],
  } as const;
  yield* run(t, options, function* (pi) {
    pi.provider.enqueue(
      say("Native reserve threshold leaves the goal decisionless.", 85_000),
      say("The next request exercises a failing threshold summary.", 85_000),
      fail(503, "threshold summary unavailable"),
    );
    yield* pi.settled(
      yield* pi.prompt(
        "/goal Pause after the Pi reserve threshold without a decision.",
      ),
    );
    yield* pi.compacted(1);
    assert.equal(pi.goal().status, "paused");
    yield* pi.prompt("/goal resume");
    const failure = yield* pi.event("session_compact_failed");
    assert.match(
      String(failure.errorMessage),
      /threshold summary unavailable/u,
    );
    yield* pi.settled(failure.sequence);
    assert.equal(pi.goal().status, "paused");
    yield* pi.idle();

    pi.provider.enqueue(
      fail(400, "context length exceeded", "context_length_exceeded"),
      say("Pi retried after overflow compaction without a goal decision.", 0),
    );
    const overflow = yield* pi.prompt("/goal resume");
    has(yield* pi.preparing(4, overflow), { reason: "overflow" });
    has(yield* pi.preparing(3, overflow), { reason: "threshold" });
    yield* pi.request(5);
    yield* pi.settled(overflow);
    has(pi.goal(), noDecision);

    pi.provider.enqueue(
      fail(400, "context length exceeded", "context_length_exceeded"),
      fail(400, "context length exceeded again", "context_length_exceeded"),
    );
    const unrecovered = yield* pi.prompt("/goal resume");
    has(yield* pi.preparing(5, unrecovered), { reason: "overflow" });
    yield* pi.request(7);
    yield* pi.settled(unrecovered);
    has(pi.goal(), {
      status: "paused",
      resumeAfterManualCompaction: undefined,
    });
    assert.match(String(pi.goal().result), /context length exceeded again/u);
    yield* pi.idle();
    pi.counts({
      requests: 7,
      goalMessages: 4,
      ordinaryMessages: 0,
      compactions: 4,
    });
  });
}, 120_000);

test("Compaction preserves accepted twenty-turn and restored one-turn limits", function* (t) {
  yield* run(t, { actions: ["custom"] }, function* (pi) {
    for (let turn = 1; turn <= 20; turn += 1)
      pi.provider.enqueue(
        decide(goalDecision("continue", turn), 10_000),
        say(
          `Authorized goal turn ${turn} finished.`,
          turn === 20 ? 90_000 : 10_000,
        ),
      );
    let settled = yield* pi.prompt(
      "/goal Reach the saved twenty-turn limit through accepted decisions.",
    );
    for (let turn = 1; turn <= 20; turn += 1) {
      settled = (yield* pi.settled(settled)).sequence;
      yield* pi.notices();
    }
    yield* pi.compacted(1);
    has(pi.goal(), {
      status: "paused",
      turns: 20,
      maxTurns: 20,
      result: "Turn limit reached (20/20).",
    });
    pi.counts({ requests: 40, goalMessages: 20, ordinaryMessages: 0 });

    const restored = pi.seedGoal({ ...goalState("active"), maxTurns: 1 });
    pi.provider.enqueue(
      decide(goalDecision("continue", 1), 10_000),
      say("The restored one-turn budget is reached.", 10_000),
    );
    const before = pi.cursor();
    yield* pi.switchTo(restored);
    yield* pi.settled(before);
    has(pi.goal(), {
      status: "paused",
      turns: 1,
      maxTurns: 1,
      result: "Turn limit reached (1/1).",
    });
    yield* pi.idle();
    pi.counts({ requests: 42, goalMessages: 21 });
  });
}, 240_000);

test("A goal paused by the user during compaction stays paused", function* (t) {
  yield* run(t, { ...always, actions: ["custom"], held: [1] }, function* (pi) {
    pi.provider.enqueue(writing(pi, "superseded.txt", 90_000));
    const before = yield* pi.prompt(
      "/goal Invalidate recovery by pausing during compaction.",
    );
    yield* pi.preparing(1, before);
    yield* pi.settled(before);
    const automatic = numberField(pi.goal(), "revision");
    yield* pi.prompt("/goal pause");
    assert.ok(numberField(pi.goal(), "revision") > automatic);
    pi.release(1);
    yield* pi.compacted(1);
    yield* pi.idle();
    has(pi.goal(), { status: "paused", turns: 1 });
    pi.counts({ requests: 1, goalMessages: 1, ordinaryMessages: 0 });
  });
}, 120_000);

test("A provider error keeps the goal paused through compaction", function* (t) {
  yield* run(t, { ...always, actions: ["custom"] }, function* (pi) {
    pi.provider.enqueue(fail(503, "This operation was aborted unexpectedly"));
    yield* pi.settled(
      yield* pi.prompt(
        "/goal Fail closed on an unexpected native provider error.",
      ),
    );
    yield* pi.compacted(1);
    yield* pi.idle();
    has(pi.goal(), { status: "paused", turns: 1 });
    assert.match(
      String(pi.goal().result),
      /This operation was aborted unexpectedly/u,
    );
    pi.counts({
      requests: 1,
      goalMessages: 1,
      ordinaryMessages: 0,
      compactions: 1,
    });
  });
}, 120_000);

test("Failed automatic compaction pauses the goal it interrupted", function* (t) {
  yield* run(t, always, function* (pi) {
    pi.provider.enqueue(
      writing(pi, "failed-summary.txt", 90_000),
      fail(503, "provider unavailable"),
    );
    const before = yield* pi.prompt(
      "/goal Pause when automatic compaction fails.",
    );
    const failed = yield* pi.event("session_compact_failed", {}, before);
    assert.match(String(failed.errorMessage), /provider unavailable/u);
    yield* pi.settled(before);
    yield* pi.idle();
    has(pi.goal(), { status: "paused", turns: 1 });
    assert.match(
      String(pi.goal().result),
      /automatic compaction failed:.*provider unavailable/u,
    );
    pi.counts({ requests: 2, goalMessages: 1, ordinaryMessages: 0 });
  });
}, 120_000);

test("A confirmed replacement during compaction runs instead of the old goal", function* (t) {
  yield* run(t, { actions: ["custom"], held: [1] }, function* (pi) {
    pi.provider.enqueue(
      decide(goalDecision("continue", 1), 10_000),
      say("Old objective reaches pending compaction.", 95_000),
      say("Replacement objective ran once.", 0),
    );
    const before = yield* pi.prompt("/goal Finish the old objective.");
    yield* pi.preparing(1, before);
    yield* pi.settled(before);
    const replacing = pi.cursor();
    yield* pi.confirm(
      "/goal Finish the replacement objective.",
      Effect.suspend(() => {
        assert.equal(pi.goal().objective, "Finish the old objective.");
        pi.release(1);
        return pi.compacted(1);
      }),
    );
    yield* pi.request(3);
    yield* pi.settled(replacing);
    yield* pi.idle();
    has(pi.goal(), {
      objective: "Finish the replacement objective.",
      turns: 1,
      status: "paused",
    });
    pi.counts({ requests: 3, goalMessages: 2, ordinaryMessages: 0 });
  });
}, 120_000);

test("A session too small to compact resumes the interrupted goal once", function* (t) {
  yield* run(t, tooSmall, function* (pi) {
    pi.provider.enqueue(writing(pi, "skipped.txt", 50_000));
    const recovery = pi.provider.hold(
      decide(goalDecision("continue", 1), 10_000),
    );
    pi.provider.enqueue(
      say("The recovered goal turn reaches its accepted decision.", 10_000),
      say("The next authorized turn stops without a decision.", 10_000),
    );
    const before = yield* pi.prompt(
      "/goal Recover only if native compaction interrupted this turn.",
    );
    const settled = yield* pi.settled(before);
    const skipped = yield* pi.event("session_compact_failed", {}, before);
    assert.match(
      String(skipped.errorMessage),
      /Nothing to compact \(session too small\)/u,
    );
    const boundary = Math.max(skipped.sequence, settled.sequence);
    yield* pi.request(2);
    yield* pi.event(
      "message_start",
      { customType: goalContinuation },
      boundary,
    );
    has(pi.goal(), { status: "active", turns: 1 });
    assert.deepEqual(
      pi.goals().map((goal) => goal?.status),
      ["active", "active", "paused", "active"],
    );
    yield* pi.prompt("/auto-compact off");
    recovery.release();
    yield* pi.settled(boundary, 2);
    yield* pi.idle();
    has(pi.goal(), { status: "paused", turns: 2 });
    assert.equal(pi.events("session_before_compact").length, 0);
    pi.counts({ requests: 4, goalMessages: 3, ordinaryMessages: 0 });
  });
}, 240_000);

test("A skipped compaction leaves the goal paused when its resume cannot be saved", function* (t) {
  yield* run(t, tooSmall, function* (pi) {
    const response = pi.provider.hold(writing(pi, "skipped.txt", 50_000));
    const before = yield* pi.prompt(
      "/goal Stay paused when the skipped-compaction resume cannot be saved.",
    );
    yield* pi.request(1);
    pi.failGoalWrites("allow-one");
    response.release();
    yield* pi.settled(before);
    yield* pi.event("append_fault");
    pi.failGoalWrites("off");
    assert.equal(pi.goal().status, "paused");
    pi.counts({ requests: 1, goalMessages: 1, ordinaryMessages: 0 });
    yield* pi.prompt("/auto-compact off");
    yield* resumeThenAbort(pi);
  });
}, 240_000);

test("Automatic compaction does not start when the goal pause cannot be saved", function* (t) {
  yield* run(t, { ...always, actions: ["custom"] }, function* (pi) {
    const response = pi.provider.hold(
      say(
        "The goal reaches compaction while its pause write is denied.",
        90_000,
      ),
    );
    const before = yield* pi.prompt(
      "/goal Fail closed before automatic compaction starts.",
    );
    yield* pi.request(1);
    const goals = pi.goals();
    pi.failGoalWrites("deny-next");
    response.release();
    yield* pi.settled(before);
    yield* pi.event("append_fault");
    assert.match(
      JSON.stringify(yield* pi.notices()),
      /Automatic compaction did not start.*session storage unavailable/u,
    );
    yield* pi.prompt("/goal");
    assert.match(JSON.stringify(yield* pi.notices()), /paused/u);
    assert.deepEqual(pi.goals(), goals);
    assert.equal(pi.events("session_before_compact").length, 0);
    pi.counts({ requests: 1, goalMessages: 1, compactions: 0 });
    pi.failGoalWrites("off");
    yield* resumeThenAbort(pi);
  });
}, 120_000);

test("The goal stays paused when its resume cannot be saved after compaction", function* (t) {
  yield* run(t, { actions: ["custom"], held: [1] }, function* (pi) {
    pi.provider.enqueue(writing(pi, "resume-fault.txt", 95_000));
    const before = yield* pi.prompt(
      "/goal Fail closed when automatic compaction cannot save its resume state.",
    );
    yield* pi.preparing(1, before);
    yield* pi.settled(before);
    const saved = readFileSync(pi.sessionFile, "utf8");
    pi.failGoalWrites("deny-next");
    pi.release(1);
    yield* pi.compacted(1);
    yield* pi.event("append_fault");
    assert.match(JSON.stringify(yield* pi.notices()), /could not be resumed/u);
    has(pi.goal(), { status: "paused", turns: 1 });
    assert.ok(readFileSync(pi.sessionFile, "utf8").startsWith(saved));
    pi.counts({
      requests: 1,
      goalMessages: 1,
      ordinaryMessages: 0,
      compactions: 1,
    });
    pi.failGoalWrites("off");
    yield* resumeThenAbort(pi);
  });
}, 120_000);
