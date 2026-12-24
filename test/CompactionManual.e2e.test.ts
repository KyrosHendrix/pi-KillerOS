import assert from "node:assert/strict";
import * as Effect from "effect/Effect";
import {
  scenarioRunner,
  declares,
  goalTool,
  seedMessages,
  type ScenarioPi,
  type ProbeEvent,
} from "./support/ScenarioPi.ts";
import { test, wait } from "./support/EffectTest.ts";
import {
  has,
  numberField,
  stringField,
  type Json,
} from "./support/JsonRecord.ts";
import {
  decide,
  fail,
  say,
  type ProviderRequest,
} from "./support/LocalProvider.ts";
import type { SessionManager } from "./support/PiModules.ts";

const run = scenarioRunner("killeros-manual-compaction-");
const options = {
  seed: (session: SessionManager): void => {
    for (const part of ["first", "second"])
      seedMessages(
        session,
        `Saved ${part} context. ${"Preserve this verified historical detail. ".repeat(500)}`,
      );
  },
  settings: {
    compaction: { enabled: true, reserveTokens: 15_000, keepRecentTokens: 100 },
  },
  killeros: { autoCompaction: { enabled: false, percentRemaining: 15 } },
};
const marked = { status: "paused", resumeAfterManualCompaction: true };
const unmarked = { status: "paused", resumeAfterManualCompaction: undefined };
const started = {
  message:
    "Goal started. Each turn must record continue, complete, or a blocker decision before another turn starts.",
  type: "info",
};
const abortedByCompaction = {
  message:
    "Goal paused because the turn was aborted. If /compact is running, KillerOS will resume the same goal turn after Pi saves the summary. Run /goal pause to keep it paused.",
  type: "warning",
};
const pauseSaved = {
  message:
    "Goal pause saved. Goal remains paused. Automatic compaction recovery is off.",
  type: "info",
};

function assertSummaryRequest(request: ProviderRequest): void {
  assert.match(
    JSON.stringify(request.body.messages),
    /summar|checkpoint|compact/iu,
  );
}

const startHeldGoal = Effect.fnUntraced(function* (
  pi: ScenarioPi,
  objective: string,
) {
  const request = pi.provider.requestCount + 1;
  pi.provider.hold();
  const before = yield* pi.prompt(`/goal ${objective}`);
  assert.ok(declares(yield* pi.request(request), goalTool));
  return before;
});

const interruptWithCompact = Effect.fnUntraced(function* (
  pi: ScenarioPi,
  index: number,
  before: number,
) {
  const answer = pi.background("compact");
  const preparing = yield* pi.preparing(index, before);
  assert.equal(preparing.reason, "manual");
  const settled = yield* pi.settled(before);
  assert.equal(settled.aborted, true);
  has(pi.goal(), marked);
  return { answer, preparing };
});

const compactWhileIdle = Effect.fnUntraced(function* (
  pi: ScenarioPi,
  index: number,
  summary: string,
) {
  const request = pi.provider.requestCount + 1;
  pi.provider.enqueue(say(summary, 500));
  const answer = pi.background("compact");
  assertSummaryRequest(yield* pi.request(request));
  assert.equal(yield* wait(answer), undefined);
  assert.equal((yield* pi.compacted(index)).reason, "manual");
  yield* pi.idle();
});

const cancelManualCompact = Effect.fnUntraced(function* (
  pi: ScenarioPi,
  index: number,
  before: number,
) {
  const { answer, preparing } = yield* interruptWithCompact(pi, index, before);
  const goal = pi.goal();
  pi.release(index);
  assert.match(String(yield* wait(answer)), /cancel/iu);
  const failed: ProbeEvent = yield* pi.event(
    "session_compact_failed",
    { reason: "manual" },
    preparing.sequence,
  );
  has(failed, { aborted: true, errorMessage: undefined });
  assert.deepEqual(pi.goal(), goal);
  return goal;
});

test("Manual compaction resumes only the exact marked goal after the interrupted turn settles", function* (t) {
  yield* run(t, { ...options, held: [1, 2] }, function* (pi) {
    const before = yield* startHeldGoal(
      pi,
      "Resume the exact interrupted goal turn after manual compaction.",
    );
    pi.provider.enqueue(say("Manual summary preserves the current goal.", 500));
    const recovery = pi.provider.hold(
      say("The interrupted goal turn resumed once. ".repeat(8), 500),
    );
    const { answer } = yield* interruptWithCompact(pi, 1, before);
    const paused: Json = pi.goal();
    assert.match(stringField(paused, "result"), /abort|compact/iu);
    assert.equal(paused.turns, 1);
    assert.deepEqual(yield* pi.notices(), [started, abortedByCompaction]);

    pi.release(1);
    assert.equal(yield* wait(answer), undefined);
    assertSummaryRequest(yield* pi.request(2));
    const compacted = yield* pi.compacted(1);
    const resumed = yield* pi.request(3);
    assert.match(
      JSON.stringify(resumed.body.messages),
      /Resume the exact interrupted goal turn/u,
    );
    yield* pi.event(
      "message_start",
      { customType: "killeros-goal-continuation" },
      compacted.sequence,
    );
    has(pi.goal(), {
      status: "active",
      resumeAfterManualCompaction: undefined,
      objective: paused.objective,
      turns: 1,
      revision: numberField(paused, "revision") + 1,
    });
    recovery.release();
    yield* pi.settled(compacted.sequence);
    yield* pi.idle();
    const stopped = pi.goal();
    has(stopped, { ...unmarked, turns: 1, result: "no turn decision" });
    assert.deepEqual(yield* pi.notices(), [
      {
        message:
          "Manual compaction complete. The interrupted goal turn resumed.",
        type: "info",
      },
      {
        message:
          "Goal paused: the turn ended without a goal update.\nRun /goal resume to continue.",
        type: "warning",
      },
    ]);

    pi.release(2);
    yield* compactWhileIdle(
      pi,
      2,
      "A later real manual summary cannot restart the old turn.",
    );
    assert.deepEqual(pi.goal(), stopped);
    assert.deepEqual(yield* pi.notices(), []);
    pi.counts({
      requests: 4,
      goalMessages: 2,
      ordinaryMessages: 0,
      compactions: 2,
    });
  });
}, 240_000);

test("Ordinary work after a marked pause keeps the goal paused through native compaction", function* (t) {
  yield* run(t, { ...options, actions: ["cancel"], held: [1] }, function* (pi) {
    const before = yield* startHeldGoal(
      pi,
      "Preserve this marked goal through automatic compaction.",
    );
    yield* cancelManualCompact(pi, 1, before);
    assert.deepEqual(yield* pi.notices(), [started, abortedByCompaction]);

    pi.provider.enqueue(
      say("Ordinary work reaches Pi's native threshold.", 90_000),
      say("Pi completed a native threshold summary.", 500),
    );
    const threshold = yield* pi.prompt(
      "Do unrelated work after the marked goal was paused.",
    );
    has(yield* pi.preparing(2, threshold), {
      reason: "threshold",
      willRetry: false,
    });
    assertSummaryRequest(yield* pi.request(3));
    yield* pi.compacted(2);
    yield* pi.settled(threshold);
    yield* pi.idle();
    const movedOn = pi.goal();
    has(movedOn, unmarked);

    pi.provider.enqueue(
      fail(
        400,
        "Your input exceeds the context window of this model",
        "context_length_exceeded",
      ),
      say("Pi completed the native overflow history summary.", 500),
      say("Pi completed the native overflow turn-prefix summary.", 500),
      say("The overflow retry completes ordinary work.", 500),
      say(
        "Ordinary work adds fresh history without resuming the marked goal.",
        500,
      ),
    );
    const overflow = yield* pi.prompt(
      `Continue unrelated work through native overflow recovery. ${"Preserve this ordinary history for the recovery summary. ".repeat(8)}`,
    );
    has(yield* pi.preparing(3, overflow), {
      reason: "overflow",
      willRetry: true,
    });
    yield* pi.request(7);
    yield* pi.settled(overflow);
    yield* pi.idle();
    const fresh = yield* pi.prompt(
      `Record ordinary work before the later manual summary. ${"Keep this independent work in the history. ".repeat(40)}`,
    );
    yield* pi.settled(fresh);
    yield* compactWhileIdle(pi, 4, "Pi completed the later manual summary.");
    assert.deepEqual(pi.goal(), movedOn);
    assert.deepEqual(yield* pi.notices(), []);
    pi.counts({
      requests: 9,
      goalMessages: 1,
      ordinaryMessages: 0,
      compactions: 3,
    });
  });
}, 240_000);

test("A goal paused by the user stays paused after manual compaction", function* (t) {
  yield* run(t, options, function* (pi) {
    const before = yield* startHeldGoal(
      pi,
      "Pause this active goal before its request settles.",
    );
    yield* pi.prompt("/goal pause");
    assert.equal((yield* pi.settled(before)).aborted, true);
    has(pi.goal(), unmarked);
    yield* compactWhileIdle(
      pi,
      1,
      "Manual compact after active user cancellation.",
    );
    has(pi.goal(), unmarked);
    assert.deepEqual(yield* pi.notices(), [
      started,
      { message: "Goal paused. Run /goal resume to continue.", type: "info" },
    ]);
    pi.counts({ requests: 2, goalMessages: 1, compactions: 1 });
  });
});

test("Manual compaction after an accepted completion does not restart the goal", function* (t) {
  yield* run(t, options, function* (pi) {
    pi.provider.enqueue(
      decide(
        {
          status: "complete",
          evidence: "The public goal tool accepted completion.",
        },
        500,
      ),
    );
    pi.provider.hold();
    pi.provider.enqueue(say("Manual compaction after a terminal goal.", 500));
    const before = yield* pi.prompt(
      "/goal Complete this goal through the real goal tool.",
    );
    yield* pi.request(2);
    has(pi.goal(), {
      status: "complete",
      resumeAfterManualCompaction: undefined,
    });
    assert.equal(yield* wait(pi.background("compact")), undefined);
    assert.equal((yield* pi.settled(before)).aborted, true);
    assertSummaryRequest(yield* pi.request(3));
    yield* pi.idle();
    assert.equal(pi.goal().status, "complete");
    assert.deepEqual(yield* pi.notices(), [started]);
    pi.counts({ requests: 3, goalMessages: 1, compactions: 1 });
  });
});

test("Manual compaction does not restart a goal that a provider error paused", function* (t) {
  yield* run(t, options, function* (pi) {
    pi.provider.enqueue(fail(503, "provider unavailable"));
    const before = yield* pi.prompt(
      "/goal Pause after a real provider error without a manual marker.",
    );
    yield* pi.settled(before);
    const error =
      '503: {"message":"provider unavailable","type":"server_error"}';
    has(pi.goal(), { ...unmarked, result: error });
    yield* compactWhileIdle(pi, 1, "A summary cannot revive an unmarked goal.");
    has(pi.goal(), unmarked);
    assert.deepEqual(yield* pi.notices(), [
      started,
      {
        message: `Goal paused: ${error}\nRun /goal resume after resolving the problem.`,
        type: "error",
      },
    ]);
    pi.counts({ requests: 2, goalMessages: 1, compactions: 1 });
  });
});

test("Cancelled manual compaction leaves the goal marked until the user pauses it", function* (t) {
  yield* run(t, { ...options, actions: ["cancel"], held: [1] }, function* (pi) {
    const before = yield* startHeldGoal(
      pi,
      "Keep this goal paused if manual compaction is cancelled.",
    );
    const goal = yield* cancelManualCompact(pi, 1, before);
    pi.counts({ requests: 1, goalMessages: 1, compactions: 0 });
    yield* pi.prompt("/goal pause");
    has(pi.goal(), unmarked);
    assert.ok(
      numberField(pi.goal(), "revision") > numberField(goal, "revision"),
    );
    yield* compactWhileIdle(
      pi,
      2,
      "The explicitly paused goal remains paused.",
    );
    has(pi.goal(), unmarked);
    assert.deepEqual(yield* pi.notices(), [
      started,
      abortedByCompaction,
      pauseSaved,
    ]);
    pi.counts({ requests: 2, goalMessages: 1, compactions: 1 });
  });
}, 240_000);

test("A goal the user stopped stays paused through a later manual compaction", function* (t) {
  yield* run(t, options, function* (pi) {
    const before = yield* startHeldGoal(pi, "Stay stopped after /compact.");
    yield* pi.command("abort");
    yield* pi.settled(before);
    has(pi.goal(), marked);
    yield* Effect.sleep(2_100);
    yield* compactWhileIdle(pi, 1, "The stopped goal remains paused.");
    yield* Effect.sleep(500);
    has(pi.goal(), { ...unmarked, turns: 1 });
    pi.counts({ requests: 2, goalMessages: 1, compactions: 1 });
  });
}, 120_000);

test("A failed manual summary leaves the marked goal paused", function* (t) {
  yield* run(t, { ...options, held: [1] }, function* (pi) {
    const before = yield* startHeldGoal(
      pi,
      "Keep the marked goal paused if its manual summary fails.",
    );
    pi.provider.enqueue(fail(503, "provider unavailable"));
    const { answer, preparing } = yield* interruptWithCompact(pi, 1, before);
    const goal = pi.goal();
    pi.release(1);
    const error =
      'Summarization failed: 503: {"message":"provider unavailable","type":"server_error"}';
    assert.ok(String(yield* wait(answer)).includes(error));
    has(yield* pi.event("session_compact_failed", {}, preparing.sequence), {
      aborted: false,
      errorMessage: `Compaction failed: ${error}`,
    });
    yield* pi.idle();
    assert.deepEqual(pi.goal(), goal);
    assert.deepEqual(yield* pi.notices(), [started, abortedByCompaction]);
    pi.counts({ requests: 2, goalMessages: 1, compactions: 0 });
  });
}, 240_000);

test("A goal stays paused when its resume cannot be saved after manual compaction", function* (t) {
  yield* run(t, { ...options, held: [1] }, function* (pi) {
    const before = yield* startHeldGoal(
      pi,
      "Keep the goal paused if its resume append fails.",
    );
    pi.provider.enqueue(
      say("Pi saved the summary before the goal resume append.", 500),
    );
    const { answer } = yield* interruptWithCompact(pi, 1, before);
    pi.failGoalWrites("deny-next");
    pi.release(1);
    assert.equal(yield* wait(answer), undefined);
    yield* pi.event("append_fault");
    yield* pi.idle();
    has(pi.goal(), { ...marked, turns: 1 });
    assert.deepEqual(yield* pi.notices(), [
      started,
      abortedByCompaction,
      {
        message:
          "Manual compaction succeeded, but the goal could not be resumed: session storage unavailable",
        type: "error",
      },
    ]);
    pi.counts({ requests: 2, goalMessages: 1, compactions: 1 });
  });
}, 240_000);
