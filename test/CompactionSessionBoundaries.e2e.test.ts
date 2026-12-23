import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import * as Effect from "effect/Effect";
import {
  scenarioRunner,
  declares,
  goalContinuation,
  goalTool,
  ordinaryContinuation,
  savedEntries,
  seedMessages,
  type ScenarioPi,
} from "./support/ScenarioPi.ts";
import { test, wait } from "./support/EffectTest.ts";
import { goalState } from "./support/GoalFixtures.ts";
import { has, record, stringField, type Json } from "./support/JsonRecord.ts";
import { decide, fail, say } from "./support/LocalProvider.ts";
import type { SessionManager } from "./support/PiModules.ts";

const run = scenarioRunner("killeros-compaction-boundaries-");
const cancelledNotice = {
  message: "Automatic compaction failed: Compaction cancelled",
  type: "error",
};
const notifiesAtMostOnce = Effect.fnUntraced(function* (
  pi: ScenarioPi,
  expected: typeof cancelledNotice,
) {
  const notices = yield* pi.notices();
  assert.deepEqual(notices, notices.length === 0 ? [] : [expected]);
});
const refusedNavigation =
  "Wait for the current compaction or tree navigation to finish before navigating the session tree.";
const boundaries = ["switch", "fork"] as const;

const overflowing = (content: string) => ({
  kind: "text" as const,
  content,
  usageTokens: 90_000,
  callsTool: true,
});

const interruptOrdinary = Effect.fnUntraced(function* (
  pi: ScenarioPi,
  index: number,
) {
  const request = pi.provider.requestCount + 1;
  pi.provider.enqueue(
    overflowing("Ordinary work reaches automatic compaction."),
  );
  const before = yield* pi.prompt("Do ordinary work that fills the context.");
  yield* pi.request(request);
  const held = yield* pi.preparing(index, before);
  yield* pi.settled(before);
  return held;
});

const resumeOrdinary = Effect.fnUntraced(function* (
  pi: ScenarioPi,
  index: number,
) {
  const request = pi.provider.requestCount + 1;
  pi.provider.enqueue(say("The interrupted task settles after compaction.", 0));
  const before = pi.cursor();
  pi.release(index);
  assert.match(
    JSON.stringify((yield* pi.request(request)).body.messages),
    /Continue the interrupted task/u,
  );
  yield* pi.settled(before);
});

const cross = Effect.fnUntraced(function* (
  pi: ScenarioPi,
  boundary: (typeof boundaries)[number],
  target: { file: string; firstUserId: string },
) {
  if (boundary === "switch") return yield* pi.switchTo(target.file);
  const forked = yield* pi.command("fork", { entryId: target.firstUserId });
  assert.equal(forked.cancelled, false);
  const { sessionFile } = yield* pi.command("get_state");
  assert.ok(typeof sessionFile === "string");
  assert.notEqual(path.resolve(sessionFile), path.resolve(pi.sessionFile));
  pi.sessionFile = sessionFile;
});

const refuse = Effect.fnUntraced(function* (
  pi: ScenarioPi,
  boundary: (typeof boundaries)[number],
  target: { file: string; firstUserId: string },
) {
  yield* pi.prompt(`/probe-cancel ${boundary}`);
  if (boundary === "switch") {
    yield* pi.switchTo(target.file, true);
    assert.equal((yield* pi.command("new_session")).cancelled, true);
  } else
    for (const entryId of [target.firstUserId, "not-an-entry"])
      assert.equal((yield* pi.command("fork", { entryId })).cancelled, true);
  yield* pi.event(`session_before_${boundary}`, { cancelledByProbe: true });
  yield* pi.prompt("/probe-cancel off");
});

for (const boundary of boundaries) {
  test(`a cancelled ${boundary} keeps the ordinary continuation after automatic compaction`, function* (t) {
    yield* run(t, { actions: ["custom"], held: [1] }, function* (pi) {
      const source = pi.addSession("the fork source");
      yield* pi.switchTo(source.file);
      const target = boundary === "fork" ? source : pi.addSession("the target");
      yield* interruptOrdinary(pi, 1);
      yield* refuse(pi, boundary, target);
      yield* resumeOrdinary(pi, 1);
      yield* pi.idle();
      assert.deepEqual(yield* pi.notices(), []);
      assert.equal(pi.saved({ customType: ordinaryContinuation }), 1);
      pi.counts({ requests: 2, ordinaryMessages: 1, compactions: 1 });
    });
  }, 120_000);

  test(`a committed ${boundary} cancels automatic compaction and its continuation`, function* (t) {
    yield* run(t, { actions: ["custom"], held: [1] }, function* (pi) {
      const source = pi.addSession("the source");
      yield* pi.switchTo(source.file);
      const target = boundary === "fork" ? source : pi.addSession("the target");
      yield* interruptOrdinary(pi, 1);
      const crossing = Effect.runPromise(cross(pi, boundary, target));
      yield* pi.event("compaction_aborted", { index: 1 });
      pi.release(1);
      yield* wait(crossing);
      yield* pi.idle();
      yield* notifiesAtMostOnce(pi, cancelledNotice);
      assert.equal(pi.saved({ customType: ordinaryContinuation }), 0);
      assert.equal(
        pi.saved({ customType: ordinaryContinuation }, source.file),
        0,
      );
      pi.counts({ requests: 1, ordinaryMessages: 0, compactions: 0 });
    });
  }, 120_000);

  test(`a cancelled ${boundary} keeps the goal recovery after automatic compaction`, function* (t) {
    yield* run(t, { actions: ["custom"], held: [1] }, function* (pi) {
      const source = pi.addSession("the goal source");
      yield* pi.switchTo(source.file);
      const proof = path.join(pi.project, "proof.txt");
      pi.provider.enqueue({
        kind: "write",
        filePath: proof,
        content: "Executed work.",
        usageTokens: 90_000,
      });
      const before = yield* pi.prompt("/goal Preserve automatic recovery.");
      assert.ok(declares(yield* pi.request(1), goalTool));
      yield* pi.preparing(1, before);
      assert.equal(readFileSync(proof, "utf8"), "Executed work.");
      yield* pi.settled(before);
      yield* pi.event(
        "agent_end",
        { stopReason: "aborted", errorMessage: "This operation was aborted" },
        before,
      );
      has(pi.goal(), { status: "paused", turns: 1 });
      yield* refuse(pi, boundary, source);
      const recovery = pi.provider.hold(say("Goal recovery completes.", 0));
      const released = pi.cursor();
      pi.release(1);
      yield* pi.request(2);
      has(pi.goal(), { status: "active", turns: 1 });
      recovery.release();
      yield* pi.settled(released);
      pi.counts({ requests: 2, goalMessages: 2, ordinaryMessages: 0 });
    });
  }, 120_000);
}

test("a committed switch pauses the goal whose automatic compaction it cancels", function* (t) {
  yield* run(t, { actions: ["custom"], held: [1] }, function* (pi) {
    const source = pi.sessionFile;
    const target = pi.addSession("the replacement");
    pi.provider.enqueue(
      decide(
        {
          status: "continue",
          evidence: "Audited step 1.",
          nextAction: "Run step 2.",
        },
        10_000,
      ),
      say("The authorized goal step reaches the held summary.", 90_000),
    );
    const before = yield* pi.prompt(
      "/goal Exercise recovery while a committed replacement arrives.",
    );
    yield* pi.preparing(1, before);
    yield* pi.settled(before);
    yield* pi.notices();
    const switching = Effect.runPromise(pi.switchTo(target.file));
    yield* pi.event("compaction_aborted", { index: 1 });
    pi.release(1);
    yield* wait(switching);
    yield* pi.idle();
    yield* notifiesAtMostOnce(pi, {
      message:
        "Goal paused: automatic compaction failed: Compaction cancelled\nAutomatic continuation is stopped. Run /goal resume after resolving the compaction problem.",
      type: "error",
    });
    assert.deepEqual(pi.goals(), []);
    assert.equal(pi.goal(source).status, "paused");
    pi.counts({ requests: 2, goalMessages: 1, ordinaryMessages: 0 });
  });
}, 120_000);

test("a native summary that outlives its session cannot continue either session", function* (t) {
  yield* run(t, {}, function* (pi) {
    const source = pi.sessionFile;
    const target = pi.addSession("the replacement");
    pi.provider.enqueue(
      overflowing("The request leaves a native summary pending."),
    );
    const summary = pi.provider.hold(
      fail(503, "replacement summary unavailable"),
    );
    const before = yield* pi.prompt(
      "Settle work whose native summary outlives its session.",
    );
    yield* pi.request(2);
    yield* pi.settled(before);
    yield* pi.switchTo(target.file);
    summary.release();
    yield* pi.idle();
    yield* notifiesAtMostOnce(pi, cancelledNotice);
    assert.equal(pi.saved({ customType: ordinaryContinuation }, source), 0);
    pi.counts({ requests: 2, ordinaryMessages: 0, compactions: 0 });
  });
}, 120_000);

const navigate = Effect.fnUntraced(function* (
  pi: ScenarioPi,
  targetId: string,
  result: Json,
) {
  const before = pi.cursor();
  yield* pi.prompt(`/probe-navigate ${targetId}`);
  yield* pi.event("navigation_result", result, before);
  assert.equal(
    pi.events("session_tree", {}, before).length,
    "failed" in result || result.cancelled ? 0 : 1,
  );
});

function firstUserId(pi: ScenarioPi): string {
  return stringField(
    record(
      savedEntries(pi.sessionFile).find((entry) => entry.type === "message"),
    ),
    "id",
  );
}

test("TUI ordinary continuations survive a refused reload, a reload, and tree navigation", function* (t) {
  yield* run(
    t,
    { mode: "tui", actions: ["default", "custom", "custom"], held: [2, 3] },
    function* (pi) {
      pi.provider.enqueue(
        overflowing(
          "The request before the reload leaves a native summary pending.",
        ),
      );
      const summary = pi.provider.hold(fail(503, "reload summary unavailable"));
      const pending = yield* pi.prompt(
        "Settle work whose native summary is held across the reload.",
      );
      yield* pi.request(2);
      yield* pi.settled(pending);
      yield* pi.prompt("/reload");
      yield* pi.screen("Wait for compaction to finish before reloading.");
      summary.release();
      yield* pi.event("session_compact_failed");
      assert.equal(pi.events("session_shutdown").length, 0);
      yield* pi.prompt("/reload");
      yield* pi.screen("Reloaded", "❯");
      const shutdown = yield* pi.event("session_shutdown", {
        reason: "reload",
      });
      yield* pi.event("session_start", { mode: "tui" }, shutdown.sequence);
      assert.equal(pi.provider.requestCount, 2);

      yield* interruptOrdinary(pi, 2);
      yield* resumeOrdinary(pi, 2);
      yield* interruptOrdinary(pi, 3);
      yield* navigate(pi, firstUserId(pi), { failed: refusedNavigation });
      yield* resumeOrdinary(pi, 3);
      yield* navigate(pi, firstUserId(pi), { cancelled: false });
      yield* pi.screen("❯");
      pi.counts({ requests: 6, ordinaryMessages: 2 });
    },
  );
}, 240_000);

test("TUI goal recovery survives refused tree navigation and stops after a committed one", function* (t) {
  yield* run(
    t,
    { mode: "tui", actions: ["custom", "custom"], held: [1, 2] },
    function* (pi) {
      const proof = path.join(pi.project, "goal-recovery-proof.txt");
      pi.provider.enqueue(
        {
          kind: "write",
          filePath: proof,
          content: "Written before compaction.",
          usageTokens: 90_000,
        },
        say("The same-turn goal recovery stops without another decision.", 0),
      );
      const start = yield* pi.prompt(
        "/goal Verify one same-turn recovery in the TUI.",
      );
      assert.ok(declares(yield* pi.request(1), goalTool));
      yield* pi.preparing(1, start);
      assert.equal(readFileSync(proof, "utf8"), "Written before compaction.");
      yield* pi.settled(start);
      yield* pi.event("agent_end", {
        stopReason: "aborted",
        errorMessage: "Operation aborted",
      });
      const interrupted = pi.cursor();
      pi.release(1);
      const resumed = yield* pi.event(
        "message_start",
        { customType: goalContinuation },
        interrupted,
      );
      yield* pi.settled(resumed.sequence);
      has(pi.goal(), { status: "paused", turns: 1 });
      assert.deepEqual(
        pi.goals().map((goal) => goal?.status),
        ["active", "active", "paused", "active", "paused"],
      );

      pi.provider.enqueue(
        decide(
          {
            status: "continue",
            evidence: "Audited step 2.",
            nextAction: "Run step 3.",
          },
          10_000,
        ),
        say("The authorized second step reaches the held summary.", 90_000),
      );
      const next = yield* pi.prompt("/goal resume");
      yield* pi.preparing(2, next);
      yield* pi.settled(next);
      yield* navigate(pi, firstUserId(pi), { failed: refusedNavigation });
      pi.provider.enqueue(
        say("The authorized goal recovery ends without a new decision.", 0),
      );
      const released = pi.cursor();
      pi.release(2);
      yield* pi.request(5);
      yield* pi.settled(released);
      has(pi.goal(), { turns: 3, status: "paused" });
      yield* navigate(pi, firstUserId(pi), { cancelled: false });
      pi.counts({ requests: 5, goalMessages: 4, ordinaryMessages: 0 });
    },
  );
}, 240_000);

function seedBranches(session: SessionManager): void {
  seedMessages(session, "Root question saved for both branches.");
  const root = session.getLeafId();
  assert.ok(root);
  const branches = ["A", "B"].map((branch) => {
    session.branch(root);
    const user = seedMessages(session, `Branch ${branch} work request.`);
    session.appendCustomEntry("killeros-goal", {
      version: 1,
      event: "pause",
      state: {
        ...goalState("paused", 1),
        revision: branch === "A" ? 7 : 9,
        objective: `Resume the exact saved branch ${branch} goal`,
        ...(branch === "A" ? { resumeAfterManualCompaction: true } : {}),
      },
    });
    if (branch === "A")
      session.appendCompaction(
        "Summary A. Preserve the goal state.",
        user,
        80_000,
      );
    return session.getLeafId();
  });
  assert.ok(branches[0]);
  session.branch(branches[0]);
}

test("Tree navigation reads the goal of the destination branch and starts no work", function* (t) {
  yield* run(t, { mode: "tui", seed: seedBranches }, function* (pi) {
    const goals = savedEntries(pi.sessionFile).filter(
      (entry) => entry.customType === "killeros-goal",
    );
    const compaction = savedEntries(pi.sessionFile).find(
      (entry) => entry.type === "compaction",
    );
    for (const [branch, leaf] of [
      ["B", goals[1]],
      ["A", compaction],
    ] as const) {
      const newLeafId = stringField(record(leaf), "id");
      yield* pi.prompt(`/probe-navigate ${newLeafId}`);
      yield* pi.event("session_tree", { newLeafId });
      yield* pi.prompt("/goal");
      yield* pi.screen(
        `Resume the exact saved branch ${branch} goal`,
        "→ Resume goal",
      );
      pi.terminal.write("\x1b");
      yield* wait(
        pi.terminal.waitForScreen(
          (screen) => !screen.includes("Resume goal") && screen.includes("❯"),
          { signal: pi.signal, timeoutMs: 60_000 },
        ),
      );
    }
    assert.equal(pi.events("session_before_compact").length, 0);
    has(record(record(record(goals[0]).data).state), {
      status: "paused",
      revision: 7,
      resumeAfterManualCompaction: true,
    });
    assert.equal(pi.saved({ customType: "killeros-goal" }), 2);
    pi.counts({ requests: 0, goalMessages: 0, ordinaryMessages: 0 });
  });
}, 120_000);

test("Tree navigation during manual compaction keeps the marked goal and never repeats its recovery", function* (t) {
  yield* run(
    t,
    { mode: "tui", actions: ["custom", "custom"], held: [1, 2] },
    function* (pi) {
      const interruptAndCompact = Effect.fnUntraced(function* (index: number) {
        const request = pi.provider.requestCount + 1;
        pi.provider.hold(
          say("The live goal prompt never returns before the abort.", 90_000),
        );
        const before = yield* pi.prompt(
          `/goal Verify manual recovery ${index} in the TUI.`,
        );
        yield* pi.request(request);
        yield* pi.prompt("/probe-abort");
        yield* pi.settled(before);
        has(pi.goal(), { status: "paused", resumeAfterManualCompaction: true });
        yield* pi.screen("Goal paused because the turn was aborted");
        yield* pi.prompt("/compact");
        const held = yield* pi.preparing(index);
        yield* navigate(pi, firstUserId(pi), { failed: refusedNavigation });
        pi.provider.enqueue(
          say("The manual recovery settles without a new decision.", 0),
        );
        pi.release(index);
        yield* pi.compacted(index);
        yield* pi.request(request + 1);
        yield* pi.settled(held.sequence);
        assert.equal(pi.messages(goalContinuation), index * 2);
      });
      yield* interruptAndCompact(1);
      const answer = record(
        savedEntries(pi.sessionFile).find(
          (entry) =>
            entry.type === "message" &&
            record(entry.message).role === "assistant",
        ),
      );
      yield* navigate(pi, stringField(answer, "id"), { cancelled: false });
      assert.equal(pi.provider.requestCount, 2);
      pi.terminal.write("\x15");
      yield* interruptAndCompact(2);
      yield* pi.prompt("/probe-cancel tree");
      yield* pi.event("cancel_armed", { kind: "tree" });
      yield* navigate(pi, firstUserId(pi), { cancelled: true });
      assert.equal(pi.goal().status, "paused");
      const resumed = savedEntries(pi.sessionFile).filter(
        (entry) =>
          entry.customType === "killeros-goal" &&
          record(entry.data).event === "resume",
      );
      assert.equal(resumed.length, 2);
      pi.counts({ requests: 4, goalMessages: 4 });
    },
  );
}, 240_000);
