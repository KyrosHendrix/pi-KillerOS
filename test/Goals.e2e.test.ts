import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import * as Effect from "effect/Effect";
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
import {
  fixtureProvider,
  goalContinuation,
  goalTool,
  savedEntries,
  scenarioRunner,
  seedMessages,
  tokenUsage,
  type ScenarioPi,
} from "./support/ScenarioPi.ts";

const run = scenarioRunner("killeros-goals-");
const settings = { compaction: { enabled: false } };
const done = say("The request is finished.");
const decisionRule =
  "Each turn must record continue, complete, or a blocker decision before another turn starts.";
const started = { message: `Goal started. ${decisionRule}`, type: "info" };
const replaced = { message: `Goal replaced. ${decisionRule}`, type: "info" };
const noUpdate = {
  message:
    "Goal paused: the turn ended without a goal update.\nRun /goal resume to continue.",
  type: "warning",
};
const advance = (evidence: string, nextAction: string): ProviderReply =>
  decide({ status: "continue", evidence, nextAction });
const complete = (evidence: string): ProviderReply =>
  decide({ status: "complete", evidence });
const calls = (...decisions: Json[]): ProviderReply => ({
  kind: "calls",
  calls: decisions.map((decision) => ({ name: goalTool, arguments: decision })),
});
const text = (request: ProviderRequest): string =>
  JSON.stringify(request.body.messages);
const occurrences = (whole: string, part: string): number =>
  whole.split(part).length - 1;

test("Pi RPC hosts recover the selected goal after navigation, reload, and reconnect", function* (t) {
  const paused = {
    ...goalState("paused", 1),
    objective: "Review the selected branch",
  };
  const complete = {
    ...goalState("complete", 1),
    objective: "Review the other branch",
  };
  const seed = (session: SessionManager): void => {
    seedMessages(session);
    const root = session.getLeafId();
    assert.ok(root);
    const pausedId = session.appendCustomEntry("killeros-goal", {
      version: 1,
      event: "pause",
      state: paused,
    });
    session.branch(root);
    session.appendCustomEntry("killeros-goal", {
      version: 1,
      event: "complete",
      state: complete,
    });
    session.appendCustomEntry("killeros-goal", {
      version: 1,
      event: "clear",
      state: null,
    });
    session.branch(pausedId);
    session.appendSessionInfo("Selected paused branch");
  };
  const recover = Effect.fnUntraced(function* (pi: ScenarioPi) {
    const { entries, leafId } = yield* pi.command("get_entries");
    const byId = new Map(records(entries).map((entry) => [entry.id, entry]));
    for (let entry = byId.get(leafId); entry; entry = byId.get(entry.parentId))
      if (entry.customType === "killeros-goal") return record(entry.data).state;
    return undefined;
  });
  yield* run(t, { settings, seed }, function* (pi) {
    const pausedLabel = `Goal paused · ${paused.objective}`;
    const messages = yield* pi.command("get_messages");
    const goals = savedEntries(pi.sessionFile).filter(
      (entry) => entry.customType === "killeros-goal",
    );
    assert.equal((yield* pi.goalLabels()).at(-1), pausedLabel);
    assert.deepEqual(yield* recover(pi), paused);
    for (const [entry, state, label] of [
      [goals[1], complete, `Goal complete · ${complete.objective}`],
      [goals[2], null, undefined],
      [goals[0], paused, pausedLabel],
    ] as const) {
      yield* pi.prompt(`/probe-navigate ${String(entry.id)}`);
      assert.deepEqual(
        [(yield* pi.goalLabels()).at(-1), yield* recover(pi)],
        [label, state],
      );
    }
    yield* pi.prompt("/probe-reload");
    assert.equal((yield* pi.goalLabels()).at(-1), pausedLabel);
    assert.deepEqual(yield* pi.command("get_messages"), messages);

    const { sessionFile } = pi;
    yield* pi.newSession();
    const labels = yield* pi.goalLabels();
    assert.ok(labels.length > 0);
    assert.equal(labels.at(-1), undefined);
    pi.sessionFile = sessionFile;
    yield* pi.restart();
    assert.equal((yield* pi.goalLabels()).at(-1), pausedLabel);
    assert.deepEqual(yield* recover(pi), paused);
    assert.deepEqual(yield* pi.command("get_messages"), messages);
    pi.counts({ requests: 0 });
  });
}, 120_000);

function assertGoalRequest(
  request: ProviderRequest,
  objective: string,
  turn: number,
): Json[] {
  for (const part of [
    "A normal response without one accepted decision pauses the goal.",
    "The user's own messages outrank this goal.",
    objective,
    `Status: active · Turn: ${turn}`,
  ])
    assert.equal(occurrences(text(request), part), 1, part);
  return records(request.body.messages);
}

test("goal turns extend the previous request instead of changing it", function* (t) {
  yield* run(t, { settings }, function* (pi) {
    const objective = "Keep the request prefix stable";
    pi.provider.enqueue(
      advance("The first module is checked", "Check the second module"),
      done,
      complete("Both modules are checked"),
      done,
    );
    yield* pi.settled(yield* pi.prompt(`/goal ${objective}`), 2);
    const turns = [1, 1, 2, 2].map((turn, index) =>
      assertGoalRequest(pi.provider.requests[index], objective, turn),
    );
    for (const [index, messages] of turns.slice(1).entries())
      assert.deepEqual(messages.slice(0, turns[index].length), turns[index]);
    assert.match(
      JSON.stringify(turns[2].at(-1)),
      /not independently verified\):\\nCheck the second module/u,
    );
  });
});

test("a goal turn started by the user's request carries its turn details", function* (t) {
  const extension = `export default (pi) => {
  pi.on("session_start", (event) => {
    if (event.reason === "resume") pi.sendUserMessage("Look at the other half now");
  });
};`;
  yield* run(t, { settings, extension }, function* (pi) {
    pi.provider.enqueue(done);
    const before = pi.cursor();
    yield* pi.switchTo(
      pi.seedGoal(
        {
          ...goalState("active", 1),
          objective: "Finish the saved review",
          lastDecision: {
            kind: "continue",
            turn: 1,
            evidence: "Half is reviewed",
            nextAction: "Review the other half",
          },
        },
        "resume",
      ),
    );
    yield* pi.settled(before);
    const messages = assertGoalRequest(
      pi.provider.requests[0],
      "Finish the saved review",
      2,
    );
    assert.match(
      JSON.stringify(messages.at(-2)),
      /Look at the other half now/u,
    );
    assert.match(
      JSON.stringify(messages.at(-1)),
      /not independently verified\):\\nReview the other half/u,
    );
  });
});

for (const [name, lastTurn, supplied] of [
  ["carries the previous turn's blocker audit", 2, 1],
  ["omits a blocker audit from an older turn", 1, 0],
] as const)
  test(`a goal turn ${name}`, function* (t) {
    yield* run(t, { settings }, function* (pi) {
      const blockerAudit = {
        key: "registry-access",
        streak: 1,
        lastTurn,
        evidence: "The registry rejects uploads",
      };
      pi.provider.enqueue(done);
      const before = pi.cursor();
      yield* pi.switchTo(
        pi.seedGoal(
          {
            ...goalState("active", 2),
            objective: "Publish the package",
            blockerAudit,
          },
          "resume",
        ),
      );
      yield* pi.settled(before);
      assertGoalRequest(pi.provider.requests[0], "Publish the package", 3);
      for (const part of [
        "Blocker audit 1/3 is recorded under blockerKey registry-access",
        blockerAudit.evidence,
      ])
        assert.equal(
          occurrences(text(pi.provider.requests[0]), part),
          supplied,
          part,
        );
    });
  });

test("goal rules reach the model when another extension replaces the system prompt", function* (t) {
  const extension = `export default (pi) => {
  pi.on("before_agent_start", () => ({ systemPrompt: "Fixture system prompt" }));
};`;
  yield* run(t, { settings, extension }, function* (pi) {
    const objective = "Survive a replaced system prompt";
    yield* pi.ask(`/goal ${objective}`, complete("Survived"), done);
    assert.equal(
      assertGoalRequest(pi.provider.requests[0], objective, 1)[0].content,
      "Fixture system prompt",
    );
  });
});

for (const recorded of [false, true])
  test(
    recorded
      ? "a turn that already recorded a blocker is not told to report it again"
      : "a goal turn keeps its details when Pi compacts in the middle of it",
    function* (t) {
      const compaction = {
        enabled: true,
        reserveTokens: 90_000,
        keepRecentTokens: 1,
      };
      yield* run(
        t,
        { settings: { compaction }, actions: ["custom", "custom"] },
        function* (pi) {
          const objective = "Outlast the compaction";
          const blocker = {
            status: "blocked",
            blockerKey: "registry-access",
            evidence: "The registry rejects uploads",
          };
          const usageTokens = 30_120;
          pi.provider.enqueue(
            recorded
              ? decide(blocker, usageTokens)
              : {
                  kind: "calls",
                  calls: [{ name: "read", arguments: { path: "notes.txt" } }],
                  usageTokens,
                },
            say("The turn ends.", 0),
          );
          if (recorded) pi.provider.enqueue(done);
          writeFileSync(path.join(pi.project, "notes.txt"), "Notes");
          yield* pi.prompt("/auto-compact off");
          const before = yield* pi.prompt(`/goal ${objective}`);
          const next = yield* pi.request(2);
          assert.equal(pi.events("session_compact").length, 1);
          if (recorded) {
            assert.match(text(next), /already has one accepted decision/u);
            assert.doesNotMatch(text(next), /report it with exactly/u);
          } else assertGoalRequest(next, objective, 1);
          yield* pi.settled(before, recorded ? 2 : 1);
        },
      );
    },
  );

test("a stop request ends only when the user resumes the goal", function* (t) {
  yield* run(t, { settings }, function* (pi) {
    yield* pi.switchTo(
      pi.seedGoal({
        ...goalState("paused", 2),
        objective: "Publish the package",
      }),
    );
    const first = pi.provider.hold(
      advance("The package is built", "Upload the package"),
    );
    pi.provider.enqueue(done, done);
    const before = yield* pi.prompt("/goal resume");
    yield* pi.request(1);
    yield* pi.command("steer", { message: "Stop for now." });
    first.release();
    const next = text(yield* pi.request(3));
    assert.match(next, /Stop for now\./u);
    assert.match(next, /Status: active · Turn: 4/u);
    assert.match(
      next,
      /stays in force in later goal turns until the user starts, resumes, or edits/u,
    );
    assert.equal(occurrences(next, "edited this goal just before turn 3."), 2);
    yield* pi.settled(before, 2);
  });
});

test("/goal counts new, resumed, and navigated requests after an earlier count", function* (t) {
  yield* run(t, { settings }, function* (pi) {
    const used = say("Used tokens.", 30_120);
    const assertTokens = Effect.fnUntraced(function* (tokens: string) {
      assert.match(
        yield* pi.goalStatus(),
        new RegExp(` · ${tokens} tokens$`, "mu"),
      );
    });
    yield* pi.ask("/goal Count the tokens", used);
    yield* assertTokens("30.1k");
    const paused = pi.branch().at(-1);
    yield* pi.ask("Unrelated work", used);
    yield* assertTokens("30.1k");
    yield* pi.ask(
      "/goal resume",
      decide({ status: "complete", evidence: "Counted" }, 30_120),
      used,
    );
    yield* assertTokens("90.4k");
    const completed = pi.branch().at(-1);
    for (const [entry, tokens] of [
      [paused, "30.1k"],
      [completed, "90.4k"],
    ] as const) {
      yield* pi.prompt(`/probe-navigate ${String(entry?.id)}`);
      yield* assertTokens(tokens);
    }
  });
});

test("/goal counts usage recorded during its turns only", function* (t) {
  const extension = `export default (pi) => {
  const recordUsage = (kind) => pi.appendUsage({ kind, provider: "fixture", model: "local", usage: { input: 200_000, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 200_000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
  pi.registerCommand("record-usage", { handler: async (kind) => recordUsage(kind) });
  pi.on("before_provider_request", () => recordUsage("subagent"));
};`;
  yield* run(t, { settings, extension }, function* (pi) {
    const assertTokens = Effect.fnUntraced(function* (tokens: string) {
      assert.match(
        yield* pi.goalStatus(),
        new RegExp(` · ${tokens} tokens$`, "mu"),
      );
    });
    yield* pi.prompt("/record-usage subagent");
    yield* pi.ask("/goal Count the usage", say("Used tokens.", 30_120));
    yield* assertTokens("230k");
    for (const kind of ["cache_warm", "subagent"]) {
      yield* pi.prompt(`/record-usage ${kind}`);
      yield* assertTokens("230k");
    }
  });
});

const endsRequest: ProviderReply = {
  kind: "calls",
  calls: [{ name: "fixture_tool", arguments: {} }],
};
for (const [ending, last] of [
  ["a shell command", done],
  ["a tool that ends the request", endsRequest],
] as const)
  test(`/goal counts retried work and nothing recorded after it finishes with ${ending}`, function* (t) {
    const extension = `export default (pi) => {
  const recordUsage = () => pi.appendUsage({ kind: "subagent", provider: "fixture", model: "local", usage: { input: 200_000, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 200_000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
  let requests = 0;
  pi.registerCommand("record-usage", { handler: async () => recordUsage() });
  pi.on("before_provider_request", () => { requests += 1; if (requests === 2) recordUsage(); });
};`;
    yield* run(
      t,
      {
        settings: {
          ...settings,
          retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 },
          shellPath: process.execPath,
        },
        extension,
        tools: `${goalTool},fixture_tool`,
      },
      function* (pi) {
        yield* pi.ask(
          "/goal Count the retried work",
          streamFailure("overloaded_error"),
          decide({ status: "complete", evidence: "Counted" }, 60_000),
          last,
        );
        yield* pi.command("bash", { command: "echo finished" });
        yield* pi.prompt("/record-usage");
        assert.match(
          yield* pi.goalStatus(),
          /^Goal complete · .* · 260k tokens$/mu,
        );
        pi.counts({ requests: 3 });
      },
    );
  });

test("a goal saved by an earlier version excludes usage recorded before it", function* (t) {
  yield* run(t, { settings }, function* (pi) {
    const { file } = pi.addSession("the earlier version");
    const session = SessionManager.open(file);
    session.appendUsage("subagent", "fixture", "local", tokenUsage(200_000));
    session.appendCustomEntry("killeros-goal", {
      version: 1,
      event: "set",
      state: { ...goalState(), baselineTokens: 2_100 },
    });
    yield* pi.switchTo(file);
    yield* pi.ask("/goal resume", say("Used tokens.", 30_120));
    assert.match(yield* pi.goalStatus(), / · 30\.1k tokens$/mu);
  });
});

test("a goal set after a fractional token count survives a restart", function* (t) {
  const seed = (session: SessionManager): void => {
    const user = seedMessages(session);
    session.appendCompaction("Seeded", user, 1, {}, false, tokenUsage(12.5));
  };
  yield* run(t, { settings, seed }, function* (pi) {
    yield* pi.ask("/goal Survive the restart", done);
    has(pi.goal(), { status: "paused", baselineTokens: 2_113 });
    yield* pi.restart();
    assert.match(yield* pi.goalStatus(), /^Goal paused · 1\/20 turns · /mu);
  });
});

test("goal commands separate objectives, controls, and confirmed replacements", function* (t) {
  yield* run(t, { settings }, function* (pi) {
    yield* pi.prompt("/goal CLEAR");
    assert.deepEqual(yield* pi.notices(), [
      { message: "No goal is set", type: "info" },
    ]);
    assert.deepEqual(pi.goals(), []);
    for (const objective of [
      "Pause.",
      "Pause the video",
      "clear now",
      "resume now",
    ]) {
      yield* pi.ask(`/goal ${objective}`, done);
      assert.deepEqual(yield* pi.notices(), [started, noUpdate]);
      has(pi.goal(), { objective, maxTurns: 20, turns: 1, status: "paused" });
      assert.match(
        text(pi.provider.requests[pi.provider.requestCount - 1]),
        new RegExp(objective, "u"),
      );
      yield* pi.prompt("/goal clear");
      yield* pi.notices();
    }
    yield* pi.newSession();
    yield* pi.notices();
    const cancelled = Effect.fnUntraced(function* (
      start: string,
      control: string,
      message: string,
    ) {
      const request = pi.provider.requestCount + 1;
      pi.provider.hold();
      const before = yield* pi.prompt(start);
      const { completion } = yield* pi.request(request);
      yield* pi.notices();
      yield* pi.prompt(control);
      yield* pi.settled(before);
      assert.equal(yield* wait(completion), "closed");
      assert.deepEqual(yield* pi.notices(), [{ message, type: "info" }]);
    });
    yield* cancelled(
      "/goal Some objective",
      "/goal PAUSE",
      "Goal paused. Run /goal resume to continue.",
    );
    yield* cancelled(
      "/goal Resume",
      "/goal pause",
      "Goal paused. Run /goal resume to continue.",
    );
    has(pi.goal(), {
      objective: "Some objective",
      status: "paused",
      turns: 2,
      maxTurns: 20,
    });
    pi.provider.enqueue(done);
    const replacing = pi.cursor();
    yield* pi.confirm("/goal Replacement objective");
    yield* pi.settled(replacing);
    assert.deepEqual(yield* pi.notices(), [replaced, noUpdate]);
    has(pi.goal(), {
      objective: "Replacement objective",
      status: "paused",
      turns: 1,
      maxTurns: 20,
    });
    yield* cancelled("/goal resume", "/goal Clear", "Goal cleared");
    assert.deepEqual(pi.goalEvents(), [
      "set",
      "turn",
      "pause",
      "resume",
      "turn",
      "pause",
      "replace",
      "turn",
      "error",
      "resume",
      "turn",
      "clear",
    ]);
  });
}, 120_000);

test("unsupported objectives leave the active goal unchanged", function* (t) {
  yield* run(t, { settings }, function* (pi) {
    const response = pi.provider.hold();
    const before = yield* pi.prompt("/goal Keep the original objective");
    yield* pi.request(1);
    const goals = pi.goals();
    yield* pi.notices();
    for (const [objective, message] of [
      [
        `Create the file at \`${pi.project.replaceAll("\\", "/")}/invalid\0file\``,
        "A goal objective contains unsupported content",
      ],
      ["x".repeat(4_001), "A goal objective may not exceed 4,000 characters"],
    ]) {
      yield* pi.prompt(`/goal ${objective}`);
      assert.deepEqual(yield* pi.notices(), [{ message, type: "error" }]);
    }
    assert.deepEqual(pi.goals(), goals);
    response.release();
    yield* pi.settled(before);
    has(pi.goal(), {
      objective: "Keep the original objective",
      status: "paused",
    });
    pi.counts({ requests: 1, goalMessages: 1 });
  });
});

test("pasted objectives keep their words with tabs and Windows line endings", function* (t) {
  yield* run(t, { settings }, function* (pi) {
    yield* pi.ask(
      "/goal Fix the parser\r\n\t- keep\tthe tests\r\n\t- update the docs",
      done,
    );
    has(pi.goal(), {
      objective: "Fix the parser\n - keep the tests\n - update the docs",
      status: "paused",
    });
    yield* pi.prompt("/goal edit Fix the lexer\r\n\tand its tests");
    has(pi.goal(), { objective: "Fix the lexer\n and its tests" });
    yield* pi.prompt("/goal clear");
    yield* pi.ask("/goal edit the docs\r\n\t- keep\tthe examples", done);
    has(pi.goal(), {
      objective: "edit the docs\n - keep the examples",
      status: "paused",
    });
  });
});

test("turn budgets renew explicitly up to the lifetime ceiling", function* (t) {
  yield* run(t, { settings }, function* (pi) {
    const limited = goalState("paused", 20);
    yield* pi.switchTo(pi.seedGoal(limited, "limit"));
    yield* pi.ask("/goal resume", done);
    has(pi.goal(), {
      status: "paused",
      turns: 21,
      maxTurns: 40,
      createdAt: limited.createdAt,
      objective: limited.objective,
    });
    yield* pi.switchTo(
      pi.seedGoal({ ...limited, turns: 10_000, maxTurns: 10_000 }, "limit"),
    );
    const ceiling = pi.goals();
    yield* pi.notices();
    yield* pi.prompt("/goal resume");
    const [notice] = yield* pi.notices();
    assert.match(notice.message, /lifetime limit.*Set a new objective/u);
    assert.equal(notice.type, "warning");
    assert.deepEqual(pi.goals(), ceiling);
    pi.counts({ requests: 1 });
  });
});

test("the goal tool declares its schema and accepts every valid decision", function* (t) {
  yield* run(t, { settings }, function* (pi) {
    const objective = "Validate the goal tool contract";
    const blocker = {
      status: "blocked",
      evidence: "The blocked shape evidence",
      blockerKey: "schema-blocker",
    };
    pi.provider.enqueue(
      advance("The first shape passed", "Run the blocked shape next"),
      done,
      decide(blocker),
      done,
      complete("The complete shape evidence"),
      done,
    );
    yield* pi.settled(yield* pi.prompt(`/goal ${objective}`), 3);
    const [first] = pi.provider.requests;
    const tool = records(first.body.tools)
      .map((entry) => record(entry.function))
      .find(({ name }) => name === goalTool);
    const { properties, required } = record(tool?.parameters);
    assert.deepEqual(record(properties).status, {
      type: "string",
      enum: ["complete", "continue", "blocked"],
      description:
        "Record an active-goal decision, or complete a blocked goal during an eligible later ordinary request",
    });
    assert.deepEqual(required, ["status", "evidence"]);
    for (const part of [
      "exact objective above from /goal",
      "first concrete next step after checking the current repository state",
    ])
      assert.ok(text(first).includes(part), part);
    assert.deepEqual(
      pi.toolResults().map((result) => result.text.split("\n")[0]),
      [
        "Model-reported progress recorded; the goal remains active: The first shape passed",
        "Blocker audit 1/3 recorded; the goal remains active: The blocked shape evidence",
        "Goal marked complete (model-reported): The complete shape evidence",
      ],
    );
    assert.deepEqual(pi.goalEvents(), [
      "set",
      "turn",
      "continue",
      "turn",
      "blocker-audit",
      "turn",
      "complete",
    ]);
    yield* pi.notices();
    yield* pi.prompt("/goal");
    const [status] = yield* pi.notices();
    assert.match(
      status.message,
      /Goal complete[^]*The complete shape evidence/u,
    );
    assert.equal(status.type, "info");
    pi.counts({ requests: 6 });
  });
});

test("the goal tool rejects malformed decisions before execution", function* (t) {
  yield* run(t, { settings }, function* (pi) {
    const blockerKeys = [
      undefined,
      "",
      "UPPERCASE",
      "contains whitespace",
      `x${"y".repeat(120)}`,
    ];
    const malformed: Json[] = [
      ...["active", "Complete", null].map((status) => ({
        status,
        evidence: "Invalid shape",
      })),
      ...blockerKeys.map((blockerKey) => ({
        status: "blocked",
        evidence: "Still blocked",
        ...(blockerKey === undefined ? {} : { blockerKey }),
      })),
    ];
    yield* pi.ask(
      "/goal Reject malformed decisions",
      calls(...malformed),
      done,
    );
    const results = pi.toolResults();
    assert.equal(results.length, malformed.length);
    for (const { isError, text } of results)
      assert.ok(
        isError &&
          /Validation failed for tool|stable lowercase blockerKey/u.test(text),
        text,
      );
    assert.deepEqual(pi.goalEvents(), ["set", "turn", "error"]);
    has(pi.goal(), { status: "paused" });
  });
});

test("goal decisions run one at a time and accept only the first", function* (t) {
  yield* run(t, { settings, probeFirst: true }, function* (pi) {
    const target = path.join(pi.project, "deliverable.md");
    pi.provider.enqueue(
      {
        ...calls(
          {
            status: "complete",
            evidence: "First decision",
            files: ["deliverable.md"],
          },
          {
            status: "continue",
            evidence: "Second decision",
            nextAction: "Stop",
          },
        ),
        beforeResponse: () => writeFileSync(target, "Written"),
      },
      done,
    );
    pi.plan({ heldFiles: [{ path: target, call: 1 }] });
    const before = yield* pi.prompt(`/goal Create the file at \`${target}\``);
    yield* pi.event("held", { token: "file-0" });
    yield* Effect.sleep(200);
    assert.equal(pi.events("tool_started").length, 1);
    pi.release("file-0");
    yield* pi.settled(before);
    assert.equal(pi.events("tool_started").length, 2);
    assert.deepEqual(
      pi.toolResults().map(({ isError }) => isError),
      [false, true],
    );
    assert.deepEqual(pi.goalEvents(), ["set", "turn", "complete"]);
  });
});

test("the TUI goal panel offers only actions valid for the saved status", function* (t) {
  yield* run(t, { mode: "tui", settings }, function* (pi) {
    const panel = (...texts: string[]) =>
      pi.prompt("/goal").pipe(Effect.andThen(pi.screen(...texts)));
    const enter = "\x1b[13u";
    pi.provider.holdPartialResponse("Working on the panel objective.");
    yield* pi.prompt("/goal Panel objective");
    yield* pi.screen("/goal active", "Goal started · Panel objective");
    const first = yield* pi.request(1);
    const active = yield* panel(
      "Goal active · 1/20 turns",
      "Pause goal",
      "Clear goal",
    );
    assert.ok(!active.includes("Resume goal"));
    assert.match(
      active,
      /Goal active · 1\/20 turns.*\n\s*Panel objective\s*\n/u,
    );
    pi.terminal.write(enter);
    yield* pi.screenUntil(
      (screen) =>
        screen.includes("/goal paused") && !screen.includes("Pause goal"),
    );
    assert.equal(yield* wait(first.completion), "closed");
    assert.equal(pi.goalEvents().at(-1), "pause");

    assert.ok(
      !(yield* panel("Goal paused", "Resume goal", "Clear goal")).includes(
        "Pause goal",
      ),
    );
    pi.provider.holdPartialResponse("Resumed work on the panel objective.");
    pi.terminal.write(enter);
    yield* pi.screenUntil(
      (screen) =>
        screen.includes("/goal active") && !screen.includes("Resume goal"),
    );
    const second = yield* pi.request(2);
    assert.match(text(second), /Turn: 2/u);
    for (const answer of ["\x1b", enter]) {
      yield* panel("Pause goal", "Clear goal");
      pi.terminal.write("\x1b[B");
      pi.terminal.write(enter);
      yield* pi.screen("Clear goal?", "Panel objective", "Yes", "No");
      assert.equal(pi.goal().status, "active");
      pi.terminal.write(answer);
      yield* pi.screenUntil(
        (screen) =>
          !screen.includes("Clear goal?") &&
          screen.includes("/goal active") === (answer !== enter),
      );
    }
    assert.equal(yield* wait(second.completion), "closed");
    assert.equal(pi.goalEvents().at(-1), "clear");
    assert.equal(pi.terminal.bellCount, 0);
    pi.counts({ requests: 2 });
  });
}, 120_000);

test("the TUI goal panel still pauses a goal that recorded progress while it was open", function* (t) {
  yield* run(t, { mode: "tui", settings }, function* (pi) {
    const decision = pi.provider.hold(advance("Checked one file.", "Go on."));
    pi.provider.holdPartialResponse("Finishing the turn.");
    yield* pi.prompt("/goal Panel objective");
    yield* pi.request(1);
    yield* pi.prompt("/goal");
    yield* pi.screen("Goal active · 1/20 turns", "Pause goal", "Clear goal");
    decision.release();
    const { completion } = yield* pi.request(2);
    assert.equal(pi.goalEvents().at(-1), "continue");
    pi.terminal.write("\x1b[13u");
    yield* pi.screenUntil(
      (screen) =>
        screen.includes("/goal paused") && !screen.includes("Pause goal"),
    );
    assert.equal(yield* wait(completion), "closed");
    assert.equal(pi.goalEvents().at(-1), "pause");
    pi.counts({ requests: 2 });
  });
});

function seedPanels(session: SessionManager): void {
  seedMessages(session);
  const root = session.getLeafId();
  assert.ok(root);
  for (const status of ["complete", "blocked", "paused"] as const) {
    session.branch(root);
    const state = {
      ...goalState(status, 3),
      objective: `${status} objective`,
    };
    session.appendCustomEntry("killeros-goal", {
      version: 1,
      event: status === "paused" ? "pause" : status,
      state,
    });
  }
}

test("the TUI goal panel matches paused, blocked, and complete goals", function* (t) {
  yield* run(t, { mode: "tui", settings, seed: seedPanels }, function* (pi) {
    const goals = savedEntries(pi.sessionFile).filter(
      (entry) => entry.customType === "killeros-goal",
    );
    for (const [index, status] of ["complete", "blocked", "paused"].entries()) {
      yield* pi.prompt(`/probe-navigate ${String(goals[index].id)}`);
      yield* pi.prompt("/goal");
      const panel = yield* pi.screen(
        `Goal ${status} · 3/20 turns`,
        "Clear goal",
        `${status} objective`,
      );
      assert.ok(!panel.includes("Pause goal"));
      assert.equal(panel.includes("Resume goal"), status !== "complete");
      if (status === "complete") assert.match(panel, /The goal is complete/u);
      pi.terminal.write("\x1b");
      yield* pi.screenUntil((screen) => !screen.includes("Clear goal"));
    }
  });
}, 120_000);

test("only an accepted goal decision advances or finishes a turn", function* (t) {
  yield* run(t, { settings }, function* (pi) {
    const objective = "Ship only after every release check passes";
    yield* pi.ask(`/goal ${objective}`, done);
    assert.deepEqual(yield* pi.notices(), [started, noUpdate]);
    has(pi.goal(), {
      status: "paused",
      stopReason: "no turn decision",
      turns: 1,
    });

    pi.provider.enqueue(
      advance("The release checks ran", "Record the duplicate check"),
      complete("Duplicate decision attempt"),
      done,
      complete("The checks passed"),
      done,
    );
    yield* pi.settled(yield* pi.prompt("/goal resume"), 2);
    const [accepted, duplicate, finished] = pi.toolResults();
    assert.equal(accepted.isError, false);
    assert.ok(
      accepted.text.startsWith(
        "Model-reported progress recorded; the goal remains active: The release checks ran",
      ),
    );
    assert.ok(
      duplicate.isError &&
        duplicate.text.includes(
          "Only one goal decision may be accepted per logical goal turn",
        ),
    );
    assert.equal(finished.isError, false);
    assert.match(text(yield* pi.request(5)), /Status: active · Turn: 3/u);
    assert.deepEqual(pi.goalEvents().slice(3), [
      "resume",
      "turn",
      "continue",
      "turn",
      "complete",
    ]);
    has(pi.goal(), { status: "complete", turns: 3 });
    pi.counts({ requests: 6, goalMessages: 3 });
  });
});

test("a goal turn left open by a closed session restores paused", function* (t) {
  yield* run(t, { settings }, function* (pi) {
    yield* pi.switchTo(
      pi.seedGoal(
        { ...goalState("active", 1), turnPhase: "in-flight" },
        "turn",
      ),
    );
    const [notice] = yield* pi.notices();
    assert.match(notice.message, /the turn ended without a goal update/u);
    assert.equal(notice.type, "warning");
    pi.counts({ requests: 0 });
    yield* pi.ask("/goal resume", complete("Finished after the restart"), done);
    has(pi.goal(), { status: "complete", turns: 2 });
  });
});

test("continuation dispatch respects idle, pending, and cancellation gates", function* (t) {
  yield* run(t, { settings }, function* (pi) {
    yield* pi.ask("/goal Older objective", done);
    const ordinary = pi.provider.hold();
    pi.provider.enqueue(done);
    const unrelated = yield* pi.prompt("Unrelated ordinary work");
    yield* pi.request(2);
    yield* pi.notices();
    yield* pi.confirm(
      "/goal Gated replacement",
      Effect.gen(function* () {
        has(yield* pi.command("get_state"), {
          pendingMessageCount: 0,
          isStreaming: true,
        });
        assert.equal(pi.goal().objective, "Older objective");
        assert.deepEqual(yield* pi.notices(), []);
        ordinary.release();
      }),
    );
    yield* pi.settled(unrelated, 2);
    assert.equal(
      occurrences(text(yield* pi.request(3)), "Gated replacement"),
      1,
    );

    yield* pi.newSession();
    const working = pi.provider.hold();
    pi.provider.enqueue(done, done);
    const pending = yield* pi.prompt("Pending ordinary work");
    yield* pi.request(4);
    assert.equal(
      (yield* pi.command("follow_up", { message: "Queued follow-up message" }))
        .disposition,
      "queued",
    );
    const starting = pi.background("prompt", {
      message: "/goal Goal behind a queued message",
    });
    assert.equal((yield* pi.command("get_state")).pendingMessageCount, 1);
    assert.deepEqual(pi.goals(), []);
    working.release();
    assert.equal(yield* wait(starting), undefined);
    yield* pi.settled(pending, 2);
    assert.match(text(yield* pi.request(5)), /Queued follow-up message/u);
    assert.match(text(yield* pi.request(6)), /Goal behind a queued message/u);

    yield* pi.newSession();
    pi.provider.enqueue(
      advance("Accepted before cancellation", "Never dispatched"),
    );
    pi.provider.hold();
    const before = yield* pi.prompt("/goal Cancel after an accepted decision");
    yield* pi.request(8);
    yield* pi.command("abort");
    yield* pi.settled(before);
    assert.deepEqual(pi.goalEvents().slice(0, 3), ["set", "turn", "continue"]);
    has(pi.goal(), { status: "paused", resumeAfterManualCompaction: true });
    yield* pi.idle();
    pi.counts({ requests: 8, goalMessages: 4 });
  });
}, 120_000);

test("a message left in Pi's queue is delivered in the next goal turn", function* (t) {
  yield* run(t, { settings }, function* (pi) {
    pi.provider.hold();
    yield* pi.prompt("/goal Keep going");
    yield* pi.request(1);
    yield* pi.command("follow_up", { message: "Read the queued note" });
    yield* pi.command("abort");
    pi.provider.enqueue(done, complete("Read the note"), done);
    yield* pi.settled(yield* pi.prompt("/goal resume"));
    assert.match(text(yield* pi.request(3)), /Read the queued note/u);
    has(pi.goal(), { status: "complete", turns: 2 });

    yield* pi.newSession();
    pi.provider.hold();
    yield* pi.prompt("Unrelated work");
    yield* pi.request(5);
    yield* pi.command("follow_up", { message: "Read the second note" });
    yield* pi.command("abort");
    pi.provider.enqueue(done, complete("Read the second note"), done);
    yield* pi.settled(yield* pi.prompt("/goal Start with a waiting message"));
    has(pi.goal(), { status: "complete", turns: 1 });
    pi.counts({ requests: 8 });
  });
});

test("resuming while a paused turn is still ending keeps the goal active", function* (t) {
  yield* run(t, { settings, holdAtAgentEnd: true }, function* (pi) {
    pi.provider.enqueue(advance("Did the first step", "Do the second"), done);
    const before = yield* pi.prompt("/goal Change my mind");
    yield* pi.event("held", { token: "agent-end" });
    const pausing = pi.background("prompt", { message: "/goal pause" });
    yield* pi.command("get_state");
    pi.provider.enqueue(complete("Finished after the resume"), done);
    yield* pi.prompt("/goal resume");
    pi.release("agent-end");
    assert.equal(yield* wait(pausing), undefined);
    yield* pi.settled(before, 2);
    assert.deepEqual(pi.goalEvents().slice(2), [
      "continue",
      "pause",
      "resume",
      "turn",
      "complete",
    ]);
    has(pi.goal(), { status: "complete", turns: 2 });
  });
});

test("a goal turn overtaken by another extension's message is not run again", function* (t) {
  yield* run(
    t,
    { settings, probeFirst: true, settledPrompt: "Another extension asks" },
    function* (pi) {
      pi.provider.enqueue(
        advance("Did the first step", "Do the second"),
        done,
        complete("Finished in the overtaking request"),
        done,
      );
      yield* pi.settled(yield* pi.prompt("/goal Finish once"), 3);
      yield* Effect.sleep(300);
      has(pi.goal(), { status: "complete", turns: 2 });
      pi.counts({ requests: 4 });
    },
  );
});

test("a repeated continue report pauses the goal", function* (t) {
  yield* run(t, { settings }, function* (pi) {
    pi.provider.enqueue(
      advance("Same evidence", "Same next action"),
      done,
      advance("  Same evidence\r\n", "Same next action"),
      done,
    );
    yield* pi.settled(yield* pi.prompt("/goal Report progress honestly"), 2);
    assert.match(
      String(pi.toolResults().at(-1)?.text),
      /repeated continue report/u,
    );
    has(pi.goal(), {
      status: "paused",
      turns: 2,
      stopReason: "repeated continue report",
    });
    pi.counts({ requests: 4 });
  });
});

test("the TUI shows one short notice for each goal change", function* (t) {
  yield* run(t, { mode: "tui", settings }, function* (pi) {
    const shown = Effect.fnUntraced(function* (footer: string, notice: string) {
      const screen = yield* pi.screen(footer, notice);
      assert.equal(occurrences(screen, notice), 1);
      assert.ok(!screen.includes("Each turn must record"));
    });
    const first = pi.provider.hold();
    yield* pi.prompt("/goal Gate the terminal");
    yield* shown("/goal active", "Goal started · Gate the terminal");
    yield* pi.request(1);
    yield* pi.prompt("/goal pause");
    yield* pi.screen("/goal paused");
    first.release();
    const second = pi.provider.hold();
    const resumed = yield* pi.prompt("/goal resume");
    yield* shown("/goal active", "Goal resumed · Gate the terminal");
    yield* pi.request(2);
    second.release();
    yield* pi.settled(resumed);
    yield* pi.screen("/goal paused");
    const third = pi.provider.hold();
    const replacing = yield* pi.prompt("/goal Replace the terminal");
    yield* pi.screen("Replace active goal");
    pi.terminal.write("\x1b[13u");
    yield* shown("/goal active", "Goal replaced · Replace the terminal");
    yield* pi.request(3);
    third.release();
    yield* pi.settled(replacing);
    yield* pi.prompt("/goal clear");
    yield* pi.screenUntil(
      (screen) =>
        screen.includes("Goal cleared") && !screen.includes("/goal paused"),
    );
    assert.equal(pi.goalEvents().at(-1), "clear");
    pi.counts({ requests: 3 });
  });
}, 120_000);

test("a stale confirmation cannot overwrite a newer goal, a cleared goal, or idle work", function* (t) {
  yield* run(t, { settings }, function* (pi) {
    yield* pi.ask("/goal Original objective", done);
    let goals = pi.goals();
    const remember = Effect.sync(() => {
      goals = pi.goals();
    });
    const unchanged = () => assert.deepEqual(pi.goals(), goals);
    const newer = Effect.gen(function* () {
      pi.provider.enqueue(done);
      const before = pi.cursor();
      yield* pi.confirm("/goal Newer objective");
      yield* pi.settled(before);
      yield* remember;
    });
    yield* pi.confirm("/goal Older objective", Effect.void, newer);
    unchanged();
    has(pi.goal(), { objective: "Newer objective" });
    const clear = pi.prompt("/goal clear").pipe(Effect.andThen(remember));
    yield* pi.confirm("/goal Stale confirmed replacement", Effect.void, clear);
    unchanged();

    yield* pi.ask("/goal Objective before other work", done);
    const ordinary = pi.provider.hold();
    const before = yield* pi.prompt("Hold unrelated ordinary work");
    yield* pi.request(4);
    yield* pi.confirm(
      "/goal Older idle replacement",
      clear.pipe(Effect.andThen(Effect.sync(() => ordinary.release()))),
    );
    yield* pi.settled(before);
    unchanged();
    yield* pi.idle();
    pi.counts({ requests: 4 });
  });
}, 120_000);

test("provider abort reasons are sanitized before manual recovery is marked", function* (t) {
  const reason = "\x1b]2;owned\x07\x1b[31mcompaction\x1b[0m\0 started";
  const extension = `import { createAssistantMessageEventStream } from ${JSON.stringify(new URL("../node_modules/@earendil-works/pi-ai/dist/index.js", import.meta.url).href)};
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost };
export default (pi) => pi.registerProvider("${fixtureProvider}", { api: "openai-completions", streamSimple(model) {
  const stream = createAssistantMessageEventStream();
  const error = { role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id, usage, stopReason: "aborted", errorMessage: ${JSON.stringify(reason)}, timestamp: Date.now() };
  stream.push({ type: "error", reason: "aborted", error });
  stream.end();
  return stream;
} });`;
  yield* run(t, { settings, extension }, function* (pi) {
    yield* pi.ask("/goal Resume only after manual compaction");
    has(pi.goal(), {
      status: "paused",
      result: "compaction started",
      resumeAfterManualCompaction: true,
      turns: 1,
    });
    assert.deepEqual((yield* pi.notices()).at(-1), {
      message:
        "Goal paused because the turn was aborted. If /compact is running, KillerOS will resume the same goal turn after Pi saves the summary. Run /goal pause to keep it paused.",
      type: "warning",
    });
    assert.equal(pi.events("agent_end").at(-1)?.errorMessage, reason);
  });
});

test("a confirmed replacement survives the running turn's accepted decision", function* (t) {
  yield* run(t, { settings }, function* (pi) {
    const first = pi.provider.hold(
      advance("First check passed", "Run the second check"),
    );
    pi.provider.enqueue(done, complete("Both checks passed"), done);
    const before = yield* pi.prompt("/goal Original objective");
    yield* pi.request(1);
    yield* pi.confirm(
      "/goal Replacement objective",
      Effect.sync(() => first.release()),
    );
    yield* pi.settled(before, 2);
    assert.match(text(yield* pi.request(3)), /Replacement objective/u);
    assert.ok(pi.goalEvents().includes("replace"));
    has(pi.goal(), {
      objective: "Replacement objective",
      status: "complete",
      turns: 1,
    });
    yield* pi.idle();
    assert.equal(pi.saved({ customType: goalContinuation }), 2);
    pi.counts({ requests: 4 });
  });
});
