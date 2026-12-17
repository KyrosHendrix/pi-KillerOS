import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { removeDirectoryEventually } from "./support/FileCleanup.ts";
import { nodeDirectory, nodeExecutable } from "./support/NodeRuntime.ts";
import { PiRpcProcess, type PiRpcRecord } from "./support/PiRpcProcess.ts";
import { PiTerminalProcess } from "./support/PiTerminalProcess.ts";
import { Cause, Effect, Exit } from "effect";

const root = fileURLToPath(new URL("../", import.meta.url));
const cli = path.join(
  root,
  "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
);
const lists: Record<string, { text: string; status: string }[]> = {
  TL1: [
    { text: "Inspect the parser", status: "running" },
    { text: "Build the fix", status: "pending" },
    { text: "Verify the release", status: "pending" },
  ],
  TL2: [
    { text: "Inspect the parser", status: "completed" },
    { text: "Build the fix", status: "running" },
    { text: "Verify the release", status: "pending" },
  ],
  TLPAIR: [
    { text: "Run the unit check", status: "running" },
    { text: "Run the lint check", status: "pending" },
  ],
  TLBOTH: [
    { text: "Run the unit check", status: "completed" },
    { text: "Run the lint check", status: "completed" },
  ],
  TLBAD: [
    { text: "Inspect the parser", status: "running" },
    { text: "Build the fix", status: "running" },
  ],
  TLLONG: Array.from({ length: 12 }, (_, index) => ({
    text: `Step ${index + 1}`,
    status: index < 11 ? "completed" : "running",
  })),
  TLNEWLINE: [
    { text: "First line\n\n\nLast line", status: "running" },
    { text: "Following step", status: "pending" },
  ],
  TLANSI: [{ text: "\u001b[31m \u001b[0m", status: "running" }],
  TLZW: [{ text: "\u200b\u2060\ufeff", status: "running" }],
  TLEMOJI: [{ text: "\u{1F9D1}\u200d\u{1F4BB} Ship", status: "running" }],
  TLEXPLAIN: [
    { text: "Inspect the parser", status: "completed" },
    { text: "Build the fix", status: "running" },
    { text: "Verify the release", status: "pending" },
  ],
};
const explanations: Record<string, string> = {
  TLEXPLAIN: "Fix the parser before verification.",
};
const handoffDocument = [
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
]
  .map((heading) => `## ${heading}\nContinue the fix`)
  .join("\n\n");

type JsonObject = Record<string, unknown>;
function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function messageText(message: unknown): string {
  if (!isRecord(message)) return "";
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) =>
      isRecord(part) && typeof part.text === "string" ? part.text : "",
    )
    .join("");
}

function reply(body: JsonObject, contextTokens: number | undefined): string {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const last: unknown = messages.at(-1);
  const all = messages.map(messageText).join("\n");
  const lastText = messageText(last);
  let delta: JsonObject = { content: "Work recorded." };
  let finish = "stop";
  let usage: JsonObject | undefined;
  const token =
    /\b(TL1|TL2|TLPAIR|TLBOTH|TLBAD|TLLONG|TLNEWLINE|TLANSI|TLZW|TLEMOJI|TLEXPLAIN)\b/u.exec(
      lastText,
    )?.[1];
  if (!Array.isArray(body.tools) || body.tools.length === 0)
    delta = {
      content: /continuation documents/u.test(all)
        ? handoffDocument
        : "Summary.",
    };
  else if (isRecord(last) && last.role === "tool") {
    if (contextTokens !== undefined && /\bTL2\b/u.test(all))
      usage = {
        prompt_tokens: contextTokens - 1,
        completion_tokens: 1,
        total_tokens: contextTokens,
      };
  } else if (token !== undefined) {
    delta = {
      tool_calls: [
        {
          index: 0,
          id: `task-list-${token}-${Date.now()}`,
          type: "function",
          function: {
            name: "killeros_task_list",
            arguments: JSON.stringify({
              steps: lists[token],
              ...(explanations[token] === undefined
                ? {}
                : { explanation: explanations[token] }),
            }),
          },
        },
      ],
    };
    finish = "tool_calls";
  }
  return `data: ${JSON.stringify({ id: "task-list", model: "local", choices: [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}) })}\n\ndata: [DONE]\n\n`;
}

interface Fixture {
  directory: string;
  agent: string;
  project: string;
  session: string;
  probe: string;
  env: NodeJS.ProcessEnv;
}

function withFixture(
  t: TestContext,
  options: {
    contextTokens?: number;
    autoCompaction?: boolean;
    requests?: JsonObject[];
  },
  body: (fixture: Fixture) => Effect.Effect<void, never, never>,
): Effect.Effect<void, never, never> {
  return Effect.gen(function* () {
    const directory = mkdtempSync(
      path.join(realpathSync(os.tmpdir()), ".killeros-task-list-"),
    );
    const faults: string[] = [];
    const server: Server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        try {
          const parsed: unknown = JSON.parse(
            Buffer.concat(chunks).toString("utf8"),
          );
          assert.ok(isRecord(parsed));
          options.requests?.push(parsed);
          response.writeHead(200, {
            "content-type": "text/event-stream",
            connection: "close",
          });
          response.end(reply(parsed, options.contextTokens));
        } catch (error) {
          faults.push(String(error));
          response.writeHead(500, { connection: "close" });
          response.end();
        }
      });
    });
    const scenario = Effect.gen(function* () {
      yield* Effect.promise(
        () =>
          new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(0, "127.0.0.1", resolve);
          }),
      );
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const agent = path.join(directory, "agent");
      const project = path.join(directory, "project");
      for (const folder of [agent, project]) mkdirSync(folder);
      writeFileSync(
        path.join(agent, "settings.json"),
        JSON.stringify({
          cacheWarming: "off",
          compaction: options.autoCompaction
            ? { enabled: true, reserveTokens: 1_000, keepRecentTokens: 1 }
            : { enabled: false },
          retry: { enabled: false },
        }),
      );
      writeFileSync(
        path.join(agent, "killeros.json"),
        JSON.stringify({
          autoCompaction: {
            enabled: options.autoCompaction === true,
            percentRemaining: 50,
          },
        }),
      );
      writeFileSync(
        path.join(agent, "models.json"),
        JSON.stringify({
          providers: {
            "task-list": {
              api: "openai-completions",
              baseUrl: `http://127.0.0.1:${address.port}/v1`,
              apiKey: "task-list-key",
              models: [
                {
                  id: "local",
                  name: "Task list fixture",
                  reasoning: false,
                  input: ["text"],
                  contextWindow: 100_000,
                  maxTokens: 1_000,
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                },
              ],
            },
          },
        }),
      );
      const probe = path.join(directory, "probe.mjs");
      writeFileSync(
        probe,
        `export default function(pi) {
  let cancelTree = false;
  const firstList = ctx => ctx.sessionManager.getBranch().find(e => e.type === "message" && e.message.role === "toolResult" && e.message.toolName === "killeros_task_list");
  pi.on("session_before_tree", () => cancelTree ? { cancel: true } : undefined);
  pi.registerCommand("probe-reload", { description: "Reload", handler: async (_args, ctx) => { await ctx.reload(); } });
  pi.registerCommand("probe-nav", { description: "Navigate to the first Task list", handler: async (args, ctx) => {
    cancelTree = args === "cancel";
    const result = await ctx.navigateTree(firstList(ctx).id);
    cancelTree = false;
    ctx.ui.notify("probe navigation cancelled=" + result.cancelled, "info");
  }});
}`,
      );
      const env: NodeJS.ProcessEnv = {
        HOME: directory,
        USERPROFILE: directory,
        APPDATA: directory,
        LOCALAPPDATA: directory,
        TEMP: directory,
        TMP: directory,
        PATH: nodeDirectory(),
        PI_CODING_AGENT_DIR: agent,
        PI_OFFLINE: "1",
        PI_SKIP_VERSION_CHECK: "1",
        PI_TELEMETRY: "0",
      };
      for (const key of ["SystemRoot", "WINDIR", "ComSpec", "PATHEXT"]) {
        const value = Object.entries(process.env).find(
          ([name]) => name.toLowerCase() === key.toLowerCase(),
        )?.[1];
        if (value !== undefined) env[key] = value;
      }
      yield* body({
        directory,
        agent,
        project,
        session: path.join(directory, "session.jsonl"),
        probe,
        env,
      });
      assert.deepEqual(faults, []);
    });
    const outcome = yield* Effect.exit(scenario);
    server.close();
    yield* Effect.promise(() => removeDirectoryEventually(directory));
    if (Exit.isFailure(outcome)) {
      const failure = Cause.squash(outcome.cause);
      throw failure instanceof Error ? failure : new Error(String(failure));
    }
  });
}

function piArgs(fixture: Fixture, mode: string[]): string[] {
  return [
    cli,
    ...mode,
    "--model",
    "task-list/local",
    "--thinking",
    "off",
    "--session",
    fixture.session,
    "--offline",
    "--approve",
    "--no-context-files",
    "--no-skills",
    "--no-prompt-templates",
    "--no-themes",
    "--no-mcp",
    "--no-extensions",
    "--extension",
    root,
    "--extension",
    fixture.probe,
  ];
}

function withTerminal(
  t: TestContext,
  options: { contextTokens?: number; autoCompaction?: boolean },
  body: (
    terminal: PiTerminalProcess,
    send: (
      text: string,
      until: (screen: string) => boolean,
    ) => Effect.Effect<string, never, never>,
    fixture: Fixture,
  ) => Effect.Effect<void, never, never>,
): Effect.Effect<void, never, never> {
  return Effect.gen(function* () {
    yield* withFixture(t, options, (fixture) =>
      Effect.gen(function* () {
        const terminal = new PiTerminalProcess({
          file: nodeExecutable(),
          args: piArgs(fixture, []),
          cwd: fixture.project,
          env: fixture.env,
          cols: 100,
          rows: 40,
        });
        const send = (
          text: string,
          until: (screen: string) => boolean,
        ): Effect.Effect<string, never, never> =>
          Effect.gen(function* () {
            const after = terminal.sequence;
            yield* Effect.promise(() =>
              terminal.submitEditorText(text, { signal: t.signal }),
            );
            return yield* Effect.promise(() =>
              terminal.waitForScreen(until, {
                signal: t.signal,
                after,
                timeoutMs: 30_000,
              }),
            );
          });
        yield* Effect.gen(function* () {
          yield* Effect.promise(() =>
            terminal.waitForScreen((screen) => screen.includes("❯"), {
              signal: t.signal,
              timeoutMs: 30_000,
            }),
          );
          yield* body(terminal, send, fixture);
        }).pipe(
          Effect.ensuring(
            Effect.promise(() => terminal.close({ force: true })),
          ),
        );
      }),
    );
  });
}

const showsV1 = (screen: string) =>
  screen.includes("Task list 0/3") && screen.includes("● Inspect the parser");
const showsV2 = (screen: string) =>
  screen.includes("Task list 1/3") &&
  screen.includes("✓ Inspect the parser") &&
  screen.includes("● Build the fix") &&
  screen.includes("○ Verify the release");

test(
  "a long Task list keeps the running step visible without truncation",
  { timeout: 120_000 },
  (t: TestContext) =>
    Effect.runPromise(
      Effect.gen(function* () {
        yield* withTerminal(t, {}, (_terminal, send) =>
          Effect.gen(function* () {
            const screen = yield* send(
              "TLLONG",
              (value) =>
                value.includes("Task list 11/12") &&
                value.includes("● Step 12") &&
                value.includes("… 4 earlier steps"),
            );
            assert.ok(screen.includes("Task list 11/12"), screen);
            assert.ok(screen.includes("● Step 12"), screen);
            assert.ok(screen.includes("… 4 earlier steps"), screen);
            assert.ok(!screen.includes("widget truncated"), screen);
          }),
        );
      }),
    ),
);

test(
  "a Task list step with newlines stays on one row",
  { timeout: 120_000 },
  (t: TestContext) =>
    Effect.runPromise(
      Effect.gen(function* () {
        yield* withTerminal(t, {}, (_terminal, send) =>
          Effect.gen(function* () {
            const screen = yield* send(
              "TLNEWLINE",
              (value) =>
                value
                  .split("\n")
                  .some((line) => line.includes("● First line Last line")) &&
                value
                  .split("\n")
                  .some((line) => line.includes("○ Following step")),
            );
            const lines = screen.split("\n");
            assert.ok(
              lines.some((line) => line.includes("● First line Last line")),
              screen,
            );
            assert.ok(
              lines.some((line) => line.includes("○ Following step")),
              screen,
            );
          }),
        );
      }),
    ),
);

test(
  "the transcript shows a collapsed Task list with its running step and explanation",
  { timeout: 120_000 },
  (t: TestContext) =>
    Effect.runPromise(
      Effect.gen(function* () {
        yield* withTerminal(t, {}, (_terminal, send) =>
          Effect.gen(function* () {
            const screen = yield* send(
              "TLEXPLAIN",
              (value) =>
                value.includes("Task list 1/3 · ● Build the fix") &&
                value.includes("Fix the parser before verification."),
            );
            assert.ok(
              screen.includes("Task list 1/3 · ● Build the fix"),
              screen,
            );
            assert.ok(
              screen.includes("Fix the parser before verification."),
              screen,
            );
          }),
        );
      }),
    ),
);

test(
  "a completed Task list stays in the transcript but leaves the widget after settlement and reload",
  { timeout: 120_000 },
  (t: TestContext) =>
    Effect.runPromise(
      Effect.gen(function* () {
        yield* withTerminal(t, {}, (_terminal, send) =>
          Effect.gen(function* () {
            const settled = yield* send(
              "TLBOTH",
              (screen) =>
                screen.includes("Task list 2/2 · all steps completed") &&
                !screen.includes("✓ Run the unit check") &&
                !screen.includes("✓ Run the lint check"),
            );
            assert.ok(
              settled.includes("Task list 2/2 · all steps completed"),
              settled,
            );
            assert.ok(!settled.includes("✓ Run the unit check"), settled);
            assert.ok(!settled.includes("✓ Run the lint check"), settled);
            assert.ok(
              !settled
                .split("\n")
                .some((line) => line.trim() === "Task list 2/2"),
              settled,
            );
            const reloaded = yield* send("/probe-reload", (screen) =>
              screen.includes("Reloaded keybindings"),
            );
            assert.ok(!reloaded.includes("✓ Run the unit check"), reloaded);
            assert.ok(!reloaded.includes("✓ Run the lint check"), reloaded);
            assert.ok(
              !reloaded
                .split("\n")
                .some((line) => line.trim() === "Task list 2/2"),
              reloaded,
            );
          }),
        );
      }),
    ),
);

test(
  "TUI shows the latest Task list above the editor and restores it after reload",
  { timeout: 120_000 },
  (t: TestContext) =>
    Effect.runPromise(
      Effect.gen(function* () {
        yield* withTerminal(t, {}, (_terminal, send) =>
          Effect.gen(function* () {
            yield* send("TL1", showsV1);
            yield* send("TL2", showsV2);
            const reloaded = yield* send(
              "/probe-reload",
              (screen) =>
                screen.includes("Reloaded keybindings") && showsV2(screen),
            );
            assert.ok(showsV2(reloaded), reloaded);
          }),
        );
      }),
    ),
);

test(
  "Committed navigation shows the Task list of the new branch",
  { timeout: 120_000 },
  (t: TestContext) =>
    Effect.runPromise(
      Effect.gen(function* () {
        yield* withTerminal(t, {}, (_terminal, send) =>
          Effect.gen(function* () {
            yield* send("TL1", showsV1);
            yield* send("TL2", showsV2);
            const screen = yield* send(
              "/probe-nav",
              (value) =>
                value.includes("probe navigation cancelled=false") &&
                showsV1(value),
            );
            assert.ok(!showsV2(screen), screen);
          }),
        );
      }),
    ),
);

test(
  "Cancelled navigation keeps the current Task list",
  { timeout: 120_000 },
  (t: TestContext) =>
    Effect.runPromise(
      Effect.gen(function* () {
        yield* withTerminal(t, {}, (_terminal, send) =>
          Effect.gen(function* () {
            yield* send("TL1", showsV1);
            yield* send("TL2", showsV2);
            const screen = yield* send("/probe-nav cancel", (value) =>
              value.includes("probe navigation cancelled=true"),
            );
            assert.ok(showsV2(screen), screen);
          }),
        );
      }),
    ),
);

test(
  "the Task list survives Automatic compaction and a later reload",
  { timeout: 120_000 },
  (t: TestContext) =>
    Effect.runPromise(
      Effect.gen(function* () {
        yield* withTerminal(
          t,
          { contextTokens: 90_000, autoCompaction: true },
          (_terminal, send, fixture) =>
            Effect.gen(function* () {
              yield* send("TL1", showsV1);
              yield* send(
                "TL2",
                (screen) =>
                  showsV2(screen) &&
                  screen.includes("Compacted from") &&
                  !screen.includes("Compacting context"),
              );
              const entries = SessionManager.open(fixture.session).getEntries();
              assert.ok(
                entries.some((entry) => entry.type === "compaction"),
                "Automatic compaction must have run",
              );
              const screen = yield* send(
                "/probe-reload",
                (value) =>
                  value.includes("Reloaded keybindings") && showsV2(value),
              );
              assert.ok(showsV2(screen), screen);
            }),
        );
      }),
    ),
);

test(
  "a Handoff starts the Linked session without the source Task list",
  { timeout: 120_000 },
  (t: TestContext) =>
    Effect.runPromise(
      Effect.gen(function* () {
        yield* withTerminal(t, {}, (_terminal, send) =>
          Effect.gen(function* () {
            yield* send("TL2", showsV2);
            const screen = yield* send("/handoff Continue the fix", (value) =>
              value.includes("Handoff ready in a new session"),
            );
            assert.ok(!screen.includes("Task list"), screen);
          }),
        );
      }),
    ),
);

test(
  "an invalid Task list is rejected to the model and keeps the saved list",
  { timeout: 120_000 },
  (t: TestContext) =>
    Effect.runPromise(
      Effect.gen(function* () {
        yield* withTerminal(t, {}, (_terminal, send, fixture) =>
          Effect.gen(function* () {
            yield* send("TL1", showsV1);
            yield* send("TLBAD", (screen) =>
              screen.includes("at most one step may be running"),
            );
            const results = SessionManager.open(fixture.session)
              .getBranch()
              .flatMap((entry) =>
                entry.type === "message" &&
                entry.message.role === "toolResult" &&
                entry.message.toolName === "killeros_task_list"
                  ? [entry.message]
                  : [],
              );
            assert.equal(results.length, 2);
            assert.equal(results[1]?.isError, true);
            assert.match(
              messageText(results[1]),
              /at most one step may be running/u,
            );
            const screen = yield* send(
              "/probe-reload",
              (value) =>
                value.includes("Reloaded keybindings") && showsV1(value),
            );
            assert.ok(showsV1(screen), screen);
          }),
        );
      }),
    ),
);

test(
  "RPC hosts receive Task list progress as a status and a full chat notice without a widget",
  { timeout: 120_000 },
  (t: TestContext) =>
    Effect.runPromise(
      Effect.gen(function* () {
        yield* withFixture(t, {}, (fixture) =>
          Effect.gen(function* () {
            const rpc = new PiRpcProcess({
              cliPath: cli,
              cwd: fixture.project,
              env: fixture.env,
              args: piArgs(fixture, ["--mode", "rpc"]).slice(1),
            });
            const statuses: unknown[] = [];
            const notices: unknown[] = [];
            let widgets = 0;
            const run = (
              message: string,
              done: (event: PiRpcRecord) => boolean,
            ) =>
              Effect.gen(function* () {
                const after = rpc.currentSequence;
                yield* Effect.promise(() =>
                  rpc.command("prompt", { message }, { signal: t.signal }),
                );
                let end: PiRpcRecord | undefined;
                yield* Effect.promise(() =>
                  rpc.waitFor(
                    (event) => {
                      if (
                        event.type === "extension_ui_request" &&
                        event.method === "setWidget"
                      )
                        widgets++;
                      if (
                        event.type === "extension_ui_request" &&
                        event.method === "notify"
                      )
                        notices.push(event.message);
                      if (
                        event.type === "extension_ui_request" &&
                        event.method === "setStatus" &&
                        event.statusKey === "killeros-task-list"
                      )
                        statuses.push(event.statusText);
                      if (
                        event.type === "tool_execution_end" &&
                        event.toolName === "killeros_task_list"
                      )
                        end = event;
                      return done(event);
                    },
                    { after, signal: t.signal, timeoutMs: 30_000 },
                  ),
                );
                assert.ok(end);
                return end;
              });
            const settled = (event: PiRpcRecord) =>
              event.type === "agent_settled";
            yield* Effect.gen(function* () {
              const end = yield* run("TL2", settled);
              assert.equal(end.isError, false);
              assert.ok(isRecord(end.result));
              assert.deepEqual(end.result.details, {
                steps: lists.TL2?.map((step, index) => ({
                  id: `step-${index + 1}`,
                  ...step,
                })),
              });
              assert.equal(
                statuses.at(-1),
                "Task list 1/3 · Running: Build the fix",
              );
              assert.deepEqual(notices, [
                `Task list 1/3 · Running: Build the fix${"\u3000".repeat(120)}\n├─ ✓ Inspect the parser\n├─ ● Build the fix\n└─ ○ Verify the release`,
              ]);

              for (const invisible of ["TLANSI", "TLZW"]) {
                const before = statuses.length;
                const blank = yield* run(invisible, settled);
                assert.equal(blank.isError, true, invisible);
                assert.match(
                  messageText(blank.result),
                  /every step needs visible text/u,
                );
                assert.equal(
                  statuses.length,
                  before,
                  `a rejected ${invisible} Task list must keep the current status`,
                );
                assert.equal(notices.length, 1, invisible);
              }

              const emoji = yield* run("TLEMOJI", settled);
              assert.equal(emoji.isError, false);
              assert.equal(
                statuses.at(-1),
                "Task list 0/1 · Running: \u{1F9D1}\u200d\u{1F4BB} Ship",
              );

              yield* run(
                "TLBOTH",
                (event) =>
                  event.type === "extension_ui_request" &&
                  event.method === "setStatus" &&
                  event.statusKey === "killeros-task-list" &&
                  event.statusText === undefined,
              );
              assert.deepEqual(statuses.slice(-2), [
                "Task list 2/2",
                undefined,
              ]);
              assert.equal(
                notices.at(-1),
                `Task list 2/2 · All steps completed${"\u3000".repeat(120)}\n├─ ✓ Run the unit check\n└─ ✓ Run the lint check`,
              );
              assert.equal(
                widgets,
                0,
                "RPC mode must not send a Task list widget",
              );
            }).pipe(Effect.ensuring(Effect.promise(() => rpc.close())));
          }),
        );
      }),
    ),
);

const taskListEnd = (
  rpc: PiRpcProcess,
  message: string,
  signal: AbortSignal,
): Effect.Effect<PiRpcRecord, never, never> =>
  Effect.gen(function* () {
    const after = rpc.currentSequence;
    yield* Effect.promise(() => rpc.command("prompt", { message }, { signal }));
    let end: PiRpcRecord | undefined;
    yield* Effect.promise(() =>
      rpc.waitFor(
        (event) => {
          if (
            event.type === "tool_execution_end" &&
            event.toolName === "killeros_task_list"
          )
            end = event;
          return event.type === "agent_settled";
        },
        { after, signal, timeoutMs: 30_000 },
      ),
    );
    assert.ok(end);
    assert.equal(end.isError, false);
    return end;
  });

test(
  "RPC tool result text names the running Task list step",
  { timeout: 120_000 },
  (t: TestContext) =>
    Effect.runPromise(
      Effect.gen(function* () {
        yield* withFixture(t, {}, (fixture) =>
          Effect.gen(function* () {
            const rpc = new PiRpcProcess({
              cliPath: cli,
              cwd: fixture.project,
              env: fixture.env,
              args: piArgs(fixture, ["--mode", "rpc"]).slice(1),
            });
            yield* Effect.gen(function* () {
              const end = yield* taskListEnd(rpc, "TL2", t.signal);
              assert.ok(isRecord(end.result));
              assert.match(
                messageText(end.result),
                /Task list updated: 1\/3 completed\. Running: "Build the fix"\./u,
              );
            }).pipe(Effect.ensuring(Effect.promise(() => rpc.close())));
          }),
        );
      }),
    ),
);

test(
  "the model receives value-based Task list guidance and may group completions",
  { timeout: 120_000 },
  (t: TestContext) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const requests: JsonObject[] = [];
        yield* withFixture(t, { requests }, (fixture) =>
          Effect.gen(function* () {
            const rpc = new PiRpcProcess({
              cliPath: cli,
              cwd: fixture.project,
              env: fixture.env,
              args: piArgs(fixture, ["--mode", "rpc"]).slice(1),
            });
            yield* Effect.gen(function* () {
              yield* taskListEnd(
                rpc,
                "TLPAIR Fix the typo in README.md and give me a Task list.",
                t.signal,
              );
              const end = yield* taskListEnd(
                rpc,
                "TLBOTH Both checks passed together.",
                t.signal,
              );
              assert.ok(isRecord(end.result));
              const details = end.result.details;
              assert.ok(isRecord(details) && Array.isArray(details.steps));
              assert.deepEqual(
                details.steps.map((step) =>
                  isRecord(step) ? step.status : "",
                ),
                ["completed", "completed"],
              );
            }).pipe(Effect.ensuring(Effect.promise(() => rpc.close())));
          }),
        );
        const request = requests.find((body) => Array.isArray(body.tools));
        assert.ok(request && Array.isArray(request.messages));
        const instructions = request.messages
          .filter((m) => isRecord(m) && m.role !== "user")
          .map(messageText)
          .join("\n");
        const tool = (request.tools as unknown[]).find(
          (entry) =>
            isRecord(entry) &&
            isRecord(entry.function) &&
            entry.function.name === "killeros_task_list",
        );
        assert.ok(isRecord(tool) && isRecord(tool.function));
        const guidance = `${instructions}\n${String(tool.function.description)}`;
        for (const policy of [
          /killeros_task_list when visible progress helps the user follow longer work or work with dependent phases/u,
          /Skip it for routine work, however many steps/u,
          /When the user asks for a Task list, use killeros_task_list even for short or simple work/u,
          /One update may mark several finished steps completed/u,
          /revise the remaining steps in killeros_task_list/u,
          /Mark a step completed only when it is finished; a failed check is not completed/u,
        ])
          assert.match(guidance, policy);
        for (const rejected of [
          /task.list[^\n]*\b(?:\d+|three|two|four) or more\b/iu,
          /as soon as it is done/iu,
          /instead of batching/iu,
        ])
          assert.doesNotMatch(guidance, rejected);
      }),
    ),
);
