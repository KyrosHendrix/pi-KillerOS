import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import * as Effect from "effect/Effect";
import { test, wait } from "./support/EffectTest.ts";
import { has, numberField, record, type Json } from "./support/JsonRecord.ts";
import {
  decide,
  fail,
  say,
  type ProviderReply,
} from "./support/LocalProvider.ts";
import {
  cliPath,
  isolatedArguments,
  isolatedEnvironment,
  repositoryRoot,
} from "./support/PiLaunch.ts";
import type { SessionManager } from "./support/PiModules.ts";
import { PiTerminalProcess } from "./support/PiTerminalProcess.ts";
import {
  fixtureProvider,
  goalContinuation,
  goalTool,
  savedEntries,
  scenarioRunner,
  seedMessages,
  type ScenarioPi,
} from "./support/ScenarioPi.ts";

type WireReply = {
  output?: number;
  input?: number;
  hold?: number;
  model?: string;
  finish?: string;
  reasoning?: boolean;
};

const run = scenarioRunner("killeros-receipts-");
const receiptType = "killeros-worked-for";
const settings = { compaction: { enabled: false } };
const tools = `bash,powershell,${goalTool}`;
const slow = "slow tool";
const elapsedFile = "response-milliseconds";
const hostileModel = " \x1b[31mModel\x1b[0m\n Name\0 ";
const infinite = "receipt-infinity";
const noChecks = { checks: [], omittedChecks: { passed: 0, failed: 0 } };

function measured(...wire: WireReply[]): string {
  return `import { writeFileSync } from "node:fs";
import path from "node:path";
const wire = ${JSON.stringify(wire)};
const send = globalThis.fetch;
const sleep = (time) => new Promise((resolve) => setTimeout(resolve, time));
const line = (value) => new TextEncoder().encode("data: " + (typeof value === "string" ? value : JSON.stringify(value)) + "\\n\\n");
globalThis.fetch = async (...request) => {
  const response = await send(...request);
  const { output, input = 900, hold = 150, model = "local", finish, reasoning } = wire.shift() ?? { output: 40 };
  if (!response.ok) return response;
  const reply = JSON.parse((await response.text()).split("\\n")[0].slice(6));
  const [{ delta, finish_reason }] = reply.choices;
  const chunk = (delta, finish_reason, rest) => line({ id: reply.id, model, choices: [{ index: 0, delta, finish_reason }], ...rest });
  return new Response(new ReadableStream({
    async start(stream) {
      stream.enqueue(chunk(reasoning ? { reasoning_content: delta.content } : delta, null));
      await sleep(hold);
      const usage = { prompt_tokens: input, completion_tokens: output, total_tokens: input + output };
      stream.enqueue(chunk({}, finish ?? finish_reason, output === undefined ? {} : { usage }));
      stream.enqueue(line("[DONE]"));
      stream.close();
    },
  }), { headers: { "content-type": "text/event-stream" } });
};
export default function (pi) {
  for (const name of ["bash", "powershell"])
    pi.registerTool({
      name, label: name, description: "Runs a fixture command",
      parameters: { type: "object", properties: { command: { type: "string" } } },
      execute: async (_id, { command }) => {
        if (command === ${JSON.stringify(slow)}) await sleep(600);
        if (command === "subagent")
          pi.appendUsage({ kind: "subagent", provider: "fixture", model: "local", usage: { input: 199_999, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 200_000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
        if (/run check|strip-types/u.test(command)) throw new Error("The command failed");
        return { content: [{ type: "text", text: "The command passed" }], details: {} };
      },
    });
  let started = 0;
  let elapsed = 0;
  pi.on("agent_start", () => { elapsed = 0; });
  pi.on("message_start", () => { started = Date.now(); });
  pi.on("message_end", ({ message }) => {
    if (message.role !== "assistant") return;
    elapsed += Date.now() - started;
    writeFileSync(path.join(process.env.PI_CODING_AGENT_DIR, "${elapsedFile}"), String(elapsed));
  });
  pi.on("session_shutdown", () => { globalThis.fetch = send; });
}`;
}

const command = (value: string, name = "bash"): ProviderReply => ({
  kind: "calls",
  calls: [{ name, arguments: { command: value } }],
});

const receipts = (pi: ScenarioPi): Json[] =>
  pi
    .branch()
    .filter(({ customType }) => customType === receiptType)
    .map(({ data }) => record(data));

const receiptLines = (screen: string): string[] =>
  screen
    .split("\n")
    .map((line) => line.trim())
    .filter((line) =>
      /^(?:✓|■|×|Worked for|Checks?(?: passed| failed)?:|… \d+ more)/u.test(
        line,
      ),
    );

const work = Effect.fnUntraced(function* (
  pi: ScenarioPi,
  prompt: string,
  ...replies: ProviderReply[]
) {
  const before = receipts(pi);
  pi.provider.enqueue(...replies);
  yield* pi.settled(yield* pi.prompt(prompt));
  const after = receipts(pi);
  assert.deepEqual(after.slice(0, -1), before);
  has(after[after.length - 1], { version: 4 });
  return after[after.length - 1];
});

function omits(receipt: Json, ...fields: string[]): void {
  assert.deepEqual(
    fields.filter((field) => Object.hasOwn(receipt, field)),
    [],
  );
}

function assertResponseTime(pi: ScenarioPi, receipt: Json, toolTime = 0): void {
  const response = numberField(receipt, "responseMilliseconds");
  const observed = Number(
    readFileSync(path.join(pi.agent, elapsedFile), "utf8"),
  );
  assert.ok(observed > 0);
  assert.ok(Math.abs(response - observed) <= 50, `${response} ${observed}`);
  assert.ok(numberField(receipt, "milliseconds") >= response + toolTime);
}

function seedReceipts(values: readonly unknown[]) {
  return (session: SessionManager): void => {
    seedMessages(session);
    for (const value of values) session.appendCustomEntry(receiptType, value);
    const file = session.getSessionFile();
    assert.ok(file);
    const saved = readFileSync(file, "utf8");
    writeFileSync(file, saved.replaceAll(`"${infinite}"`, "1e999"));
  };
}

const old = (version: number, seconds: number, fields: Json = {}): Json => ({
  version,
  milliseconds: seconds * 1_000,
  ...fields,
});
const detailed = (seconds: number, fields: Json = {}): Json =>
  old(4, seconds, {
    outcome: "done",
    tokens: 1,
    model: hostileModel,
    outputTokens: 367,
    decodeMilliseconds: 5_000,
    ...noChecks,
    ...fields,
  });
const responded = (seconds: number, fields: Json = {}): Json =>
  detailed(seconds, {
    decodeMilliseconds: undefined,
    responseMilliseconds: 5_000,
    ...fields,
  });

const savedReceipts: readonly (readonly [unknown, string?])[] = [
  [old(1, 0), "Worked for 1s"],
  [old(1, 0.999), "Worked for 1s"],
  [old(1, 8.999), "Worked for 8s"],
  [old(1, 60), "Worked for 1m 00s"],
  [old(1, 125.999), "Worked for 2m 05s"],
  [old(1, 3_600), "Worked for 1h 00m"],
  [old(1, 4_379.999), "Worked for 1h 12m"],
  [old(2, 18, { outcome: "done" }), "✓ Done · 18s"],
  [old(2, 18, { outcome: "stopped" }), "■ Stopped · 18s"],
  [old(2, 18, { outcome: "failed" }), "× Failed · 18s"],
  [
    old(3, 18, { outcome: "done", tokens: 54_000 }),
    "✓ Done · 18s · ↑ 54k tokens",
  ],
  [
    old(3, 18, { outcome: "stopped", tokens: 999 }),
    "■ Stopped · 18s · ↑ 999 tokens",
  ],
  [
    old(3, 18, { outcome: "failed", tokens: 1_250_000 }),
    "× Failed · 18s · ↑ 1.3M tokens",
  ],
  [detailed(1), "✓ Done · 1s · ↑ 1 tokens · 73.4 tok/s · Model Name"],
  [responded(2), "✓ Done · 2s · ↑ 1 tokens · 73.4 tok/s · Model Name"],
  [
    detailed(3, { outputTokens: 1, decodeMilliseconds: 100_000 }),
    "✓ Done · 3s · ↑ 1 tokens · 0.0 tok/s · Model Name",
  ],
  [
    responded(4, { outputTokens: 1, responseMilliseconds: 100_000 }),
    "✓ Done · 4s · ↑ 1 tokens · <0.1 tok/s · Model Name",
  ],
  [
    detailed(5, { outcome: "failed" }),
    "× Failed · 5s · ↑ 1 tokens · 73.4 tok/s · Model Name",
  ],
  [
    responded(6, { outcome: "failed" }),
    "× Failed · 6s · ↑ 1 tokens · Model Name",
  ],
  ...[42, "x".repeat(201)].map(
    (model) =>
      [
        detailed(7, { model }),
        "✓ Done · 7s · ↑ 1 tokens · 73.4 tok/s",
      ] as const,
  ),
  ...[
    { outputTokens: 0 },
    { outputTokens: 1.5 },
    { outputTokens: undefined },
    { decodeMilliseconds: 0 },
    { decodeMilliseconds: infinite },
    { decodeMilliseconds: undefined },
  ].map(
    (fields) =>
      [detailed(8, fields), "✓ Done · 8s · ↑ 1 tokens · Model Name"] as const,
  ),
  ...[
    { outputTokens: 0 },
    { outputTokens: 1.5 },
    { outputTokens: undefined },
    { responseMilliseconds: undefined },
    { responseMilliseconds: 0 },
    { responseMilliseconds: -1 },
    { responseMilliseconds: null },
    { responseMilliseconds: infinite },
    { responseMilliseconds: "5000" },
    { decodeMilliseconds: 5_000 },
  ].map(
    (fields) =>
      [responded(9, fields), "✓ Done · 9s · ↑ 1 tokens · Model Name"] as const,
  ),
  ...[
    undefined,
    null,
    [],
    {},
    old(1, -1),
    old(1, 40, { milliseconds: null }),
    old(2, 41),
    old(2, 42, { outcome: "unknown" }),
    old(3, 43),
    old(3, 44, { outcome: "done", tokens: -1 }),
    old(3, 45, { outcome: "done", tokens: null }),
    detailed(46.0005),
    detailed(47, { tokens: infinite }),
    detailed(48, { outcome: "unknown" }),
    detailed(49, { checks: [{ label: "npm install", outcome: "passed" }] }),
    detailed(50, { checks: [{ label: "npm test", outcome: "unknown" }] }),
    detailed(51, { omittedChecks: { passed: 1, failed: 0 } }),
    detailed(52, { changes: { path: "x".repeat(70_000) } }),
  ].map((value) => [value] as const),
];

test("real Pi validates saved receipt telemetry and corruption", function* (t) {
  const seed = seedReceipts(savedReceipts.map(([value]) => value));
  yield* run(t, { mode: "tui", settings, seed }, function* (pi) {
    pi.terminal.resize(120, 160);
    const screen = yield* pi.screen("Worked for 1s", "✓ Done · 9s");
    assert.deepEqual(
      receiptLines(screen),
      savedReceipts.flatMap(([, line]) => line ?? []),
    );
  });
});

const passed = { label: "npm test", outcome: "passed" };
const failed = { label: "npm run check", outcome: "failed" };

test("real Pi describes saved observed checks without verification claims", function* (t) {
  const changes = {
    state: "available",
    totalFiles: 1,
    additions: 1,
    deletions: 0,
    files: [{ kind: "added", path: "file.ts", additions: 1, deletions: 0 }],
    omittedFiles: 0,
  };
  const cases: readonly (readonly [Json, string[], string[]])[] = [
    [{ checks: [passed] }, ["Check passed: npm test ✓"], ["✓ npm test"]],
    [
      { checks: [{ label: "node --test (focused)", outcome: "passed" }] },
      ["Check passed: node --test (focused) ✓"],
      ["✓ node --test (focused)"],
    ],
    [
      { checks: [failed] },
      ["Check failed: npm run check ×"],
      ["× npm run check"],
    ],
    [
      { checks: [passed, passed] },
      ["Checks: 2 passed"],
      ["✓ npm test", "✓ npm test"],
    ],
    [
      { checks: [passed, failed] },
      ["Checks: 1 passed · 1 failed"],
      ["✓ npm test", "× npm run check"],
    ],
    [
      {
        checks: Array.from({ length: 20 }, () => passed),
        omittedChecks: { passed: 1, failed: 2 },
      },
      ["Checks: 21 passed · 2 failed"],
      [...Array.from({ length: 20 }, () => "✓ npm test"), "… 3 more checks"],
    ],
    [{}, [], []],
  ];
  const seed = seedReceipts(
    cases.map(([fields], index) =>
      responded(index + 1, { ...fields, changes }),
    ),
  );
  yield* run(t, { mode: "tui", settings, seed }, function* (pi) {
    const expected = (expanded: boolean) =>
      cases.flatMap(([, summary, details], index) => [
        `✓ Done · ${index + 1}s · ↑ 1 tokens · 73.4 tok/s · Model Name`,
        ...summary,
        ...(expanded ? details : []),
      ]);
    pi.terminal.resize(120, 100);
    const compact = yield* pi.screen("✓ Done · 1s", "✓ Done · 7s");
    assert.deepEqual(receiptLines(compact), expected(false));
    pi.terminal.write("\x0f");
    const expanded = yield* pi.screen("… 3 more checks", "✓ Done · 1s");
    assert.deepEqual(receiptLines(expanded), expected(true));
    for (const screen of [compact, expanded])
      assert.doesNotMatch(
        screen,
        /Verif|Not verified|file\.ts|Changed \d|No files changed/u,
      );
    pi.terminal.write("\x0f");
    yield* pi.screenUntil((screen) => !screen.includes("more checks"));
    for (const [columns, line] of [
      [80, "✓ Done · 1s · ↑ 1 tokens · 73.4 tok/s · Model Name"],
      [45, "✓ Done · 1s · ↑ 1 tokens · 73.4 tok/s · Mod…"],
      [30, "✓ Done · 1s · ↑ 1 tokens · 7…"],
    ] as const) {
      const narrow = receiptLines(yield* pi.resize(columns, 100));
      assert.ok(narrow.includes(line), `${columns} columns`);
      assert.equal(narrow.length, expected(false).length);
    }
  });
});

test("real Pi persists and renders complete worked-for receipt data", function* (t) {
  const extension = measured(
    { output: 400, hold: 1_000 },
    { output: 0, input: 0 },
  );
  yield* run(t, { mode: "tui", settings, extension }, function* (pi) {
    const live = yield* work(pi, "Add one file", say("The file is added."));
    has(live, {
      outcome: "done",
      tokens: 1_300,
      model: "local",
      outputTokens: 400,
      ...noChecks,
    });
    omits(live, "changes", "decodeMilliseconds");
    assertResponseTime(pi, live);
    yield* pi.screenUntil((screen) =>
      /✓ Done · \d+s · ↑ 1\.3k tokens · \d+\.\d tok\/s · local$/mu.test(screen),
    );
    const empty = yield* work(pi, "Answer with nothing", say(""));
    has(empty, { outcome: "done", tokens: 0, model: "local" });
    omits(empty, "outputTokens", "responseMilliseconds");
    const emptyLine = /^\s*✓ Done · \d+s · ↑ 0 tokens · local$/mu;
    yield* pi.screenUntil((screen) => emptyLine.test(screen));
    const saved = receipts(pi);
    const before = pi.cursor();
    yield* pi.prompt("/probe-reload");
    yield* pi.event("session_start", { reason: "reload" }, before);
    yield* pi.screenUntil((screen) => emptyLine.test(screen));
    assert.deepEqual(receipts(pi), saved);
    pi.counts({ requests: 2 });
  });
});

test("real Pi measures weighted and zero-output receipt timing", function* (t) {
  const extension = measured(
    { output: 0, hold: 300, model: "wire-stable" },
    { output: 100, hold: 300, model: "wire-stable" },
    { output: 0 },
    { output: 0 },
  );
  yield* run(t, { mode: "tui", settings, tools, extension }, function* (pi) {
    const weighted = yield* work(
      pi,
      "Measure the responses",
      command(slow),
      say("Finished."),
    );
    has(weighted, { model: "wire-stable", tokens: 1_900, outputTokens: 100 });
    assertResponseTime(pi, weighted, 590);
    const zero = yield* work(pi, "Measure nothing", command("list"), say(""));
    has(zero, { model: "local", outcome: "done" });
    omits(zero, "outputTokens", "responseMilliseconds");
  });
});

test("real Pi receipts attribute mixed models and reasoning output", function* (t) {
  const extension = measured(
    { output: 20, model: "wire-routed" },
    { output: 80 },
    { output: 40 },
    { output: 100, reasoning: true, hold: 200 },
  );
  yield* run(t, { mode: "tui", settings, tools, extension }, function* (pi) {
    const mixed = yield* work(
      pi,
      "Answer with two models",
      command(slow),
      say("Finished."),
    );
    has(mixed, { outcome: "done", outputTokens: 100 });
    omits(mixed, "model");
    assertResponseTime(pi, mixed, 590);
    const reset = yield* work(pi, "Answer with one model", say("Finished."));
    has(reset, { model: "local", outputTokens: 40 });
    assertResponseTime(pi, reset);
    const reasoning = yield* work(pi, "Only reason", say("Reasoning."));
    has(reasoning, { outputTokens: 100 });
    assertResponseTime(pi, reasoning);
  });
});

test("real Pi receipts recover after failed and incomplete responses", function* (t) {
  const extension = measured(
    { output: 100, model: "wire-failed" },
    {},
    { output: 0 },
    { output: 100, finish: "length" },
    { output: 100, finish: "tool_calls" },
    { output: 40 },
  );
  yield* run(t, { mode: "tui", settings, tools, extension }, function* (pi) {
    const mixed = yield* work(
      pi,
      "Fail after a tool",
      command("list"),
      fail(500, "The provider failed"),
    );
    has(mixed, { outcome: "failed", tokens: 1_000 });
    omits(mixed, "model", "outputTokens", "responseMilliseconds");
    yield* pi.screenUntil((screen) =>
      /× Failed · \d+s · ↑ 1k tokens$/mu.test(screen),
    );
    const recovered = yield* work(pi, "Answer with nothing", say(""));
    has(recovered, { outcome: "done", model: "local" });
    omits(recovered, "outputTokens");
    for (const reason of ["length", "tool calls"]) {
      const incomplete = yield* work(pi, `End with ${reason}`, say("Partial"));
      has(incomplete, { outcome: "failed" });
      omits(incomplete, "outputTokens", "responseMilliseconds");
    }
    const finished = yield* work(pi, "Finish normally", say("Finished."));
    has(finished, { outcome: "done", outputTokens: 40 });
  });
});

test("real Pi receipts count recorded usage and accept a tool that ends the request", function* (t) {
  const extension = measured();
  yield* run(
    t,
    { mode: "tui", settings, tools: `${tools},fixture_tool`, extension },
    function* (pi) {
      const recorded = yield* work(
        pi,
        "Run a subagent",
        command("subagent"),
        say("Finished."),
      );
      has(recorded, { outcome: "done", tokens: 201_880 });
      const ended = yield* work(pi, "Finish with a tool", {
        kind: "calls",
        calls: [{ name: "fixture_tool", arguments: {} }],
      });
      has(ended, { outcome: "done", outputTokens: 40 });
      const endedAfterTool = yield* work(
        pi,
        "Run a normal tool before finishing with a tool",
        {
          kind: "calls",
          calls: [
            { name: "bash", arguments: { command: "list" } },
            { name: "fixture_tool", arguments: {} },
          ],
        },
      );
      has(endedAfterTool, { outcome: "done", outputTokens: 40 });
    },
  );
});

test("real Pi saves each accepted goal turn's receipt before continuing", function* (t) {
  const extension = measured(
    { output: 30 },
    { output: 100 },
    { output: 40 },
    { output: 100 },
    { output: 100 },
  );
  yield* run(t, { mode: "tui", settings, tools, extension }, function* (pi) {
    yield* work(pi, "Finish an ordinary request", say("Finished."));
    pi.provider.enqueue(
      decide({
        status: "continue",
        evidence: "The first turn is measured",
        nextAction: "Complete the second turn",
      }),
      say("The first turn is finished."),
      decide({ status: "complete", evidence: "Both turns are measured" }),
      say("The second turn is finished."),
    );
    yield* pi.settled(yield* pi.prompt("/goal Measure two goal turns"), 2);
    const [, first, second, ...others] = receipts(pi);
    has(first, { outcome: "done", tokens: 1_940, outputTokens: 140 });
    has(second, { outcome: "done", tokens: 2_000, outputTokens: 200 });
    assert.deepEqual(others, []);
    assert.deepEqual(
      pi
        .branch()
        .map(({ customType }) => customType)
        .filter((type) => type === receiptType || type === goalContinuation),
      [
        receiptType,
        goalContinuation,
        receiptType,
        goalContinuation,
        receiptType,
      ],
    );
  });
});

test("real Pi receipts settle completed, stopped, and failed TUI turns", function* (t) {
  const extension = measured();
  yield* run(t, { mode: "tui", settings, tools, extension }, function* (pi) {
    const single = yield* work(
      pi,
      "Run the check",
      command("npm run check"),
      say("Finished."),
    );
    has(single, { outcome: "done", checks: [failed] });
    yield* pi.screen("✓ Done", "Check failed: npm run check ×");
    const focused = "node --test (focused)";
    const ordered = yield* work(
      pi,
      "Run the ordered checks",
      command("npm test -- --runInBand"),
      command("npm test"),
      command("npm run check"),
      command("npm test || true"),
      command("node --test test/Example.test.ts"),
      command(
        "node --test --experimental-strip-types test/Example.test.ts",
        "powershell",
      ),
      command("node --test ../Example.test.ts"),
      say("Finished."),
    );
    has(ordered, {
      outcome: "done",
      checks: [
        passed,
        failed,
        { label: focused, outcome: "passed" },
        { label: focused, outcome: "failed" },
      ],
      omittedChecks: { passed: 0, failed: 0 },
    });
    yield* pi.screen("Checks: 2 passed · 2 failed");
    const many = yield* work(
      pi,
      "Run too many checks",
      {
        kind: "calls",
        calls: Array.from({ length: 21 }, () => ({
          name: "bash",
          arguments: { command: "npm test" },
        })),
      },
      say("Finished."),
    );
    has(many, {
      checks: Array.from({ length: 20 }, () => passed),
      omittedChecks: { passed: 1, failed: 0 },
    });

    const { requestCount } = pi.provider;
    const count = receipts(pi).length;
    pi.provider.enqueue(command("npm test"));
    pi.provider.hold();
    const stopping = yield* pi.prompt("Stop this request");
    yield* pi.request(requestCount + 2);
    pi.terminal.write("\x1b");
    yield* pi.settled(stopping);
    const stopped = receipts(pi);
    assert.equal(stopped.length, count + 1);
    has(stopped[count], { outcome: "stopped", checks: [passed] });
    omits(stopped[count], "outputTokens", "responseMilliseconds");
    const screen = yield* pi.screen("■ Stopped ·");
    assert.doesNotMatch(screen, /■ Stopped.*tok\/s/u);
  });
});

test("real Pi omits receipts in RPC sessions", function* (t) {
  yield* run(t, { settings }, function* (pi) {
    pi.provider.enqueue(say("Finished."));
    yield* pi.settled(yield* pi.prompt("Work in RPC mode"));
    assert.deepEqual(receipts(pi), []);
  });
});

for (const mode of ["print", "json"] as const)
  test(`real Pi ${mode === "json" ? "JSON" : mode} mode settles without appending receipts`, function* (t) {
    yield* run(t, { settings }, function* (pi) {
      const before = pi.cursor();
      pi.provider.enqueue(say("The one-shot request is finished."));
      const output = yield* pi.oneShot(mode, "Work once");
      assert.match(output, /The one-shot request is finished\./u);
      assert.equal(pi.events("agent_settled", {}, before).length, 1);
      assert.deepEqual(receipts(pi), []);
    });
  });

test("real Pi omits receipts in untrusted TUI sessions", function* (t) {
  yield* run(t, { settings }, function* (pi) {
    mkdirSync(path.join(pi.project, ".pi"));
    writeFileSync(path.join(pi.project, ".pi/settings.json"), "{}");
    const { file } = pi.addSession("the untrusted project");
    const observer = path.join(pi.directory, "observer.mjs");
    writeFileSync(
      observer,
      `export default (pi) => pi.on("agent_settled", (_event, ctx) =>
  ctx.ui.notify("Request settled"));`,
    );
    const args = isolatedArguments({
      model: `${fixtureProvider}/local`,
      session: file,
      trusted: false,
      extensions: [repositoryRoot, observer],
    });
    const terminal = new PiTerminalProcess({
      file: process.execPath,
      args: [cliPath, ...args],
      cwd: pi.project,
      env: isolatedEnvironment(path.dirname(pi.agent), pi.agent),
      cols: 120,
      rows: 34,
    });
    const shown = (text: string) =>
      wait(
        terminal.waitForScreen((screen) => screen.includes(text), {
          signal: t.signal,
          timeoutMs: 30_000,
        }),
      );
    yield* Effect.gen(function* () {
      yield* shown("not trusted");
      pi.provider.enqueue(say("The untrusted request is finished."));
      yield* wait(
        terminal.submitEditorText("Work without trust", { signal: t.signal }),
      );
      yield* shown("The untrusted request is finished.");
      yield* shown("Request settled");
    }).pipe(Effect.ensuring(Effect.suspend(() => wait(terminal.close()))));
    assert.doesNotMatch(terminal.screen(), /✓ Done|■ Stopped|× Failed/u);
    const entries = savedEntries(file);
    assert.ok(
      JSON.stringify(entries).includes("The untrusted request is finished."),
    );
    assert.ok(!entries.some(({ customType }) => customType === receiptType));
  });
});
