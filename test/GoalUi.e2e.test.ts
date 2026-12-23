import assert from "node:assert/strict";
import { test } from "./support/EffectTest.ts";
import { goalState } from "./support/GoalFixtures.ts";
import { record, stringField } from "./support/JsonRecord.ts";
import { decide, say } from "./support/LocalProvider.ts";
import {
  goalTool,
  scenarioRunner,
  seedMessages,
  type ScenarioPi,
} from "./support/ScenarioPi.ts";

const run = scenarioRunner("killeros-goal-ui-");
const accent = "111;174;178";
const warning = "189;163;108";
const failure = "200;120;108";
const success = "143;168;139";
const muted = "128;128;128";
const unsafe =
  "safe\x1b[2Jspoof\x07\nnext\nosc\x1b]2;goal-ui-owned\x07safe\nline";

function assertColors(
  pi: ScenarioPi,
  labels: readonly (readonly [string, string])[],
): void {
  const raw = Buffer.from(
    stringField(record(JSON.parse(pi.terminal.diagnostics())), "rawBase64"),
    "base64",
  ).toString("utf8");
  for (const [label, color] of labels)
    assert.ok(raw.includes(`\x1b[38;2;${color}m${label}`), label);
}

const toggle = (pi: ScenarioPi, state: "expanded" | "collapsed") => {
  const after = pi.terminal.sequence;
  pi.terminal.write("\x0f");
  return pi.screenUntil(
    (screen) => screen.includes(`Tool output: ${state}`),
    after,
  );
};
const trimmed = (screen: string): string[] =>
  screen
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
const between = (rows: string[], start: string, end: string): string[] =>
  rows.slice(rows.indexOf(start) + 1, rows.lastIndexOf(end));

test("Goal transcript events stay one row, use theme colors, and expand to the full text", function* (t) {
  const objective = "Objective ".repeat(100).trim();
  const events = [
    ["set", "Goal started · run", accent],
    ["replace", "Goal replaced · run", accent],
    ["edit", "Goal objective edited · run", accent],
    ["resume", "Goal resumed · run", accent],
    ["pause", "Goal paused · run", warning],
    ["limit", "Goal paused · Turn limit reached (20/20).", warning],
    ["error", "Goal paused · provider unavailable", failure],
    ["clear", "Goal cleared", muted],
  ] as const;
  yield* run(
    t,
    {
      mode: "tui",
      seed: (session) => {
        seedMessages(session, "history starts", "events start");
        const append = (event: string, state: object | null) =>
          session.appendCustomEntry("killeros-goal", {
            version: 1,
            event,
            state,
          });
        const saved = (status: "active" | "paused", text = "run") => ({
          ...goalState(status, 1),
          objective: text,
        });
        for (const [event, label] of events) {
          const paused = ["pause", "limit", "error"].includes(event);
          const reason = label.split(" · ")[1];
          append(
            event,
            event === "clear"
              ? null
              : {
                  ...saved(paused ? "paused" : "active"),
                  ...(event === "limit" || event === "error"
                    ? { stopReason: reason }
                    : {}),
                },
          );
        }
        for (const event of [
          "turn",
          "checkpoint",
          "continue",
          "blocker-audit",
          "blocked",
          "complete",
        ])
          append(event, saved("active", `hidden-${event}`));
        append("set", saved("active", objective));
        append("set", saved("active", "X".repeat(8_000)));
        append("complete", { ...goalState("complete", 1), objective: "last" });
        seedMessages(session, "events end");
      },
    },
    function* (pi) {
      pi.terminal.resize(110, 200);
      const collapsed = trimmed(yield* pi.screen("events end", "events start"));
      const rows = between(collapsed, "events start", "events end");
      assert.deepEqual(
        rows.slice(0, 8),
        events.map(([, label]) => label),
      );
      assert.equal(rows.length, 9);
      assert.match(rows[8], /^Goal started · Objective .*…$/u);
      assertColors(
        pi,
        events.map(([, label, color]) => [label.split(" · ")[0], color]),
      );
      const expanded = yield* toggle(pi, "expanded");
      assert.equal(expanded.match(/Objective/gu)?.length, 100);
      assert.doesNotMatch(expanded, /hidden-|XXXXX/u);
      pi.counts({ requests: 0 });
    },
  );
});

test("Goal update results stay compact, hide terminal controls, and expand to the full evidence", function* (t) {
  const blocked = (evidence: string) =>
    decide({
      status: "blocked",
      blockerKey: "missing-credential",
      evidence,
    });
  const evidence = "E".repeat(2_000);
  const labels = [
    ["Progress recorded", accent],
    ["Blocker audit 2/3", warning],
    ["Goal blocked", failure],
    ["Goal completed", success],
  ] as const;
  yield* run(t, { mode: "tui" }, function* (pi) {
    pi.terminal.resize(110, 200);
    pi.provider.enqueue(
      decide({
        status: "continue",
        evidence: "first step passed",
        nextAction: "run the next step",
      }),
      say("The step is recorded."),
      ...[unsafe, "still waiting", "no credentials"].flatMap((text) => [
        blocked(text),
        say("The audit is recorded."),
      ]),
    );
    yield* pi.settled(yield* pi.prompt("/goal Render real decisions"), 4);
    pi.provider.enqueue(
      {
        kind: "calls",
        calls: [evidence, "a second completion"].map((text) => ({
          name: goalTool,
          arguments: { status: "complete", evidence: text },
        })),
      },
      say("The goal ends."),
    );
    yield* pi.settled(yield* pi.prompt("Complete the saved goal"));
    for (const width of [110, 40]) {
      const after = pi.terminal.sequence;
      pi.terminal.resize(width, 200);
      const collapsed = trimmed(
        yield* pi.screenUntil(
          (screen) =>
            screen.includes("The goal ends.") &&
            screen.split("\n").includes("─".repeat(width)) &&
            !screen.includes("─".repeat(width + 1)),
          width === 110 ? undefined : after,
        ),
      );
      for (const [label] of labels)
        assert.equal(
          collapsed.filter((row) => row.startsWith(label)).length,
          1,
          label,
        );
      assert.doesNotMatch(collapsed.join("\n"), /EEE|\nnext\n/u);
      const expanded = yield* toggle(pi, "expanded");
      assert.ok(expanded.replace(/\s/gu, "").includes(evidence));
      const text = trimmed(expanded).join("\n");
      assert.match(text, /safespoof\nnext\noscsafe\nline/u);
      assert.match(
        text.replaceAll("\n", " "),
        /goal complete There is no active KillerOS goal to update The goal ends\./u,
      );
      yield* toggle(pi, "collapsed");
    }
    assertColors(pi, labels);
    assert.equal(pi.terminal.bellCount, 0);
    assert.ok(
      pi.terminal.titles.every((title) => !title.includes("goal-ui-owned")),
    );
    pi.counts({ requests: 10 });
  });
}, 120_000);

test("A saved goal update without details shows a neutral result", function* (t) {
  yield* run(
    t,
    {
      mode: "tui",
      seed: (session) => {
        seedMessages(session);
        const id = "saved-update";
        session.appendMessage({
          role: "assistant",
          api: "openai-completions",
          provider: "compaction",
          model: "local",
          stopReason: "toolUse",
          timestamp: 2,
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              total: 0,
            },
          },
          content: [
            {
              type: "toolCall",
              id,
              name: "killeros_goal_update",
              arguments: { status: "complete" },
            },
          ],
        });
        session.appendMessage({
          role: "toolResult",
          toolCallId: id,
          toolName: "killeros_goal_update",
          content: [],
          details: {},
          isError: false,
          timestamp: 3,
        });
      },
    },
    function* (pi) {
      yield* pi.screen("goal complete", "Goal updated");
      assertColors(pi, [["Goal updated", muted]]);
    },
  );
});
