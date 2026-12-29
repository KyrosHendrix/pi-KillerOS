import assert from "node:assert/strict";
import { readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import * as Effect from "effect/Effect";
import {
  checkpointWithoutManualRecovery,
  parseGoalState,
  pauseGoalState,
} from "../src/goal-state.ts";
import { test, wait } from "./support/EffectTest.ts";
import { goalState } from "./support/GoalFixtures.ts";
import { has, record, records, type Json } from "./support/JsonRecord.ts";
import {
  decide,
  say,
  streamFailure,
  type ProviderReply,
  type ProviderRequest,
} from "./support/LocalProvider.ts";
import { SessionManager } from "./support/PiModules.ts";
import { declares, goalTool, scenarioRunner } from "./support/ScenarioPi.ts";

const run = scenarioRunner("killeros-goal-lifecycle-");
const settings = { compaction: { enabled: false } };
const done = say("The request is finished.");
const advance = (
  evidence: string,
  nextAction = "Run the next step",
): ProviderReply => decide({ status: "continue", evidence, nextAction });
const blocked = (
  blockerKey: string,
  evidence = "Repeated evidence",
): ProviderReply => decide({ status: "blocked", blockerKey, evidence });
const complete = (evidence: string): ProviderReply =>
  decide({ status: "complete", evidence });
const text = (request: ProviderRequest): string =>
  JSON.stringify(request.body.messages);

function goalInstructions(request: ProviderRequest): string {
  const instructions = records(request.body.messages)
    .map((message) => JSON.stringify(message.content))
    .filter((content) => content.includes("# Active KillerOS goal"));
  assert.equal(instructions.length, 1);
  return instructions[0];
}

test("an active goal resumes once from its selected branch", function* (t) {
  yield* run(t, { settings }, function* (pi) {
    const { file } = pi.addSession("the selected branch");
    const session = SessionManager.open(file);
    const completionCheck = {
      kind: "named-command",
      name: "quality",
      configHash: "a".repeat(64),
    };
    const state = {
      ...goalState("active", 2),
      objective: "Finish the saved task",
      maxTurns: 4,
      completionCheck,
    };
    const selected = session.appendCustomEntry("killeros-goal", {
      version: 1,
      event: "turn",
      state,
    });
    session.appendCustomEntry("killeros-goal", {
      version: 1,
      event: "replace",
      state: { ...state, objective: "Abandoned branch objective" },
    });
    session.branch(selected);
    session.appendSessionInfo("Current branch retained");
    const response = pi.provider.hold();
    const before = pi.cursor();
    yield* pi.switchTo(file);
    const request = yield* pi.request(1);
    const shown = yield* pi.goalStatus();
    assert.match(shown, /Goal active · 3\/4 turns[^]*Finish the saved task/u);
    assert.doesNotMatch(shown, /Check:/u);
    assert.match(goalInstructions(request), /Finish the saved task/u);
    assert.doesNotMatch(text(request), /Abandoned branch objective/u);
    has(pi.goal(), {
      status: "active",
      turns: 3,
      maxTurns: 4,
      createdAt: state.createdAt,
    });
    response.release();
    yield* pi.settled(before);
    pi.counts({ requests: 1, goalMessages: 1 });
  });
});

const terminalControls =
  "\x1b]2;owned\x07\x1b[31mprovider\x1b[0m\0 unavailable";
for (const [name, raw, saved] of [
  ["sanitized", terminalControls, "provider unavailable"],
  ["truncated", `${"x".repeat(1_999)} provider failure`, "x".repeat(1_999)],
] as const)
  test(`a provider failure saves a ${name} paused goal that survives a restart`, function* (t) {
    yield* run(t, { settings }, function* (pi) {
      yield* pi.ask("/goal Recover the deployment", streamFailure(raw));
      const errors = (yield* pi.notices()).filter(
        ({ type }) => type === "error",
      );
      assert.deepEqual(errors, [
        {
          message: `Goal paused: ${saved}\nRun /goal resume after resolving the problem.`,
          type: "error",
        },
      ]);
      has(pi.goal(), { status: "paused", result: saved, stopReason: saved });
      assert.equal(pi.goalEvents().at(-1), "error");
      has(pi.events("agent_end")[0], {
        stopReason: "error",
        errorMessage: raw,
      });
      const goals = pi.goals();
      yield* pi.restart();
      assert.match(yield* pi.goalStatus(), /Goal paused/u);
      assert.deepEqual(pi.goals(), goals);
      pi.counts({ requests: 1, goalMessages: 1 });
    });
  });

test("a completed goal and its evidence survive a restart", function* (t) {
  yield* run(t, { settings }, function* (pi) {
    const evidence = "The saved entry survived reopening";
    yield* pi.ask("/goal Persist a model decision", complete(evidence), done);
    has(record(pi.goal().lastDecision), { kind: "complete" });
    const goals = pi.goals();
    yield* pi.restart();
    const shown = yield* pi.goalStatus();
    for (const part of [
      "Goal complete",
      "Completion · model-reported",
      evidence,
    ])
      assert.ok(shown.includes(part), part);
    assert.deepEqual(pi.goals(), goals);
    pi.counts({ requests: 2, goalMessages: 1 });
  });
});

test("the saved goal parser rejects every malformed vector and accepts every legacy shape", function* () {
  const now = Date.now();
  const common = {
    version: 1,
    revision: 1,
    objective: "Continue the old goal",
    createdAt: now,
    updatedAt: now,
    activeMilliseconds: 0,
    turns: 1,
    baselineTokens: 0,
  };
  const active = { ...common, status: "active", activeStartedAt: now };
  const finished = { ...common, status: "complete", result: "done" };
  const file = "C:\\out.md";
  const proven = {
    kind: "complete",
    turn: 1,
    evidence: "done",
    verification: "file",
  };
  for (const vector of [
    { ...active, activeStartedAt: -1 },
    { ...active, stopReason: "stale pause" },
    { ...common, status: "paused", activeStartedAt: now },
    { ...common, status: "paused", stopReason: "" },
    { ...common, status: "blocked", activeStartedAt: now, result: "blocked" },
    { ...finished, blockerAudit: { key: "blocked", streak: 1, lastTurn: 1 } },
    { ...finished, stopReason: "stale pause" },
    { ...active, revision: Number.MAX_SAFE_INTEGER },
    { ...active, turns: Number.MAX_SAFE_INTEGER },
    { ...active, activeMilliseconds: Number.MAX_VALUE },
    {
      ...finished,
      lastDecision: { ...proven, files: [] },
    },
    { ...finished, lastDecision: proven },
    {
      ...finished,
      lastDecision: {
        ...proven,
        verification: "model-reported",
        files: [file],
      },
    },
    { ...active, maxTurns: 0 },
    { ...active, maxTurns: 10_001 },
  ])
    assert.equal(parseGoalState(vector), undefined, JSON.stringify(vector));
  const legacy = { ...active, turns: 0 };
  for (const vector of [
    legacy,
    {
      ...legacy,
      verification: {
        kind: "file",
        path: file,
        baseline: { exists: true, size: 0, mtimeMs: 0 },
      },
    },
    {
      ...legacy,
      maxTurns: 3,
      completionCheck: {
        kind: "named-command",
        name: "quality",
        configHash: "a".repeat(64),
      },
    },
  ]) {
    const expected: Json = vector;
    has(
      { ...parseGoalState(vector) },
      {
        objective: vector.objective,
        verification: undefined,
        maxTurns: expected.maxTurns,
      },
    );
  }
});

test("malformed saved goals and reports fail closed while a valid report continues", function* (t) {
  yield* run(t, { settings }, function* (pi) {
    const turnDecision = {
      kind: "continue",
      turn: 1,
      evidence: "evidence",
      nextAction: "next",
    };
    const reported = {
      ...goalState("active", 1),
      turnPhase: "authorized",
      turnDecision,
    };
    for (const state of [
      { ...goalState("active", 1), activeStartedAt: -1 },
      {
        ...reported,
        turnDecision: { ...turnDecision, evidence: "x".repeat(2_001) },
      },
      {
        ...reported,
        turnDecision: { ...turnDecision, nextAction: "\x1b[31mnext" },
      },
      { ...reported, turns: 2 },
    ]) {
      yield* pi.switchTo(pi.seedGoal(state, "checkpoint"));
      assert.match(yield* pi.goalStatus(), /No goal is set/u);
      yield* pi.idle();
      assert.deepEqual(pi.goals(), [state]);
    }
    yield* pi.ask("Inspect this session", done);
    assert.ok(!declares(yield* pi.request(1), goalTool));
    pi.counts({ requests: 1, goalMessages: 0 });

    pi.provider.enqueue(done);
    const before = pi.cursor();
    yield* pi.switchTo(pi.seedGoal(reported, "checkpoint"));
    yield* pi.settled(before);
    has(pi.goal(), { turns: 2 });
    pi.counts({ requests: 2, goalMessages: 1 });

    const legacy: Json = goalState("active", 2);
    for (const field of ["blockedAuditStartTurn", "maxTurns", "turnPhase"])
      delete legacy[field];
    yield* pi.switchTo(pi.seedGoal(legacy, "checkpoint"));
    assert.match(yield* pi.goalStatus(), /Goal paused[^]*no turn decision/u);
    assert.equal(pi.goalEvents().at(-1), "error");
    pi.counts({ requests: 2 });
  });
});

test("goal status and pause reject unsafe duration arithmetic without a rounded write", function* (t) {
  yield* run(t, { settings }, function* (pi) {
    const activeMilliseconds = Number.MAX_SAFE_INTEGER - 1;
    pi.provider.hold();
    const before = pi.cursor();
    yield* pi.switchTo(
      pi.seedGoal({ ...goalState("active"), activeMilliseconds }),
    );
    const { completion } = yield* pi.request(1);
    yield* Effect.sleep(20);
    const goals = pi.goals();
    for (const command of ["/goal", "/goal pause"]) {
      yield* pi.prompt(command);
      assert.deepEqual(yield* pi.extensionErrors(), [
        "Goal active duration exceeds the safe integer range",
      ]);
      assert.deepEqual(pi.goals(), goals);
    }
    yield* pi.prompt("/goal clear");
    assert.equal(yield* wait(completion), "closed");
    yield* pi.settled(before);
    assert.equal(pi.goals().at(-1), null);
    for (const goal of pi.goals())
      if (goal) assert.equal(goal.activeMilliseconds, activeMilliseconds);
  });
});

test("blocker audits require three consecutive matching turns", function* (t) {
  yield* run(t, { settings }, function* (pi) {
    const key = "missing-credential";
    pi.provider.enqueue(...[1, 2, 3].flatMap(() => [blocked(key), done]));
    yield* pi.settled(yield* pi.prompt("/goal Resolve one stable blocker"), 3);
    assert.deepEqual(
      pi.toolResults().map(({ details }) => [details.status, details.streak]),
      [
        ["blocker-audit", 1],
        ["blocker-audit", 2],
        ["blocked", 3],
      ],
    );
    has(pi.goal(), {
      status: "blocked",
      blockerAudit: {
        key,
        streak: 3,
        lastTurn: 3,
        evidence: "Repeated evidence",
      },
    });
    pi.provider.hold();
    const before = yield* pi.prompt("/goal resume");
    yield* pi.request(7);
    has(pi.goal(), { turns: 4, blockerAudit: undefined });
    yield* pi.prompt("/goal pause");
    yield* pi.settled(before);
    yield* pi.restart();
    assert.match(yield* pi.goalStatus(), /Goal paused · 4\/20 turns/u);
    pi.counts({ requests: 7, goalMessages: 4 });
  });
});

test("a changed, skipped, or resumed blocker starts a new audit", function* (t) {
  yield* run(t, { settings }, function* (pi) {
    pi.provider.enqueue(
      blocked("first"),
      done,
      blocked("changed"),
      done,
      advance("The blocker was not observed"),
      done,
      blocked("changed"),
    );
    pi.provider.hold();
    const before = yield* pi.prompt("/goal Audit blocker resets");
    yield* pi.request(8);
    assert.deepEqual(
      pi.toolResults().map(({ details }) => details.streak),
      [1, 1, undefined, 1],
    );
    has(record(pi.goal().blockerAudit), {
      key: "changed",
      streak: 1,
      lastTurn: 4,
    });
    yield* pi.prompt("/goal pause");
    yield* pi.settled(before, 4);
    pi.provider.enqueue(
      blocked("changed"),
      done,
      complete("Verified after the audit reset"),
      done,
    );
    yield* pi.settled(yield* pi.prompt("/goal resume"), 2);
    assert.equal(pi.toolResults()[4].details.streak, 1);
    has(pi.goal(), { status: "complete", turns: 6, blockerAudit: undefined });
  });
});

test("a restored blocker audit continues its streak and keeps Unicode evidence", function* (t) {
  yield* run(t, { settings }, function* (pi) {
    const audit = {
      key: "external",
      streak: 2,
      lastTurn: 2,
      evidence: "Still unavailable",
    };
    pi.provider.enqueue(blocked("external"), done);
    let before = pi.cursor();
    yield* pi.switchTo(
      pi.seedGoal(
        { ...goalState("active", 2), blockerAudit: audit },
        "blocker-audit",
      ),
    );
    yield* pi.settled(before);
    has(pi.goal(), {
      status: "blocked",
      blockerAudit: {
        ...audit,
        streak: 3,
        lastTurn: 3,
        evidence: "Repeated evidence",
      },
    });

    const evidence = "\u{10400}".repeat(1_000) + "e\u0301".repeat(500);
    pi.provider.enqueue(blocked("external", evidence));
    pi.provider.hold();
    before = pi.cursor();
    yield* pi.switchTo(
      pi.seedGoal(
        {
          ...goalState("active", 2),
          blockerAudit: { ...audit, streak: 1, lastTurn: 1, evidence },
        },
        "blocker-audit",
      ),
    );
    yield* pi.request(4);
    assert.equal(pi.toolResults()[0].isError, false);
    assert.deepEqual(pi.goal().blockerAudit, {
      key: "external",
      streak: 1,
      lastTurn: 3,
      evidence,
    });
    yield* pi.prompt("/goal pause");
    yield* pi.settled(before);
  });
});

for (const mode of ["tui", "rpc"] as const)
  test(`goals stay unavailable in ${mode} mode without a saved session`, function* (t) {
    yield* run(t, { mode, settings, unsaved: true }, function* (pi) {
      yield* pi.ask(
        "Attempt a goal completion",
        complete("Try a completion"),
        done,
      );
      const first = yield* pi.request(1);
      assert.ok(!declares(first, goalTool));
      assert.doesNotMatch(text(first), /Active KillerOS goal/u);
      assert.match(
        text(yield* pi.request(2)),
        /not found|not available|unknown tool/iu,
      );
      assert.deepEqual(readdirSync(pi.sessions), []);
    });
  });

test("clearing an inactive goal keeps unrelated work running", function* (t) {
  yield* run(t, { settings }, function* (pi) {
    for (const [index, state] of [
      goalState("paused", 1),
      goalState("blocked", 1),
      goalState("complete", 1),
    ].entries()) {
      yield* pi.switchTo(pi.seedGoal(state, String(state.status)));
      const response = pi.provider.hold(say("Unrelated work is finished."));
      const before = yield* pi.prompt("Finish this unrelated request");
      assert.doesNotMatch(
        text(yield* pi.request(index + 1)),
        /Active KillerOS goal/u,
      );
      yield* pi.notices();
      yield* pi.prompt("/goal clear");
      assert.deepEqual(yield* pi.notices(), [
        { message: "Goal cleared", type: "info" },
      ]);
      assert.equal((yield* pi.command("get_state")).isStreaming, true);
      response.release();
      yield* pi.settled(before);
      assert.equal(pi.events("agent_end").at(-1)?.stopReason, "stop");
      assert.deepEqual(pi.goals(), [state, null]);
    }
  });
});

test("a clear that cannot be saved stops the RPC goal until storage recovers", function* (t) {
  yield* run(t, { settings }, function* (pi) {
    pi.provider.hold();
    const before = yield* pi.prompt("/goal Persist the clear");
    const { completion } = yield* pi.request(1);
    yield* pi.notices();
    pi.failGoalWrites("deny-next");
    yield* pi.prompt("/goal clear");
    assert.equal(yield* wait(completion), "closed");
    yield* pi.settled(before);
    const failure = (yield* pi.notices()).find(({ message }) =>
      message.includes("the requested clear could not be saved"),
    );
    assert.equal(failure?.type, "error");
    assert.equal(
      (yield* pi.goalLabels()).at(-1),
      "Goal paused · Persist the clear",
    );
    assert.ok(!pi.goalEvents().includes("clear"));
    assert.match(yield* pi.goalStatus(), /Goal paused/u);
    pi.failGoalWrites("off");
    yield* pi.prompt("/goal clear");
    assert.deepEqual(yield* pi.notices(), [
      { message: "Goal cleared", type: "info" },
    ]);
    assert.equal(pi.goals().at(-1), null);
    pi.counts({ requests: 1 });
  });
});

test("a pause that cannot be saved stops the TUI goal until storage recovers", function* (t) {
  yield* run(t, { mode: "tui", settings }, function* (pi) {
    pi.provider.hold();
    const before = yield* pi.prompt("/goal Persist the pause");
    const { completion } = yield* pi.request(1);
    pi.failGoalWrites("deny-next");
    yield* pi.prompt("/goal pause");
    assert.equal(yield* wait(completion), "closed");
    yield* pi.settled(before);
    yield* pi.screen(
      "the requested pause could not be saved",
      "Automatic continuation is stopped",
      "/goal paused",
    );
    assert.ok(!pi.goalEvents().includes("pause"));
    pi.failGoalWrites("off");
    yield* pi.prompt("/goal pause");
    yield* pi.screen("Goal pause saved");
    assert.equal(pi.goalEvents().at(-1), "pause");
    has(pi.goal(), { status: "paused" });
    pi.counts({ requests: 1 });
  });
});

test("a goal that cannot be saved reports the failure and keeps the old goal", function* (t) {
  yield* run(t, { settings }, function* (pi) {
    pi.failGoalWrites("deny-one");
    yield* pi.prompt("/goal First objective");
    assert.deepEqual(yield* pi.notices(), [
      {
        message: "Goal could not be started: session storage unavailable",
        type: "error",
      },
    ]);
    assert.deepEqual(pi.goals(), []);

    const paused = { ...goalState("paused", 1), result: "Paused by the user" };
    yield* pi.switchTo(pi.seedGoal(paused, "pause"));
    yield* pi.notices();
    pi.failGoalWrites("deny-one");
    yield* pi.confirm("/goal New objective");
    assert.deepEqual(yield* pi.notices(), [
      {
        message: "Goal could not be replaced: session storage unavailable",
        type: "error",
      },
    ]);
    assert.deepEqual(pi.goals(), [paused]);
    pi.counts({ requests: 0 });
  });
});

test("a goal whose session closed without a checkpoint keeps its active time", function* (t) {
  yield* run(t, { settings }, function* (pi) {
    const now = Date.now();
    yield* pi.switchTo(
      pi.seedGoal(
        {
          ...goalState("active", 1),
          activeMilliseconds: 60_000,
          activeStartedAt: now - 3_600_000,
          updatedAt: now - 600_000,
          turnPhase: "in-flight",
        },
        "turn",
      ),
    );
    assert.match(
      yield* pi.goalStatus(),
      /^Goal paused · 1\/20 turns · 51m 00s · /u,
    );
  });
});

test("an active checkpoint from an older version restores as a paused goal", function* (t) {
  yield* run(t, { settings }, function* (pi) {
    const checkpoint = {
      ...goalState("active", 2),
      activeStartedAt: undefined,
      turnPhase: undefined,
    };
    yield* pi.switchTo(pi.seedGoal(checkpoint, "checkpoint"));
    assert.match(yield* pi.goalStatus(), /Goal paused[^]*no turn decision/u);
    has(pi.goal(), { status: "paused", objective: checkpoint.objective });
    pi.counts({ requests: 0 });
  });
});

for (const [name, command, failure] of [
  [
    "replacement",
    "/goal Revised objective",
    "Goal could not be replaced: session storage unavailable",
  ],
  [
    "edit",
    "/goal edit Revised objective",
    "Goal objective could not be updated: session storage unavailable",
  ],
] as const)
  test(`a failed ${name} write leaves the original goal paused`, function* (t) {
    yield* run(t, { settings }, function* (pi) {
      pi.provider.enqueue(advance("First step passed"));
      const followUp = pi.provider.hold();
      const before = yield* pi.prompt("/goal Original objective");
      yield* pi.request(2);
      pi.failGoalWrites("deny-one");
      const release = pi.command("get_state").pipe(
        Effect.tap((state) =>
          Effect.sync(() => has(state, { isStreaming: true })),
        ),
        Effect.tap(() => Effect.sync(() => followUp.release())),
      );
      if (name === "replacement") yield* pi.confirm(command, release);
      else {
        const edited = pi.background("prompt", { message: command });
        yield* release;
        assert.equal(yield* wait(edited), undefined);
      }
      yield* pi.settled(before);
      const notice = (yield* pi.notices()).find(({ message }) =>
        message.includes(failure),
      );
      assert.equal(notice?.type, "error");
      has(pi.goal(), {
        status: "paused",
        objective: "Original objective",
        result: failure,
        stopReason: failure,
      });
      assert.ok(
        pi.goals().every((goal) => goal?.objective === "Original objective"),
      );
      const shown = yield* pi.goalStatus();
      assert.match(shown, /Goal paused[^]*Original objective/u);
      assert.ok(shown.includes(`Reason · ${failure}`));
      pi.counts({ requests: 2 });
    });
  });

test("an edit during a goal turn keeps the goal and drops its old decisions", function* (t) {
  yield* run(t, { settings }, function* (pi) {
    pi.provider.enqueue(advance("First step passed"), done);
    const second = pi.provider.hold(advance("Second step passed"));
    pi.provider.enqueue(done);
    const last = pi.provider.hold();
    const before = yield* pi.prompt("/goal Original objective");
    yield* pi.request(3);
    const original = pi.goal();
    has(original, { status: "active", turns: 2 });
    assert.ok(original.lastDecision && original.lastContinueReport);
    yield* pi.notices();
    const editing = pi.background("prompt", {
      message: "/goal edit Revised objective",
    });
    has(yield* pi.command("get_state"), { isStreaming: true });
    second.release();
    assert.equal(yield* wait(editing), undefined);
    const instructions = goalInstructions(yield* pi.request(5));
    assert.match(instructions, /Revised objective/u);
    assert.doesNotMatch(instructions, /Original objective/u);
    assert.ok(
      (yield* pi.notices()).some(({ message }) =>
        message.includes("Goal objective updated"),
      ),
    );
    const edited = record(pi.goals()[pi.goalEvents().lastIndexOf("edit")]);
    const { turns, createdAt, maxTurns } = original;
    has(edited, {
      objective: "Revised objective",
      status: "active",
      turnPhase: "ready",
      turns,
      createdAt,
      maxTurns,
    });
    has(edited, {
      turnDecision: undefined,
      lastDecision: undefined,
      lastContinueReport: undefined,
      blockerAudit: undefined,
    });
    assert.ok(Number(edited.revision) > Number(original.revision));
    assert.equal(pi.toolResults()[1].isError, false);
    last.release();
    yield* pi.settled(before, 3);
    pi.counts({ requests: 5, goalMessages: 3 });
  });
});

test("an edit without a goal starts one and a bare edit asks for an objective", function* (t) {
  yield* run(t, { settings }, function* (pi) {
    yield* pi.prompt("/goal edit");
    assert.deepEqual(yield* pi.notices(), [
      {
        message: "Provide the new objective: /goal edit <objective>",
        type: "error",
      },
    ]);
    assert.deepEqual(pi.goals(), []);
    yield* pi.ask("/goal edit the file", done);
    assert.ok(
      (yield* pi.notices()).some(({ message }) =>
        message.includes("Goal started"),
      ),
    );
    assert.deepEqual(pi.goalEvents().slice(0, 2), ["set", "turn"]);
    has(pi.goal(), { objective: "edit the file" });
  });
});

test("an edit during a turn completes the new objective with the file it names", function* (t) {
  yield* run(t, { settings }, function* (pi) {
    const original = path.join(pi.project, "A.md");
    const target = path.join(pi.project, "Y.md");
    const objective = "Update `Y.md`";
    pi.provider.enqueue(advance("Started the original file"), done);
    const turn = pi.provider.hold(
      advance("Changed the original file", "Finish the goal"),
    );
    pi.provider.enqueue(
      done,
      {
        ...decide({
          status: "complete",
          evidence: "The new file is written",
          files: ["Y.md"],
        }),
        beforeResponse: () => writeFileSync(target, "Changed content"),
      },
      done,
    );
    const before = yield* pi.prompt(`/goal Update \`${original}\``);
    yield* pi.request(3);
    const editing = pi.background("prompt", {
      message: `/goal edit ${objective}`,
    });
    has(yield* pi.command("get_state"), { isStreaming: true });
    turn.release();
    assert.equal(yield* wait(editing), undefined);
    yield* pi.settled(before, 3);
    const instructions = goalInstructions(yield* pi.request(5));
    assert.ok(instructions.includes("Y.md") && !instructions.includes("A.md"));
    has(pi.goal(), { status: "complete", objective });
    has(record(pi.goal().lastDecision), {
      verification: "file",
      files: [target],
    });
  });
}, 120_000);

test("a pause and resume while an edit waits drop the stale edit and release its hold", function* (t) {
  yield* run(t, { settings, holdAtAgentEnd: true }, function* (pi) {
    pi.provider.enqueue(advance("First step passed"), done);
    const before = yield* pi.prompt("/goal Original objective");
    yield* pi.event("held", { token: "agent-end" });
    const editing = pi.background("prompt", {
      message: "/goal edit Stale objective",
    });
    has(yield* pi.command("get_state"), { isStreaming: true });
    const pausing = pi.background("prompt", { message: "/goal pause" });
    yield* pi.command("get_state");
    pi.provider.enqueue(complete("Finished original objective"), done);
    yield* pi.prompt("/goal resume");
    pi.release("agent-end");
    assert.equal(yield* wait(editing), undefined);
    assert.equal(yield* wait(pausing), undefined);
    yield* pi.settled(before, 2);
    assert.ok(!pi.goalEvents().includes("edit"));
    has(pi.goal(), {
      status: "complete",
      objective: "Original objective",
      turns: 2,
    });
  });
});

test("a no-op resume while an edit waits keeps the waiting edit", function* (t) {
  yield* run(t, { settings, holdAtAgentEnd: true }, function* (pi) {
    pi.provider.enqueue(advance("First step passed"), done);
    const before = yield* pi.prompt("/goal Original objective");
    yield* pi.event("held", { token: "agent-end" });
    const editing = pi.background("prompt", {
      message: "/goal edit Revised objective",
    });
    has(yield* pi.command("get_state"), { isStreaming: true });
    yield* pi.notices();
    yield* pi.prompt("/goal resume");
    assert.deepEqual(yield* pi.notices(), [
      { message: "Goal is already active", type: "info" },
    ]);
    pi.provider.enqueue(complete("Finished revised objective"), done);
    pi.release("agent-end");
    assert.equal(yield* wait(editing), undefined);
    yield* pi.settled(before, 2);
    const instructions = goalInstructions(yield* pi.request(3));
    assert.match(instructions, /Revised objective/u);
    assert.doesNotMatch(instructions, /Original objective/u);
    assert.ok(pi.goalEvents().includes("edit"));
    has(pi.goal(), {
      status: "complete",
      objective: "Revised objective",
      turns: 2,
    });
    pi.counts({ requests: 4, goalMessages: 2 });
  });
});

test("a no-op pause while a paused edit waits keeps the waiting edit", function* (t) {
  yield* run(t, { settings }, function* (pi) {
    yield* pi.switchTo(pi.seedGoal(goalState("paused", 1), "pause"));
    const ordinary = pi.provider.hold(done);
    const before = yield* pi.prompt("Hold unrelated ordinary work");
    yield* pi.request(1);
    const editing = pi.background("prompt", {
      message: "/goal edit Revised paused objective",
    });
    has(yield* pi.command("get_state"), { isStreaming: true });
    yield* pi.notices();
    yield* pi.prompt("/goal pause");
    assert.deepEqual(yield* pi.notices(), [
      { message: "Goal is already paused", type: "info" },
    ]);
    ordinary.release();
    assert.equal(yield* wait(editing), undefined);
    yield* pi.settled(before);
    assert.equal(pi.goalEvents().at(-1), "edit");
    has(pi.goal(), { status: "paused", objective: "Revised paused objective" });
    pi.counts({ requests: 1, goalMessages: 0 });
  });
});

test("a cancelled replacement confirmation while an edit waits keeps the waiting edit", function* (t) {
  yield* run(t, { settings, holdAtAgentEnd: true }, function* (pi) {
    pi.provider.enqueue(advance("First step passed"), done);
    const before = yield* pi.prompt("/goal Original objective");
    yield* pi.event("held", { token: "agent-end" });
    const editing = pi.background("prompt", {
      message: "/goal edit Revised objective",
    });
    has(yield* pi.command("get_state"), { isStreaming: true });
    const after = pi.rpc.currentSequence;
    const replacing = pi.background("prompt", {
      message: "/goal Discarded replacement",
    });
    const { id, title } = yield* wait(
      pi.rpc.waitFor((event) => event.method === "confirm", {
        after,
        timeoutMs: 60_000,
        signal: pi.signal,
      }),
    );
    assert.equal(title, "Replace active goal");
    const second = pi.provider.hold(complete("Finished revised objective"));
    pi.provider.enqueue(done);
    pi.release("agent-end");
    assert.equal(yield* wait(editing), undefined);
    const next = yield* pi.request(3);
    yield* wait(
      pi.rpc.send({ type: "extension_ui_response", id, confirmed: false }),
    );
    assert.equal(yield* wait(replacing), undefined);
    second.release();
    yield* pi.settled(before, 2);
    const instructions = goalInstructions(next);
    assert.match(instructions, /Revised objective/u);
    assert.doesNotMatch(
      instructions,
      /Original objective|Discarded replacement/u,
    );
    assert.ok(pi.goalEvents().includes("edit"));
    assert.ok(!pi.goalEvents().includes("replace"));
    has(pi.goal(), {
      status: "complete",
      objective: "Revised objective",
      turns: 2,
    });
    pi.counts({ requests: 4, goalMessages: 2 });
  });
});

test("an invalid edit fallback and no-op controls keep a waiting goal start", function* (t) {
  yield* run(t, { settings }, function* (pi) {
    const ordinary = pi.provider.hold(done);
    const before = yield* pi.prompt("Hold unrelated ordinary work");
    yield* pi.request(1);
    const starting = pi.background("prompt", {
      message: "/goal Pending objective",
    });
    has(yield* pi.command("get_state"), { isStreaming: true });
    yield* pi.notices();
    yield* pi.prompt(`/goal edit ${"x".repeat(4_000)}`);
    yield* pi.prompt("/goal resume");
    yield* pi.prompt("/goal pause");
    const waiting = {
      message:
        "A goal is waiting for the current request to finish. Run /goal clear to cancel it.",
      type: "info",
    };
    assert.deepEqual(yield* pi.notices(), [
      {
        message: "A goal objective may not exceed 4,000 characters",
        type: "error",
      },
      waiting,
      waiting,
    ]);
    pi.provider.enqueue(complete("Finished pending objective"), done);
    ordinary.release();
    assert.equal(yield* wait(starting), undefined);
    yield* pi.settled(before, 2);
    has(pi.goal(), {
      status: "complete",
      objective: "Pending objective",
      turns: 1,
    });
    pi.counts({ requests: 3, goalMessages: 1 });
  });
});

test("clearing a goal that waits to start cancels it", function* (t) {
  yield* run(t, { settings }, function* (pi) {
    const ordinary = pi.provider.hold(done);
    const before = yield* pi.prompt("Hold unrelated ordinary work");
    yield* pi.request(1);
    const starting = pi.background("prompt", {
      message: "/goal Pending objective",
    });
    has(yield* pi.command("get_state"), { isStreaming: true });
    yield* pi.notices();
    yield* pi.prompt("/goal clear");
    yield* pi.prompt("/goal clear");
    assert.deepEqual(yield* pi.notices(), [
      { message: "Waiting goal cancelled", type: "info" },
      { message: "No goal is set", type: "info" },
    ]);
    ordinary.release();
    assert.equal(yield* wait(starting), undefined);
    yield* pi.settled(before);
    assert.deepEqual(pi.goalEvents(), []);
    pi.counts({ requests: 1, goalMessages: 0 });
  });
});

test("pauseGoalState refreshes updatedAt and checkpointWithoutManualRecovery resets held turn state", () => {
  const decision = {
    turn: 1,
    kind: "continue" as const,
    evidence: "First turn checked",
    nextAction: "Run the second turn",
  };
  const active = parseGoalState({
    ...goalState("active", 1),
    createdAt: 1_000,
    updatedAt: 1_000,
    activeStartedAt: 1_000,
    turnPhase: "authorized",
    turnDecision: decision,
    lastDecision: decision,
  });
  assert.ok(active);
  const paused = pauseGoalState(
    active,
    "paused for compaction",
    5_000,
    "manual-compaction",
  );
  if (paused.status !== "paused") assert.fail("Expected paused goal state");
  assert.equal(paused.updatedAt, 5_000);
  assert.equal(paused.resumeAfterManualCompaction, true);
  assert.equal(paused.turnPhase, "authorized");
  assert.deepEqual(paused.turnDecision, decision);

  const cleared = checkpointWithoutManualRecovery(paused, 9_000);
  if (cleared.status !== "paused") assert.fail("Expected paused goal state");
  assert.equal(cleared.updatedAt, 9_000);
  assert.equal(cleared.turnPhase, "ready");
  assert.equal(cleared.turnDecision, undefined);
  assert.equal(cleared.resumeAfterManualCompaction, undefined);
  assert.deepEqual(cleared.lastDecision, decision);
  assert.deepEqual(parseGoalState(cleared), cleared);
});
