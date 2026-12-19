import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  watch,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { SessionManager } from "./support/PiModules.ts";
import { visibleWidth } from "@earendil-works/pi-tui";
import { removeDirectoryEventually } from "./support/FileCleanup.ts";
import { shareLaunchCaches } from "./support/LaunchCaches.ts";
import { nodeDirectory, nodeExecutable } from "./support/NodeRuntime.ts";
import { PiRpcProcess } from "./support/PiRpcProcess.ts";
import { PiTerminalProcess } from "./support/PiTerminalProcess.ts";
import { throwScenarioFailure } from "./support/ScenarioFailure.ts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));
const cliPath = path.join(
  repositoryRoot,
  "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
);
const piManifest: unknown = JSON.parse(
  readFileSync(
    path.join(
      repositoryRoot,
      "node_modules/@earendil-works/pi-coding-agent/package.json",
    ),
    "utf8",
  ),
);
assert.ok(
  typeof piManifest === "object" &&
    piManifest !== null &&
    "version" in piManifest &&
    typeof piManifest.version === "string",
);
const piVersion = piManifest.version;
const enter = "\x1b[13u";
const hostileModelName = " \x1b[31mModel\x1b[0m\n Name\0 ";

type RecordValue = Record<string, unknown>;
type ToolStep = {
  kind: "tool";
  outputTokens?: number;
  holdMs?: number;
  responseModel?: string;
} & (
  | { command: string; toolName?: "bash" | "powershell" }
  | { toolName: "killeros_goal_update"; decision: RecordValue }
);
type Step =
  | {
      kind: "text";
      content: string;
      outputTokens?: number;
      inputTokens?: number;
      holdMs?: number;
      holdUntil?: Promise<void>;
      responseModel?: string;
      reasoningTokens?: number;
      reasoningContent?: string;
      finishReason?: "stop" | "length" | "tool_calls";
    }
  | ToolStep
  | { kind: "fail" };

class ReceiptProvider {
  readonly requests: RecordValue[] = [];
  private readonly faults: unknown[] = [];
  private readonly server: Server;
  private readonly steps: Step[] = [];

  constructor() {
    const requests = this.requests;
    const steps = this.steps;
    const faults = this.faults;
    this.server = createServer((request, response) => {
      void Effect.runPromise(
        Effect.gen(function* () {
          const chunks: Buffer[] = [];
          let size = 0;
          yield* Effect.promise(async () => {
            for await (const chunk of request) {
              assert.ok(
                chunk instanceof Uint8Array,
                "Provider fixture received a non-byte chunk",
              );
              size += chunk.length;
              assert.ok(
                size < 1_048_576,
                "Provider fixture request exceeded 1 MiB",
              );
              chunks.push(Buffer.from(chunk));
            }
          });
          assert.equal(
            request.url,
            "/v1/chat/completions",
            "Receipt fixture only serves the completions endpoint",
          );
          assert.equal(request.method, "POST");
          const body: unknown = JSON.parse(
            Buffer.concat(chunks).toString("utf8"),
          );
          assert.ok(
            typeof body === "object" && body !== null && "model" in body,
          );
          requests.push(body);
          const step = steps.shift();
          if (step === undefined)
            throw new Error(`Unexpected provider request ${requests.length}`);
          const socket = response.socket;
          if (socket === null)
            throw new Error("Receipt fixture lost the response socket");
          if (step.kind === "fail") {
            response.writeHead(500, { connection: "close" });
            response.end("Receipt fixture controlled failure");
            return;
          }
          const holdMs = step.holdMs;
          const output =
            step.kind === "text"
              ? (step.outputTokens ?? 40)
              : step.outputTokens;
          const responseModel = step.responseModel ?? "receipt-model";
          response.writeHead(200, {
            "content-type": "text/event-stream",
            connection: "close",
          });
          const index = requests.length;
          if (step.kind === "tool") {
            const argumentsValue =
              "command" in step ? { command: step.command } : step.decision;
            const call = {
              index: 0,
              id: `receipt-call-${index}`,
              type: "function",
              function: {
                name: step.toolName ?? "bash",
                arguments: JSON.stringify(argumentsValue),
              },
            };
            response.write(
              `data: ${JSON.stringify({ id: `receipt-${index}`, model: responseModel, choices: [{ index: 0, delta: { tool_calls: [call] }, finish_reason: null }] })}\n\n`,
            );
            response.write(
              `data: ${JSON.stringify({ id: `receipt-${index}`, model: responseModel, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`,
            );
          } else {
            const delta =
              step.reasoningContent === undefined
                ? { content: step.content }
                : { reasoning_content: step.reasoningContent };
            response.write(
              `data: ${JSON.stringify({ id: `receipt-${index}`, model: responseModel, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`,
            );
          }
          if (step.kind === "text") {
            const holdUntil = step.holdUntil;
            if (holdUntil !== undefined) yield* Effect.promise(() => holdUntil);
          }
          if (socket.destroyed) return;
          if (holdMs !== undefined) {
            yield* Effect.promise(
              () =>
                new Promise<void>((resolve) => {
                  const timer = setTimeout(finish, holdMs);
                  function finish(): void {
                    clearTimeout(timer);
                    response.off("close", finish);
                    resolve();
                  }
                  response.once("close", finish);
                }),
            );
            if (socket.destroyed) return;
          }
          const input = step.kind === "text" ? (step.inputTokens ?? 900) : 900;
          const details =
            step.kind === "text" && step.reasoningTokens !== undefined
              ? {
                  completion_tokens_details: {
                    reasoning_tokens: step.reasoningTokens,
                  },
                }
              : {};
          const usage =
            output === undefined
              ? {}
              : {
                  usage: {
                    prompt_tokens: input,
                    completion_tokens: output,
                    total_tokens: input + output,
                    ...details,
                  },
                };
          const finishReason =
            step.kind === "text" ? (step.finishReason ?? "stop") : "tool_calls";
          response.end(
            `data: ${JSON.stringify({ id: `receipt-${index}`, model: responseModel, choices: [{ index: 0, delta: {}, finish_reason: finishReason }], ...usage })}\n\ndata: [DONE]\n\n`,
          );
        }),
      ).catch((error: unknown) => {
        faults.push(error);
        if (!response.destroyed && !response.writableEnded) {
          response.writeHead(500, { connection: "close" });
          response.end("Receipt fixture rejected request");
        }
      });
    });
    this.server.requestTimeout = 20_000;
    this.server.headersTimeout = 10_000;
  }

  get errors(): unknown[] {
    return this.faults;
  }

  plan(...steps: Step[]): void {
    this.steps.push(...steps);
  }

  listen(): Effect.Effect<number> {
    return Effect.promise(
      () =>
        new Promise<number>((resolve, reject) => {
          this.server.once("error", reject);
          this.server.listen(0, "127.0.0.1", () => {
            const address = this.server.address();
            if (address && typeof address !== "string") resolve(address.port);
            else reject(new Error("Receipt fixture did not report a port"));
          });
        }),
    );
  }

  close(): Effect.Effect<void> {
    const server = this.server;
    return Effect.gen(function* () {
      if (!server.listening) return;
      yield* Effect.promise(
        () =>
          new Promise<void>((resolve, reject) => {
            server.close((error) => (error ? reject(error) : resolve()));
            server.closeAllConnections();
          }),
      );
    });
  }
}

type Family = {
  directory: string;
  project: string;
  agent: string;
  temporary: string;
  env: NodeJS.ProcessEnv;
};

function createFamily(name: string): Family {
  const directory = realpathSync.native(
    mkdtempSync(
      path.join(realpathSync.native(os.tmpdir()), `killeros-receipts-${name}-`),
    ),
  );
  const project = path.join(directory, "project");
  const agent = path.join(directory, "agent");
  const temporary = path.join(directory, "tmp");
  for (const folder of [project, agent, temporary]) mkdirSync(folder);
  const env: NodeJS.ProcessEnv = {
    HOME: directory,
    USERPROFILE: directory,
    TEMP: temporary,
    TMP: temporary,
    PATH: process.env.PATH ?? "",
    PI_CODING_AGENT_DIR: agent,
    PI_OFFLINE: "1",
    PI_SKIP_VERSION_CHECK: "1",
    PI_TELEMETRY: "0",
  };
  for (const key of ["SystemRoot", "WINDIR", "ComSpec", "PATHEXT"]) {
    const value = Object.entries(process.env).find(
      ([entry]) => entry.toLowerCase() === key.toLowerCase(),
    )?.[1];
    if (value !== undefined) env[key] = value;
  }
  const bin = path.join(directory, "check-bin");
  mkdirSync(bin);
  writeFileSync(
    path.join(bin, "npm"),
    "#!/bin/sh\n[ \"$1\" = test ] || exit 1\nprintf 'one\\ntwo\\n' > checked.txt\n",
  );
  env.PATH = [bin, nodeDirectory(), env.PATH].join(path.delimiter);
  return { directory, project, agent, temporary, env };
}

function initProject(project: string): void {
  mkdirSync(project, { recursive: true });
  assert.deepEqual(
    readdirSync(project),
    [],
    "The receipt project must be empty",
  );
  writeFileSync(
    path.join(project, "package.json"),
    JSON.stringify({ name: "receipt-fixture", private: true }),
  );
}

let receiptShellPathCache: string | undefined;

function receiptShellPath(): string {
  if (receiptShellPathCache !== undefined) return receiptShellPathCache;
  for (const entry of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!entry) continue;
    const gitExecutable = path.join(entry, "git.exe");
    if (!existsSync(gitExecutable)) continue;
    const execPath = execFileSync(gitExecutable, ["--exec-path"], {
      encoding: "utf8",
      timeout: 10_000,
    }).trim();
    const shellPath = path.resolve(execPath, "../../..", "bin/bash.exe");
    if (!existsSync(shellPath)) continue;
    receiptShellPathCache = shellPath;
    return shellPath;
  }
  assert.fail("Cannot locate Git for Windows bash for receipt fixtures");
}

function writeProviderConfig(
  agent: string,
  port: number,
  displayName = "receipt model",
): void {
  writeFileSync(
    path.join(agent, "settings.json"),
    JSON.stringify({
      tuiMode: "fullscreen",
      cacheWarming: "off",
      shellPath: receiptShellPath(),
      compaction: { enabled: false },
      retry: { enabled: false },
      defaultThinkingLevel: "off",
    }),
  );
  writeFileSync(
    path.join(agent, "models.json"),
    JSON.stringify({
      providers: {
        "receipts-local": {
          baseUrl: `http://127.0.0.1:${port}/v1`,
          api: "openai-completions",
          apiKey: "receipts-fixture-only",
          models: [
            {
              id: "receipt-model",
              name: displayName,
              reasoning: false,
              input: ["text"],
              contextWindow: 200_000,
              maxTokens: 2_000,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            },
          ],
        },
      },
    }),
  );
}

type WorkedForEntry = { customType: string; data: RecordValue };

function workedForEntries(sessionFile: string): WorkedForEntry[] {
  const entries: WorkedForEntry[] = [];
  for (const line of readFileSync(sessionFile, "utf8").split(/\r?\n/u)) {
    if (!line) continue;
    const parsed: unknown = JSON.parse(line);
    assert.ok(typeof parsed === "object" && parsed !== null);
    if (
      (parsed as RecordValue).type === "custom" &&
      (parsed as RecordValue).customType === "killeros-worked-for"
    ) {
      const data = (parsed as RecordValue).data;
      assert.ok(typeof data === "object" && data !== null);
      entries.push({
        customType: "killeros-worked-for",
        data: data as RecordValue,
      });
    }
  }
  return entries;
}

function receiptObserver(
  directory: string,
  captureTimings = false,
): { extension: string; events: string; timings: string } {
  const events = path.join(directory, "settlements.jsonl");
  const timings = path.join(directory, "timings.jsonl");
  const extension = path.join(directory, "receipt-observer.mjs");
  writeFileSync(events, "");
  writeFileSync(timings, "");
  writeFileSync(
    extension,
    `import { appendFileSync } from "node:fs";
${
  captureTimings
    ? `import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Type } from ${JSON.stringify(import.meta.resolve("typebox"))};`
    : ""
}
export default function(pi) {
  ${
    captureTimings
      ? `
  pi.registerTool({
    name: "powershell", label: "PowerShell", description: "Execute an owned fixture check through Windows PowerShell",
    parameters: Type.Object({ command: Type.String() }),
    execute: async (_id, args, signal) => {
      const result = await promisify(execFile)("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", args.command],
        { signal, timeout: 15000, maxBuffer: 1048576 });
      return { content: [{ type: "text", text: result.stdout || "PowerShell check completed" }], details: {} };
    },
  });
  for (const name of ["agent_start", "message_start", "message_end", "agent_settled"]) {
    pi.on(name, (event, ctx) => appendFileSync(${JSON.stringify(timings)}, JSON.stringify({
      event: name, at: Date.now(), role: event.message?.role, output: event.message?.usage?.output,
      model: event.message?.responseModel ?? event.message?.model,
      receiptCount: name === "agent_start" ? ctx.sessionManager.getEntries().filter(entry =>
        entry.type === "custom" && entry.customType === "killeros-worked-for").length : undefined
    }) + "\\n"));
  }
  pi.on("agent_before_settle", async () => { await new Promise(resolve => setTimeout(resolve, 350)); });
  `
      : ""
  }
  pi.registerCommand("receipt-frame", {
    description: "Acknowledge the native terminal width for receipt inspection",
    handler: async (args, ctx) => ctx.ui.notify("Receipt frame " + args + ": " + process.stdout.columns, "info"),
  });
  pi.on("agent_settled", (event, ctx) => {
    appendFileSync(${JSON.stringify(events)}, JSON.stringify({
      aborted: event.aborted, idle: ctx.isIdle(), pending: ctx.hasPendingMessages()
    }) + "\\n");
  });
}
`,
  );
  return { extension, events, timings };
}

const waitForReceiptSettlement = Effect.fnUntraced(function* (
  events: string,
  count: number,
  signal: AbortSignal,
  timeoutMs: number = 30_000,
) {
  return yield* Effect.promise(
    () =>
      new Promise<void>((resolve, reject) => {
        const finish = (error?: unknown): void => {
          clearTimeout(timer);
          watcher.close();
          signal.removeEventListener("abort", abort);
          if (error !== undefined)
            reject(
              error instanceof Error
                ? error
                : new Error("Receipt settlement observation failed", {
                    cause: error,
                  }),
            );
          else resolve();
        };
        const check = (): void => {
          try {
            const lines = readFileSync(events, "utf8")
              .trim()
              .split(/\r?\n/u)
              .filter(Boolean);
            if (lines.length < count) return;
            assert.equal(
              lines.length,
              count,
              "Each submitted run settles exactly once",
            );
            const event = record(
              JSON.parse(lines[count - 1] ?? "null"),
              "native settlement",
            );
            assert.equal(
              event.idle,
              true,
              "Native settlement must report idle",
            );
            assert.equal(
              event.pending,
              false,
              "Native settlement must have no pending messages",
            );
            finish();
          } catch (error) {
            finish(error);
          }
        };
        const abort = (): void =>
          finish(signal.reason ?? new Error("Settlement observation aborted"));
        const timer = setTimeout(
          () => finish(new Error(`Missing native settlement ${count}`)),
          timeoutMs,
        );
        const watcher = watch(events, check);
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
        else check();
      }),
  );
});
function seededReceipts(): RecordValue[] {
  return [
    ...[0, 999, 8_999, 60_000, 125_999, 3_600_000, 4_379_999].map(
      (milliseconds) => ({ version: 1, milliseconds }),
    ),
    { version: 2, milliseconds: 18_000, outcome: "stopped" },
    { version: 3, milliseconds: 18_000, outcome: "done", tokens: 54_000 },
    {
      version: 4,
      milliseconds: 84_000,
      outcome: "done",
      tokens: 18_200,
      outputTokens: 367,
      decodeMilliseconds: 5_000,
      model: hostileModelName,
      changes: {
        state: "available",
        totalFiles: 3,
        additions: 84,
        deletions: 21,
        files: [
          {
            kind: "modified",
            path: "src/worked-for.ts",
            additions: 46,
            deletions: 12,
          },
          {
            kind: "renamed",
            path: "test/Receipt.test.ts",
            previousPath: "test/Old.test.ts",
            additions: 35,
            deletions: 9,
          },
          {
            kind: "added",
            path: "docs/implemented/change-receipts.md",
            additions: 3,
            deletions: 0,
          },
        ],
        omittedFiles: 0,
      },
      checks: [
        { label: "npm test", outcome: "passed" },
        { label: "npm run check", outcome: "passed" },
      ],
      omittedChecks: { passed: 0, failed: 0 },
    },
    {
      version: 4,
      milliseconds: 1.5,
      outcome: "done",
      tokens: 1,
      changes: {
        state: "available",
        totalFiles: 0,
        additions: 0,
        deletions: 0,
        files: [],
        omittedFiles: 0,
      },
      checks: [],
      omittedChecks: { passed: 0, failed: 0 },
    },
  ];
}

function seedSession(
  project: string,
  receipts: unknown[] = seededReceipts(),
): string {
  const session = SessionManager.create(
    project,
    path.join(path.dirname(project), "sessions"),
  );
  session.appendModelChange("receipts-local", "receipt-model");
  session.appendThinkingLevelChange("off");
  session.appendMessage({
    role: "user",
    content: "Seed the receipt history.",
    timestamp: Date.now(),
  });
  session.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "Seeded history response." }],
    api: "openai-completions",
    provider: "receipts-local",
    model: "receipt-model",
    stopReason: "stop",
    usage: {
      input: 900,
      output: 40,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 940,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    timestamp: Date.now(),
  });
  for (const data of receipts)
    session.appendCustomEntry("killeros-worked-for", data);
  const file = session.getSessionFile();
  assert.ok(typeof file === "string");
  return file;
}

test(
  "real Pi validates saved receipt telemetry and corruption",
  { timeout: 120_000 },
  (t: TestContext) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const family = createFamily("saved-validation");
        let terminal: PiTerminalProcess | undefined;
        let failure: unknown;
        const cleanupFailures: unknown[] = [];
        const body = Effect.gen(function* () {
          initProject(family.project);
          writeProviderConfig(family.agent, 1);
          const valid = {
            version: 4,
            milliseconds: 1_000,
            outcome: "done",
            tokens: 1,
            model: "\x1b[31mModel\x1b[0m\n Name\0",
            outputTokens: 367,
            decodeMilliseconds: 5_000,
            changes: {
              state: "available",
              totalFiles: 1,
              additions: 1,
              deletions: 0,
              files: [
                {
                  kind: "added",
                  path: "safe\npath.ts",
                  additions: 1,
                  deletions: 0,
                },
              ],
              omittedFiles: 0,
            },
            checks: [{ label: "npm test", outcome: "passed" }],
            omittedChecks: { passed: 0, failed: 0 },
          };
          const legacy = [
            { outputTokens: 0, decodeMilliseconds: 5_000 },
            { outputTokens: 367, decodeMilliseconds: 0 },
            { outputTokens: 1.5, decodeMilliseconds: 5_000 },
            { outputTokens: 367, decodeMilliseconds: Infinity },
            { outputTokens: 367, decodeMilliseconds: undefined },
            { outputTokens: undefined, decodeMilliseconds: 5_000 },
          ];
          const response = [
            { outputTokens: undefined },
            { outputTokens: 0 },
            { outputTokens: 1.5 },
            { responseMilliseconds: undefined },
            { responseMilliseconds: 0 },
            { responseMilliseconds: -1 },
            { responseMilliseconds: NaN },
            { responseMilliseconds: Infinity },
            { responseMilliseconds: "5000" },
            { decodeMilliseconds: 5_000 },
          ];
          const noRate = [
            ...legacy.map((telemetry) => ({ ...valid, ...telemetry })),
            ...response.map((telemetry) => ({
              ...valid,
              decodeMilliseconds: undefined,
              responseMilliseconds: 5_000,
              ...telemetry,
            })),
            { ...valid, model: 42 },
            { ...valid, model: "x".repeat(201) },
            {
              ...valid,
              decodeMilliseconds: undefined,
              responseMilliseconds: 5_000,
              outcome: "failed",
            },
          ].map((data, index) => ({
            ...data,
            milliseconds: (index + 10) * 1_000,
          }));
          const corrupt = [
            { ...valid, milliseconds: 1.5 },
            { ...valid, tokens: Infinity },
            { ...valid, outcome: "unknown" },
            { ...valid, checks: [{ label: "npm install", outcome: "passed" }] },
            { ...valid, checks: [{ label: "npm test", outcome: "unknown" }] },
            { ...valid, checks: [], omittedChecks: { passed: 1, failed: 0 } },
            {
              ...valid,
              changes: {
                ...valid.changes,
                files: [
                  {
                    kind: "added",
                    path: "x".repeat(70_000),
                    additions: 1,
                    deletions: 0,
                  },
                ],
              },
            },
          ].map((data, index) =>
            index === 0
              ? data
              : { ...data, milliseconds: (index + 40) * 1_000 },
          );
          const savedInputs = [
            valid,
            ...noRate,
            {
              ...valid,
              milliseconds: 30_000,
              outputTokens: 1,
              decodeMilliseconds: 100_000,
            },
            {
              ...valid,
              milliseconds: 31_000,
              outputTokens: 1,
              decodeMilliseconds: undefined,
              responseMilliseconds: 100_000,
            },
            { ...valid, milliseconds: 32_000, outcome: "failed" },
            ...corrupt,
            undefined,
            null,
            [],
            {},
          ];
          const sessionFile = seedSession(family.project, savedInputs);
          let savedIndex = 0;
          const savedLines = readFileSync(sessionFile, "utf8")
            .trimEnd()
            .split(/\r?\n/u)
            .map((line) => {
              const entry = record(JSON.parse(line), "saved entry");
              if (
                entry.type !== "custom" ||
                entry.customType !== "killeros-worked-for"
              )
                return line;
              const data = savedInputs[savedIndex++];
              return JSON.stringify(
                { ...entry, data },
                (_key, value: unknown) =>
                  value === Infinity ? "__receipt_infinity__" : value,
              ).replaceAll('"__receipt_infinity__"', "1e999");
            });
          assert.equal(savedIndex, savedInputs.length);
          assert.ok(
            savedLines.some((line) =>
              line.includes('"decodeMilliseconds":1e999'),
            ),
          );
          assert.ok(
            savedLines.some((line) =>
              line.includes('"responseMilliseconds":1e999'),
            ),
          );
          assert.ok(savedLines.some((line) => line.includes('"tokens":1e999')));
          writeFileSync(sessionFile, savedLines.join("\n") + "\n");
          const owner = (terminal = new PiTerminalProcess({
            file: nodeExecutable(),
            args: [
              cliPath,
              "--model",
              "receipts-local/receipt-model",
              "--thinking",
              "off",
              "--session",
              sessionFile,
              "--offline",
              "--approve",
              "--no-context-files",
              "--no-skills",
              "--no-prompt-templates",
              "--no-themes",
              "--no-mcp",
              "--no-extensions",
              "--extension",
              path.join(repositoryRoot, "Killeros.ts"),
            ],
            cwd: family.project,
            env: family.env,
            cols: 120,
            rows: 160,
          }));
          const screen = yield* Effect.promise(() =>
            owner.waitForScreen(
              (value) =>
                value.includes("× Failed · 32s · ↑ 1 tokens · 73.4 tok/s") &&
                value.includes("✓ Done · 31s · ↑ 1 tokens · <0.1 tok/s"),
              { signal: t.signal },
            ),
          );
          const lines = screen.split("\n").map((line) => line.trim());
          assert.equal(
            lines.filter((line) =>
              /^(?:✓ Done|■ Stopped|× Failed) ·/u.test(line),
            ).length,
            23,
            "Malformed saved data must not create receipt headlines",
          );
          assert.ok(
            lines.includes(
              "✓ Done · 1s · ↑ 1 tokens · 73.4 tok/s · Model Name",
            ),
          );
          for (let index = 0; index < noRate.length; index += 1) {
            const seconds = index + 10;
            const outcome = index === 18 ? "× Failed" : "✓ Done";
            const model = index === 16 || index === 17 ? "" : " · Model Name";
            const rate = index === 16 || index === 17 ? " · 73.4 tok/s" : "";
            assert.ok(
              lines.includes(
                `${outcome} · ${seconds}s · ↑ 1 tokens${rate}${model}`,
              ),
              `Saved telemetry vector ${index}`,
            );
          }
          assert.ok(
            lines.includes(
              "✓ Done · 30s · ↑ 1 tokens · 0.0 tok/s · Model Name",
            ),
          );
          assert.ok(
            lines.includes(
              "✓ Done · 31s · ↑ 1 tokens · <0.1 tok/s · Model Name",
            ),
          );
          assert.ok(
            lines.includes(
              "× Failed · 32s · ↑ 1 tokens · 73.4 tok/s · Model Name",
            ),
          );
          for (let seconds = 41; seconds <= 46; seconds += 1) {
            assert.ok(
              !lines.some((line) => line.includes(` · ${seconds}s ·`)),
              `Corrupt vector ${seconds} must not render`,
            );
          }
          const before = terminal.sequence;
          terminal.write("\x0f");
          const expanded = yield* Effect.promise(() =>
            owner.waitForScreen((value) => value.includes("✓ npm test"), {
              signal: t.signal,
              after: before,
            }),
          );
          assert.ok(expanded.includes("✓ npm test"));
          assert.doesNotMatch(
            expanded,
            /safe⏎path\.ts|Changed \d/u,
            "A saved changes field is ignored and never shown",
          );
          assert.deepEqual(yield* Effect.promise(() => owner.close()), {
            code: 0,
            forced: false,
          });
        });
        const outcome = yield* Effect.exit(body);
        if (Exit.isFailure(outcome)) failure = Cause.squash(outcome.cause);
        if (terminal) {
          const closing = terminal;
          const cleanupOutcome = yield* Effect.exit(
            Effect.gen(function* () {
              const result = yield* Effect.promise(() => closing.close());
              if (result.code !== 0 || result.forced || result.failure)
                cleanupFailures.push(
                  new Error(
                    `Saved validation terminal cleanup: ${JSON.stringify(result)}`,
                  ),
                );
            }),
          );
          if (Exit.isFailure(cleanupOutcome))
            cleanupFailures.push(Cause.squash(cleanupOutcome.cause));
        }
        if (failure !== undefined || cleanupFailures.length > 0) {
          throwScenarioFailure({
            directory: family.directory,
            message: "Saved receipt validation scenario failed",
            errors: [
              ...(failure === undefined ? [] : [failure]),
              ...cleanupFailures,
            ],
            diagnostics: JSON.stringify({
              directory: family.directory,
              terminal: terminal?.diagnostics(),
            }),
          });
        }
        yield* Effect.promise(() =>
          removeDirectoryEventually(family.directory),
        );
      }),
    ),
);

test(
  "real Pi describes saved observed checks without verification claims",
  { timeout: 120_000 },
  (t: TestContext) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const family = createFamily("saved-checks");
        const provider = new ReceiptProvider();
        let terminal: PiTerminalProcess | undefined;
        let failure: unknown;
        const cleanupFailures: unknown[] = [];
        const body = Effect.gen(function* () {
          initProject(family.project);
          writeProviderConfig(family.agent, yield* provider.listen());
          const checks = [
            [{ label: "npm test", outcome: "passed" }],
            [{ label: "node --test (focused)", outcome: "passed" }],
            [{ label: "npm test", outcome: "failed" }],
            [
              { label: "npm test", outcome: "passed" },
              { label: "npm run check", outcome: "failed" },
            ],
            [],
          ];
          const sessionFile = seedSession(
            family.project,
            checks.map((entries) => ({
              version: 4,
              milliseconds: 1,
              outcome: "done",
              tokens: 1,
              changes: {
                state: "available",
                totalFiles: 1,
                additions: 1,
                deletions: 0,
                files: [
                  {
                    kind: "added",
                    path: "file.ts",
                    additions: 1,
                    deletions: 0,
                  },
                ],
                omittedFiles: 0,
              },
              checks: entries,
              omittedChecks: { passed: 0, failed: 0 },
            })),
          );
          const owner = (terminal = new PiTerminalProcess({
            file: nodeExecutable(),
            args: [
              cliPath,
              "--model",
              "receipts-local/receipt-model",
              "--thinking",
              "off",
              "--session",
              sessionFile,
              "--offline",
              "--approve",
              "--no-context-files",
              "--no-skills",
              "--no-prompt-templates",
              "--no-themes",
              "--no-mcp",
              "--no-extensions",
              "--extension",
              path.join(repositoryRoot, "Killeros.ts"),
            ],
            cwd: family.project,
            env: family.env,
            cols: 120,
            rows: 50,
          }));
          const screen = yield* Effect.promise(() =>
            owner.waitForScreen(
              (value) =>
                value.includes("Check passed: node --test (focused) ✓"),
              { signal: t.signal },
            ),
          );
          for (const expected of [
            "Check passed: npm test ✓",
            "Check passed: node --test (focused) ✓",
            "Check failed: npm test ×",
            "Checks: 1 passed · 1 failed",
          ]) {
            assert.ok(
              screen.includes(expected),
              `Saved receipt renders ${expected}`,
            );
          }
          assert.doesNotMatch(screen, /Verified|Verification|Not verified/u);
          assert.doesNotMatch(
            screen,
            /file\.ts|Changed \d|No files changed/u,
            "A saved changes field is ignored and never shown",
          );
          assert.equal(provider.requests.length, 0);
          assert.deepEqual(yield* Effect.promise(() => owner.close()), {
            code: 0,
            forced: false,
          });
        });
        const outcome = yield* Effect.exit(body);
        if (Exit.isFailure(outcome)) failure = Cause.squash(outcome.cause);
        if (terminal) {
          const closing = terminal;
          const cleanupOutcome = yield* Effect.exit(
            Effect.gen(function* () {
              const result = yield* Effect.promise(() => closing.close());
              if (result.code !== 0 || result.forced || result.failure)
                cleanupFailures.push(
                  new Error(
                    `Saved checks terminal cleanup: ${JSON.stringify(result)}`,
                  ),
                );
            }),
          );
          if (Exit.isFailure(cleanupOutcome))
            cleanupFailures.push(Cause.squash(cleanupOutcome.cause));
        }
        const providerOutcome = yield* Effect.exit(provider.close());
        if (Exit.isFailure(providerOutcome))
          cleanupFailures.push(Cause.squash(providerOutcome.cause));
        if (
          failure !== undefined ||
          cleanupFailures.length > 0 ||
          provider.errors.length > 0
        ) {
          throwScenarioFailure({
            directory: family.directory,
            message: "Saved receipt checks scenario failed",
            errors: [
              ...(failure === undefined ? [] : [failure]),
              ...cleanupFailures,
              ...provider.errors,
            ],
            diagnostics: JSON.stringify({
              directory: family.directory,
              providerRequests: provider.requests.length,
              terminal: terminal?.diagnostics(),
            }),
          });
        }
        yield* Effect.promise(() =>
          removeDirectoryEventually(family.directory),
        );
      }),
    ),
);

function assertMeasuredIntervals(
  timings: string,
  entry: RecordValue,
  run: number,
  calls: number,
) {
  const observations = readFileSync(timings, "utf8")
    .trim()
    .split(/\r?\n/u)
    .map((line) => record(JSON.parse(line), "native receipt timing"));
  const starts = observations.flatMap((event, index) =>
    event.event === "agent_start" ? [index] : [],
  );
  const events = observations.slice(starts[run - 1], starts[run]);
  const assistantStarts = events.filter(
    (event) => event.event === "message_start" && event.role === "assistant",
  );
  const assistantEnds = events.filter(
    (event) => event.event === "message_end" && event.role === "assistant",
  );
  assert.equal(assistantStarts.length, calls);
  assert.equal(assistantEnds.length, calls);
  let elapsed = 0;
  const intervals: number[] = [];
  for (const [index, start] of assistantStarts.entries()) {
    const end = assistantEnds[index];
    assert.ok(typeof start.at === "number" && typeof end?.at === "number");
    elapsed += end.at - start.at;
    intervals.push(end.at - start.at);
  }
  assert.ok(typeof entry.responseMilliseconds === "number");
  assert.ok(
    Math.abs(entry.responseMilliseconds - elapsed) <= 50,
    `Saved assistant interval ${entry.responseMilliseconds} agrees with independently observed ${elapsed}`,
  );
  assert.ok(
    typeof entry.milliseconds === "number" &&
      entry.milliseconds >= elapsed + 300,
    "Task duration includes the real pre-settlement delay while response duration excludes it",
  );
  return intervals;
}

test(
  "real Pi persists and renders complete worked-for receipt data",
  { timeout: 240_000 },
  (t: TestContext) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const family = createFamily("render");
        initProject(family.project);
        const provider = new ReceiptProvider();
        let terminal: PiTerminalProcess | undefined;
        const cleanupFailures: unknown[] = [];
        let failure: unknown;
        const screens: RecordValue = {};
        let releaseLiveStream: (() => void) | undefined;
        const liveStreamObserved = new Promise<void>((resolve) => {
          releaseLiveStream = resolve;
        });
        const body = Effect.gen(function* () {
          const port = yield* provider.listen();
          writeProviderConfig(family.agent, port, hostileModelName);
          const observer = receiptObserver(family.directory, true);
          const sessionFile = seedSession(family.project, [
            ...seededReceipts(),
            { version: 1, milliseconds: 125_000 },
            { version: 2, milliseconds: 18_000, outcome: "done" },
            { version: 2, milliseconds: 18_000, outcome: "failed" },
            {
              version: 3,
              milliseconds: 18_000,
              outcome: "stopped",
              tokens: 999,
            },
            {
              version: 3,
              milliseconds: 18_000,
              outcome: "failed",
              tokens: 1_250_000,
            },
            {},
            { version: 3, milliseconds: 101_000 },
            { version: 3, milliseconds: 102_000, outcome: "done", tokens: -1 },
            {
              version: 3,
              milliseconds: 103_000,
              outcome: "done",
              tokens: Number.NaN,
            },
            { version: 2, milliseconds: 104_000 },
            { version: 2, milliseconds: 105_000, outcome: "unknown" },
            { version: 1, milliseconds: -1 },
            { version: 1, milliseconds: Number.NaN },
            {
              version: 4,
              milliseconds: 84_000,
              outcome: "done",
              tokens: 18_200,
              outputTokens: 367,
              responseMilliseconds: 5_000,
              model: 42,
              changes: {
                state: "available",
                totalFiles: 2,
                additions: 10,
                deletions: 2,
                files: [
                  {
                    kind: "modified",
                    path: `${"directory/".repeat(8)}file.ts`,
                    additions: 10,
                    deletions: 2,
                  },
                  {
                    kind: "added",
                    path: "safe\npath.ts",
                    additions: 0,
                    deletions: 0,
                  },
                ],
                omittedFiles: 0,
              },
              checks: [],
              omittedChecks: { passed: 0, failed: 0 },
            },
          ]);
          const seeded = workedForEntries(sessionFile);
          assert.equal(
            seeded.length,
            25,
            "Seeded history must persist the duration boundaries and other durable receipts",
          );
          assert.equal(
            seeded[9]?.data.model,
            hostileModelName,
            "The durable v4 entry keeps the hostile configured text; rendering must sanitize it",
          );
          assert.equal(
            seeded[9]?.data.decodeMilliseconds,
            5_000,
            "The legacy decode interval persists as its own durable field",
          );
          assert.equal(
            Object.hasOwn(seeded[9]?.data ?? {}, "responseMilliseconds"),
            false,
            "Legacy decode receipts do not acquire the new interval field",
          );
          const responseRate = seeded[24]?.data;
          assert.equal(
            responseRate?.responseMilliseconds,
            5_000,
            "The response interval persists as its own durable field",
          );
          assert.equal(
            Object.hasOwn(responseRate ?? {}, "decodeMilliseconds"),
            false,
            "Response-interval receipts do not acquire the legacy decode field",
          );
          assert.equal(
            responseRate?.model,
            42,
            "The saved invalid model value is preserved for the renderer to reject safely",
          );

          const owner = (terminal = new PiTerminalProcess({
            file: nodeExecutable(),
            args: [
              cliPath,
              "--model",
              "receipts-local/receipt-model",
              "--thinking",
              "off",
              "--tools",
              "bash,powershell,killeros_goal_update",
              "--session",
              sessionFile,
              "--offline",
              "--approve",
              "--no-context-files",
              "--no-skills",
              "--no-prompt-templates",
              "--no-themes",
              "--no-mcp",
              "--no-extensions",
              "--extension",
              path.join(repositoryRoot, "Killeros.ts"),
              "--extension",
              observer.extension,
            ],
            cwd: family.project,
            env: family.env,
            cols: 120,
            rows: 50,
          }));

          screens.startup = yield* Effect.promise(() =>
            owner.waitForScreen(
              (screen) =>
                screen.includes("Worked for 2m 05s") &&
                screen.includes("Worked for 1h 12m") &&
                screen.includes("■ Stopped · 18s") &&
                screen.includes("✓ Done · 18s · ↑ 54k tokens") &&
                screen.includes("× Failed · 18s · ↑ 1.3M tokens"),
              { signal: t.signal },
            ),
          );
          const startupLines = String(screens.startup)
            .split("\n")
            .map((line) => line.trim());
          assert.equal(
            (String(screens.startup).match(/Worked for 1s/gu) ?? []).length,
            2,
            "Zero and subsecond durations both render the minimum; neither rejected v1 time value adds one",
          );
          assert.equal(
            (String(screens.startup).match(/Worked for 2m 05s/gu) ?? []).length,
            2,
            "Both the exact 125-second history and the 125.999-second boundary render",
          );
          for (const expected of [
            "8s",
            "1m 00s",
            "2m 05s",
            "1h 00m",
            "1h 12m",
          ]) {
            assert.ok(
              String(screens.startup).includes(`Worked for ${expected}`),
              `Duration renders ${expected}`,
            );
          }
          for (const expected of [
            "✓ Done · 18s",
            "■ Stopped · 18s",
            "× Failed · 18s",
            "✓ Done · 18s · ↑ 54k tokens",
            "■ Stopped · 18s · ↑ 999 tokens",
            "× Failed · 18s · ↑ 1.3M tokens",
          ]) {
            assert.equal(
              startupLines.filter((line) => line === expected).length,
              1,
              `Historical receipt renders ${expected} exactly once`,
            );
          }
          assert.ok(
            startupLines.includes(
              "✓ Done · 1m 24s · ↑ 18.2k tokens · 73.4 tok/s · Model Name",
            ),
            "Saved v4 receipt renders its sanitized model and durable throughput line exactly",
          );
          assert.ok(
            startupLines.includes(
              "✓ Done · 1m 24s · ↑ 18.2k tokens · 73.4 tok/s",
            ),
            "A response-interval receipt renders its rate and omits a non-string model",
          );
          assert.doesNotMatch(
            String(screens.startup),
            /Changed \d|No files changed|Changes unavailable/u,
            "Seeded v4 receipts render no change line",
          );
          assert.match(
            String(screens.startup),
            /Checks: 2 passed/u,
            "Seeded v4 compact check summary renders",
          );
          assert.equal(
            startupLines.filter((line) =>
              /^(?:✓ Done|■ Stopped|× Failed|Worked for )/u.test(line),
            ).length,
            16,
            "Exactly the valid saved receipts render a headline; the empty object adds none",
          );
          for (const rejected of [
            "1m 41s",
            "1m 42s",
            "1m 43s",
            "1m 44s",
            "1m 45s",
          ]) {
            assert.ok(
              !String(screens.startup).includes(rejected),
              `Rejected malformed receipt must not render its unique duration ${rejected}`,
            );
          }
          assert.ok(
            !String(screens.startup).includes("NaN"),
            "The malformed seeded entry must not render as a receipt",
          );
          assert.doesNotMatch(
            String(screens.startup),
            /(?:✓ Done|■ Stopped|× Failed) · 1s(?: ·|\s*$)/mu,
            "Malformed legacy entries must not render a one-second outcome",
          );

          let frame = 0;
          const atWidth = Effect.fnUntraced(function* (
            cols: number,
            content: (screen: string) => boolean,
            label: string,
          ) {
            assert.ok(terminal);
            const activeTerminal = terminal;
            const before = terminal.sequence;
            const marker = `Receipt frame ${++frame}: ${cols}`;
            activeTerminal.resize(cols, 100);
            yield* Effect.promise(() =>
              activeTerminal.submitEditorText(`/receipt-frame ${frame}`, {
                signal: t.signal,
              }),
            );
            const screen = yield* Effect.promise(() =>
              activeTerminal.waitForScreen(
                (candidate) =>
                  candidate.includes(marker) &&
                  content(candidate) &&
                  candidate
                    .split("\n")
                    .every((line) => visibleWidth(line) <= cols),
                { signal: t.signal, after: before },
              ),
            );
            assert.ok(
              screen.split("\n").every((line) => visibleWidth(line) <= cols),
              `${label} respects terminal cells`,
            );
            return screen;
          });

          const beforeExpand = terminal.sequence;
          terminal.write("\x0f");
          screens.expanded = yield* Effect.promise(() =>
            owner.waitForScreen(
              (screen) =>
                screen.includes("✓ npm test") &&
                screen.includes("✓ npm run check"),
              { signal: t.signal, after: beforeExpand },
            ),
          );
          const expandedLines = String(screens.expanded)
            .split("\n")
            .map((line) => line.trim());
          assert.doesNotMatch(
            String(screens.expanded),
            /Old\.test\.ts|safe⏎path\.ts|change-receipts\.md/u,
            "Expanded receipt never shows a saved changes field",
          );
          assert.ok(
            expandedLines.includes("✓ npm test") &&
              expandedLines.includes("✓ npm run check"),
            "Expanded receipt lists both observed checks",
          );
          assert.ok(
            String(screens.expanded)
              .split("\n")
              .every((line) => [...line].length <= 120),
            "Expanded receipt stays within 120 cells",
          );
          screens.expanded40 = yield* atWidth(
            40,
            (screen) => screen.includes("✓ npm test"),
            "Expanded receipt at 40 cells",
          );
          assert.ok(
            String(screens.expanded40)
              .split("\n")
              .every((line) => visibleWidth(line) <= 40),
            "Expanded receipt stays within 40 cells",
          );
          const beforeCollapse = terminal.sequence;
          terminal.write("\x0f");
          yield* Effect.promise(() =>
            owner.waitForScreen(
              (screen) =>
                !screen.includes("✓ npm test") &&
                screen.includes("Checks: 2 passed"),
              { signal: t.signal, after: beforeCollapse },
            ),
          );

          screens.width200 = yield* atWidth(
            200,
            (screen) =>
              screen.includes("73.4 tok/s") && screen.includes("Model Name"),
            "width 200",
          );
          screens.width80 = yield* atWidth(
            80,
            (screen) =>
              screen.includes("73.4 tok/s") && screen.includes("Model Name"),
            "width 80",
          );
          const width80Lines = String(screens.width80)
            .split("\n")
            .map((line) => line.trim());
          for (const expected of [
            "✓ Done · 1m 24s · ↑ 18.2k tokens · 73.4 tok/s · Model Name",
            "Checks: 2 passed",
          ]) {
            assert.ok(
              width80Lines.includes(expected),
              `Saved v4 compact receipt renders ${expected} at 80 cells`,
            );
          }
          screens.width52 = yield* atWidth(
            52,
            (screen) =>
              screen.includes("73.4 tok/s") && !screen.includes("Model Name"),
            "width 52",
          );
          screens.width40 = yield* atWidth(
            40,
            (screen) => screen.includes("Checks: 2 passed"),
            "width 40",
          );
          screens.width30 = yield* atWidth(
            30,
            (screen) => screen.includes("Done"),
            "width 30",
          );

          terminal.resize(120, 34);
          provider.plan({
            kind: "text",
            content: "Live receipt response.",
            outputTokens: 400,
            holdMs: 2_000,
            holdUntil: liveStreamObserved,
          });
          const beforeSubmit = terminal.sequence;
          const activeTerminal = terminal;
          const [, live] = yield* Effect.all(
            [
              waitForReceiptSettlement(observer.events, 1, t.signal),
              Effect.gen(function* () {
                activeTerminal.write(`add one file${enter}`);
                yield* Effect.promise(() =>
                  activeTerminal.waitForScreen(
                    (screen) => screen.includes("Live receipt response."),
                    { signal: t.signal, after: beforeSubmit },
                  ),
                );
                releaseLiveStream?.();
                return yield* Effect.promise(() =>
                  activeTerminal.waitForScreen(
                    (screen) =>
                      /✓ Done · \d+s · ↑ [\d.]+[kM]? tokens · [\d.]+ tok\/s · receipt-model/u.test(
                        screen,
                      ),
                    { signal: t.signal },
                  ),
                );
              }),
            ],
            { concurrency: "unbounded" },
          );
          screens.live = live;
          assert.doesNotMatch(
            live,
            /Changed \d|No files changed|Changes unavailable/u,
            "A live receipt shows no change line",
          );
          const liveLines = live.split("\n").map((line) => line.trim());
          assert.ok(
            liveLines.some(
              (line) =>
                line.includes("✓ Done") && line.includes("receipt-model"),
            ),
            "The live receipt attributes the concrete model id",
          );
          assert.ok(
            !liveLines.some(
              (line) =>
                line.includes("receipt-model") && line.includes("Model Name"),
            ),
            "The hostile configured display name never becomes receipt attribution",
          );
          assert.equal(
            provider.requests[0]?.model,
            "receipt-model",
            "The provider request keeps the native model id",
          );

          const after = workedForEntries(sessionFile);
          assert.equal(
            after.length,
            26,
            "Exactly one durable entry is appended for the settled live run",
          );
          assert.deepEqual(
            after.slice(0, 25),
            seeded,
            "Older history is preserved unchanged by the live append",
          );
          const liveEntry = after[25]?.data;
          assert.equal(
            liveEntry?.version,
            4,
            "Live entry uses the durable version 4 schema",
          );
          assert.equal(liveEntry?.outcome, "done");
          assert.ok(
            typeof liveEntry?.tokens === "number" && liveEntry.tokens > 0,
            "Task tokens count the live turn's usage delta",
          );
          assert.equal(
            liveEntry?.outputTokens,
            400,
            "Throughput counts the provider's complete output usage",
          );
          assert.ok(
            typeof liveEntry?.responseMilliseconds === "number" &&
              liveEntry.responseMilliseconds >= 2_000,
            "Held stream duration is measured from assistant start",
          );
          assert.equal(
            liveEntry?.model,
            "receipt-model",
            "Single-model runs attribute the concrete model id",
          );
          assertMeasuredIntervals(observer.timings, liveEntry, 1, 1);
          assert.equal(
            Object.hasOwn(liveEntry ?? {}, "changes"),
            false,
            "A live entry persists no changes field",
          );
          assert.equal(
            provider.requests.length,
            1,
            "The live turn makes exactly one provider request",
          );

          const zeroLine = /^✓ Done · .+ · ↑ 0 tokens · receipt-model$/u;
          provider.plan({
            kind: "text",
            content: "",
            outputTokens: 0,
            inputTokens: 0,
          });
          const beforeZero = terminal.sequence;
          yield* Effect.all(
            [
              waitForReceiptSettlement(observer.events, 2, t.signal),
              Effect.promise(() =>
                Promise.resolve().then(() =>
                  activeTerminal.write(`zero output turn${enter}`),
                ),
              ),
            ],
            { concurrency: "unbounded" },
          );
          const zeroScreen = yield* Effect.promise(() =>
            owner.waitForScreen(
              (screen) =>
                screen.split("\n").some((line) => zeroLine.test(line.trim())),
              { signal: t.signal, after: beforeZero },
            ),
          );
          screens.zeroOutput = zeroScreen;
          assert.equal(
            zeroScreen
              .split("\n")
              .map((line) => line.trim())
              .filter((line) => zeroLine.test(line)).length,
            1,
            "The zero-output receipt renders exactly once with its concrete model id and no rate",
          );
          const afterZero = workedForEntries(sessionFile);
          assert.equal(
            afterZero.length,
            27,
            "Zero-output settlement appends exactly one durable receipt",
          );
          assert.deepEqual(
            afterZero.slice(0, 26),
            after,
            "The zero-output append preserves the produced positive-output receipt unchanged",
          );
          const zeroEntry = afterZero[26]?.data;
          assert.equal(
            zeroEntry?.version,
            4,
            "Zero-output entry uses the durable version 4 schema",
          );
          assert.equal(zeroEntry?.outcome, "done");
          assert.equal(
            zeroEntry?.tokens,
            0,
            "Zero input and output usage contribute no task tokens",
          );
          assert.equal(
            Object.hasOwn(zeroEntry ?? {}, "outputTokens"),
            false,
            "Zero output persists no throughput token count",
          );
          assert.equal(
            Object.hasOwn(zeroEntry ?? {}, "responseMilliseconds"),
            false,
            "Zero output persists no throughput interval",
          );
          assert.equal(
            zeroEntry?.model,
            "receipt-model",
            "Zero output still persists the exact concrete model id",
          );
          assert.notEqual(
            zeroEntry?.model,
            hostileModelName,
            "The hostile configured display name is never persisted as attribution",
          );
          assert.equal(
            Object.hasOwn(zeroEntry ?? {}, "changes"),
            false,
            "The zero-output entry persists no changes field",
          );
          assert.equal(
            provider.requests.length,
            2,
            "The zero-output turn makes exactly one more provider request",
          );
          assert.equal(
            provider.requests[1]?.model,
            "receipt-model",
            "The zero-output request keeps the native model id",
          );

          terminal.resize(120, 100);
          const beforeReload = provider.requests.length;
          const reloadStart = terminal.sequence;
          terminal.write("/reload");
          yield* Effect.promise(() =>
            owner.waitForScreen(
              (screen) =>
                screen
                  .split("\n")
                  .some(
                    (line) => line.includes("❯") && line.includes("/reload"),
                  ),
              { signal: t.signal, after: reloadStart },
            ),
          );
          const reloadSubmitted = terminal.sequence;
          terminal.write(enter);
          const reloaded = yield* Effect.promise(() =>
            owner.waitForScreen(
              (screen) =>
                screen.includes("Reloaded") &&
                screen.split("\n").some((line) => zeroLine.test(line.trim())),
              { signal: t.signal, after: reloadSubmitted },
            ),
          );
          screens.reloaded = reloaded;
          assert.equal(
            provider.requests.length,
            beforeReload,
            "Native reload starts no provider request",
          );
          assert.deepEqual(
            workedForEntries(sessionFile),
            afterZero,
            "Reload re-reads the same produced receipt without rewriting its durable data",
          );

          const zero80 = yield* atWidth(
            80,
            (screen) =>
              screen.split("\n").some((line) => zeroLine.test(line.trim())),
            "Reloaded zero-output receipt at 80 cells",
          );
          screens.zeroWidth80 = zero80;
          assert.ok(
            zero80.split("\n").some((line) => zeroLine.test(line.trim())),
            "The same produced zero-output receipt renders at 80 cells after reload",
          );

          const zero30 = yield* atWidth(
            30,
            (screen) =>
              screen.split("\n").some((line) => line.includes("↑ 0 tokens")),
            "Reloaded zero-output receipt at 30 cells",
          );
          screens.zeroWidth30 = zero30;
          assert.ok(
            zero30.split("\n").some((line) => line.includes("↑ 0 tokens")),
            "The same produced zero-output receipt remains visible at 30 cells after reload",
          );
          assert.ok(
            zero30.split("\n").every((line) => visibleWidth(line) <= 30),
            "The produced receipt and every screen line stay within 30 cells after reload",
          );
          assert.equal(
            provider.requests.length,
            2,
            "The complete scenario makes exactly two provider requests",
          );

          assert.deepEqual(yield* Effect.promise(() => owner.close()), {
            code: 0,
            forced: false,
          });
        });
        const outcome = yield* Effect.exit(body);
        if (Exit.isFailure(outcome)) failure = Cause.squash(outcome.cause);
        releaseLiveStream?.();
        if (terminal) {
          const closing = terminal;
          const cleanupOutcome = yield* Effect.exit(
            Effect.gen(function* () {
              const result = yield* Effect.promise(() => closing.close());
              if (result.code !== 0 || result.forced || result.failure)
                cleanupFailures.push(
                  new Error(
                    `Receipt render terminal cleanup: ${JSON.stringify(result)}`,
                  ),
                );
            }),
          );
          if (Exit.isFailure(cleanupOutcome))
            cleanupFailures.push(Cause.squash(cleanupOutcome.cause));
        }
        const providerOutcome = yield* Effect.exit(provider.close());
        if (Exit.isFailure(providerOutcome))
          cleanupFailures.push(Cause.squash(providerOutcome.cause));
        if (
          failure !== undefined ||
          cleanupFailures.length > 0 ||
          provider.errors.length > 0
        ) {
          throwScenarioFailure({
            directory: family.directory,
            message: "Receipt durable-render scenario failed",
            errors: [
              ...(failure === undefined ? [] : [failure]),
              ...cleanupFailures,
              ...provider.errors.map((fault) =>
                fault instanceof Error ? fault : new Error(String(fault)),
              ),
            ],
            diagnostics: JSON.stringify({
              directory: family.directory,
              platform: process.platform,
              node: process.version,
              pi: piVersion,
              providerRequests: provider.requests.length,
              providerErrors: provider.errors,
              terminal: terminal?.diagnostics(),
              screens,
            }),
          });
        }
        yield* Effect.promise(() =>
          removeDirectoryEventually(family.directory),
        );
      }),
    ),
);

const withReceiptMetrics = Effect.fnUntraced(function* (
  name: string,
  signal: AbortSignal,
  run: (fixture: {
    family: Family;
    provider: ReceiptProvider;
    terminal: PiTerminalProcess;
    observer: ReturnType<typeof receiptObserver>;
    sessionFile: string;
    metricTurn: (prompt: string, steps: Step[]) => Effect.Effect<RecordValue>;
    settlementCount: () => number;
  }) => Effect.Effect<void>,
) {
  const family = createFamily(name);
  const provider = new ReceiptProvider();
  let terminal: PiTerminalProcess | undefined;
  const cleanupFailures: unknown[] = [];
  let failure: unknown;
  const body = Effect.gen(function* () {
    initProject(family.project);
    writeProviderConfig(
      family.agent,
      yield* provider.listen(),
      hostileModelName,
    );
    const observer = receiptObserver(family.directory, true);
    const sessionFile = seedSession(family.project);
    const owner = (terminal = new PiTerminalProcess({
      file: nodeExecutable(),
      args: [
        cliPath,
        "--model",
        "receipts-local/receipt-model",
        "--thinking",
        "off",
        "--tools",
        "bash,powershell,killeros_goal_update",
        "--session",
        sessionFile,
        "--offline",
        "--approve",
        "--no-context-files",
        "--no-skills",
        "--no-prompt-templates",
        "--no-themes",
        "--no-mcp",
        "--no-extensions",
        "--extension",
        path.join(repositoryRoot, "Killeros.ts"),
        "--extension",
        observer.extension,
      ],
      cwd: family.project,
      env: family.env,
      cols: 120,
      rows: 50,
    }));

    yield* Effect.promise(() =>
      owner.waitForScreen(
        (screen) => screen.includes("KillerOS") && screen.includes("ctx 100%"),
        { signal },
      ),
    );
    const activeTerminal = terminal;
    let settlement = 0;
    const metricTurn = Effect.fnUntraced(function* (
      prompt: string,
      steps: Step[],
    ) {
      const beforeEntries = workedForEntries(sessionFile);
      const beforeRequests = provider.requests.length;
      provider.plan(...steps);
      yield* Effect.all(
        [
          waitForReceiptSettlement(observer.events, ++settlement, signal),
          Effect.promise(() =>
            activeTerminal.submitEditorText(prompt, { signal }),
          ),
        ],
        { concurrency: "unbounded" },
      );
      const entries = workedForEntries(sessionFile);
      assert.equal(entries.length, beforeEntries.length + 1);
      assert.deepEqual(
        entries.slice(0, -1),
        beforeEntries,
        "Each metrics turn preserves earlier receipts",
      );
      assert.equal(provider.requests.length, beforeRequests + steps.length);
      const entry = entries.at(-1)?.data;
      assert.ok(entry);
      return entry;
    });
    yield* run({
      family,
      provider,
      terminal,
      observer,
      sessionFile,
      metricTurn,
      settlementCount: () => settlement,
    });
    assert.deepEqual(yield* Effect.promise(() => owner.close()), {
      code: 0,
      forced: false,
    });
  });
  const outcome = yield* Effect.exit(body);
  if (Exit.isFailure(outcome)) failure = Cause.squash(outcome.cause);
  if (terminal) {
    const closing = terminal;
    const cleanupOutcome = yield* Effect.exit(
      Effect.gen(function* () {
        const result = yield* Effect.promise(() => closing.close());
        if (result.code !== 0 || result.forced || result.failure)
          cleanupFailures.push(
            new Error(
              `Receipt metrics terminal cleanup: ${JSON.stringify(result)}`,
            ),
          );
      }),
    );
    if (Exit.isFailure(cleanupOutcome))
      cleanupFailures.push(Cause.squash(cleanupOutcome.cause));
  }
  const providerOutcome = yield* Effect.exit(provider.close());
  if (Exit.isFailure(providerOutcome))
    cleanupFailures.push(Cause.squash(providerOutcome.cause));
  if (
    failure !== undefined ||
    cleanupFailures.length > 0 ||
    provider.errors.length > 0
  ) {
    throwScenarioFailure({
      directory: family.directory,
      message: "Receipt metrics scenario failed",
      errors: [
        ...(failure === undefined ? [] : [failure]),
        ...cleanupFailures,
        ...provider.errors.map((fault) =>
          fault instanceof Error ? fault : new Error(String(fault)),
        ),
      ],
      diagnostics: JSON.stringify({
        directory: family.directory,
        platform: process.platform,
        node: process.version,
        pi: piVersion,
        providerRequests: provider.requests.length,
        providerErrors: provider.errors,
        terminal: terminal?.diagnostics(),
      }),
    });
  }
  yield* Effect.promise(() => removeDirectoryEventually(family.directory));
});

test(
  "real Pi measures weighted and zero-output receipt timing",
  { timeout: 240_000 },
  (t: TestContext) =>
    Effect.runPromise(
      Effect.gen(function* () {
        yield* withReceiptMetrics(
          "timing",
          t.signal,
          ({ metricTurn, observer, provider }) =>
            Effect.gen(function* () {
              const command =
                "node -e \"setTimeout(() => console.log('tool interval complete'), 600)\"";
              const weighted = yield* metricTurn(
                "measure weighted response intervals",
                [
                  {
                    kind: "tool",
                    command,
                    outputTokens: 0,
                    holdMs: 300,
                    responseModel: "wire-stable",
                  },
                  {
                    kind: "text",
                    content: "Weighted response complete.",
                    outputTokens: 100,
                    holdMs: 300,
                    responseModel: "wire-stable",
                  },
                ],
              );
              assert.equal(weighted.outputTokens, 100);
              assert.equal(
                weighted.model,
                "wire-stable",
                "Stable concrete response id overrides the requested model id",
              );
              const weightedIntervals = assertMeasuredIntervals(
                observer.timings,
                weighted,
                1,
                2,
              );
              assert.ok(
                weightedIntervals.every((interval) => interval > 0) &&
                  typeof weighted.responseMilliseconds === "number" &&
                  weighted.responseMilliseconds >
                    Math.max(...weightedIntervals),
                "The zero-output call contributes its assistant duration to the positive-output task",
              );
              assert.ok(
                typeof weighted.milliseconds === "number" &&
                  weighted.milliseconds >= weighted.responseMilliseconds + 850,
                "Native tool execution and pre-settlement delay stay outside the summed assistant intervals",
              );

              const allZero = yield* metricTurn(
                "measure an all zero multi call turn",
                [
                  { kind: "tool", command, outputTokens: 0, holdMs: 150 },
                  { kind: "text", content: "", outputTokens: 0, holdMs: 150 },
                ],
              );
              assert.equal(Object.hasOwn(allZero, "outputTokens"), false);
              assert.equal(
                Object.hasOwn(allZero, "responseMilliseconds"),
                false,
              );
              assert.equal(allZero.model, "receipt-model");

              assert.equal(
                provider.requests.length,
                4,
                "All native metrics histories use exactly their scripted provider requests",
              );
            }),
        );
      }),
    ),
);

test(
  "real Pi receipts attribute mixed models and reasoning output",
  { timeout: 240_000 },
  (t: TestContext) =>
    Effect.runPromise(
      Effect.gen(function* () {
        yield* withReceiptMetrics(
          "model-attribution",
          t.signal,
          ({ metricTurn, observer, provider, settlementCount }) =>
            Effect.gen(function* () {
              const command =
                "node -e \"setTimeout(() => console.log('tool interval complete'), 600)\"";
              const mixed = yield* metricTurn(
                "measure mixed concrete response ids",
                [
                  {
                    kind: "tool",
                    command,
                    outputTokens: 20,
                    holdMs: 150,
                    responseModel: "wire-routed",
                  },
                  {
                    kind: "text",
                    content: "Mixed response complete.",
                    outputTokens: 80,
                    holdMs: 150,
                  },
                ],
              );
              assert.equal(mixed.outputTokens, 100);
              assert.equal(
                Object.hasOwn(mixed, "model"),
                false,
                "Mixed concrete response ids omit whole-task attribution",
              );
              assertMeasuredIntervals(observer.timings, mixed, 1, 2);
              const reset = yield* metricTurn(
                "verify next task attribution resets",
                [
                  {
                    kind: "text",
                    content: "Attribution reset.",
                    outputTokens: 40,
                    holdMs: 150,
                  },
                ],
              );
              assert.equal(reset.model, "receipt-model");
              assert.equal(reset.outputTokens, 40);
              assertMeasuredIntervals(observer.timings, reset, 2, 1);
              for (const reasoningTokens of [90, undefined]) {
                const reasoning = yield* metricTurn(
                  "measure output without a text delta",
                  [
                    {
                      kind: "text",
                      content: "",
                      reasoningContent: "Reasoning-only response.",
                      reasoningTokens,
                      outputTokens: 100,
                      holdMs: 200,
                    },
                  ],
                );
                assert.equal(
                  reasoning.outputTokens,
                  100,
                  "Output usage includes reasoning without double-counting the breakdown",
                );
                assertMeasuredIntervals(
                  observer.timings,
                  reasoning,
                  settlementCount(),
                  1,
                );
              }
              assert.equal(
                provider.requests.length,
                5,
                "All native metrics histories use exactly their scripted provider requests",
              );
            }),
        );
      }),
    ),
);

test(
  "real Pi receipts recover after failed and incomplete responses",
  { timeout: 240_000 },
  (t: TestContext) =>
    Effect.runPromise(
      Effect.gen(function* () {
        yield* withReceiptMetrics(
          "metrics-recovery",
          t.signal,
          ({ metricTurn, provider }) =>
            Effect.gen(function* () {
              const command =
                "node -e \"setTimeout(() => console.log('tool interval complete'), 600)\"";
              const mixedFailure = yield* metricTurn(
                "measure mixed model failure",
                [
                  {
                    kind: "tool",
                    command,
                    outputTokens: 100,
                    holdMs: 150,
                    responseModel: "wire-failed",
                  },
                  { kind: "fail" },
                ],
              );
              assert.equal(mixedFailure.outcome, "failed");
              for (const field of [
                "model",
                "outputTokens",
                "responseMilliseconds",
              ]) {
                assert.equal(
                  Object.hasOwn(mixedFailure, field),
                  false,
                  `Mixed failed task omits ${field}`,
                );
              }
              const recovered = yield* metricTurn(
                "verify zero output attribution after failure",
                [{ kind: "text", content: "", outputTokens: 0, holdMs: 100 }],
              );
              assert.equal(recovered.model, "receipt-model");
              assert.equal(Object.hasOwn(recovered, "outputTokens"), false);
              for (const finishReason of ["length", "tool_calls"] as const) {
                const incomplete = yield* metricTurn(
                  `observe native ${finishReason} outcome`,
                  [
                    {
                      kind: "text",
                      content: "Incomplete provider response.",
                      outputTokens: 100,
                      holdMs: 150,
                      finishReason,
                    },
                  ],
                );
                assert.equal(
                  incomplete.outcome,
                  "failed",
                  `Native ${finishReason} is not a successful completion`,
                );
                assert.equal(Object.hasOwn(incomplete, "outputTokens"), false);
                assert.equal(
                  Object.hasOwn(incomplete, "responseMilliseconds"),
                  false,
                );
              }
              const subsequent = yield* metricTurn(
                "finish normally after incomplete outcomes",
                [
                  {
                    kind: "text",
                    content: "Normal subsequent task.",
                    outputTokens: 40,
                    holdMs: 150,
                  },
                ],
              );
              assert.equal(
                subsequent.outcome,
                "done",
                "A new run uses its own final assistant reason",
              );
              assert.equal(
                provider.requests.length,
                6,
                "All recovery histories use exactly their scripted provider requests",
              );
            }),
        );
      }),
    ),
);

test(
  "real Pi receipts record canonical focused check labels",
  { timeout: 240_000 },
  (t: TestContext) =>
    Effect.runPromise(
      Effect.gen(function* () {
        yield* withReceiptMetrics(
          "focused-checks",
          t.signal,
          ({ family, metricTurn, provider }) =>
            Effect.gen(function* () {
              mkdirSync(path.join(family.project, "test"));
              writeFileSync(
                path.join(family.project, "test/WorkedFor.test.ts"),
                'process.exit(process.execArgv.includes("--experimental-strip-types") ? 1 : 0);\n',
              );
              const focused = yield* metricTurn(
                "run focused native process checks",
                [
                  {
                    kind: "tool",
                    command: "node --test test/WorkedFor.test.ts",
                  },
                  {
                    kind: "tool",
                    toolName: "powershell",
                    command:
                      "node --test --experimental-strip-types test/WorkedFor.test.ts",
                  },
                  {
                    kind: "text",
                    content: "Focused checks complete.",
                    outputTokens: 40,
                    holdMs: 150,
                  },
                ],
              );
              assert.deepEqual(focused.checks, [
                { label: "node --test (focused)", outcome: "passed" },
                { label: "node --test (focused)", outcome: "failed" },
              ]);
              assert.doesNotMatch(
                JSON.stringify(focused),
                /(?:WorkedFor|Footer)\.test\.ts/u,
                "Observed focused checks persist canonical labels without paths",
              );
              assert.equal(
                provider.requests.length,
                3,
                "Focused checks use exactly their scripted provider requests",
              );
            }),
        );
      }),
    ),
);

test(
  "real Pi saves each accepted goal turn's receipt before continuing",
  { timeout: 240_000 },
  (t: TestContext) =>
    Effect.runPromise(
      Effect.gen(function* () {
        yield* withReceiptMetrics(
          "goal-receipts",
          t.signal,
          ({
            terminal,
            observer,
            sessionFile,
            provider,
            metricTurn,
            settlementCount,
          }) =>
            Effect.gen(function* () {
              yield* metricTurn(
                "complete an ordinary turn before starting the goal",
                [
                  {
                    kind: "text",
                    content: "Ordinary turn finished.",
                    outputTokens: 30,
                  },
                ],
              );
              const timingsBeforeGoal = readFileSync(observer.timings, "utf8")
                .trim()
                .split(/\r?\n/u).length;
              const beforeGoal = workedForEntries(sessionFile);
              provider.plan(
                {
                  kind: "tool",
                  toolName: "killeros_goal_update",
                  outputTokens: 100,
                  holdMs: 150,
                  decision: {
                    status: "continue",
                    evidence: "Measured the first accepted turn.",
                    nextAction: "Complete the second accepted turn.",
                  },
                },
                {
                  kind: "text",
                  content: "First goal turn finished.",
                  outputTokens: 40,
                  holdMs: 150,
                },
                {
                  kind: "tool",
                  toolName: "killeros_goal_update",
                  outputTokens: 100,
                  holdMs: 150,
                  decision: {
                    status: "complete",
                    evidence:
                      "Measured both accepted turns and their independent receipts.",
                  },
                },
                {
                  kind: "text",
                  content: "Second goal turn finished.",
                  outputTokens: 100,
                  holdMs: 150,
                },
              );
              yield* Effect.all(
                [
                  waitForReceiptSettlement(
                    observer.events,
                    settlementCount() + 2,
                    t.signal,
                    40_000,
                  ),
                  Effect.promise(() =>
                    terminal.submitEditorText(
                      "/goal Count receipts across two accepted goal turns",
                      { signal: t.signal },
                    ),
                  ),
                ],
                { concurrency: "unbounded" },
              );
              const goalReceipts = workedForEntries(sessionFile);
              assert.equal(goalReceipts.length, beforeGoal.length + 2);
              assert.deepEqual(
                goalReceipts.slice(0, beforeGoal.length),
                beforeGoal,
              );
              for (const [index, entry] of goalReceipts.slice(-2).entries()) {
                assert.equal(entry.data.outcome, "done");
                assert.equal(
                  entry.data.tokens,
                  index === 0 ? 1_940 : 2_000,
                  "Each goal turn counts only its own two provider calls",
                );
                assert.equal(entry.data.outputTokens, index === 0 ? 140 : 200);
              }
              const goalStarts = readFileSync(observer.timings, "utf8")
                .trim()
                .split(/\r?\n/u)
                .slice(timingsBeforeGoal)
                .map((line) => record(JSON.parse(line), "native goal timing"))
                .filter((event) => event.event === "agent_start");
              assert.deepEqual(
                goalStarts.map((event) => event.receiptCount),
                [beforeGoal.length, beforeGoal.length + 1],
                "First goal receipt is already durable before the authorized second turn starts",
              );
              assert.equal(provider.requests.length, 5);
            }),
        );
      }),
    ),
);

test(
  "real Pi receipts settle completed, stopped, and failed TUI turns",
  { timeout: 300_000 },
  (t: TestContext) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const failures: unknown[] = [];
        const diagnostics: RecordValue[] = [];
        const directories: string[] = [];

        const family = createFamily("lifecycle");
        directories.push(family.directory);
        initProject(family.project);
        const provider = new ReceiptProvider();
        let terminal: PiTerminalProcess | undefined;
        const screens: RecordValue = {};
        const body = Effect.gen(function* () {
          const port = yield* provider.listen();
          writeProviderConfig(family.agent, port);
          const observer = receiptObserver(family.directory);
          const sessionFile = path.join(family.directory, "session-a.jsonl");
          provider.plan({
            kind: "text",
            content: "Normal settlement.",
            outputTokens: 40,
          });
          provider.plan(
            { kind: "tool", command: "npm run check" },
            {
              kind: "text",
              content: "Single check completed.",
              outputTokens: 30,
            },
          );
          provider.plan(
            { kind: "tool", command: "npm test -- --runInBand" },
            { kind: "tool", command: "npm test" },
            { kind: "tool", command: "npm run check" },
            { kind: "tool", command: "npm test || true" },
            { kind: "text", content: "Check completed.", outputTokens: 30 },
          );
          provider.plan(
            {
              kind: "tool",
              command: "npm test",
              outputTokens: 100,
              holdMs: 150,
            },
            {
              kind: "text",
              content: "Slow cancellation.",
              outputTokens: 40,
              holdMs: 60_000,
            },
          );
          provider.plan(
            {
              kind: "tool",
              command: "node -e \"console.log('before failure')\"",
              outputTokens: 100,
              holdMs: 150,
            },
            { kind: "fail" },
          );
          const owner = (terminal = new PiTerminalProcess({
            file: nodeExecutable(),
            args: [
              cliPath,
              "--model",
              "receipts-local/receipt-model",
              "--thinking",
              "off",
              "--tools",
              "bash",
              "--session",
              sessionFile,
              "--offline",
              "--approve",
              "--no-context-files",
              "--no-skills",
              "--no-prompt-templates",
              "--no-themes",
              "--no-mcp",
              "--no-extensions",
              "--extension",
              path.join(repositoryRoot, "Killeros.ts"),
              "--extension",
              observer.extension,
            ],
            cwd: family.project,
            env: family.env,
            cols: 120,
            rows: 34,
          }));
          const submit = Effect.fnUntraced(function* (text: string) {
            assert.ok(terminal);
            const activeTerminal = terminal;
            const after = terminal.sequence;
            activeTerminal.write(`${text}${enter}`);
            return after;
          });
          yield* Effect.promise(() =>
            owner.waitForScreen(
              (screen) =>
                screen.includes("KillerOS") && screen.includes("ctx 100%"),
              { signal: t.signal },
            ),
          );
          const beforeNormal = yield* submit("normal turn");
          screens.normal = yield* Effect.promise(() =>
            owner.waitForScreen(
              (screen) =>
                screen.includes("Normal settlement.") &&
                /✓ Done · \d+s/u.test(screen),
              { signal: t.signal, after: beforeNormal },
            ),
          );

          yield* waitForReceiptSettlement(observer.events, 1, t.signal);
          const beforeCheck = yield* submit("run the check");
          screens.singleCheck = yield* Effect.promise(() =>
            owner.waitForScreen(
              (screen) =>
                screen.includes("Single check completed.") &&
                screen.includes("Check failed: npm run check ×"),
              { signal: t.signal, after: beforeCheck },
            ),
          );

          yield* waitForReceiptSettlement(observer.events, 2, t.signal);
          const beforeOrderedChecks = yield* submit("run the ordered checks");
          screens.check = yield* Effect.promise(() =>
            owner.waitForScreen(
              (screen) =>
                screen.includes("Check completed.") &&
                screen.includes("Checks: 1 passed · 1 failed"),
              { signal: t.signal, after: beforeOrderedChecks },
            ),
          );

          yield* waitForReceiptSettlement(observer.events, 3, t.signal);
          const beforeStopped = yield* submit("cancellable turn");
          yield* Effect.promise(() =>
            owner.waitForScreen(
              (screen) => screen.includes("Slow cancellation."),
              { signal: t.signal, after: beforeStopped },
            ),
          );
          terminal.write("\x1b");
          const stopped = yield* Effect.promise(() =>
            owner.waitForScreen((screen) => /■ Stopped · \d+s/u.test(screen), {
              signal: t.signal,
            }),
          );
          screens.stopped = stopped;
          const stoppedLine =
            stopped
              .split("\n")
              .find((line) => /■ Stopped · \d+s/u.test(line)) ?? "";
          assert.doesNotMatch(
            stoppedLine,
            /tok\/s/u,
            "A stopped run must not display a newly calculated rate",
          );

          yield* waitForReceiptSettlement(observer.events, 4, t.signal);
          const beforeFailed = yield* submit("failing turn");
          const failed = yield* Effect.promise(() =>
            owner.waitForScreen((screen) => /× Failed · \d+s/u.test(screen), {
              signal: t.signal,
              after: beforeFailed,
            }),
          );
          screens.failed = failed;
          const failedLine =
            failed.split("\n").find((line) => /× Failed · \d+s/u.test(line)) ??
            "";
          assert.doesNotMatch(
            failedLine,
            /tok\/s/u,
            "A failed run must not display a newly calculated rate",
          );

          yield* waitForReceiptSettlement(observer.events, 5, t.signal);
          const entries = workedForEntries(sessionFile);
          assert.equal(
            entries.length,
            5,
            "Each settled TUI turn appends exactly one durable receipt",
          );
          assert.equal(
            entries[0]?.data.outcome,
            "done",
            "Normal settlement maps stop to done",
          );
          assert.deepEqual(entries[1]?.data.checks, [
            { label: "npm run check", outcome: "failed" },
          ]);
          const checkedEntry = entries[2]?.data;
          assert.equal(checkedEntry?.outcome, "done");
          assert.equal(checkedEntry?.version, 4);
          assert.deepEqual(checkedEntry?.omittedChecks, {
            passed: 0,
            failed: 0,
          });
          assert.ok(
            typeof checkedEntry?.milliseconds === "number" &&
              Number.isFinite(checkedEntry.milliseconds) &&
              checkedEntry.milliseconds >= 0,
          );
          assert.ok(
            typeof checkedEntry?.tokens === "number" &&
              Number.isFinite(checkedEntry.tokens) &&
              checkedEntry.tokens >= 0,
          );
          assert.deepEqual(
            checkedEntry?.checks,
            [
              { label: "npm test", outcome: "passed" },
              { label: "npm run check", outcome: "failed" },
            ],
            "Recognized checks retain their outcomes and order; arguments and compound commands are excluded",
          );
          const stoppedEntry = entries[3]?.data;
          assert.equal(
            stoppedEntry?.outcome,
            "stopped",
            "Cancellation records Stopped",
          );
          assert.equal(
            Object.hasOwn(stoppedEntry ?? {}, "outputTokens"),
            false,
            "Stopped runs persist no throughput tokens",
          );
          assert.equal(
            Object.hasOwn(stoppedEntry ?? {}, "responseMilliseconds"),
            false,
            "Stopped runs persist no throughput interval",
          );
          assert.deepEqual(
            stoppedEntry?.checks,
            [{ label: "npm test", outcome: "passed" }],
            "Cancellation preserves checks completed earlier in the same turn",
          );
          const failedEntry = entries[4]?.data;
          assert.equal(
            failedEntry?.outcome,
            "failed",
            "Provider error maps to failed",
          );
          assert.equal(
            Object.hasOwn(failedEntry ?? {}, "outputTokens"),
            false,
            "Failed runs persist no throughput tokens",
          );
          assert.equal(
            Object.hasOwn(failedEntry ?? {}, "responseMilliseconds"),
            false,
            "Failed runs persist no throughput interval",
          );
          assert.equal(
            provider.requests.length,
            12,
            "Turns use exactly their planned provider requests",
          );
          assert.deepEqual(yield* Effect.promise(() => owner.close()), {
            code: 0,
            forced: false,
          });
        });
        const outcome = yield* Effect.exit(body);
        if (Exit.isFailure(outcome)) {
          const error = Cause.squash(outcome.cause);
          failures.push(error);
          diagnostics.push({
            family: "lifecycle-tui",
            error: error instanceof Error ? error.message : String(error),
            providerRequests: provider.requests.length,
            providerErrors: provider.errors,
            terminal: terminal?.diagnostics(),
            screens,
          });
        }
        if (terminal) {
          const closing = terminal;
          const cleanupOutcome = yield* Effect.exit(
            Effect.gen(function* () {
              const result = yield* Effect.promise(() => closing.close());
              if (result.code !== 0 || result.forced || result.failure)
                failures.push(
                  new Error(
                    `Lifecycle terminal cleanup: ${JSON.stringify(result)}`,
                  ),
                );
            }),
          );
          if (Exit.isFailure(cleanupOutcome))
            failures.push(Cause.squash(cleanupOutcome.cause));
        }
        const providerOutcome = yield* Effect.exit(provider.close());
        if (Exit.isFailure(providerOutcome))
          failures.push(Cause.squash(providerOutcome.cause));
        failures.push(...provider.errors);

        if (failures.length > 0) {
          throwScenarioFailure({
            directory: directories[0] ?? repositoryRoot,
            message: "Receipt lifecycle scenario failed",
            errors: failures,
            diagnostics: JSON.stringify({
              platform: process.platform,
              node: process.version,
              pi: piVersion,
              diagnostics,
            }),
          });
        }
        for (const directory of directories)
          yield* Effect.promise(() => removeDirectoryEventually(directory));
      }),
    ),
);

test(
  "real Pi omits receipts in RPC sessions",
  { timeout: 300_000 },
  (t: TestContext) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const failures: unknown[] = [];
        const diagnostics: RecordValue[] = [];
        const directories: string[] = [];
        const family = createFamily("rpc");
        directories.push(family.directory);
        initProject(family.project);
        const provider = new ReceiptProvider();
        let rpc: PiRpcProcess | undefined;
        const body = Effect.gen(function* () {
          const port = yield* provider.listen();
          writeProviderConfig(family.agent, port);
          const observer = receiptObserver(family.directory);
          const sessionFile = path.join(family.directory, "session-b.jsonl");
          provider.plan({
            kind: "text",
            content: "Rpc settlement.",
            outputTokens: 20,
          });
          const owner = (rpc = new PiRpcProcess({
            cliPath,
            cwd: family.project,
            env: family.env,
            args: [
              "--mode",
              "rpc",
              "--model",
              "receipts-local/receipt-model",
              "--thinking",
              "off",
              "--tools",
              "bash",
              "--session",
              sessionFile,
              "--offline",
              "--approve",
              "--no-context-files",
              "--no-skills",
              "--no-prompt-templates",
              "--no-themes",
              "--no-mcp",
              "--no-extensions",
              "--extension",
              path.join(repositoryRoot, "Killeros.ts"),
              "--extension",
              observer.extension,
            ],
          }));
          const state = record(
            (yield* Effect.promise(() =>
              owner.command(
                "get_state",
                {},
                { timeoutMs: 30_000, signal: t.signal },
              ),
            )).data,
            "RPC state",
          );
          assert.equal(stringField(state, "sessionFile"), sessionFile);
          yield* Effect.promise(() =>
            owner.command(
              "prompt",
              { message: "rpc turn" },
              { timeoutMs: 60_000, signal: t.signal },
            ),
          );
          const settled = yield* Effect.promise(() =>
            owner.waitFor((record) => record.type === "agent_settled", {
              signal: t.signal,
              timeoutMs: 60_000,
            }),
          );
          assert.ok(isRecord(settled));
          assert.equal(provider.requests.length, 1);
          yield* waitForReceiptSettlement(observer.events, 1, t.signal);
          assert.deepEqual(yield* Effect.promise(() => owner.close()), {
            exit: { code: 0, signal: null },
            forced: false,
          });
          const entries = workedForEntries(sessionFile);
          assert.equal(
            entries.length,
            0,
            "Non-TUI modes append no worked-for receipts",
          );
        });
        const outcome = yield* Effect.exit(body);
        if (Exit.isFailure(outcome)) {
          const error = Cause.squash(outcome.cause);
          failures.push(error);
          diagnostics.push({
            family: "rpc",
            error: error instanceof Error ? error.message : String(error),
            providerRequests: provider.requests.length,
            providerErrors: provider.errors,
            rpc: rpc?.diagnostics(),
          });
        }
        if (rpc) {
          const closing = rpc;
          const cleanupOutcome = yield* Effect.exit(
            Effect.gen(function* () {
              const result = yield* Effect.promise(() => closing.close());
              if (result.forced || result.exit.code !== 0)
                failures.push(
                  new Error(`RPC cleanup: ${JSON.stringify(result)}`),
                );
            }),
          );
          if (Exit.isFailure(cleanupOutcome))
            failures.push(Cause.squash(cleanupOutcome.cause));
        }
        const providerOutcome = yield* Effect.exit(provider.close());
        if (Exit.isFailure(providerOutcome))
          failures.push(Cause.squash(providerOutcome.cause));
        failures.push(...provider.errors);
        if (failures.length > 0) {
          throwScenarioFailure({
            directory: directories[0] ?? repositoryRoot,
            message: "Receipt lifecycle scenario failed",
            errors: failures,
            diagnostics: JSON.stringify({
              platform: process.platform,
              node: process.version,
              pi: piVersion,
              diagnostics,
            }),
          });
        }
        for (const directory of directories)
          yield* Effect.promise(() => removeDirectoryEventually(directory));
      }),
    ),
);

test(
  "real Pi omits receipts in untrusted TUI sessions",
  { timeout: 300_000 },
  (t: TestContext) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const failures: unknown[] = [];
        const diagnostics: RecordValue[] = [];
        const directories: string[] = [];
        const family = createFamily("untrusted");
        directories.push(family.directory);
        initProject(family.project);
        mkdirSync(path.join(family.project, ".pi"));
        writeFileSync(path.join(family.project, ".pi/settings.json"), "{}");
        const provider = new ReceiptProvider();
        let terminal: PiTerminalProcess | undefined;
        const screens: RecordValue = {};
        const body = Effect.gen(function* () {
          const port = yield* provider.listen();
          writeProviderConfig(family.agent, port);
          const observer = receiptObserver(family.directory);
          const sessionFile = path.join(family.directory, "session-c.jsonl");
          provider.plan({
            kind: "text",
            content: "Untrusted settlement.",
            outputTokens: 20,
          });
          const owner = (terminal = new PiTerminalProcess({
            file: nodeExecutable(),
            args: [
              cliPath,
              "--model",
              "receipts-local/receipt-model",
              "--thinking",
              "off",
              "--tools",
              "bash",
              "--session",
              sessionFile,
              "--offline",
              "--no-approve",
              "--no-context-files",
              "--no-skills",
              "--no-prompt-templates",
              "--no-themes",
              "--no-mcp",
              "--no-extensions",
              "--extension",
              path.join(repositoryRoot, "Killeros.ts"),
              "--extension",
              observer.extension,
            ],
            cwd: family.project,
            env: family.env,
            cols: 120,
            rows: 34,
          }));
          yield* Effect.promise(() =>
            owner.waitForScreen(
              (screen) =>
                screen.includes("KillerOS") && screen.includes("not trusted"),
              { signal: t.signal },
            ),
          );
          const before = terminal.sequence;
          terminal.write(`untrusted turn${enter}`);
          const untrusted = yield* Effect.promise(() =>
            owner.waitForScreen(
              (screen) => screen.includes("Untrusted settlement."),
              { signal: t.signal, after: before },
            ),
          );
          yield* waitForReceiptSettlement(observer.events, 1, t.signal);
          assert.deepEqual(yield* Effect.promise(() => owner.close()), {
            code: 0,
            forced: false,
          });
          screens.untrusted = terminal.screen();
          assert.doesNotMatch(
            untrusted + terminal.screen(),
            /Worked for|✓ Done|■ Stopped|× Failed/u,
            "Untrusted projects must not render a receipt",
          );
          assert.equal(
            workedForEntries(sessionFile).length,
            0,
            "Untrusted projects append no durable receipt",
          );
          assert.equal(provider.requests.length, 1);
          assert.deepEqual(yield* Effect.promise(() => owner.close()), {
            code: 0,
            forced: false,
          });
        });
        const outcome = yield* Effect.exit(body);
        if (Exit.isFailure(outcome)) {
          const error = Cause.squash(outcome.cause);
          failures.push(error);
          diagnostics.push({
            family: "untrusted",
            error: error instanceof Error ? error.message : String(error),
            providerRequests: provider.requests.length,
            providerErrors: provider.errors,
            terminal: terminal?.diagnostics(),
            screens,
          });
        }
        if (terminal) {
          const closing = terminal;
          const cleanupOutcome = yield* Effect.exit(
            Effect.gen(function* () {
              const result = yield* Effect.promise(() => closing.close());
              if (result.code !== 0 || result.forced || result.failure)
                failures.push(
                  new Error(
                    `Untrusted terminal cleanup: ${JSON.stringify(result)}`,
                  ),
                );
            }),
          );
          if (Exit.isFailure(cleanupOutcome))
            failures.push(Cause.squash(cleanupOutcome.cause));
        }
        const providerOutcome = yield* Effect.exit(provider.close());
        if (Exit.isFailure(providerOutcome))
          failures.push(Cause.squash(providerOutcome.cause));
        failures.push(...provider.errors);
        if (failures.length > 0) {
          throwScenarioFailure({
            directory: directories[0] ?? repositoryRoot,
            message: "Receipt lifecycle scenario failed",
            errors: failures,
            diagnostics: JSON.stringify({
              platform: process.platform,
              node: process.version,
              pi: piVersion,
              diagnostics,
            }),
          });
        }
        for (const directory of directories)
          yield* Effect.promise(() => removeDirectoryEventually(directory));
      }),
    ),
);

const printOrJsonModeSettlesWithoutReceipt = Effect.fnUntraced(function* (
  mode: "print" | "json",
  signal: AbortSignal,
) {
  const failures: unknown[] = [];
  const diagnostics: RecordValue[] = [];
  const directories: string[] = [];
  const family = createFamily(mode);
  directories.push(family.directory);
  const provider = new ReceiptProvider();
  const body = Effect.gen(function* () {
    initProject(family.project);
    const port = yield* provider.listen();
    writeProviderConfig(family.agent, port);
    const observer = receiptObserver(family.directory);
    const sessionFile = path.join(family.directory, `session-${mode}.jsonl`);
    provider.plan({
      kind: "text",
      content: `Receipt ${mode} completed.`,
      outputTokens: 20,
    });
    const invocation = promisify(execFile)(
      nodeExecutable(),
      [
        cliPath,
        "--print",
        ...(mode === "json" ? ["--mode", "json"] : []),
        "--model",
        "receipts-local/receipt-model",
        "--thinking",
        "off",
        "--tools",
        "bash",
        "--session",
        sessionFile,
        "--offline",
        "--approve",
        "--no-context-files",
        "--no-skills",
        "--no-prompt-templates",
        "--no-themes",
        "--no-mcp",
        "--no-extensions",
        "--extension",
        path.join(repositoryRoot, "Killeros.ts"),
        "--extension",
        observer.extension,
        `complete the ${mode} receipt boundary`,
      ],
      {
        cwd: family.project,
        env: shareLaunchCaches(family.env),
        timeout: 30_000,
        maxBuffer: 2_097_152,
        signal,
      },
    );
    invocation.child.stdin?.end();
    const [result] = yield* Effect.all(
      [
        Effect.promise(() => invocation),
        waitForReceiptSettlement(observer.events, 1, signal),
      ],
      { concurrency: "unbounded" },
    );
    assert.equal(invocation.child.exitCode, 0, `${mode} exits naturally`);
    assert.match(
      result.stdout,
      new RegExp(`Receipt ${mode} completed\\.`, "u"),
    );
    assert.equal(provider.requests.length, 1);
    assert.deepEqual(
      workedForEntries(sessionFile),
      [],
      `${mode} persists no worked-for receipt`,
    );
    if (mode === "json") {
      const events = result.stdout
        .trim()
        .split(/\r?\n/u)
        .map((line) => record(JSON.parse(line), "native JSON output"));
      assert.equal(
        events.filter((event) => event.type === "agent_settled").length,
        1,
      );
    }
  });
  const outcome = yield* Effect.exit(body);
  if (Exit.isFailure(outcome)) {
    const error = Cause.squash(outcome.cause);
    failures.push(error);
    diagnostics.push({
      family: mode,
      directory: family.directory,
      providerRequests: provider.requests.length,
    });
  }
  const providerOutcome = yield* Effect.exit(provider.close());
  if (Exit.isFailure(providerOutcome))
    failures.push(Cause.squash(providerOutcome.cause));
  failures.push(...provider.errors);
  if (failures.length > 0) {
    throwScenarioFailure({
      directory: directories[0] ?? repositoryRoot,
      message: "Receipt lifecycle scenario failed",
      errors: failures,
      diagnostics: JSON.stringify({
        platform: process.platform,
        node: process.version,
        pi: piVersion,
        diagnostics,
      }),
    });
  }
  for (const directory of directories)
    yield* Effect.promise(() => removeDirectoryEventually(directory));
});

test(
  "real Pi print mode settles without appending receipts",
  { timeout: 300_000 },
  (t: TestContext) =>
    Effect.runPromise(
      Effect.gen(function* () {
        yield* printOrJsonModeSettlesWithoutReceipt("print", t.signal);
      }),
    ),
);

test(
  "real Pi JSON mode settles without appending receipts",
  { timeout: 300_000 },
  (t: TestContext) =>
    Effect.runPromise(
      Effect.gen(function* () {
        yield* printOrJsonModeSettlesWithoutReceipt("json", t.signal);
      }),
    ),
);

function isRecord(value: unknown): value is RecordValue {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function record(value: unknown, label: string): RecordValue {
  assert.ok(isRecord(value), `Expected ${label} to be an object`);
  return value;
}

function stringField(value: RecordValue, key: string): string {
  const field = value[key];
  assert.ok(typeof field === "string", `Expected ${key} to be a string`);
  return field;
}
