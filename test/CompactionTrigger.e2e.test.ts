import assert from "node:assert/strict";
import {
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import * as Effect from "effect/Effect";
import {
  fixtureProvider,
  scenarioRunner,
  goalContinuation,
  goalTool,
  ordinaryContinuation,
  savedEntries,
  type ScenarioPi,
} from "./support/ScenarioPi.ts";
import { goalState } from "./support/GoalFixtures.ts";
import { test, wait } from "./support/EffectTest.ts";
import { has, record, type Json } from "./support/JsonRecord.ts";
import {
  decide,
  fail,
  say,
  type ProviderReply,
} from "./support/LocalProvider.ts";

const run = scenarioRunner("killeros-compaction-trigger-");
const always = {
  killeros: { autoCompaction: { enabled: true, percentRemaining: 100 } },
};
const continueReading = {
  status: "continue",
  evidence: "The first file is read",
  nextAction: "Read the second file",
};

const working = (content: string, usageTokens: number): ProviderReply => ({
  kind: "text",
  content,
  usageTokens,
  callsTool: true,
});

const ask = Effect.fnUntraced(function* (
  pi: ScenarioPi,
  message: string,
  ...replies: ProviderReply[]
) {
  pi.provider.enqueue(...replies);
  yield* pi.settled(yield* pi.prompt(message), replies.length);
  yield* pi.idle();
});

const attempts = (pi: ScenarioPi): number =>
  pi.events("session_before_compact").length;

function hiddenContinuations(pi: ScenarioPi): Json[] {
  const content = "Continue the interrupted task from the compacted context.";
  const entries = savedEntries(pi.sessionFile);
  assert.ok(
    !entries.some(
      (entry) =>
        entry.type === "message" &&
        record(entry.message).role === "user" &&
        JSON.stringify(entry).includes(content),
    ),
  );
  const hidden = entries.filter(
    (entry) =>
      entry.type === "custom_message" &&
      entry.customType === ordinaryContinuation,
  );
  for (const entry of hidden) has(entry, { content, display: false });
  return hidden;
}

function receipts(pi: ScenarioPi): unknown[] {
  return savedEntries(pi.sessionFile)
    .filter((entry) => entry.customType === "killeros-worked-for")
    .map((entry) => record(entry.data).outcome);
}

test("Percentage threshold gates compaction until /auto-compact changes the next eligibility check", function* (t) {
  yield* run(t, { actions: ["custom"] }, function* (pi) {
    yield* ask(
      pi,
      "Check the 15 percent trigger boundary.",
      say("84k is outside the trigger window.", 84_000),
    );
    assert.equal(attempts(pi), 0);
    yield* pi.prompt("/auto-compact 20");
    assert.deepEqual(yield* pi.notices(), [
      {
        message: "Automatic compaction threshold: 20% remaining (on)",
        type: "info",
      },
    ]);
    assert.equal(attempts(pi), 0);
    yield* ask(
      pi,
      "Check the changed 20 percent boundary.",
      working("The updated percentage triggers.", 84_000),
      say("The continuation finished.", 30_000),
    );
    assert.equal(attempts(pi), 1);
    pi.counts({ requests: 3, ordinaryMessages: 1, compactions: 1 });
  });
}, 120_000);

test("Native reserve triggers compaction when remaining context falls below reserveTokens", function* (t) {
  const options = {
    killeros: { autoCompaction: { enabled: true, percentRemaining: 1 } },
    settings: {
      compaction: { enabled: true, reserveTokens: 10_000, keepRecentTokens: 1 },
    },
    actions: ["custom"],
  } as const;
  yield* run(t, options, function* (pi) {
    yield* ask(
      pi,
      "Check the 10000-token native reserve.",
      say("The reserve boundary triggers compaction.", 90_500),
    );
    assert.equal(attempts(pi), 1);
    pi.counts({ requests: 1, ordinaryMessages: 0, compactions: 1 });
  });
}, 120_000);

test("Automatic compaction uses the live context window and stays idle when Pi turns it off", function* (t) {
  const windows = { local: 100_000, medium: 128_000, large: 200_000 };
  yield* run(t, { windows, actions: ["custom", "custom"] }, function* (pi) {
    const select = (modelId: keyof typeof windows) =>
      pi.command("set_model", { provider: fixtureProvider, modelId });
    yield* select("medium");
    yield* ask(
      pi,
      "Check 100000 of 128000 tokens.",
      say("100k of 128k is above the threshold.", 100_000),
    );
    assert.equal(attempts(pi), 0);
    yield* select("large");
    yield* ask(
      pi,
      "Check the 200000-token window.",
      working("The 200k context reaches the threshold.", 170_000),
      say("The continuation finished.", 20_000),
    );
    pi.counts({ requests: 3, ordinaryMessages: 1, compactions: 1 });
    yield* select("local");
    yield* pi.command("set_auto_compaction", { enabled: false });
    yield* ask(
      pi,
      "Pi automatic compaction is off.",
      say("Compaction stays idle.", 99_000),
    );
    assert.equal(attempts(pi), 1);
    yield* pi.command("compact");
    yield* pi.command("set_auto_compaction", { enabled: true });
    yield* pi.prompt("/auto-compact 100");
    yield* ask(
      pi,
      "Keep the unknown reading after compaction idle.",
      say("No usage is reported."),
    );
    has(record(pi.events("turn_end").at(-1)?.usage), { tokens: null });
    assert.equal(attempts(pi), 2);
    pi.counts({ requests: 5, ordinaryMessages: 1, compactions: 2 });
  });
}, 120_000);

test("One hidden ordinary continuation follows settlement and compaction, then the 100 percent threshold rearms", function* (t) {
  yield* run(t, { ...always, actions: ["custom", "default"] }, function* (pi) {
    yield* ask(
      pi,
      "Run the first request that compacts.",
      working("The first response finished.", 50_000),
      say("The first continuation finished.", 50_000),
    );
    const compacted = yield* pi.compacted(1);
    const message = yield* pi.event("message_start", {
      customType: ordinaryContinuation,
      display: false,
    });
    assert.ok(pi.events("agent_settled")[0].sequence < compacted.sequence);
    assert.ok(compacted.sequence < message.sequence);
    assert.equal(hiddenContinuations(pi).length, 1);

    pi.provider.enqueue(working("A later response finished.", 50_000));
    const summary = pi.provider.hold(
      say("A native summary for the held compaction."),
    );
    pi.provider.enqueue(
      say("Native summary preserved the split-turn context."),
      say("The later continuation finished.", 30_000),
    );
    const later = yield* pi.prompt("Start a later request.");
    yield* pi.settled(later);
    yield* pi.request(4);
    assert.equal((yield* pi.command("get_state")).isCompacting, true);
    assert.equal(pi.messages(ordinaryContinuation), 1);
    summary.release();
    const second = yield* pi.compacted(2);
    yield* pi.request(6);
    yield* pi.settled(second.sequence);
    yield* pi.idle();
    assert.equal(hiddenContinuations(pi).length, 2);
    assert.equal(pi.events("agent_start").length, 4);
    assert.deepEqual(yield* pi.notices(), []);
    pi.counts({ requests: 6, ordinaryMessages: 2, compactions: 2 });
  });
}, 120_000);

for (const [contextWindow, threshold] of [
  [100_000, 75_000],
  [1_000_000, 400_000],
])
  test(`the default threshold compacts a ${contextWindow}-token window at ${threshold} tokens`, function* (t) {
    yield* run(
      t,
      {
        killeros: { autoCompaction: { enabled: true } },
        windows: { local: contextWindow },
        actions: ["custom"],
      },
      function* (pi) {
        yield* ask(
          pi,
          "Below the default threshold.",
          say("Below.", threshold - 1),
        );
        assert.equal(attempts(pi), 0);
        yield* ask(
          pi,
          "At the default threshold.",
          working("At.", threshold),
          say("Finished.", 10_000),
        );
        assert.equal(attempts(pi), 1);
      },
    );
  }, 120_000);

test("a compaction that frees little waits for context to grow before the next one", function* (t) {
  const options = {
    killeros: { autoCompaction: { enabled: true } },
    actions: ["custom", "custom"],
  } as const;
  yield* run(t, options, function* (pi) {
    yield* ask(
      pi,
      "Free 6k of a 75k threshold.",
      working("Compacting.", 80_000),
      say("Little was freed.", 74_000),
    );
    assert.equal(attempts(pi), 1);
    yield* ask(pi, "Grow by less than 7.5k.", say("Waiting.", 78_000));
    assert.equal(attempts(pi), 1);
    yield* ask(
      pi,
      "Grow by more than 7.5k.",
      working("Compacting again.", 82_000),
      say("Finished.", 10_000),
    );
    assert.equal(attempts(pi), 2);
  });
}, 120_000);

test("context that stays above the threshold after a compaction compacts again once it grows", function* (t) {
  const options = {
    killeros: { autoCompaction: { enabled: true } },
    actions: ["custom", "custom"],
  } as const;
  yield* run(t, options, function* (pi) {
    yield* ask(
      pi,
      "Leave 80k against a 75k threshold.",
      working("Compacting.", 90_000),
      say("Still above the threshold.", 80_000),
    );
    assert.equal(attempts(pi), 1);
    yield* ask(
      pi,
      "Grow by less than a tenth of the window.",
      say("Waiting.", 88_000),
    );
    assert.equal(attempts(pi), 1);
    yield* ask(
      pi,
      "Grow past a tenth of the window.",
      working("Compacting again.", 92_000),
      say("Finished.", 10_000),
    );
    assert.equal(attempts(pi), 2);
  });
}, 120_000);

for (const [ending, callsTool] of [
  ["a final answer", false],
  ["a tool call that ends the request", true],
] as const)
  test(`automatic compaction never restarts a request finished by ${ending}`, function* (t) {
    yield* run(
      t,
      { tools: "fixture_tool", actions: ["custom"] },
      function* (pi) {
        yield* ask(pi, "Review this.", {
          kind: "text",
          content: "The review is finished.",
          usageTokens: 90_000,
          callsTool,
        });
        yield* pi.compacted(1);
        yield* Effect.sleep(1_000);
        assert.equal(pi.provider.requestCount, 1);
        yield* ask(
          pi,
          "Now a new question.",
          say("Here is the next answer.", 10_000),
        );
        assert.match(
          JSON.stringify((yield* pi.request(2)).body.messages),
          /Fixture summary.*Now a new question/u,
        );
        assert.deepEqual(hiddenContinuations(pi), []);
      },
    );
  }, 120_000);

test("a message queued behind a compacted answer is still answered", function* (t) {
  yield* run(t, { actions: ["custom"] }, function* (pi) {
    const answer = pi.provider.hold(say("The first answer.", 90_000));
    pi.provider.enqueue(say("The queued answer.", 10_000));
    const before = yield* pi.prompt("First question.");
    yield* pi.request(1);
    yield* pi.command("follow_up", { message: "Queued question." });
    answer.release();
    assert.match(
      JSON.stringify((yield* pi.request(2)).body.messages),
      /Queued question/u,
    );
    yield* pi.settled(before, 2);
    pi.counts({ requests: 2, compactions: 1 });
  });
}, 120_000);

test("a message another extension sends after slow settled work is still answered", function* (t) {
  yield* run(
    t,
    {
      actions: ["cancel-on-abort"],
      settledPrompt: "The checks failed. Fix them.",
    },
    function* (pi) {
      yield* ask(
        pi,
        "Change this.",
        say("The change is finished.", 90_000),
        say("The checks are fixed.", 10_000),
      );
      assert.equal(attempts(pi), 0);
      assert.match(
        JSON.stringify((yield* pi.request(2)).body.messages),
        /The checks failed\. Fix them\./u,
      );
    },
  );
}, 120_000);

test("an extension prompt that fails at settlement shows no auto-compact usage error", function* (t) {
  yield* run(
    t,
    { probeFirst: true, settledPrompt: "Run the checks." },
    function* (pi) {
      yield* ask(
        pi,
        "Change this.",
        say("The change is finished.", 10_000),
        fail(400, "Rejected by the fixture"),
      );
      yield* pi.prompt("/auto-compact status");
      const notices = (yield* pi.notices()).map(({ message }) => message);
      assert.match(
        String(
          notices.find((message) =>
            /^(?:Usage|Automatic compaction: )/u.test(message),
          ),
        ),
        /^Automatic compaction: on/u,
      );
    },
  );
}, 120_000);

test("a finished request still compacts when another extension registers /auto-compact", function* (t) {
  yield* run(t, { actions: ["custom"], rivalCommand: true }, function* (pi) {
    pi.provider.enqueue(say("The review is finished.", 90_000));
    yield* pi.settled(yield* pi.prompt("Review this."));
    yield* pi.compacted(1);
    pi.counts({ requests: 1, compactions: 1 });
  });
}, 120_000);

for (const goal of [false, true])
  test(`output from a tool that ends ${goal ? "a goal turn" : "a request"} compacts past Pi's own reserve`, function* (t) {
    yield* run(
      t,
      {
        tools: `${goalTool},fixture_tool`,
        actions: ["custom"],
        toolOutputLength: 204_000,
      },
      function* (pi) {
        if (goal) pi.provider.enqueue(decide(continueReading, 10_000));
        pi.provider.enqueue(
          working("Reading a large file.", 50_000),
          say("The next answer.", 10_000),
        );
        if (goal) yield* pi.prompt("/goal Read both files");
        else {
          yield* pi.settled(yield* pi.prompt("Read this."));
          yield* pi.compacted(1);
          yield* pi.prompt("Next question.");
        }
        const next = yield* pi.request(goal ? 3 : 2);
        assert.match(JSON.stringify(next.body.messages), /Fixture summary/u);
        assert.equal(attempts(pi), 1);
        assert.deepEqual(hiddenContinuations(pi), []);
        yield* pi.settled((yield* pi.compacted(1)).sequence);
      },
    );
  }, 120_000);

for (const [limit, toolOutputLength] of [
  ["the threshold", 160_000],
  ["Pi's own reserve", 204_000],
] as const)
  test(`a goal cancelled during an ending tool stays paused past ${limit}`, function* (t) {
    yield* run(
      t,
      {
        tools: `${goalTool},fixture_tool`,
        actions: ["custom"],
        toolOutputLength,
        toolWaitsForCancel: true,
      },
      function* (pi) {
        pi.provider.enqueue(
          decide(continueReading, 10_000),
          working("Reading a large file.", 50_000),
        );
        const before = yield* pi.prompt("/goal Read both files");
        yield* pi.event("tool_waiting");
        yield* pi.command("abort");
        yield* pi.settled(before);
        yield* Effect.sleep(1_000);
        assert.match(
          JSON.stringify(yield* pi.notices()),
          /Goal paused: the agent request was cancelled/u,
        );
        assert.equal(attempts(pi), 0);
        pi.counts({ requests: 2 });
      },
    );
  }, 120_000);

test("a goal set while a full request finishes still starts", function* (t) {
  yield* run(t, { actions: ["cancel-on-abort"] }, function* (pi) {
    const answer = pi.provider.hold(say("The question is answered.", 90_000));
    pi.provider.enqueue(
      decide(
        { status: "blocked", blockerKey: "fixture", evidence: "Stop here" },
        10_000,
      ),
      nextGoalTurn,
      say("The goal stops without a decision.", 10_000),
    );
    yield* pi.prompt("Answer this.");
    yield* pi.request(1);
    const starting = pi.background("prompt", {
      message: '/goal Update "summary.md"',
    });
    yield* Effect.sleep(500);
    answer.release();
    assert.match(
      JSON.stringify((yield* pi.request(2)).body.messages),
      /# Active KillerOS goal/u,
    );
    assert.equal(yield* wait(starting), undefined);
    yield* pi.request(4);
    yield* pi.idle();
  });
}, 120_000);

test("work that crosses Pi's own reserve is compacted once and continues", function* (t) {
  yield* run(t, { actions: ["custom", "custom"] }, function* (pi) {
    pi.provider.enqueue(
      working("Reading a large file.", 99_999),
      say("The work is finished.", 10_000),
    );
    yield* pi.prompt("Do the work.");
    yield* pi.request(2);
    yield* Effect.sleep(1_000);
    assert.equal(attempts(pi), 1);
    pi.counts({ requests: 2 });
  });
}, 120_000);

test("a finished TUI request keeps its receipt and completion sound when it compacts", function* (t) {
  const killeros = {
    autoCompaction: { enabled: true, percentRemaining: 15 },
    completionSound: true,
  };
  yield* run(t, { mode: "tui", killeros, actions: ["custom"] }, function* (pi) {
    pi.provider.enqueue(say("The review is finished.", 90_000));
    yield* pi.prompt("Review this.");
    yield* pi.compacted(1);
    yield* Effect.sleep(1_000);
    assert.deepEqual(hiddenContinuations(pi), []);
    assert.deepEqual(receipts(pi), ["done"]);
    assert.equal(pi.terminal.bellCount, 1);
    pi.counts({ requests: 1 });
  });
}, 120_000);

const heldGoalTurn = Effect.fnUntraced(function* (
  pi: ScenarioPi,
  decided: boolean,
  reply: ProviderReply = say("The goal turn ends.", 10_000),
) {
  yield* ask(pi, "Hello.", say("Hello.", 10_000));
  if (decided) pi.provider.enqueue(decide(continueReading, 10_000));
  const turn = pi.provider.hold(reply);
  yield* pi.prompt("/goal Original objective");
  yield* pi.request(decided ? 3 : 2);
  return turn;
});
const nextGoalTurn = say("The goal turn ran.", 10_000);
const fillsContext = working("This fills the context.", 90_000);

test("/compact after an accepted turn decision starts the next goal turn", function* (t) {
  yield* run(t, { actions: ["custom"] }, function* (pi) {
    const turn = yield* heldGoalTurn(pi, true);
    pi.provider.enqueue(nextGoalTurn);
    yield* pi.command("compact");
    turn.release();
    assert.match(
      JSON.stringify((yield* pi.request(4)).body.messages),
      /Turn: 2.*Read the second file/u,
    );
  });
}, 120_000);

for (const automatic of [false, true])
  test(`a message queued before ${automatic ? "automatic" : "manual"} compaction does not strand a decided goal`, function* (t) {
    yield* run(t, { actions: ["custom"] }, function* (pi) {
      yield* ask(pi, "Hello.", say("Hello.", 10_000));
      if (!automatic) pi.provider.enqueue(decide(continueReading, 10_000));
      const turn = pi.provider.hold(
        automatic ? decide(continueReading, 90_000) : undefined,
      );
      yield* pi.prompt("/goal Read both files");
      yield* pi.request(automatic ? 2 : 3);
      yield* pi.command("follow_up", { message: "Read the queued note" });
      pi.provider.enqueue(
        nextGoalTurn,
        decide({ status: "complete", evidence: "Read the note" }, 10_000),
        nextGoalTurn,
      );
      const before = pi.cursor();
      if (!automatic) yield* pi.command("compact");
      turn.release();
      const interrupted = yield* pi.event(
        "agent_settled",
        { pending: true },
        before,
      );
      yield* pi.settled(interrupted.sequence);
      has(pi.goal(), { status: "complete", turns: 2 });
      has(yield* pi.idle(), { pendingMessageCount: 0 });
    });
  }, 120_000);

for (const held of [[], [1]])
  test(`a goal turn overtaken by another extension's message survives ${held.length > 0 ? "slow" : "fast"} automatic compaction`, function* (t) {
    const options = {
      actions: ["custom"],
      held,
      probeFirst: true,
      settledPrompt: "Another extension asks",
    } as const;
    yield* run(t, options, function* (pi) {
      pi.provider.enqueue(
        decide(continueReading, 10_000),
        nextGoalTurn,
        decide(
          { ...continueReading, evidence: "Read the second file" },
          90_000,
        ),
        nextGoalTurn,
        decide({ status: "complete", evidence: "Read both" }, 10_000),
        nextGoalTurn,
        nextGoalTurn,
      );
      yield* pi.prompt("/goal Read both files");
      if (held.length > 0) {
        yield* pi.event("held", { token: "summary-1" });
        yield* Effect.sleep(500);
        pi.release(1);
      }
      yield* pi.compacted(1);
      for (
        let attempt = 0;
        attempt < 200 && pi.goal().status !== "complete";
        attempt += 1
      )
        yield* Effect.sleep(50);
      has(pi.goal(), { status: "complete", turns: 3 });
    });
  }, 120_000);

test("an overtaken goal turn does not cancel compaction after the goal completes", function* (t) {
  yield* run(
    t,
    { probeFirst: true, settledPrompt: "Another extension asks" },
    function* (pi) {
      pi.provider.enqueue(
        decide(continueReading, 10_000),
        nextGoalTurn,
        decide({ status: "complete", evidence: "Read both" }, 90_000),
      );
      const summary = pi.provider.hold(say("The summary.", 10_000));
      pi.provider.enqueue(nextGoalTurn, nextGoalTurn, nextGoalTurn);
      yield* pi.prompt("/goal Read both files");
      yield* pi.request(4);
      yield* Effect.sleep(1_000);
      summary.release();
      yield* pi.compacted(1);
      has(pi.goal(), { status: "complete", turns: 2 });
    },
  );
}, 120_000);

test("/compact resumes a goal turn that overtook an earlier continuation", function* (t) {
  yield* run(
    t,
    { probeFirst: true, settledPrompt: "Another extension asks" },
    function* (pi) {
      pi.provider.enqueue(decide(continueReading, 10_000), nextGoalTurn);
      pi.provider.hold(nextGoalTurn);
      const summary = pi.provider.hold(say("The summary.", 10_000));
      pi.provider.enqueue(
        nextGoalTurn,
        decide({ status: "complete", evidence: "Read both" }, 10_000),
        nextGoalTurn,
      );
      yield* pi.prompt("/goal Read both files");
      yield* pi.request(3);
      const compacting = pi.background("compact");
      yield* pi.request(5);
      summary.release();
      yield* wait(compacting);
      for (
        let attempt = 0;
        attempt < 200 && pi.goal().status !== "complete";
        attempt += 1
      )
        yield* Effect.sleep(50);
      has(pi.goal(), { status: "complete", turns: 2 });
    },
  );
}, 120_000);

test("a goal resumed during another request survives that request's automatic compaction", function* (t) {
  yield* run(t, { actions: ["custom"] }, function* (pi) {
    yield* ask(pi, "/goal Read both files", say("No decision.", 10_000));
    const reading = pi.provider.hold(fillsContext);
    const before = yield* pi.prompt("Answer my own question.");
    yield* pi.request(2);
    yield* pi.prompt("/goal resume");
    pi.provider.enqueue(
      decide({ status: "complete", evidence: "Read them" }, 10_000),
      nextGoalTurn,
    );
    reading.release();
    yield* pi.settled(before, 2);
    has(pi.goal(), { status: "complete", turns: 2 });
    pi.counts({ requests: 4, compactions: 1, ordinaryMessages: 1 });
  });
}, 120_000);

for (const [compaction, action] of [
  ["manual compaction", "custom"],
  ["manual compaction that is cancelled", "cancel"],
  ["automatic compaction", "custom"],
  ["automatic compaction that is cancelled", "cancel"],
] as const)
  test(`a goal resumed during ${compaction} starts its next turn once`, function* (t) {
    yield* run(t, { actions: [action], held: [1] }, function* (pi) {
      const automatic = compaction.startsWith("automatic");
      const turn = yield* heldGoalTurn(
        pi,
        false,
        automatic ? fillsContext : undefined,
      );
      pi.provider.enqueue(nextGoalTurn);
      if (automatic) turn.release();
      else void pi.background("compact");
      yield* pi.event("held", { token: "summary-1" });
      turn.release();
      yield* pi.prompt("/goal resume");
      const before = pi.cursor();
      pi.release(1);
      assert.match(
        JSON.stringify((yield* pi.request(3)).body.messages),
        /Turn: 2/u,
      );
      yield* pi.settled(before);
      yield* Effect.sleep(500);
      pi.counts({ requests: 3 });
    });
  }, 120_000);

test("a goal edit applies when the running turn ends by pausing the goal", function* (t) {
  yield* run(t, {}, function* (pi) {
    const turn = yield* heldGoalTurn(pi, false);
    const editing = pi.background("prompt", {
      message: "/goal edit Revised objective",
    });
    yield* Effect.sleep(500);
    turn.release();
    assert.equal(yield* wait(editing), undefined);
    assert.ok(
      (yield* pi.notices()).some(
        ({ message }) =>
          message ===
          "Goal objective updated. The goal is paused; run /goal resume to continue.",
      ),
    );
    has(pi.goal(), { status: "paused", objective: "Revised objective" });
  });
}, 120_000);

test("the newest of two waiting goal edits applies", function* (t) {
  yield* run(t, {}, function* (pi) {
    const turn = yield* heldGoalTurn(pi, true);
    pi.provider.enqueue(nextGoalTurn);
    for (const objective of ["First revision", "Second revision"]) {
      void pi.background("prompt", { message: `/goal edit ${objective}` });
      yield* Effect.sleep(300);
    }
    turn.release();
    const sent = JSON.stringify((yield* pi.request(4)).body.messages);
    assert.match(sent, /Second revision/u);
    assert.doesNotMatch(sent, /First revision/u);
  });
}, 120_000);

test("a goal edit waiting through automatic compaction applies and the goal continues", function* (t) {
  yield* run(t, { actions: ["custom"], held: [1] }, function* (pi) {
    const turn = yield* heldGoalTurn(pi, false, fillsContext);
    pi.provider.enqueue(nextGoalTurn);
    void pi.background("prompt", { message: "/goal edit Revised objective" });
    yield* Effect.sleep(500);
    turn.release();
    yield* pi.event("held", { token: "summary-1" });
    pi.release(1);
    const sent = JSON.stringify((yield* pi.request(3)).body.messages);
    assert.match(sent, /Revised objective/u);
    assert.doesNotMatch(sent, /Original objective/u);
  });
}, 120_000);

for (const { turn: stopped, decided, action, pause } of [
  { turn: "an undecided turn", decided: false, action: "custom" },
  { turn: "a decided turn", decided: true, action: "custom" },
  {
    turn: "a turn whose compaction is cancelled",
    decided: false,
    action: "cancel",
  },
  {
    turn: "a turn the user then pauses",
    decided: false,
    action: "custom",
    pause: true,
  },
] as const satisfies readonly {
  turn: string;
  decided: boolean;
  action: "custom" | "cancel";
  pause?: boolean;
}[])
  test(`a goal edit waiting when /compact stops ${stopped} saves the objective and continues only when allowed`, function* (t) {
    yield* run(t, { actions: [action], held: [1] }, function* (pi) {
      const edited = { status: "paused", objective: "Revised objective" };
      const turn = yield* heldGoalTurn(pi, decided);
      pi.provider.enqueue(nextGoalTurn);
      const editing = pi.background("prompt", {
        message: "/goal edit Revised objective",
      });
      yield* Effect.sleep(500);
      void pi.background("compact");
      yield* pi.event("held", { token: "summary-1" });
      turn.release();
      assert.equal(yield* wait(editing), undefined);
      assert.ok(
        (yield* pi.notices()).some(({ message }) =>
          message.startsWith("Goal objective updated."),
        ),
      );
      has(pi.goal(), edited);
      if (pause) yield* pi.prompt("/goal pause");
      const before = pi.cursor();
      pi.release(1);
      const sentBefore = decided ? 3 : 2;
      if (pause || action === "cancel") {
        yield* pi.event(pause ? "session_compact" : "session_compact_failed");
        yield* Effect.sleep(500);
        has(pi.goal(), edited);
        pi.counts({ requests: sentBefore, plans: 1 });
        return;
      }
      const next = yield* pi.request(sentBefore + 1);
      const sent = JSON.stringify(next.body.messages);
      assert.match(sent, /Turn: 2/u);
      assert.match(sent, /Revised objective/u);
      assert.doesNotMatch(sent, /Original objective/u);
      yield* pi.settled(before);
      yield* Effect.sleep(500);
      pi.counts({ requests: sentBefore + 1 });
    });
  }, 120_000);

test("a message queued during /compact carries the interrupted goal turn and its continuation", function* (t) {
  const options = {
    mode: "tui",
    actions: ["custom"],
    held: [1],
    compactionEndDelay: 300,
  } as const;
  yield* run(t, options, function* (pi) {
    pi.provider.enqueue(say("Hello.", 10_000));
    yield* pi.settled(yield* pi.prompt("Hello."));
    const turn = pi.provider.hold(say("The goal turn ends.", 10_000));
    const answer = pi.provider.hold(say("Four.", 10_000));
    pi.provider.enqueue(nextGoalTurn);
    yield* pi.prompt("/goal Original objective");
    yield* pi.request(2);
    yield* pi.prompt("/compact");
    const held = yield* pi.event("held", { token: "summary-1" });
    turn.release();
    yield* pi.prompt("What is two plus two?");
    yield* pi.prompt("/probe-cancel none");
    yield* pi.event("cancel_armed");
    pi.release(1);
    yield* pi.request(3);
    yield* Effect.sleep(200);
    answer.release();
    yield* pi.event("agent_settled", {}, held.sequence);
    assert.deepEqual(
      pi
        .events(undefined, {}, held.sequence)
        .filter(({ type }) => ["message_start", "agent_start"].includes(type))
        .map(({ customType, role, type }) => customType ?? role ?? type),
      [
        "agent_start",
        "user",
        "killeros-goal-turn",
        "assistant",
        goalContinuation,
        "assistant",
      ],
    );
  });
}, 120_000);

test("a message sent during automatic compaction does not pause the interrupted goal turn", function* (t) {
  const options = { mode: "tui", actions: ["custom"], held: [1] } as const;
  yield* run(t, options, function* (pi) {
    pi.provider.enqueue(
      fillsContext,
      say("Four.", 10_000),
      decide({ status: "complete", evidence: "Read both" }, 10_000),
      nextGoalTurn,
    );
    yield* pi.prompt("/goal Read both files");
    yield* pi.event("held", { token: "summary-1" });
    const interrupted = yield* pi.event("agent_settled");
    yield* pi.prompt("What is two plus two?");
    yield* pi.prompt("/probe-cancel none");
    yield* pi.event("cancel_armed");
    pi.release(1);
    yield* pi.settled(interrupted.sequence);
    has(pi.goal(), { status: "complete", turns: 1 });
  });
}, 120_000);

for (const [reason, tokens, action] of [
  ["threshold", 95_000, "custom"],
  ["threshold", 95_000, "cancel"],
  ["overflow", 120_000, "custom"],
  ["overflow", 120_000, "cancel"],
] as const)
  test(`a goal resumed during Pi's own ${reason} compaction continues once (${action})`, function* (t) {
    const options = {
      actions: [action, "custom"],
      held: [1],
      settings: {
        compaction: {
          enabled: true,
          reserveTokens: 10_000,
          keepRecentTokens: 1,
        },
      },
      killeros: { autoCompaction: { enabled: false } },
    } as const;
    yield* run(t, options, function* (pi) {
      const turn = yield* heldGoalTurn(pi, false);
      turn.release();
      yield* pi.settled(pi.cursor());
      has(pi.goal(), { status: "paused" });
      pi.provider.enqueue(say("The context is full.", tokens), nextGoalTurn);
      yield* pi.prompt("Fill the context.");
      has(yield* pi.preparing(1), { reason });
      yield* pi.prompt("/goal resume");
      const before = pi.cursor();
      pi.release(1);
      assert.match(
        JSON.stringify((yield* pi.request(4)).body.messages),
        /Turn: 2/u,
      );
      yield* pi.settled(before, 2);
      yield* Effect.sleep(500);
      pi.counts({ requests: 4 });
    });
  }, 120_000);

test("a goal edit that replaces a waiting edit as /compact pauses the goal still continues it", function* (t) {
  const options = {
    actions: ["custom"],
    held: [1],
    extension: `import fs from "node:fs";
import path from "node:path";
export default (pi) => pi.on("agent_settled", async (event, ctx) => {
  if (!event.aborted) return;
  while (!fs.existsSync(path.join(ctx.cwd, "settle.release"))) await new Promise((resolve) => setTimeout(resolve, 5));
});`,
  } as const;
  yield* run(t, options, function* (pi) {
    t.after(() => writeFileSync(path.join(pi.project, "settle.release"), ""));
    const turn = yield* heldGoalTurn(pi, false);
    pi.provider.enqueue(nextGoalTurn);
    void pi.background("prompt", { message: "/goal edit First revision" });
    yield* Effect.sleep(300);
    const before = pi.cursor();
    void pi.background("compact");
    yield* pi.event("agent_settled", {}, before);
    void pi.background("prompt", { message: "/goal edit Second revision" });
    yield* Effect.sleep(300);
    writeFileSync(path.join(pi.project, "settle.release"), "");
    yield* pi.event("held", { token: "summary-1" });
    turn.release();
    pi.release(1);
    const sent = JSON.stringify((yield* pi.request(3)).body.messages);
    assert.match(sent, /Second revision/u);
    assert.doesNotMatch(sent, /First revision|Original objective/u);
  });
}, 120_000);

test("a request queued during /compact does not continue the old objective after a waiting goal edit", function* (t) {
  const options = {
    mode: "tui",
    actions: ["custom"],
    held: [1],
    compactionEndDelay: 300,
  } as const;
  yield* run(t, options, function* (pi) {
    pi.provider.enqueue(say("Hello.", 10_000));
    yield* pi.settled(yield* pi.prompt("Hello."));
    const turn = pi.provider.hold(say("The goal turn ends.", 10_000));
    const answer = pi.provider.hold(say("Four.", 10_000));
    yield* pi.prompt("/goal Original objective");
    yield* pi.request(2);
    yield* pi.prompt("/compact");
    const held = yield* pi.event("held", { token: "summary-1" });
    turn.release();
    yield* pi.prompt("What is two plus two?");
    yield* pi.prompt("/goal edit Update `target.md`");
    yield* pi.prompt("/probe-cancel none");
    yield* pi.event("cancel_armed");
    pi.release(1);
    const next = yield* pi.request(3);
    yield* Effect.sleep(200);
    answer.release();
    yield* pi.event("agent_settled", {}, held.sequence);
    yield* pi.screen("Goal objective edited");
    yield* Effect.sleep(500);
    const sent = JSON.stringify(next.body.messages);
    assert.ok(sent.includes("What is two plus two?"));
    assert.ok(sent.includes("Update `target.md`"));
    assert.ok(!sent.includes("Original objective"));
    has(pi.goal(), { objective: "Update `target.md`" });
    pi.counts({ requests: 3 });
  });
}, 120_000);

test("a goal edit waiting when the goal completes warns that it was not made", function* (t) {
  yield* run(t, {}, function* (pi) {
    const turn = yield* heldGoalTurn(
      pi,
      false,
      decide({ status: "complete", evidence: "Everything is done" }, 10_000),
    );
    pi.provider.enqueue(say("The goal is complete.", 10_000));
    const editing = pi.background("prompt", {
      message: "/goal edit Update `target.md`",
    });
    yield* Effect.sleep(500);
    turn.release();
    assert.equal(yield* wait(editing), undefined);
    assert.ok(
      (yield* pi.notices()).some(
        ({ message, type }) =>
          type === "warning" &&
          message === "Goal objective was not updated: the goal is complete",
      ),
    );
    has(pi.goal(), { status: "complete", objective: "Original objective" });
  });
}, 120_000);

test("a cancelled compaction does not claim that an active goal was resumed", function* (t) {
  const options = {
    actions: ["cancel"],
    held: [1],
    extension: `export default (pi) => pi.on("session_start", ({ reason }, ctx) => {
  if (reason === "resume") ctx.compact({ onError: () => {} });
});`,
  } as const;
  yield* run(t, options, function* (pi) {
    pi.provider.enqueue(nextGoalTurn);
    yield* pi.switchTo(pi.seedGoal(goalState("active")));
    yield* pi.event("held", { token: "summary-1" });
    yield* Effect.sleep(200);
    assert.equal(pi.provider.requestCount, 0);
    const before = pi.cursor();
    pi.release(1);
    yield* pi.settled(before);
    const messages = (yield* pi.notices()).map(({ message }) => message);
    assert.ok(messages.includes("Compaction ended. Goal continues."));
    assert.ok(!messages.includes("Goal resumed"));
  });
}, 120_000);

test("failed automatic compaction runs again in the next request and after /auto-compact on", function* (t) {
  yield* run(t, { actions: ["cancel", "cancel", "custom"] }, function* (pi) {
    for (const attempt of [1, 2]) {
      yield* ask(
        pi,
        `Request ${attempt} fails to compact.`,
        working("Context is nearly full.", 99_000),
      );
      assert.deepEqual(yield* pi.notices(), [
        {
          message: "Automatic compaction failed: Compaction cancelled",
          type: "error",
        },
      ]);
      assert.equal(attempts(pi), attempt);
    }
    yield* pi.prompt("/auto-compact off");
    yield* pi.prompt("/auto-compact on");
    yield* ask(
      pi,
      "The next request compacts.",
      working("Continue.", 99_000),
      say("Continue.", 10_000),
    );
    assert.equal(attempts(pi), 3);
    pi.counts({ compactions: 1 });
  });
}, 120_000);

test("each separate settings failure is reported once", function* (t) {
  yield* run(t, {}, function* (pi) {
    const settings = path.join(pi.agent, "killeros.json");
    const valid = readFileSync(settings, "utf8");
    for (const contents of [
      "{broken",
      "{broken",
      valid,
      "{broken",
      "{broken",
    ]) {
      writeFileSync(settings, contents);
      yield* ask(pi, "Run a request.", say("Settled.", 1_000));
    }
    const failures = (yield* pi.notices()).filter(({ message }) =>
      message.startsWith("Automatic compaction settings could not be read:"),
    );
    assert.equal(failures.length, 2);
  });
}, 120_000);

const expectAttempts = Effect.fnUntraced(function* (
  pi: ScenarioPi,
  expected: number,
  label: string,
) {
  yield* ask(pi, label, say("Half of the context is used.", 50_000));
  assert.equal(attempts(pi), expected, label);
});

const waitUntilOld = Effect.fnUntraced(function* (file: string) {
  while (Date.now() - statSync(file).ctimeMs < 2_200) yield* Effect.sleep(50);
});

const piSettings = (compaction: object): string =>
  JSON.stringify({
    cacheWarming: "off",
    compaction: { enabled: true, keepRecentTokens: 1, ...compaction },
    retry: { enabled: false },
  });

test("automatic compaction follows Pi settings edits after they were reused", function* (t) {
  yield* run(t, { actions: ["cancel", "cancel", "cancel"] }, function* (pi) {
    const settings = path.join(pi.agent, "settings.json");
    const projectSettings = path.join(pi.project, ".pi", "settings.json");
    const modified = new Date("2026-01-01T00:00:00Z");
    const write = (reserveTokens: number) => {
      writeFileSync(settings, piSettings({ reserveTokens }));
      utimesSync(settings, modified, modified);
    };
    write(10_000);
    yield* waitUntilOld(settings);
    yield* expectAttempts(pi, 0, "low reserve: first read");
    yield* expectAttempts(pi, 0, "low reserve: reused read");
    write(90_000);
    yield* waitUntilOld(settings);
    yield* expectAttempts(pi, 1, "same-size edit with its old modified time");
    write(10_000);
    yield* waitUntilOld(settings);
    yield* expectAttempts(pi, 1, "restored reserve");
    mkdirSync(path.dirname(projectSettings), { recursive: true });
    writeFileSync(projectSettings, piSettings({ reserveTokens: 90_000 }));
    yield* expectAttempts(pi, 2, "new project settings");
    rmSync(projectSettings);
    yield* expectAttempts(pi, 2, "deleted project settings");
    writeFileSync(settings, "{broken");
    yield* expectAttempts(pi, 2, "broken settings use Pi defaults");
    write(90_000);
    yield* expectAttempts(pi, 3, "repaired settings");
  });
}, 240_000);

test("automatic compaction uses Pi's token reserve for the selected model", function* (t) {
  yield* run(
    t,
    {
      windows: { local: 100_000, medium: 128_000 },
      actions: ["cancel", "cancel"],
    },
    function* (pi) {
      const settings = path.join(pi.agent, "settings.json");
      const writeReserves = (ordinary: number, local: number) =>
        writeFileSync(
          settings,
          piSettings({
            reserveTokens: ordinary,
            modelOverrides: {
              [`${fixtureProvider}/local`]: { reserveTokens: local },
            },
          }),
        );
      const select = (modelId: string) =>
        pi.command("set_model", { provider: fixtureProvider, modelId });
      writeReserves(90_000, 10_000);
      yield* waitUntilOld(settings);
      yield* expectAttempts(pi, 0, "lower reserve for the selected model");
      yield* select("medium");
      yield* expectAttempts(pi, 1, "ordinary reserve for another model");
      yield* select("local");
      yield* expectAttempts(pi, 1, "lower reserve after switching back");
      writeReserves(10_000, 90_000);
      yield* expectAttempts(pi, 2, "higher reserve for the selected model");
    },
  );
}, 240_000);

const slowRetry = {
  enabled: true,
  maxRetries: 1,
  baseDelayMs: 30_000,
  maxAgentDelayMs: 30_000,
  provider: { maxRetries: 0 },
};
const continueWork = decide(
  {
    status: "continue",
    evidence: "The first step passed.",
    nextAction: "Continue.",
  },
  50_000,
);

for (const [stage, prompt, replies] of [
  [
    "normal-result",
    "/goal Verify the result boundary.",
    [continueWork, say("The normal result reached agent_end.", 10_000)],
  ],
  [
    "provider-retry",
    "/goal Verify retry cancellation.",
    [fail(429, "controlled retry cancellation")],
  ],
  [
    "goal-compaction",
    "/goal Verify goal compaction cancellation.",
    [continueWork],
  ],
  [
    "ordinary-compaction",
    "Verify ordinary compaction cancellation.",
    [working("The response reached its cancellation boundary.", 50_000)],
  ],
] as const)
  test(`Cancelled ordinary and goal compaction cannot recover after an aborted settlement (${stage})`, function* (t) {
    const compacts = stage.endsWith("compaction");
    const goal = prompt.startsWith("/goal");
    yield* run(
      t,
      {
        mode: "tui",
        actions: ["cancel-on-abort"],
        holdAtAgentEnd: stage === "normal-result",
        killeros: {
          autoCompaction: { enabled: compacts, percentRemaining: 100 },
          completionSound: true,
        },
        settings: {
          compaction: {
            enabled: compacts,
            reserveTokens: 1,
            keepRecentTokens: 1,
          },
          ...(stage === "provider-retry" ? { retry: slowRetry } : {}),
        },
      },
      function* (pi) {
        pi.provider.enqueue(...replies);
        yield* pi.prompt(prompt);
        if (compacts) yield* pi.preparing(1);
        else if (stage === "provider-retry")
          yield* pi.screen("Retrying (1/1) in");
        else yield* pi.event("held", { token: "agent-end" });
        pi.terminal.write("/probe-abort\r");
        yield* pi.event("abort_requested");
        pi.release("agent-end");
        const settled = yield* pi.event("agent_settled", { aborted: true });
        has(settled, { idle: true, pending: false });
        if (compacts) {
          yield* pi.event("compaction_aborted", { index: 1 });
          yield* pi.event("session_compact_failed", { aborted: true });
        }
        yield* Effect.sleep(500);
        assert.equal(pi.events("agent_settled").length, 1);
        if (goal) {
          has(pi.goal(), { status: "paused", turns: 1, maxTurns: 20 });
          assert.notEqual(pi.goal().resumeAfterManualCompaction, true);
        }
        assert.deepEqual(receipts(pi), ["stopped"]);
        assert.equal(pi.terminal.bellCount, 0);
        assert.equal(pi.messages(goalContinuation), goal ? 1 : 0);
        pi.counts({
          requests: replies.length,
          ordinaryMessages: 0,
          compactions: 0,
        });
      },
    );
  }, 240_000);
