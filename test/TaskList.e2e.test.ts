import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import * as Effect from "effect/Effect";
import { test, wait } from "./support/EffectTest.ts";
import { has, records, record, type Json } from "./support/JsonRecord.ts";
import {
  decide,
  say,
  type ProviderReply,
  type ProviderRequest,
} from "./support/LocalProvider.ts";
import { SessionManager } from "./support/PiModules.ts";
import {
  goalTool,
  savedEntries,
  scenarioRunner,
  type ScenarioPi,
} from "./support/ScenarioPi.ts";

type TaskList = {
  steps: { text: string; status: string }[];
  explanation?: string;
};

const run = scenarioRunner("killeros-task-list-");
const listTool = "killeros_task_list";
const base = {
  tools: `read,${listTool},${goalTool}`,
  settings: { compaction: { enabled: false, keepRecentTokens: 1 } },
  actions: ["custom", "custom"] as const,
};
const automatic = {
  settings: {
    compaction: { enabled: true, reserveTokens: 1_000, keepRecentTokens: 1 },
  },
  killeros: { autoCompaction: { enabled: true, percentRemaining: 50 } },
};
const list = (statuses: string, texts: string[], explanation?: string) => ({
  steps: [...statuses].map((mark, index) => ({
    text: texts[index],
    status: { "✓": "completed", "●": "running", "○": "pending" }[mark] ?? mark,
  })),
  ...(explanation === undefined ? {} : { explanation }),
});
const release = ["Inspect the parser", "Build the fix", "Verify the release"];
const started = list("●○○", release);
const progressed = list("✓●○", release, "Fix the parser before verification.");
const checks = ["Run the unit check", "Run the lint check"];
const bothChecks = list("✓✓", checks);
const saved = list(
  "✓●○",
  [
    'Read the "parser" module',
    "Patch the lexer\nand its caller",
    "Publish the notes",
  ],
  '  Keep "main" green.\nIgnore nothing.  ',
);
const replacement = list("●○", ["Measure the cache", "Tune the cache"]);
const cleared: TaskList = { steps: [] };

const done = say("Work recorded.");
const update = (tasks: TaskList, usageTokens?: number): ProviderReply => ({
  kind: "calls",
  calls: [{ name: listTool, arguments: tasks }],
  usageTokens,
});
const ask = Effect.fnUntraced(function* (
  pi: ScenarioPi,
  message: string,
  ...replies: ProviderReply[]
) {
  const asked = pi.provider.requests.length;
  pi.provider.enqueue(...replies);
  yield* pi.settled(yield* pi.prompt(message));
  return pi.provider.requests.slice(asked);
});
const compact = (pi: ScenarioPi) => pi.command("compact");

const savedLabel = "Saved Task list data";
const messageText = ({ content }: Json): string =>
  typeof content === "string"
    ? content
    : records(content ?? [])
        .map(({ text }) => (typeof text === "string" ? text : ""))
        .join("");
const messagesOf = ({ body }: ProviderRequest): Json[] =>
  records(body.messages);
const savedCopies = (request: ProviderRequest): unknown[] =>
  messagesOf(request)
    .map(messageText)
    .filter((text) => text.startsWith(savedLabel))
    .map((text): unknown => JSON.parse(text.slice(text.indexOf("\n") + 1)));
const listResults = (request: ProviderRequest): string[] =>
  messagesOf(request)
    .filter(({ role }) => role === "tool")
    .map(messageText)
    .filter((text) => text.startsWith("Task list updated"));
const accepted = ({ steps, explanation }: TaskList): Json => ({
  steps: steps.map((step, index) => ({ id: `step-${index + 1}`, ...step })),
  ...(explanation === undefined ? {} : { explanation: explanation.trim() }),
});

function assertLostResultCopied(
  request: ProviderRequest,
  tasks: TaskList,
): void {
  assert.deepEqual(savedCopies(request), [accepted(tasks)]);
  assert.deepEqual(listResults(request), []);
}

const widget =
  (...rows: string[]) =>
  (screen: string): boolean => {
    const lines = screen.split("\n").map((line) => line.trim());
    return rows.every((row) => lines.includes(row));
  };
const showsStarted = widget(
  "Task list 0/3",
  "● Inspect the parser",
  "○ Build the fix",
  "○ Verify the release",
);
const showsProgressed = widget(
  "Task list 1/3",
  "✓ Inspect the parser",
  "● Build the fix",
  "○ Verify the release",
);
const reload = Effect.fnUntraced(function* (
  pi: ScenarioPi,
  matches: (screen: string) => boolean,
) {
  const { sequence } = pi.terminal;
  yield* pi.prompt("/probe-reload");
  yield* pi.screenUntil(
    (screen) => screen.includes("Reloaded keybindings") && matches(screen),
    sequence,
  );
});

test("TUI shows the latest Task list above the editor and restores it after reload and Committed navigation", function* (t) {
  yield* run(t, { ...base, mode: "tui" }, function* (pi) {
    yield* ask(pi, "Start the list.", update(started), done);
    yield* pi.screenUntil(showsStarted);
    const first = pi.branch().at(-1)?.id;
    yield* ask(pi, "Break the list.", update(list("●●", release)), done);
    yield* pi.screenUntil(
      (screen) =>
        screen.includes("at most one step may be running") &&
        showsStarted(screen),
    );
    yield* reload(pi, showsStarted);
    yield* ask(pi, "Advance the list.", update(progressed), done);
    const screen = yield* pi.screenUntil(showsProgressed);
    assert.ok(screen.includes("Task list 1/3 · ● Build the fix"), screen);
    assert.ok(screen.includes("Fix the parser before verification."), screen);
    yield* reload(pi, showsProgressed);
    for (const cancelled of [true, false]) {
      yield* pi.prompt(`/probe-cancel ${cancelled ? "tree" : "none"}`);
      const before = yield* pi.prompt(`/probe-navigate ${String(first)}`);
      yield* pi.event("navigation_result", { cancelled }, before);
      yield* pi.screenUntil(cancelled ? showsProgressed : showsStarted);
    }
  });
}, 120_000);

test("a long Task list keeps each step on one row and the running step visible without truncation", function* (t) {
  yield* run(t, { ...base, mode: "tui" }, function* (pi) {
    const names = Array.from(
      { length: 12 },
      (_, index) => `Step\n\n\n${index + 1}`,
    );
    const long = list(`${"✓".repeat(11)}●`, names);
    yield* ask(pi, "Show a long list.", update(long), done);
    const screen = yield* pi.screen(
      "Task list 11/12",
      "● Step 12",
      "… 4 earlier steps",
    );
    assert.ok(!screen.includes("widget truncated"), screen);
    assert.ok(widget("● Step 12")(screen), screen);
  });
}, 120_000);

test("collapsed Task list results stay within three rows and expand to the full text", function* (t) {
  yield* run(t, { ...base, mode: "tui" }, function* (pi) {
    const explanation = `because ${"why ".repeat(240)}explanation-end`;
    for (const [tasks, header] of [
      [list("●", ["step ".repeat(99)], explanation), "Task list 0/1 · ● step"],
      [{ ...cleared, explanation }, "Task list cleared"],
    ] as const) {
      yield* ask(pi, "Show the result.", update(tasks), done);
      const collapsed = yield* pi.screen(header, "Work recorded.");
      const rows = collapsed.split("\n").map((row) => row.trim());
      const start = rows.findIndex((row) => row.startsWith(header));
      if (tasks.steps.length > 0) assert.match(rows[start], /…$/u);
      assert.match(rows[start + 1], /^because why/u);
      assert.match(rows[start + 2], /^why.*…$/u);
      assert.doesNotMatch(rows[start + 3], /why/u);
      assert.ok(!collapsed.includes("explanation-end"), collapsed);
      for (const expanded of [true, false]) {
        const { sequence } = pi.terminal;
        pi.terminal.write("\x0f");
        yield* pi.screenUntil(
          (screen) => screen.includes("explanation-end") === expanded,
          sequence,
        );
      }
    }
  });
}, 120_000);

test("a completed Task list stays in the transcript but leaves the widget after settlement and reload", function* (t) {
  yield* run(t, { ...base, mode: "tui" }, function* (pi) {
    const gone = (screen: string): boolean =>
      !screen.includes("✓ Run the") &&
      !screen.split("\n").some((line) => line.trim() === "Task list 2/2");
    pi.provider.enqueue(update(bothChecks));
    const settling = pi.provider.hold(done);
    const before = yield* pi.prompt("Finish the checks.");
    yield* pi.screen("✓ Run the unit check", "✓ Run the lint check");
    settling.release();
    yield* pi.settled(before);
    yield* pi.screenUntil(
      (screen) =>
        screen.includes("Task list 2/2 · all steps completed") && gone(screen),
    );
    yield* reload(pi, gone);
  });
}, 120_000);

test("the Task list survives Automatic compaction and a later reload, and a Handoff leaves it behind", function* (t) {
  const headings = [
    "Objective",
    "Current state",
    "Decisions",
    "Constraints",
    "Completed work",
    "Relevant artifacts",
    "Verification",
    "Blockers or open questions",
    "Exact next action",
    "Suggested skills",
  ];
  yield* run(t, { ...base, ...automatic, mode: "tui" }, function* (pi) {
    yield* ask(
      pi,
      "Advance the list.",
      update(progressed),
      say("Work recorded.", 90_000),
    );
    yield* pi.compacted(1);
    yield* pi.screenUntil(
      (screen) =>
        showsProgressed(screen) &&
        screen.includes("Compacted from") &&
        !screen.includes("Compacting context"),
    );
    yield* reload(pi, showsProgressed);
    pi.provider.enqueue(
      say(headings.map((name) => `## ${name}\nContinue the fix`).join("\n\n")),
    );
    yield* pi.prompt("/handoff Continue the fix");
    const screen = yield* pi.screen("Handoff ready in a new session");
    assert.ok(!screen.includes("Task list"), screen);
    const handoff = JSON.stringify(pi.provider.requests.at(-1)?.body);
    assert.match(handoff, /continuation documents/u);
    assert.ok(!handoff.includes(savedLabel));
  });
}, 120_000);

const interfaceUntil = Effect.fnUntraced(function* (
  pi: ScenarioPi,
  after: number,
  finished: (event: Json) => boolean,
) {
  const calls: unknown[][] = [];
  yield* wait(
    pi.rpc.waitFor(
      (event) => {
        const { method, message, statusKey, statusText } = event;
        if (statusKey === "killeros-task-list")
          calls.push([method, statusText]);
        if (method === "notify" || method === "setWidget")
          calls.push([method, message]);
        return finished(event);
      },
      { after, signal: pi.signal, timeoutMs: 30_000 },
    ),
  );
  return calls;
});
const settles = ({ type }: Json): boolean => type === "agent_settled";
const hides = ({ statusKey, statusText }: Json): boolean =>
  statusKey === "killeros-task-list" && statusText === undefined;

test("RPC hosts receive Task list progress as a status and a full chat notice without a widget", function* (t) {
  yield* run(t, base, function* (pi) {
    const padding = "\u3000".repeat(120);
    const coder = "\u{1F9D1}\u200d\u{1F4BB} Ship";
    for (const [tasks, finished, result, calls] of [
      [
        progressed,
        settles,
        'Task list updated: 1/3 completed. Running: "Build the fix".',
        [
          ["setStatus", "Task list 1/3 · Running: Build the fix"],
          [
            "notify",
            `☷ Tasks 1/3 · Build the fix${padding}\nFix the parser before verification.\n✓ Inspect the parser\n◉ Build the fix\n○ Verify the release`,
          ],
        ],
      ],
      [
        list("●", [coder]),
        settles,
        `Task list updated: 0/1 completed. Running: "${coder}".`,
        [
          ["setStatus", `Task list 0/1 · Running: ${coder}`],
          ["notify", `☷ Tasks 0/1 · ${coder}${padding}\n◉ ${coder}`],
        ],
      ],
      [
        bothChecks,
        hides,
        "Task list updated: 2/2 completed.",
        [
          ["setStatus", "Task list 2/2"],
          [
            "notify",
            `☷ Tasks 2/2 · All steps completed${padding}\n✓ Run the unit check\n✓ Run the lint check`,
          ],
          ["setStatus", undefined],
        ],
      ],
    ] as const) {
      const after = pi.rpc.currentSequence;
      pi.provider.enqueue(update(tasks), done);
      const before = yield* pi.prompt("Show the progress.");
      assert.deepEqual(yield* interfaceUntil(pi, after, finished), calls);
      yield* pi.settled(before);
      assert.deepEqual(pi.toolResults(listTool).at(-1), {
        isError: false,
        text: result,
        details: accepted(tasks),
      });
    }
  });
});

test("a rejected Task list names every offending step and keeps the saved list", function* (t) {
  yield* run(t, base, function* (pi) {
    const blank = "every step needs visible text";
    const oneRunning = "at most one step may be running";
    yield* ask(pi, "Start the checks.", update(list("●○", checks)), done);
    for (const [tasks, rule, positions] of [
      [list("●", ["\u001b[31m \u001b[0m"]), blank, "1"],
      [list("●", ["\u200b\u2060\ufeff"]), blank, "1"],
      [
        list("○○○", [release[0], "\u001b[31m \u001b[0m", "\u200b"]),
        blank,
        "2, 3",
      ],
      [list("●○●", release), oneRunning, "1, 3"],
      [list("●○●", [release[0], "  ", release[2]]), blank, "2"],
    ] as const) {
      const after = pi.rpc.currentSequence;
      pi.provider.enqueue(update(tasks), done);
      const before = yield* pi.prompt("Break the list.");
      assert.deepEqual(yield* interfaceUntil(pi, after, settles), []);
      yield* pi.settled(before);
      const rejected = pi.toolResults(listTool).at(-1);
      assert.ok(rejected);
      has(rejected, { isError: true, details: {} });
      for (const part of [
        `Task list rejected: ${rule}. Offending steps: ${positions}. The saved Task list was unchanged.`,
        "send the whole list again",
      ])
        assert.ok(rejected.text.includes(part), rejected.text);
      const received = pi.provider.requests.at(-1);
      assert.ok(received);
      assert.equal(
        messageText(record(messagesOf(received).at(-1))),
        rejected.text,
      );
    }
    yield* pi.restart();
    assert.deepEqual(
      yield* interfaceUntil(
        pi,
        0,
        ({ statusKey }) => statusKey === "killeros-task-list",
      ),
      [["setStatus", "Task list 0/2 · Running: Run the unit check"]],
    );
  });
});

test("the model receives value-based Task list guidance", function* (t) {
  yield* run(t, base, function* (pi) {
    const [{ body }] = yield* ask(pi, "Fix the typo in README.md.", done);
    const guidance = JSON.stringify([
      records(body.messages).filter(({ role }) => role !== "user"),
      records(body.tools).filter(
        (tool) => record(tool.function).name === listTool,
      ),
    ]);
    for (const policy of [
      "killeros_task_list when visible progress helps the user follow longer work or work with dependent phases",
      "Skip it for routine work, however many steps",
      "When the user asks for a Task list, use killeros_task_list even for short or simple work",
      "One update may mark several finished steps completed",
      "revise the remaining steps in killeros_task_list",
      "Mark a step completed only when it is finished; a failed check is not completed",
      "During a Goal turn, a killeros_task_list update never counts as the turn decision that killeros_goal_update records",
      "Task list steps are not Goal turns",
      "Outside a Goal turn, killeros_task_list needs no Goal update",
    ])
      assert.ok(guidance.includes(policy), policy);
    assert.doesNotMatch(
      guidance,
      /task.list[^\\]*\b(?:\d+|three|two|four) or more\b|as soon as it is done|instead of batching/iu,
    );
  });
});

test("Automatic compaction keeps the unfinished Task list in the Continuation and later requests", function* (t) {
  yield* run(t, { ...base, ...automatic }, function* (pi) {
    const after = pi.rpc.currentSequence;
    pi.provider.enqueue(
      update(saved),
      {
        kind: "calls",
        calls: [{ name: "read", arguments: { path: "missing.txt" } }],
        usageTokens: 90_000,
      },
      done,
    );
    yield* pi.prompt("Patch the lexer.");
    const continuation = yield* pi.request(3);
    assert.deepEqual(savedCopies(pi.provider.requests[1]), []);
    assert.match(
      JSON.stringify(continuation.body),
      /Continue the interrupted task/u,
    );
    assertLostResultCopied(continuation, saved);
    const before = yield* pi.compacted(1);
    const events: string[] = [];
    yield* wait(
      pi.rpc.waitFor(
        (event) => {
          events.push(JSON.stringify(event));
          return (
            event.type === "agent_settled" &&
            events.some((text) => text.includes("Work recorded."))
          );
        },
        { after, signal: pi.signal, timeoutMs: 30_000 },
      ),
    );
    yield* pi.settled(before.sequence);
    const [later] = yield* ask(pi, "Carry on.", done);
    assertLostResultCopied(later, saved);
    assert.equal(
      events.filter((event) => event.includes('"message":"☷ Tasks')).length,
      1,
    );
    assert.ok(!events.some((event) => event.includes(savedLabel)));
    assert.ok(
      !JSON.stringify(savedEntries(pi.sessionFile)).includes(savedLabel),
    );
  });
});

test("a Goal Continuation after compaction keeps the Task list, Goal, and Personal instructions", function* (t) {
  yield* run(t, { ...base, ...automatic }, function* (pi) {
    const instructions = "Prefer concise tradeoff explanations.";
    const objective = "Publish the parser notes";
    writeFileSync(path.join(pi.project, "AGENTS.local.md"), instructions);
    pi.provider.enqueue(
      update(saved),
      decide(
        {
          status: "continue",
          evidence: "The parser was read.",
          nextAction: "Patch the lexer.",
        },
        90_000,
      ),
      decide({ status: "complete", evidence: "Notes published." }),
      done,
    );
    yield* pi.prompt(`/goal ${objective}`);
    yield* pi.request(4);
    yield* pi.settled((yield* pi.compacted(1)).sequence);
    has(pi.goal(), { status: "complete" });
    for (const request of pi.provider.requests.slice(2)) {
      assertLostResultCopied(request, saved);
      const text = messagesOf(request)
        .filter(({ role }) => role === "system")
        .map(messageText)
        .join("\n");
      assert.ok(text.includes(objective));
      assert.ok(text.includes(instructions));
    }
  });
});

test("Pi compaction keeps the unfinished Task list", function* (t) {
  const { settings } = automatic;
  const killeros = { autoCompaction: { enabled: false } };
  yield* run(t, { ...base, settings, killeros }, function* (pi) {
    yield* ask(
      pi,
      "Advance the list.",
      update(progressed),
      say("Work recorded.", 99_500),
    );
    has(yield* pi.compacted(1), { reason: "threshold" });
    const [later] = yield* ask(pi, "Carry on.", done);
    assertLostResultCopied(later, progressed);
  });
});

test("a pending Task list without an explanation survives Manual compaction and reopening, but not tool exclusion", function* (t) {
  const pending = list("○○", ["Draft the outline", "Review the outline"]);
  const extension = `export default (pi) => pi.registerCommand("exclude-list", {
  handler: async () => pi.setActiveTools(pi.getActiveTools().filter((name) => name !== "${listTool}")),
});`;
  yield* run(t, { ...base, extension }, function* (pi) {
    for (const request of [
      ...(yield* ask(pi, "Hello.", done)),
      ...(yield* ask(pi, "Draft it.", update(pending), done)),
    ])
      assert.deepEqual(savedCopies(request), []);
    yield* compact(pi);
    yield* pi.restart();
    const [reopened] = yield* ask(pi, "Carry on.", done);
    assertLostResultCopied(reopened, pending);
    yield* pi.prompt("/exclude-list");
    const [excluded] = yield* ask(pi, "Carry on.", done);
    assert.doesNotMatch(
      JSON.stringify(excluded.body),
      /Saved Task list data|killeros_task_list|Task list steps are not Goal turns/u,
    );
  });
});

test("compaction that keeps the latest Task list result adds no saved copy", function* (t) {
  const settings = { compaction: { enabled: false, keepRecentTokens: 200 } };
  yield* run(t, { ...base, settings }, function* (pi) {
    yield* ask(pi, "Patch the lexer.", update(saved), done);
    const detail = "Recent detail. ".repeat(100);
    yield* ask(pi, detail, update(replacement), done);
    yield* compact(pi);
    const [later] = yield* ask(pi, "Carry on.", done);
    assert.deepEqual(listResults(later), [
      'Task list updated: 0/2 completed. Running: "Measure the cache".',
    ]);
    assert.deepEqual(savedCopies(later), []);
  });
});

test("a rejected update keeps the saved copy and an accepted one replaces it on the next call", function* (t) {
  yield* run(t, base, function* (pi) {
    yield* ask(pi, "Patch the lexer.", update(saved), done);
    yield* compact(pi);
    const rejected = update(list("●●", release));
    for (const request of yield* ask(pi, "Break the list.", rejected, done))
      assertLostResultCopied(request, saved);
    assert.equal(pi.toolResults(listTool).at(-1)?.isError, true);
    const replacing = yield* ask(pi, "Replace.", update(replacement), done);
    assert.deepEqual(replacing.map(savedCopies), [[accepted(saved)], []]);
    yield* compact(pi);
    const [later] = yield* ask(pi, "Carry on.", done);
    assertLostResultCopied(later, replacement);
  });
});

for (const [outcome, latest] of [
  ["a completed Task list", bothChecks],
  ["a cleared Task list", cleared],
  ["an unreadable latest Task list result", undefined],
] as const)
  test(`${outcome} adds no saved copy after compaction`, function* (t) {
    yield* run(t, base, function* (pi) {
      yield* ask(pi, "Patch the lexer.", update(saved), done);
      if (latest) yield* ask(pi, "Finish.", update(latest), done);
      else {
        SessionManager.open(pi.sessionFile).appendMessage({
          role: "toolResult",
          toolCallId: "unreadable",
          toolName: listTool,
          content: [{ type: "text", text: "Task list updated." }],
          details: { steps: "unreadable" },
          isError: false,
          timestamp: Date.now(),
        });
        yield* pi.restart();
        yield* ask(pi, "Hello.", done);
      }
      yield* compact(pi);
      const [later] = yield* ask(pi, "Carry on.", done);
      assert.deepEqual(savedCopies(later), []);
      assert.deepEqual(listResults(later), []);
    });
  });

test("the saved copy follows Committed navigation between sibling branches", function* (t) {
  yield* run(t, base, function* (pi) {
    const leaf = () => String(pi.branch().at(-1)?.id);
    yield* ask(pi, "Hello.", done);
    const fork = leaf();
    yield* ask(pi, "Patch the lexer.", update(saved), done);
    yield* compact(pi);
    yield* ask(pi, "Carry on.", done);
    const compacted = leaf();
    yield* pi.prompt(`/probe-navigate ${fork}`);
    const [sibling] = yield* ask(pi, "Work on the sibling.", done);
    assert.ok(JSON.stringify(sibling.body).includes("Hello."));
    assert.deepEqual(savedCopies(sibling), []);
    yield* pi.prompt(`/probe-navigate ${compacted}`);
    const [returned] = yield* ask(pi, "Back on the first branch.", done);
    assertLostResultCopied(returned, saved);
  });
});
