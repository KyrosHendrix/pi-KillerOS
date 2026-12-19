import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { SessionManager } from "./support/PiModules.ts";
import { removeDirectoryEventually } from "./support/FileCleanup.ts";
import { nodeDirectory, nodeExecutable } from "./support/NodeRuntime.ts";
import { PiRpcProcess, type PiRpcRecord } from "./support/PiRpcProcess.ts";
import { PiTerminalProcess } from "./support/PiTerminalProcess.ts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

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
  TLSAVED: [
    { text: 'Read the "parser" module', status: "completed" },
    { text: "Patch the lexer\nand its caller", status: "running" },
    { text: "Publish the notes", status: "pending" },
  ],
  TLPENDING: [
    { text: "Draft the outline", status: "pending" },
    { text: "Review the outline", status: "pending" },
  ],
  TLREPLACE: [
    { text: "Measure the cache", status: "running" },
    { text: "Tune the cache", status: "pending" },
  ],
  TLCLEAR: [],
  TLHUGE: [{ text: "step ".repeat(99), status: "running" }],
  TLHUGECLEAR: [],
  TLBLANKS: [
    { text: "Inspect the parser", status: "pending" },
    { text: "\u001b[31m \u001b[0m", status: "pending" },
    { text: "\u200b", status: "pending" },
  ],
  TLRUNNING: [
    { text: "Inspect the parser", status: "running" },
    { text: "Build the fix", status: "pending" },
    { text: "Verify the release", status: "running" },
  ],
  TLBLANKRUNNING: [
    { text: "Inspect the parser", status: "running" },
    { text: "  ", status: "pending" },
    { text: "Verify the release", status: "running" },
  ],
};
const explanations: Record<string, string> = {
  TLSAVED: '  Keep "main" green.\nIgnore nothing.  ',
  TLEXPLAIN: "Fix the parser before verification.",
  TLHUGE: `because ${"why ".repeat(240)}explanation-end`,
  TLHUGECLEAR: `because ${"why ".repeat(240)}explanation-end`,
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

interface ScriptedCall {
  name: string;
  arguments: JsonObject;
  contextTokens?: number;
}
type Script = (body: JsonObject) => ScriptedCall | undefined;

function hasTools(body: JsonObject): boolean {
  return Array.isArray(body.tools) && body.tools.length > 0;
}

function usageOf(contextTokens: number): JsonObject {
  return {
    prompt_tokens: contextTokens - 1,
    completion_tokens: 1,
    total_tokens: contextTokens,
  };
}

function reply(
  body: JsonObject,
  contextTokens: number | undefined,
  script: Script | undefined,
): string {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const last: unknown = messages.at(-1);
  const all = messages.map(messageText).join("\n");
  const lastText = messageText(last);
  let delta: JsonObject = { content: "Work recorded." };
  let finish = "stop";
  let usage: JsonObject | undefined;
  const token =
    /\b(TL1|TL2|TLPAIR|TLBOTH|TLBAD|TLLONG|TLNEWLINE|TLANSI|TLZW|TLEMOJI|TLEXPLAIN|TLSAVED|TLPENDING|TLREPLACE|TLCLEAR|TLBLANKS|TLRUNNING|TLBLANKRUNNING|TLHUGE|TLHUGECLEAR)\b/u.exec(
      lastText,
    )?.[1];
  const scripted = hasTools(body) ? script?.(body) : undefined;
  if (scripted !== undefined) {
    delta = {
      tool_calls: [
        {
          index: 0,
          id: `scripted-${Date.now()}`,
          type: "function",
          function: {
            name: scripted.name,
            arguments: JSON.stringify(scripted.arguments),
          },
        },
      ],
    };
    finish = "tool_calls";
    if (scripted.contextTokens !== undefined)
      usage = usageOf(scripted.contextTokens);
  } else if (!hasTools(body))
    delta = {
      content: /continuation documents/u.test(all)
        ? handoffDocument
        : "Summary.",
    };
  else if (isRecord(last) && last.role === "tool") {
    if (contextTokens !== undefined && /\bTL2\b/u.test(all))
      usage = usageOf(contextTokens);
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

interface FixtureOptions {
  contextTokens?: number;
  autoCompaction?: boolean;
  piCompaction?: boolean;
  keepRecentTokens?: number;
  requests?: JsonObject[];
  script?: Script;
}

function withFixture(
  t: TestContext,
  options: FixtureOptions,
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
          response.end(reply(parsed, options.contextTokens, options.script));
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
          compaction: {
            enabled:
              options.autoCompaction === true || options.piCompaction === true,
            reserveTokens: 1_000,
            keepRecentTokens: options.keepRecentTokens ?? 1,
          },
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
  pi.registerCommand("probe-goto", { description: "Navigate to an entry", handler: async (args, ctx) => {
    await ctx.navigateTree(args);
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
  options: FixtureOptions,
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
  "collapsed Task list results stay within three rows and expand to the full text",
  { timeout: 120_000 },
  (t: TestContext) =>
    Effect.runPromise(
      withTerminal(t, {}, (terminal, send) =>
        Effect.gen(function* () {
          for (const [prompt, header] of [
            ["TLHUGE", "Task list 0/1 · ● step"],
            ["TLHUGECLEAR", "Task list cleared"],
          ] as const) {
            const collapsed = yield* send(
              prompt,
              (screen) =>
                screen.includes(header) && screen.includes("Work recorded."),
            );
            const rows = collapsed.split("\n").map((row) => row.trim());
            const start = rows.findIndex((row) => row.startsWith(header));
            if (prompt === "TLHUGE") assert.match(rows[start] ?? "", /…$/u);
            assert.match(rows[start + 1] ?? "", /^because why/u);
            assert.match(rows[start + 2] ?? "", /^why.*…$/u);
            assert.doesNotMatch(rows[start + 3] ?? "", /why/u);
            assert.ok(!collapsed.includes("explanation-end"), collapsed);
            const toggle = Effect.fnUntraced(function* (expanded: boolean) {
              const after = terminal.sequence;
              terminal.write("\x0f");
              yield* Effect.promise(() =>
                terminal.waitForScreen(
                  (screen) => screen.includes("explanation-end") === expanded,
                  { signal: t.signal, after, timeoutMs: 30_000 },
                ),
              );
            });
            yield* toggle(true);
            yield* toggle(false);
          }
        }),
      ),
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
            yield* send(
              "TLBAD",
              (screen) =>
                screen.includes("at most one step may be running") &&
                showsV1(screen),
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
            yield* send("TL2", showsV2);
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
                `☷ Tasks 1/3 · Build the fix${"\u3000".repeat(120)}\n✓ Inspect the parser\n◉ Build the fix\n○ Verify the release`,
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
                `☷ Tasks 2/2 · All steps completed${"\u3000".repeat(120)}\n✓ Run the unit check\n✓ Run the lint check`,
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
          /During a Goal turn, a killeros_task_list update never counts as the turn decision that killeros_goal_update records/u,
          /Task list steps are not Goal turns/u,
          /Outside a Goal turn, killeros_task_list needs no Goal update/u,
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

const savedLabel = "Saved Task list data";

function savedCopies(body: JsonObject | undefined): unknown[] {
  assert.ok(body && Array.isArray(body.messages));
  return body.messages
    .map(messageText)
    .filter((text) => text.startsWith(savedLabel))
    .map((text): unknown => JSON.parse(text.slice(text.indexOf("\n") + 1)));
}

function savedList(token: string): JsonObject {
  const explanation = explanations[token]?.trim();
  return {
    steps: (lists[token] ?? []).map((step, index) => ({
      id: `step-${index + 1}`,
      ...step,
    })),
    ...(explanation === undefined ? {} : { explanation }),
  };
}

function taskListResults(session: string) {
  const manager = SessionManager.open(session);
  const kept = new Set(manager.buildContextEntries().map((entry) => entry.id));
  return manager.getBranch().flatMap((entry) =>
    entry.type === "message" &&
    entry.message.role === "toolResult" &&
    entry.message.toolName === "killeros_task_list"
      ? [
          {
            callId: entry.message.toolCallId,
            isError: entry.message.isError,
            details: entry.message.details,
            kept: kept.has(entry.id),
          },
        ]
      : [],
  );
}

interface TaskListRpc {
  readonly events: PiRpcRecord[];
  readonly prompt: (
    message: string,
    done?: () => boolean,
  ) => Effect.Effect<readonly JsonObject[]>;
  readonly compact: Effect.Effect<void>;
  readonly command: (message: string) => Effect.Effect<void>;
}

const withRpc = Effect.fnUntraced(function* (
  fixture: Fixture,
  requests: JsonObject[],
  signal: AbortSignal,
  body: (rpc: TaskListRpc) => Effect.Effect<void>,
  extraArgs: readonly string[] = [],
) {
  const rpc = new PiRpcProcess({
    cliPath: cli,
    cwd: fixture.project,
    env: fixture.env,
    args: [...piArgs(fixture, ["--mode", "rpc"]).slice(1), ...extraArgs],
  });
  const events: PiRpcRecord[] = [];
  let cursor = 0;
  const collectUntil = Effect.fnUntraced(function* (
    done: (event: PiRpcRecord) => boolean,
  ) {
    const stored = yield* Effect.promise(() =>
      rpc.waitForRecord(
        (event) => {
          events.push(event);
          return done(event);
        },
        { after: cursor, signal, timeoutMs: 30_000 },
      ),
    );
    cursor = stored.sequence;
    rpc.acknowledge(cursor);
  });
  yield* body({
    events,
    prompt: Effect.fnUntraced(function* (message, done = () => true) {
      const before = requests.length;
      yield* Effect.promise(() =>
        rpc.command("prompt", { message }, { signal }),
      );
      yield* collectUntil((event) => event.type === "agent_settled" && done());
      return requests.slice(before).filter(hasTools);
    }),
    compact: Effect.gen(function* () {
      yield* Effect.promise(() => rpc.command("compact", {}, { signal }));
      yield* collectUntil((event) => event.type === "compaction_end");
    }),
    command: Effect.fnUntraced(function* (message) {
      yield* Effect.promise(() =>
        rpc.command("prompt", { message }, { signal, timeoutMs: 30_000 }),
      );
    }),
  }).pipe(Effect.ensuring(Effect.promise(() => rpc.close())));
});

function rpcScenario(
  name: string,
  options: Omit<FixtureOptions, "requests">,
  body: (
    rpc: TaskListRpc,
    fixture: Fixture,
    requests: JsonObject[],
    signal: AbortSignal,
  ) => Effect.Effect<void>,
  after: (
    fixture: Fixture,
    requests: JsonObject[],
    signal: AbortSignal,
  ) => Effect.Effect<void> = () => Effect.void,
): void {
  test(name, { timeout: 120_000 }, (t: TestContext) => {
    const requests: JsonObject[] = [];
    return Effect.runPromise(
      withFixture(t, { ...options, requests }, (fixture) =>
        Effect.gen(function* () {
          yield* withRpc(fixture, requests, t.signal, (rpc) =>
            body(rpc, fixture, requests, t.signal),
          );
          yield* after(fixture, requests, t.signal);
        }),
      ),
    );
  });
}

function taskListNotices(events: readonly PiRpcRecord[]): number {
  return events.filter(
    (event) =>
      event.type === "extension_ui_request" &&
      event.method === "notify" &&
      String(event.message).startsWith("☷ Tasks"),
  ).length;
}

function assertLostResultCopied(
  body: JsonObject | undefined,
  session: string,
  token: string,
): void {
  const accepted = taskListResults(session)
    .filter((result) => !result.isError)
    .at(-1);
  assert.ok(accepted);
  assert.equal(accepted.kept, false, "compaction must drop the result");
  assert.deepEqual(accepted.details, savedList(token));
  assert.deepEqual(savedCopies(body), [accepted.details]);
  assert.ok(!JSON.stringify(body).includes(accepted.callId));
}

rpcScenario(
  "Automatic compaction keeps the unfinished Task list in the Continuation and later requests",
  {
    autoCompaction: true,
    script: (body) => {
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const last: unknown = messages.at(-1);
      return isRecord(last) &&
        last.role === "tool" &&
        messageText(last).startsWith("Task list updated")
        ? {
            name: "read",
            arguments: { path: "missing.txt" },
            contextTokens: 90_000,
          }
        : undefined;
    },
  },
  (rpc, fixture, requests) =>
    Effect.gen(function* () {
      yield* rpc.prompt("TLSAVED", () => requests.filter(hasTools).length >= 3);
      const [, beforeCompaction, continuation, ...rest] =
        requests.filter(hasTools);
      assert.deepEqual(rest, []);
      assert.deepEqual(savedCopies(beforeCompaction), []);
      assert.match(
        JSON.stringify(continuation),
        /Continue the interrupted task/u,
      );
      assertLostResultCopied(continuation, fixture.session, "TLSAVED");
      const [later] = yield* rpc.prompt("Carry on.");
      assertLostResultCopied(later, fixture.session, "TLSAVED");

      assert.equal(taskListNotices(rpc.events), 1);
      assert.ok(!JSON.stringify(rpc.events).includes(savedLabel));
      assert.ok(
        !JSON.stringify(
          SessionManager.open(fixture.session).getEntries(),
        ).includes(savedLabel),
      );
    }),
);

rpcScenario(
  "a Goal Continuation after compaction keeps the Task list, Goal, and Personal instructions",
  {
    autoCompaction: true,
    script: (body) => {
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const results = messages
        .filter((message) => isRecord(message) && message.role === "tool")
        .map(messageText);
      if (savedCopies(body).length > 0)
        return results.some((text) => /complete/iu.test(text))
          ? undefined
          : {
              name: "killeros_goal_update",
              arguments: { status: "complete", evidence: "Notes published." },
            };
      if (results.length === 0)
        return {
          name: "killeros_task_list",
          arguments: {
            steps: lists.TLSAVED,
            explanation: explanations.TLSAVED,
          },
        };
      return results.length === 1
        ? {
            name: "killeros_goal_update",
            arguments: {
              status: "continue",
              evidence: "The parser was read.",
              nextAction: "Patch the lexer.",
            },
            contextTokens: 90_000,
          }
        : undefined;
    },
  },
  (rpc, fixture, requests) =>
    Effect.gen(function* () {
      writeFileSync(
        path.join(fixture.project, "AGENTS.local.md"),
        "Prefer concise tradeoff explanations.",
      );
      yield* rpc.prompt("/goal Publish the parser notes", () =>
        SessionManager.open(fixture.session)
          .getBranch()
          .some((entry) => JSON.stringify(entry).includes("Notes published.")),
      );
      const restored = requests
        .filter(hasTools)
        .filter((body) => JSON.stringify(body.messages).includes("Summary."));
      assert.ok(restored.length > 0);
      for (const body of restored) {
        assertLostResultCopied(body, fixture.session, "TLSAVED");
        const messages = Array.isArray(body.messages) ? body.messages : [];
        const system = messages
          .filter((message) => isRecord(message) && message.role === "system")
          .map(messageText)
          .join("\n");
        assert.match(system, /Publish the parser notes/u);
        assert.match(system, /Prefer concise tradeoff explanations\./u);
      }
    }),
);

rpcScenario(
  "Pi compaction keeps the unfinished Task list",
  { piCompaction: true, contextTokens: 99_500 },
  (rpc, fixture) =>
    Effect.gen(function* () {
      yield* rpc.prompt("TL2");
      const [later] = yield* rpc.prompt("Carry on.");
      assertLostResultCopied(later, fixture.session, "TL2");
    }),
);

rpcScenario(
  "a pending Task list without an explanation survives Manual compaction and reopening, but not tool exclusion",
  {},
  (rpc) =>
    Effect.gen(function* () {
      const initial = yield* rpc.prompt("Hello.");
      const open = yield* rpc.prompt("TLPENDING");
      for (const body of [...initial, ...open])
        assert.deepEqual(savedCopies(body), []);
      yield* rpc.compact;
    }),
  (fixture, requests, signal) =>
    Effect.gen(function* () {
      yield* withRpc(fixture, requests, signal, (rpc) =>
        Effect.gen(function* () {
          const [reopened] = yield* rpc.prompt("Carry on.");
          assertLostResultCopied(reopened, fixture.session, "TLPENDING");
        }),
      );
      yield* withRpc(
        fixture,
        requests,
        signal,
        (rpc) =>
          Effect.gen(function* () {
            const [excluded] = yield* rpc.prompt("Carry on.");
            assert.deepEqual(savedCopies(excluded), []);
            assert.doesNotMatch(
              JSON.stringify(excluded),
              /killeros_task_list|Task list steps are not Goal turns/u,
            );
          }),
        ["--exclude-tools", "killeros_task_list"],
      );
    }),
);

rpcScenario(
  "compaction that keeps the latest Task list result adds no saved copy",
  { keepRecentTokens: 200 },
  (rpc, fixture) =>
    Effect.gen(function* () {
      yield* rpc.prompt("TLSAVED");
      yield* rpc.prompt(`TLREPLACE ${"Recent detail. ".repeat(100)}`);
      yield* rpc.compact;
      assert.deepEqual(
        taskListResults(fixture.session).map((result) => result.kept),
        [false, true],
      );
      const [later] = yield* rpc.prompt("Carry on.");
      assert.deepEqual(savedCopies(later), []);
    }),
);

rpcScenario(
  "a rejected update keeps the saved copy and an accepted one replaces it on the next call",
  {},
  (rpc, fixture) =>
    Effect.gen(function* () {
      yield* rpc.prompt("TLSAVED");
      yield* rpc.compact;
      for (const body of yield* rpc.prompt("TLBAD"))
        assertLostResultCopied(body, fixture.session, "TLSAVED");
      const rejected = taskListResults(fixture.session).at(-1);
      assert.equal(rejected?.isError, true);
      assert.equal(rejected.kept, true);

      const replacing = yield* rpc.prompt("TLREPLACE");
      assert.deepEqual(replacing.map(savedCopies), [
        [savedList("TLSAVED")],
        [],
      ]);
      yield* rpc.compact;
      const [later] = yield* rpc.prompt("Carry on.");
      assertLostResultCopied(later, fixture.session, "TLREPLACE");
    }),
);

rpcScenario(
  "an unreadable latest Task list result adds no older saved copy",
  {},
  (rpc) => Effect.asVoid(rpc.prompt("TLSAVED")),
  (fixture, requests, signal) =>
    Effect.gen(function* () {
      yield* Effect.sync(() =>
        SessionManager.open(fixture.session).appendMessage({
          role: "toolResult",
          toolCallId: "unreadable",
          toolName: "killeros_task_list",
          content: [{ type: "text", text: "Task list updated." }],
          details: { steps: "unreadable" },
          isError: false,
          timestamp: Date.now(),
        }),
      );
      yield* withRpc(fixture, requests, signal, (rpc) =>
        Effect.gen(function* () {
          yield* rpc.prompt("Hello.");
          yield* rpc.compact;
          assert.deepEqual(
            taskListResults(fixture.session).map((result) => result.kept),
            [false, false],
          );
          const [later] = yield* rpc.prompt("Carry on.");
          assert.deepEqual(savedCopies(later), []);
        }),
      );
    }),
);

for (const [outcome, token] of [
  ["completed", "TLBOTH"],
  ["cleared", "TLCLEAR"],
] as const)
  rpcScenario(
    `a ${outcome} Task list adds no saved copy after compaction`,
    {},
    (rpc, fixture) =>
      Effect.gen(function* () {
        yield* rpc.prompt("TLSAVED");
        yield* rpc.prompt(token);
        yield* rpc.compact;
        assert.deepEqual(
          taskListResults(fixture.session).map((result) => result.kept),
          [false, false],
        );
        const [later] = yield* rpc.prompt("Carry on.");
        assert.deepEqual(savedCopies(later), []);
      }),
  );

rpcScenario(
  "the saved copy follows Committed navigation between sibling branches",
  {},
  (rpc, fixture) =>
    Effect.gen(function* () {
      yield* rpc.prompt("Hello.");
      const fork = SessionManager.open(fixture.session).getLeafId();
      yield* rpc.prompt("TLSAVED");
      yield* rpc.compact;
      yield* rpc.prompt("Carry on.");
      const compacted = SessionManager.open(fixture.session).getLeafId();

      yield* rpc.command(`/probe-goto ${fork}`);
      const [sibling] = yield* rpc.prompt("Work on the sibling.");
      assert.ok(JSON.stringify(sibling).includes("Hello."));
      assert.deepEqual(savedCopies(sibling), []);

      yield* rpc.command(`/probe-goto ${compacted}`);
      const [returned] = yield* rpc.prompt("Back on the first branch.");
      assertLostResultCopied(returned, fixture.session, "TLSAVED");
    }),
);

rpcScenario(
  "a Handoff after compaction leaves out the saved copy",
  {},
  (rpc, _fixture, requests) =>
    Effect.gen(function* () {
      yield* rpc.prompt("TLSAVED");
      yield* rpc.compact;
      const before = requests.length;
      yield* rpc.command("/handoff Continue the fix");
      const handoff = requests.slice(before);
      assert.equal(handoff.length, 1);
      assert.match(JSON.stringify(handoff), /continuation documents/u);
      assert.ok(!JSON.stringify(handoff).includes(savedLabel));
    }),
);

rpcScenario(
  "a rejected Task list names every offending step and keeps the saved list",
  {},
  (rpc, fixture) =>
    Effect.gen(function* () {
      yield* rpc.prompt("TLPAIR");
      const taskListSignals = () =>
        rpc.events.filter(
          (event) =>
            event.type === "extension_ui_request" &&
            (event.statusKey === "killeros-task-list" ||
              event.method === "notify"),
        );
      const before = taskListSignals();
      for (const [token, phrase, positions] of [
        ["TLBLANKS", "every step needs visible text", "2, 3"],
        ["TLRUNNING", "at most one step may be running", "1, 3"],
        ["TLBLANKRUNNING", "every step needs visible text", "2"],
      ] as const) {
        const [, afterRejection] = yield* rpc.prompt(token);
        assert.ok(afterRejection && Array.isArray(afterRejection.messages));
        const received = messageText(afterRejection.messages.at(-1));
        assert.ok(received.includes(phrase), received);
        assert.equal(received.match(/\d+(?:, \d+)*/u)?.[0], positions);
        assert.equal(
          received.includes("at most one step may be running"),
          token === "TLRUNNING",
        );
        assert.match(received, /saved Task list was unchanged/u);
        assert.match(received, /send the whole list again/u);
        assert.ok(!received.includes("Inspect the parser"));
        const result = taskListResults(fixture.session).at(-1);
        assert.equal(result?.isError, true);
        assert.ok(!isRecord(result.details) || !("steps" in result.details));
        assert.deepEqual(taskListSignals(), before);
      }
    }),
  (fixture, requests, signal) =>
    withRpc(fixture, requests, signal, (rpc) =>
      Effect.gen(function* () {
        yield* rpc.prompt("Carry on.");
        const statuses = () =>
          rpc.events
            .filter((event) => event.statusKey === "killeros-task-list")
            .map((event) => event.statusText);
        assert.deepEqual(statuses(), [
          "Task list 0/2 · Running: Run the unit check",
        ]);
        yield* rpc.prompt("TLREPLACE");
        assert.equal(
          statuses().at(-1),
          "Task list 0/2 · Running: Measure the cache",
        );
      }),
    ),
);
