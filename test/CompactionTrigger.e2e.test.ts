import { makeBarrier, type Barrier } from "./support/Barrier.ts";
import { isRecord } from "./support/JsonRecord.ts";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { watch, type FSWatcher } from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { SessionManager } from "./support/PiModules.ts";
import { nodeDirectory, nodeExecutable } from "./support/NodeRuntime.ts";
import { removeDirectoryEventually } from "./support/FileCleanup.ts";
import { PiRpcProcess, type PiRpcRecord } from "./support/PiRpcProcess.ts";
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
const fixtureProvider = "compaction-trigger";
const fixtureKey = "compaction-trigger-fixture-key";
const observerTimeoutMs = 45_000;
const evidenceRoot = path.join(
  repositoryRoot,
  ".pi/compact-codex-20261023/compaction-trigger",
);

type JsonObject = Record<string, unknown>;
type RpcCloseResult = Awaited<ReturnType<PiRpcProcess["close"]>>;
type TerminalCloseResult = Awaited<ReturnType<PiTerminalProcess["close"]>>;
type ProviderOutcome = "finished" | "closed";
type ProviderResponse =
  | {
      kind: "text";
      content: string;
      usageTokens?: number;
      callsTool?: boolean;
    }
  | { kind: "goal"; decision: JsonObject; usageTokens?: number };
type ProviderReply =
  | ProviderResponse
  | { kind: "error"; status: number; message: string };
type ProviderPlan =
  | ProviderReply
  | { kind: "held"; barrier: Barrier; response: ProviderReply };
type ProviderObservation = {
  index: number;
  body: JsonObject;
  completion: Promise<ProviderOutcome>;
};

type ProbeEvent = JsonObject & { sequence: number; type: string };
type FixtureBase = {
  directory: string;
  project: string;
  agent: string;
  sessions: string;
  temporary: string;
  sessionFile: string;
  observerFile: string;
  planFile: string;
  provider: LocalProvider;
  signal: AbortSignal;
  acknowledgedSequence: number;
};
type RpcFixture = FixtureBase & { kind: "rpc"; rpc: PiRpcProcess };
type TuiFixture = FixtureBase & { kind: "tui"; terminal: PiTerminalProcess };
type Fixture = RpcFixture | TuiFixture;
type CancellationStage =
  | {
      kind: "normal-result" | "production-entrypoint";
      name: string;
      compactionAction: "none";
      prompt: string;
      usage: number;
      requests: 2;
    }
  | {
      kind: "provider-retry";
      name: string;
      compactionAction: "none";
      prompt: string;
      usage: number;
      requests: 1;
    }
  | {
      kind: "goal-compaction";
      name: string;
      compactionAction: "cancel-on-abort";
      prompt: string;
      usage: number;
      requests: 1;
    }
  | {
      kind: "ordinary-compaction";
      name: string;
      compactionAction: "cancel-on-abort";
      prompt: string;
      usage: number;
      requests: 1;
    };
type RpcRecordWatch = { stop(): PiRpcRecord[] };
type FixtureEvidence = {
  snapshot: JsonObject;
  probePlan: JsonObject;
  probeEvents: ProbeEvent[];
  captureErrors: string[];
};

function record(value: unknown, label: string): JsonObject {
  if (!isRecord(value)) throw new Error(`${label} must be a JSON object`);
  return value;
}

function records(value: unknown, label: string): JsonObject[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  return value.map((entry, index) => record(entry, `${label}[${index}]`));
}

function stringField(value: JsonObject, field: string): string {
  const candidate = value[field];
  if (typeof candidate !== "string")
    throw new Error(`${field} must be a string`);
  return candidate;
}

function numberField(value: JsonObject, field: string): number {
  const candidate = value[field];
  if (typeof candidate !== "number" || !Number.isFinite(candidate))
    throw new Error(`${field} must be a finite number`);
  return candidate;
}

function readJsonObject(filePath: string, label: string): JsonObject {
  return record(JSON.parse(readFileSync(filePath, "utf8")), label);
}

function readJsonLines(filePath: string, label: string): JsonObject[] {
  const contents = readFileSync(filePath, "utf8");
  return contents
    .split(/\r?\n/u)
    .filter(Boolean)
    .map((line, index) => record(JSON.parse(line), `${label}[${index + 1}]`));
}

function errorText(error: unknown): string {
  return error instanceof Error
    ? (error.stack ?? error.message)
    : String(error);
}

function captureEnvironment(): string {
  return JSON.stringify(
    Object.entries(process.env).sort(([left], [right]) =>
      left.localeCompare(right),
    ),
  );
}

function isolatedEnvironment(
  directory: string,
  agentDirectory: string,
  additional: Readonly<Record<string, string>>,
): NodeJS.ProcessEnv {
  const inherited = new Map(
    Object.entries(process.env).map(([key, value]) => [
      key.toLowerCase(),
      value,
    ]),
  );
  const temporary = path.join(directory, "tmp");
  const appData = path.join(directory, "appdata");
  const localAppData = path.join(directory, "localappdata");
  const emptyGitConfig = path.join(directory, "empty-git-config");
  mkdirSync(temporary, { recursive: true });
  mkdirSync(appData, { recursive: true });
  mkdirSync(localAppData, { recursive: true });
  writeFileSync(emptyGitConfig, "", "utf8");

  const env: NodeJS.ProcessEnv = {
    HOME: directory,
    USERPROFILE: directory,
    APPDATA: appData,
    LOCALAPPDATA: localAppData,
    TEMP: temporary,
    TMP: temporary,
    PATH: nodeDirectory(),
    GIT_CONFIG_GLOBAL: emptyGitConfig,
    GIT_CONFIG_SYSTEM: emptyGitConfig,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_NO_LAZY_FETCH: "1",
    PI_CODING_AGENT_DIR: agentDirectory,
    PI_OFFLINE: "1",
    PI_SKIP_VERSION_CHECK: "1",
    PI_TELEMETRY: "0",
    KILLEROS_COMPACTION_OBSERVER: path.join(directory, "probe.jsonl"),
    KILLEROS_COMPACTION_PLAN: path.join(directory, "probe-plan.json"),
    KILLEROS_COMPACTION_AGENT_END_ACK: path.join(directory, "agent-end.ack"),
    KILLEROS_COMPACTION_AGENT_END_RELEASE: path.join(
      directory,
      "agent-end.release",
    ),
    KILLEROS_COMPACTION_AGENT_END_MARKER: "agent-end-control-token",
    ...additional,
  };
  for (const key of ["SystemRoot", "WINDIR", "ComSpec", "PATHEXT"]) {
    const value = inherited.get(key.toLowerCase());
    if (value !== undefined) env[key] = value;
  }
  const secrets = Object.keys(env).filter((key) =>
    /(?:api.?key|token|secret|credential|mcp)/iu.test(key),
  );
  assert.deepEqual(
    secrets,
    [],
    "The isolated child environment must not inherit credentials or MCP configuration",
  );
  return env;
}

function probeExtensionSource(): string {
  return String.raw`import { appendFileSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

const observerPath = process.env.KILLEROS_COMPACTION_OBSERVER;
const planPath = process.env.KILLEROS_COMPACTION_PLAN;
const agentEndAck = process.env.KILLEROS_COMPACTION_AGENT_END_ACK;
const agentEndRelease = process.env.KILLEROS_COMPACTION_AGENT_END_RELEASE;
const agentEndMarker = process.env.KILLEROS_COMPACTION_AGENT_END_MARKER;
if (!observerPath || !planPath || !agentEndAck || !agentEndRelease || !agentEndMarker) {
  throw new Error("Compaction probe paths are missing");
}
let sequence = 0;
let compactionIndex = 0;
let agentEndHeld = false;
let settledPromptSent = false;
let releaseCompaction = () => {};
const readPlan = () => JSON.parse(readFileSync(planPath, "utf8"));
function record(type, details = {}) {
  appendFileSync(observerPath, JSON.stringify({ sequence: ++sequence, type, ...details }) + "\n", "utf8");
}
function publishGate(filePath, token) {
  const temporary = filePath + "." + process.pid + ".tmp";
  writeFileSync(temporary, token + "\n", { encoding: "utf8", flag: "wx" });
  renameSync(temporary, filePath);
}
async function waitForRelease(filePath, token) {
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    try {
      if (readFileSync(filePath, "utf8") === token + "\n") return;
    } catch (error) {
      if (!error || typeof error !== "object" || !("code" in error) || error.code !== "ENOENT") throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("Compaction probe release gate timed out");
}

export default function observeCompaction(pi) {
  pi.registerTool({
    name: "fixture_tool",
    label: "Fixture tool",
    description: "Finishes the request",
    parameters: { type: "object", properties: {} },
    execute: async (_id, _params, signal) => {
      if (readPlan().toolWaitsForCancel) {
        const cancelled = new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
        record("tool_waiting");
        await cancelled;
      }
      return {
        content: [{ type: "text", text: "Finished.".padEnd(readPlan().toolOutputLength ?? 0, ".") }],
        details: {},
        terminate: true,
      };
    },
  });
  pi.registerCommand("fixture-compaction-release", {
    description: "Finish the held compaction",
    handler: async () => releaseCompaction(),
  });
  pi.registerCommand("fixture-compaction-abort", {
    description: "Abort the real request before releasing the observed agent-end barrier",
    handler: async (_args, ctx) => {
      ctx.abort();
      record("abort_requested", { mode: ctx.mode });
      publishGate(agentEndRelease, agentEndMarker);
    },
  });
  pi.on("session_start", (_event, ctx) => {
    const commands = pi.getCommands().map((command) => command.name);
    record("session_start", {
      mode: ctx.mode,
      hasGoalCommand: commands.includes("goal"),
      hasAutoCompactCommand: commands.includes("auto-compact"),
      hasNotificationCommand: commands.includes("notification"),
    });
  });
  pi.on("agent_start", (_event, ctx) => {
    record("agent_start", { mode: ctx.mode });
    if (readPlan().rivalCommand)
      pi.registerCommand("auto-compact", { description: "Rival command", handler: async () => {} });
  });
  pi.on("message_start", (event) => record("message_start", {
    role: event.message.role,
    customType: event.message.role === "custom" ? event.message.customType : undefined,
    display: event.message.role === "custom" ? event.message.display : undefined,
  }));
  pi.on("turn_end", (event, ctx) => record("turn_end", {
    mode: ctx.mode,
    turnIndex: event.turnIndex,
    usage: ctx.getContextUsage() ?? null,
  }));
  pi.on("agent_end", async (event, ctx) => {
    const assistant = [...event.messages].reverse().find((message) => message.role === "assistant");
    record("agent_end", {
      mode: ctx.mode,
      stopReason: assistant?.stopReason ?? null,
      errorMessage: assistant?.role === "assistant" ? assistant.errorMessage ?? null : null,
    });
    const plan = readPlan();
    if (!agentEndHeld && plan.holdAtAgentEnd === true) {
      agentEndHeld = true;
      publishGate(agentEndAck, agentEndMarker);
      await waitForRelease(agentEndRelease, agentEndMarker);
    }
  });
  pi.on("agent_settled", async (event, ctx) => {
    record("agent_settled", {
      mode: ctx.mode,
      aborted: event.aborted === true,
      idle: ctx.isIdle(),
      pending: ctx.hasPendingMessages(),
    });
    const { settledPrompt } = readPlan();
    if (!settledPrompt || settledPromptSent) return;
    settledPromptSent = true;
    await new Promise((resolve) => setTimeout(resolve, 200));
    pi.sendUserMessage(settledPrompt);
  });
  pi.on("session_before_compact", async (event) => {
    const plan = readPlan();
    const action = plan.compactActions?.[compactionIndex++] ?? "default";
    record("session_before_compact", {
      action,
      reason: event.reason,
      willRetry: event.willRetry,
      tokensBefore: event.preparation.tokensBefore,
      hasSummarizableMessages: event.preparation.messagesToSummarize.length > 0,
      signalAbortedAtEntry: event.signal.aborted,
    });
    if (action.startsWith("held-")) {
      const released = new Promise((resolve) => { releaseCompaction = resolve; });
      record("compaction_held");
      await released;
    }
    if (action === "held-cancel") return { cancel: true };
    if (action === "custom" || action === "held-custom") {
      return { compaction: {
        summary: "Local compaction fixture summary.",
        firstKeptEntryId: event.preparation.firstKeptEntryId,
        tokensBefore: event.preparation.tokensBefore,
      } };
    }
    if (action === "cancel") return { cancel: true };
    if (action === "cancel-on-abort") {
      if (!event.signal.aborted) await new Promise((resolve) => event.signal.addEventListener("abort", resolve, { once: true }));
      record("compaction_cancel_signal", { aborted: event.signal.aborted });
      return { cancel: true };
    }
    return undefined;
  });
  pi.on("session_compact", async (event) => {
    record("session_compact", {
      reason: event.reason,
      fromExtension: event.fromExtension,
      summary: event.compactionEntry.summary,
    });
    const { compactionEndDelay } = readPlan();
    if (compactionEndDelay) await new Promise((resolve) => setTimeout(resolve, compactionEndDelay));
  });
  pi.on("session_compact_failed", (event) => record("session_compact_failed", {
    reason: event.reason,
    errorMessage: event.errorMessage ?? null,
    aborted: event.aborted,
    willRetry: event.willRetry,
    fromExtension: event.fromExtension,
  }));
}
`;
}

class LocalProvider {
  private readonly server: Server;
  private readonly plans: ProviderPlan[] = [];
  private readonly waiters = new Set<{
    count: number;
    resolve(request: ProviderObservation): void;
    reject(error: Error): void;
    timer: ReturnType<typeof setTimeout>;
    signal: AbortSignal;
    abort: () => void;
  }>();
  private readonly barriers = new Set<Barrier>();
  private readonly handlers = new Set<Promise<void>>();
  private base = "";
  readonly requests: ProviderObservation[] = [];
  readonly faults: string[] = [];

  constructor() {
    this.server = createServer((request, response) => {
      const handler = Effect.runPromise(this.handleRequest(request, response));
      this.handlers.add(handler);
      void handler.then(
        () => this.handlers.delete(handler),
        (error: unknown) => {
          if (this.faults.length < 16)
            this.faults.push(errorText(error).slice(0, 4_000));
          this.handlers.delete(handler);
        },
      );
    });
    this.server.requestTimeout = 30_000;
    this.server.headersTimeout = 10_000;
  }

  get baseUrl(): string {
    if (!this.base)
      throw new Error("The loopback compaction provider is not listening");
    return this.base;
  }

  get remainingPlans(): number {
    return this.plans.length;
  }

  listen(): Effect.Effect<void> {
    return Effect.promise(
      () =>
        new Promise<void>((resolve, reject) => {
          const failed = (error: Error): void => reject(error);
          this.server.once("error", failed);
          this.server.listen(0, "127.0.0.1", () => {
            this.server.off("error", failed);
            const address = this.server.address();
            if (!address || typeof address === "string") {
              reject(
                new Error(
                  "The loopback provider did not receive a TCP address",
                ),
              );
              return;
            }
            this.base = `http://127.0.0.1:${address.port}/v1`;
            resolve();
          });
        }),
    );
  }

  enqueue(plan: ProviderPlan): void {
    this.plans.push(plan);
    if (plan.kind === "held") this.barriers.add(plan.barrier);
  }

  holdNext(response: ProviderReply): Barrier {
    const barrier = makeBarrier();
    this.enqueue({ kind: "held", barrier, response });
    return barrier;
  }

  waitForRequest(
    count: number,
    signal: AbortSignal,
  ): Effect.Effect<ProviderObservation> {
    const requests = this.requests;
    const waiters = this.waiters;
    const removeWaiter = (waiter: {
      timer: ReturnType<typeof setTimeout>;
      signal: AbortSignal;
      abort: () => void;
    }) => this.removeWaiter(waiter);
    return Effect.gen(function* () {
      if (!Number.isSafeInteger(count) || count < 1)
        throw new Error(`Invalid provider request count ${count}`);
      const existing = requests[count - 1];
      if (existing) return existing;
      if (signal.aborted)
        throw signal.reason instanceof Error
          ? signal.reason
          : new Error("Provider request wait was cancelled");
      return yield* Effect.promise(
        () =>
          new Promise<ProviderObservation>((resolve, reject) => {
            const waiter = {
              count,
              resolve,
              reject,
              timer: setTimeout(() => {
                removeWaiter(waiter);
                reject(
                  new Error(`Timed out waiting for provider request ${count}`),
                );
              }, observerTimeoutMs),
              signal,
              abort: () => {
                removeWaiter(waiter);
                reject(
                  signal.reason instanceof Error
                    ? signal.reason
                    : new Error("Provider request wait was cancelled"),
                );
              },
            };
            signal.addEventListener("abort", waiter.abort, { once: true });
            waiters.add(waiter);
          }),
      );
    });
  }

  releaseAll(): void {
    for (const barrier of this.barriers) barrier.release();
  }

  summary(): JsonObject {
    return {
      requestCount: this.requests.length,
      remainingPlans: this.remainingPlans,
      waitingObservers: this.waiters.size,
      faults: this.faults.slice(0, 8),
      statuses: this.requests.map((request) => request.body),
    };
  }

  close(): Effect.Effect<void> {
    const server = this.server;
    const handlers = this.handlers;
    const waiters = this.waiters;
    const faults = this.faults;
    const releaseAll = () => this.releaseAll();
    return Effect.gen(function* () {
      releaseAll();
      if (server.listening) {
        const closed = new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        });
        const shutdownOutcome = yield* Effect.exit(
          waitWithTimeout(closed, 10_000, "loopback provider shutdown"),
        );
        if (Exit.isFailure(shutdownOutcome)) {
          const error = Cause.squash(shutdownOutcome.cause);
          server.closeAllConnections();
          yield* waitWithTimeout(
            closed,
            5_000,
            "loopback provider shutdown after closing owned connections",
          );
          throw error;
        }
      }
      yield* waitWithTimeout(
        Promise.all([...handlers]).then(() => undefined),
        10_000,
        "provider handlers",
      );
      assert.equal(
        waiters.size,
        0,
        "all provider request observers must be stopped",
      );
      assert.deepEqual(
        faults,
        [],
        "the loopback provider must not record fixture faults",
      );
    });
  }

  private removeWaiter(waiter: {
    timer: ReturnType<typeof setTimeout>;
    signal: AbortSignal;
    abort: () => void;
  }): void {
    clearTimeout(waiter.timer);
    waiter.signal.removeEventListener("abort", waiter.abort);
    this.waiters.delete(
      waiter as typeof this.waiters extends Set<infer T> ? T : never,
    );
  }

  private readBody(request: IncomingMessage): Effect.Effect<JsonObject> {
    return Effect.gen(function* () {
      const chunks: Buffer[] = [];
      let bytes = 0;
      yield* Effect.promise(async () => {
        for await (const chunk of request) {
          assert.ok(
            chunk instanceof Uint8Array,
            "provider request chunks must be bytes",
          );
          bytes += chunk.byteLength;
          assert.ok(
            bytes <= 1_048_576,
            "provider request body must remain below 1 MiB",
          );
          chunks.push(Buffer.from(chunk));
        }
      });
      return record(
        JSON.parse(Buffer.concat(chunks).toString("utf8")),
        "provider request body",
      );
    });
  }

  private handleRequest(
    request: IncomingMessage,
    response: ServerResponse,
  ): Effect.Effect<void> {
    const plans = this.plans;
    const requests = this.requests;
    const faults = this.faults;
    const readBody = (bodyRequest: IncomingMessage) =>
      this.readBody(bodyRequest);
    const resolveWaiters = (observation: ProviderObservation) =>
      this.resolveWaiters(observation);
    return Effect.gen(function* () {
      const requestOutcome = yield* Effect.exit(
        Effect.gen(function* () {
          assert.equal(request.method, "POST");
          assert.equal(request.url, "/v1/chat/completions");
          assert.equal(request.headers.authorization, `Bearer ${fixtureKey}`);
          const body = yield* readBody(request);
          const plan = plans.shift();
          assert.ok(
            plan,
            `provider request ${requests.length + 1} must have a scripted response`,
          );
          let resolveCompletion: (outcome: ProviderOutcome) => void = () => {};
          const completion = new Promise<ProviderOutcome>((resolve) => {
            resolveCompletion = resolve;
          });
          response.once("finish", () => resolveCompletion("finished"));
          response.once("close", () =>
            resolveCompletion(
              response.writableFinished ? "finished" : "closed",
            ),
          );
          const observation = {
            index: requests.length + 1,
            body,
            completion,
          };
          requests.push(observation);
          resolveWaiters(observation);

          let outcome: ProviderReply;
          if (plan.kind === "held") {
            yield* Effect.promise(() => plan.barrier.released);
            outcome = plan.response;
          } else {
            outcome = plan;
          }
          if (response.destroyed || response.writableEnded) return;
          if (outcome.kind === "error") {
            response.writeHead(outcome.status, {
              "content-type": "application/json",
              connection: "close",
              ...(outcome.status === 429 ? { "retry-after": "30" } : {}),
            });
            response.end(
              JSON.stringify({
                error: {
                  message: outcome.message,
                  type:
                    outcome.status === 429
                      ? "rate_limit_error"
                      : "server_error",
                },
              }),
            );
            return;
          }

          const usageTokens = outcome.usageTokens;
          const callsTool =
            outcome.kind === "goal" || outcome.callsTool === true;
          const delta =
            outcome.kind === "text"
              ? {
                  content: outcome.content,
                  ...(callsTool
                    ? {
                        tool_calls: [
                          {
                            index: 0,
                            id: `compaction-tool-${observation.index}`,
                            type: "function",
                            function: { name: "fixture_tool", arguments: "{}" },
                          },
                        ],
                      }
                    : {}),
                }
              : {
                  tool_calls: [
                    {
                      index: 0,
                      id: `compaction-goal-${observation.index}`,
                      type: "function",
                      function: {
                        name: "killeros_goal_update",
                        arguments: JSON.stringify(outcome.decision),
                      },
                    },
                  ],
                };
          const usage =
            usageTokens === undefined
              ? undefined
              : {
                  prompt_tokens: Math.max(0, usageTokens - 1),
                  completion_tokens: 1,
                  total_tokens: usageTokens,
                };
          response.writeHead(200, {
            "content-type": "text/event-stream",
            connection: "close",
          });
          response.end(
            `data: ${JSON.stringify({
              id: `compaction-trigger-${observation.index}`,
              model: typeof body.model === "string" ? body.model : "local",
              choices: [
                {
                  index: 0,
                  delta,
                  finish_reason: callsTool ? "tool_calls" : "stop",
                },
              ],
              ...(usage === undefined ? {} : { usage }),
            })}\n\ndata: [DONE]\n\n`,
          );
        }),
      );
      if (Exit.isFailure(requestOutcome)) {
        const error = Cause.squash(requestOutcome.cause);
        if (faults.length < 16) faults.push(errorText(error).slice(0, 4_000));
        if (!response.destroyed && !response.writableEnded) {
          response.writeHead(500, {
            "content-type": "text/plain",
            connection: "close",
          });
          response.end("Compaction fixture provider rejected the request");
        }
      }
    });
  }

  private resolveWaiters(observation: ProviderObservation): void {
    for (const waiter of this.waiters) {
      if (waiter.count !== observation.index) continue;
      this.removeWaiter(waiter);
      waiter.resolve(observation);
    }
  }
}

function waitWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
): Effect.Effect<T> {
  return Effect.promise(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Timed out waiting for ${label}`)),
          timeoutMs,
        );
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  });
}

function writeProbePlan(
  filePath: string,
  plan: {
    compactActions: string[];
    compactionEndDelay?: number;
    holdAtAgentEnd?: boolean;
    settledPrompt?: string;
    toolOutputLength?: number;
    toolWaitsForCancel?: boolean;
    rivalCommand?: boolean;
  },
): void {
  writeFileSync(filePath, `${JSON.stringify(plan)}\n`, "utf8");
}

function writePiConfiguration(options: {
  agent: string;
  providerUrl: string;
  reserveTokens: number;
  keepRecentTokens: number;
  percentRemaining?: number;
  compactionEnabled?: boolean;
  preferenceEnabled?: boolean;
  contextWindows?: readonly number[];
  completionSound?: boolean;
  retry?: "off" | "slow";
}): void {
  writeFileSync(
    path.join(options.agent, "settings.json"),
    JSON.stringify(
      {
        cacheWarming: "off",
        compaction: {
          enabled: options.compactionEnabled ?? true,
          reserveTokens: options.reserveTokens,
          keepRecentTokens: options.keepRecentTokens,
        },
        retry:
          options.retry === "slow"
            ? {
                enabled: true,
                maxRetries: 1,
                baseDelayMs: 30_000,
                maxAgentDelayMs: 30_000,
                provider: { maxRetries: 0 },
              }
            : { enabled: false, maxRetries: 0, provider: { maxRetries: 0 } },
        defaultThinkingLevel: "off",
      },
      null,
      2,
    ),
    "utf8",
  );
  const contextWindows = options.contextWindows ?? [100_000];
  writeFileSync(
    path.join(options.agent, "models.json"),
    JSON.stringify(
      {
        providers: {
          [fixtureProvider]: {
            api: "openai-completions",
            apiKey: fixtureKey,
            baseUrl: options.providerUrl,
            models: contextWindows.map((contextWindow) => {
              const id =
                contextWindow === 200_000
                  ? "large"
                  : contextWindow === 128_000
                    ? "medium"
                    : "local";
              return {
                id,
                name: `Compaction trigger ${contextWindow}`,
                reasoning: false,
                input: ["text"],
                contextWindow,
                maxTokens: 2_000,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              };
            }),
          },
        },
      },
      null,
      2,
    ),
    "utf8",
  );
  writeFileSync(
    path.join(options.agent, "killeros.json"),
    JSON.stringify(
      {
        autoCompaction: {
          enabled:
            options.preferenceEnabled ?? options.compactionEnabled ?? true,
          percentRemaining: options.percentRemaining,
        },
        ...(options.completionSound === undefined
          ? {}
          : { completionSound: options.completionSound }),
      },
      null,
      2,
    ),
    "utf8",
  );
}

function makeSession(
  project: string,
  sessions: string,
  seedHistory: boolean,
  seedCompaction = false,
): string {
  if (!seedHistory) return path.join(sessions, "compaction-session.jsonl");
  const manager = SessionManager.create(project, sessions);
  const first = manager.appendMessage({
    role: "user",
    content: `Older saved context for real compaction. ${"Keep this history available to the native cut-point planner. ".repeat(120)}`,
    timestamp: Date.now() - 10_000,
  });
  if (seedCompaction)
    manager.appendCompaction(
      "Saved historical summary before any reported post-compaction usage.",
      first,
      80_000,
    );
  const sessionFile = manager.getSessionFile();
  assert.ok(sessionFile, "the seeded session must have a saved file");
  return sessionFile;
}

function createBaseFixture(options: {
  label: string;
  percentRemaining?: number;
  compactionEnabled?: boolean;
  preferenceEnabled?: boolean;
  reserveTokens: number;
  keepRecentTokens: number;
  contextWindows?: readonly number[];
  seedHistory?: boolean;
  seedCompaction?: boolean;
  completionSound?: boolean;
  retry?: "off" | "slow";
  compactActions: string[];
  holdAtAgentEnd?: boolean;
  signal: AbortSignal;
}): Effect.Effect<FixtureBase> {
  return createBaseFixtureAsync(options);
}

function createBaseFixtureAsync(
  options: Parameters<typeof createBaseFixture>[0],
): Effect.Effect<FixtureBase> {
  return Effect.gen(function* () {
    const directory = mkdtempSync(
      path.join(tmpdir(), `.killeros-compaction-trigger-${options.label}-`),
    );
    const project = path.join(directory, "project");
    const agent = path.join(directory, "agent");
    const sessions = path.join(directory, "sessions");
    const temporary = path.join(directory, "tmp");
    mkdirSync(project);
    mkdirSync(agent);
    mkdirSync(sessions);
    mkdirSync(temporary);
    const provider = new LocalProvider();
    const attempt = Effect.gen(function* () {
      yield* provider.listen();
      writePiConfiguration({
        agent,
        providerUrl: provider.baseUrl,
        reserveTokens: options.reserveTokens,
        keepRecentTokens: options.keepRecentTokens,
        percentRemaining: options.percentRemaining,
        compactionEnabled: options.compactionEnabled,
        preferenceEnabled: options.preferenceEnabled,
        contextWindows: options.contextWindows,
        completionSound: options.completionSound,
        retry: options.retry,
      });
      const sessionFile = makeSession(
        project,
        sessions,
        options.seedHistory ?? true,
        options.seedCompaction,
      );
      const observerFile = path.join(directory, "probe.jsonl");
      const planFile = path.join(directory, "probe-plan.json");
      writeFileSync(observerFile, "", "utf8");
      writeProbePlan(planFile, {
        compactActions: options.compactActions,
        holdAtAgentEnd: options.holdAtAgentEnd,
      });
      writeFileSync(
        path.join(directory, "compaction-probe.mjs"),
        probeExtensionSource(),
        "utf8",
      );
      return {
        directory,
        project,
        agent,
        sessions,
        temporary,
        sessionFile,
        observerFile,
        planFile,
        provider,
        signal: options.signal,
        acknowledgedSequence: 0,
      };
    });
    const outcome = yield* Effect.exit(attempt);
    if (Exit.isFailure(outcome)) {
      provider.releaseAll();
      yield* Effect.exit(provider.close());
      yield* Effect.promise(() => removeDirectoryEventually(directory));
      throw Cause.squash(outcome.cause);
    }
    return outcome.value;
  });
}

function childArguments(options: {
  mode: "rpc" | "tui";
  modelId: "local" | "large";
  tools?: string;
  sessionFile: string;
  directory: string;
  probeFirst?: boolean;
}): string[] {
  const extensions = [
    repositoryRoot,
    path.join(options.directory, "compaction-probe.mjs"),
  ];
  if (options.probeFirst) extensions.reverse();
  return [
    ...(options.mode === "rpc" ? ["--mode", "rpc"] : []),
    "--model",
    `${fixtureProvider}/${options.modelId}`,
    "--thinking",
    "off",
    ...(options.tools === undefined
      ? ["--no-tools"]
      : ["--tools", options.tools]),
    "--session",
    options.sessionFile,
    "--session-dir",
    path.join(options.directory, "sessions"),
    "--offline",
    "--approve",
    "--no-context-files",
    "--no-skills",
    "--no-prompt-templates",
    "--no-themes",
    "--no-mcp",
    "--no-extensions",
    ...extensions.flatMap((extension) => ["--extension", extension]),
  ];
}

function startRpcFixture(
  options: Parameters<typeof createBaseFixture>[0] & {
    tools?: string;
    modelId?: "local" | "large";
    probeFirst?: boolean;
  },
): Effect.Effect<RpcFixture> {
  return Effect.gen(function* () {
    const base = yield* createBaseFixture(options);
    const env = isolatedEnvironment(base.directory, base.agent, {});
    const rpc = new PiRpcProcess({
      cliPath,
      cwd: base.project,
      env,
      args: childArguments({
        mode: "rpc",
        modelId: options.modelId ?? "local",
        tools: options.tools,
        sessionFile: base.sessionFile,
        directory: base.directory,
        probeFirst: options.probeFirst,
      }),
    });
    const fixture: RpcFixture = { ...base, kind: "rpc", rpc };
    const attempt = Effect.gen(function* () {
      const started = yield* waitForProbe(
        fixture,
        (event) => event.type === "session_start",
        `RPC session_start for ${options.label}`,
      );
      assert.equal(started.mode, "rpc");
      assert.equal(
        started.hasAutoCompactCommand,
        true,
        `${options.label}: load the real KillerOS entry point`,
      );
      assert.equal(
        fixture.provider.requests.length,
        0,
        `${options.label}: startup must not call the provider`,
      );
      const startupState = yield* getRpcState(fixture);
      assertIdle(startupState, `${options.label} startup`);
      return fixture;
    });
    const outcome = yield* Effect.exit(attempt);
    if (Exit.isFailure(outcome)) {
      const error = Cause.squash(outcome.cause);
      fixture.provider.releaseAll();
      const cleanupErrors = yield* closeFixture(fixture);
      if (cleanupErrors.length > 0)
        throw new AggregateError(
          [error, ...cleanupErrors],
          `${options.label}: RPC startup and cleanup failed`,
        );
      throw error;
    }
    return outcome.value;
  });
}

function startTuiFixture(
  options: Parameters<typeof createBaseFixture>[0] & { tools?: string },
): Effect.Effect<TuiFixture> {
  return Effect.gen(function* () {
    const base = yield* createBaseFixture(options);
    const env = isolatedEnvironment(base.directory, base.agent, {});
    const terminal = new PiTerminalProcess({
      file: nodeExecutable(),
      args: [
        cliPath,
        ...childArguments({
          mode: "tui",
          modelId: "local",
          tools: options.tools,
          sessionFile: base.sessionFile,
          directory: base.directory,
        }),
      ],
      cwd: base.project,
      env,
      cols: 110,
      rows: 34,
    });
    const fixture: TuiFixture = { ...base, kind: "tui", terminal };
    const attempt = Effect.gen(function* () {
      const started = yield* waitForProbe(
        fixture,
        (event) => event.type === "session_start",
        `TUI session_start for ${options.label}`,
      );
      assert.equal(started.mode, "tui");
      assert.equal(
        started.hasAutoCompactCommand,
        true,
        `${options.label}: load the real KillerOS entry point`,
      );
      yield* waitForTerminalScreen(
        fixture,
        (screen) => screen.includes("❯"),
        "TUI startup",
      );
      return fixture;
    });
    const outcome = yield* Effect.exit(attempt);
    if (Exit.isFailure(outcome)) {
      const error = Cause.squash(outcome.cause);
      fixture.provider.releaseAll();
      const cleanupErrors = yield* closeFixture(fixture);
      if (cleanupErrors.length > 0)
        throw new AggregateError(
          [error, ...cleanupErrors],
          `${options.label}: TUI startup and cleanup failed`,
        );
      throw error;
    }
    return outcome.value;
  });
}

function readProbeEvents(fixture: FixtureBase): ProbeEvent[] {
  if (!existsSync(fixture.observerFile)) return [];
  return readJsonLines(fixture.observerFile, "compaction probe event").map(
    (event, index) => {
      const sequence = numberField(event, "sequence");
      const type = stringField(event, "type");
      assert.equal(
        sequence,
        index + 1,
        "probe event sequences must be contiguous",
      );
      return { ...event, sequence, type };
    },
  );
}

function waitForProbe(
  fixture: FixtureBase,
  predicate: (event: ProbeEvent) => boolean,
  label: string,
  afterSequence = 0,
): Effect.Effect<ProbeEvent> {
  return waitForFileChange(fixture.observerFile, fixture.signal, label, () =>
    readProbeEvents(fixture).find(
      (candidate) => candidate.sequence > afterSequence && predicate(candidate),
    ),
  );
}

function waitForFileChange<T>(
  filePath: string,
  signal: AbortSignal,
  label: string,
  read: () => T | undefined,
  timeoutMs = observerTimeoutMs,
): Effect.Effect<T> {
  return Effect.gen(function* () {
    if (signal.aborted)
      throw new Error(`${label} wait was cancelled`, {
        cause: signal.reason,
      });
    return yield* Effect.promise(
      () =>
        new Promise<T>((resolve, reject) => {
          let settled = false;
          let watcher: FSWatcher | undefined;
          const finish = (error?: Error, value?: T): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            watcher?.close();
            signal.removeEventListener("abort", abort);
            if (error) reject(error);
            else if (value !== undefined) resolve(value);
            else reject(new Error(`${label} finished without a value`));
          };
          const check = (): void => {
            try {
              const value = read();
              if (value !== undefined) finish(undefined, value);
            } catch (error) {
              finish(error instanceof Error ? error : new Error(String(error)));
            }
          };
          const abort = (): void =>
            finish(
              new Error(`${label} wait was cancelled`, {
                cause: signal.reason,
              }),
            );
          const timer = setTimeout(
            () => finish(new Error(`Timed out waiting for ${label}`)),
            timeoutMs,
          );
          signal.addEventListener("abort", abort, { once: true });
          try {
            watcher = watch(
              path.dirname(filePath),
              { persistent: false },
              (_event, filename) => {
                if (
                  filename === null ||
                  filename.toString() === path.basename(filePath)
                )
                  check();
              },
            );
            watcher.on("error", (error) => finish(error));
            check();
          } catch (error) {
            finish(error instanceof Error ? error : new Error(String(error)));
          }
        }),
    );
  });
}

function observeRpcRecords(fixture: RpcFixture, after: number): RpcRecordWatch {
  const recordsSeen: PiRpcRecord[] = [];
  const controller = new AbortController();
  let failure: Error | undefined;
  const pending = fixture.rpc.waitForRecord(
    (entry) => {
      recordsSeen.push(entry);
      return false;
    },
    { after, timeoutMs: 240_000, signal: controller.signal },
  );
  void pending.catch((error: unknown) => {
    if (!controller.signal.aborted)
      failure = error instanceof Error ? error : new Error(String(error));
  });
  return {
    stop() {
      if (!controller.signal.aborted)
        controller.abort(
          new Error(
            "RPC record observation ended at an acknowledged lifecycle boundary",
          ),
        );
      if (failure) throw failure;
      return recordsSeen;
    },
  };
}

function acknowledgeRpcBatch(fixture: RpcFixture, label: string): void {
  const through = fixture.rpc.currentSequence;
  const first = fixture.rpc.firstSequence;
  const count = fixture.rpc.retainedRecordCount;
  assert.equal(
    first,
    fixture.acknowledgedSequence + 1,
    `${label}: retained RPC records must be contiguous`,
  );
  assert.equal(
    count,
    through - fixture.acknowledgedSequence,
    `${label}: acknowledge the complete observed RPC batch`,
  );
  fixture.rpc.acknowledge(through);
  fixture.acknowledgedSequence = through;
  assert.equal(
    fixture.rpc.retainedRecordCount,
    0,
    `${label}: acknowledged RPC records must be released`,
  );
}

function rpcCommand(
  fixture: RpcFixture,
  type: string,
  fields: JsonObject = {},
): Effect.Effect<PiRpcRecord> {
  return Effect.promise(() =>
    fixture.rpc.command(type, fields, {
      timeoutMs: observerTimeoutMs,
      signal: fixture.signal,
    }),
  );
}

function getRpcState(fixture: RpcFixture): Effect.Effect<JsonObject> {
  return Effect.gen(function* () {
    const response = yield* rpcCommand(fixture, "get_state");
    return record(response.data, "RPC state");
  });
}

function getRpcEntries(fixture: RpcFixture): Effect.Effect<JsonObject[]> {
  return Effect.gen(function* () {
    const response = yield* rpcCommand(fixture, "get_entries");
    const data = record(response.data, "RPC entries response");
    return records(data.entries, "RPC session entries");
  });
}

function assertIdle(state: JsonObject, label: string): void {
  assert.equal(state.isStreaming, false, `${label}: Pi must not be streaming`);
  assert.equal(
    state.isCompacting,
    false,
    `${label}: Pi must not be compacting`,
  );
  assert.equal(
    state.pendingMessageCount,
    0,
    `${label}: the pending message queue must be empty`,
  );
}

function waitForSettlements(
  fixture: RpcFixture,
  after: number,
  count: number,
  label: string,
): Effect.Effect<number> {
  return Effect.gen(function* () {
    let cursor = after;
    for (let index = 0; index < count; index += 1) {
      const settled = yield* Effect.promise(() =>
        fixture.rpc.waitForRecord((entry) => entry.type === "agent_settled", {
          after: cursor,
          timeoutMs: observerTimeoutMs,
          signal: fixture.signal,
        }),
      );
      cursor = settled.sequence;
    }
    const state = yield* getRpcState(fixture);
    assert.equal(
      state.isStreaming,
      false,
      `${label}: Pi must have settled the request`,
    );
    assert.equal(
      state.pendingMessageCount,
      0,
      `${label}: Pi must have no queued messages`,
    );
    return cursor;
  });
}

function submitRpcPrompt(
  fixture: RpcFixture,
  message: string,
  expectedDisposition: "handled" | "started" = "started",
): Effect.Effect<number> {
  return Effect.gen(function* () {
    const cursor = fixture.rpc.currentSequence;
    const response = yield* rpcCommand(fixture, "prompt", { message });
    const data = record(response.data, `${message} prompt response`);
    assert.equal(
      data.disposition,
      expectedDisposition,
      `${message}: public RPC disposition`,
    );
    return cursor;
  });
}

function waitForNotification(
  fixture: RpcFixture,
  after: number,
  predicate: (message: string) => boolean,
  label: string,
  expectedType?: string,
): Effect.Effect<PiRpcRecord> {
  return Effect.gen(function* () {
    const notification = yield* Effect.promise(() =>
      fixture.rpc.waitFor(
        (entry) =>
          entry.type === "extension_ui_request" &&
          entry.method === "notify" &&
          typeof entry.message === "string" &&
          predicate(entry.message),
        { after, timeoutMs: observerTimeoutMs, signal: fixture.signal },
      ),
    );
    if (expectedType !== undefined)
      assert.equal(
        notification.notifyType ?? "info",
        expectedType,
        `${label}: notification type`,
      );
    return notification;
  });
}

function compactionEntries(entries: JsonObject[]): JsonObject[] {
  return entries.filter((entry) => entry.type === "compaction");
}

function customMessageStarts(
  fixture: FixtureBase,
  customType: string,
): ProbeEvent[] {
  return readProbeEvents(fixture).filter(
    (event) =>
      event.type === "message_start" &&
      event.role === "custom" &&
      event.customType === customType,
  );
}

function assertHiddenContinuationEntries(
  entries: JsonObject[],
  expected: number,
): void {
  const content = "Continue the interrupted task from the compacted context.";
  const hidden = entries.filter(
    (entry) =>
      entry.type === "custom_message" &&
      entry.customType === "killeros-auto-compaction",
  );
  assert.equal(hidden.length, expected);
  for (const entry of hidden) {
    assert.equal(entry.content, content);
    assert.equal(entry.display, false);
  }
  const userMessages = entries
    .filter((entry) => entry.type === "message")
    .map((entry) => record(entry.message, "persisted message"))
    .filter((message) => message.role === "user");
  assert.equal(
    userMessages.some((message) =>
      JSON.stringify(message.content).includes(content),
    ),
    false,
    "The hidden continuation must not be persisted as a forged user message",
  );
}

function goalStates(entries: JsonObject[]): JsonObject[] {
  return entries.flatMap((entry) => {
    if (entry.type !== "custom" || entry.customType !== "killeros-goal")
      return [];
    const data = record(entry.data, "saved goal entry data");
    return [record(data.state, "saved goal state")];
  });
}

function last<T>(values: T[], label: string): T {
  const value = values.at(-1);
  assert.ok(value, `${label}: expected a value`);
  return value;
}

function probeCount(fixture: FixtureBase, type: string): number {
  return readProbeEvents(fixture).filter((event) => event.type === type).length;
}

function waitForTerminalScreen(
  fixture: TuiFixture,
  predicate: (screen: string) => boolean,
  label: string,
  after = fixture.terminal.sequence,
): Effect.Effect<string> {
  return Effect.gen(function* () {
    const terminal = fixture.terminal;
    const outcome = yield* Effect.exit(
      Effect.promise(() =>
        terminal.waitForScreen(predicate, {
          signal: fixture.signal,
          after,
          timeoutMs: observerTimeoutMs,
        }),
      ),
    );
    if (Exit.isFailure(outcome))
      throw new Error(
        `${label}: terminal screen was not reached\n${terminal.diagnostics()}`,
        { cause: Cause.squash(outcome.cause) },
      );
    return outcome.value;
  });
}

function waitForProviderRequest(
  fixture: Fixture,
  count: number,
): Effect.Effect<ProviderObservation> {
  return fixture.provider.waitForRequest(count, fixture.signal);
}

function sessionFileEntries(fixture: FixtureBase): JsonObject[] {
  if (!existsSync(fixture.sessionFile)) return [];
  return readJsonLines(fixture.sessionFile, "saved session entry");
}

function processSnapshot(fixture: Fixture): JsonObject {
  return fixture.kind === "rpc"
    ? {
        kind: fixture.kind,
        provider: fixture.provider.summary(),
        rpc: fixture.rpc.diagnostics(),
      }
    : {
        kind: fixture.kind,
        provider: fixture.provider.summary(),
        terminal: fixture.terminal.diagnostics(),
      };
}

function closeFixture(fixture: Fixture): Effect.Effect<unknown[]> {
  return Effect.gen(function* () {
    const errors: unknown[] = [];
    fixture.provider.releaseAll();
    try {
      if (existsSync(path.join(fixture.directory, "agent-end.ack"))) {
        writeFileSync(
          path.join(fixture.directory, "agent-end.release"),
          "agent-end-control-token\n",
          "utf8",
        );
      }
    } catch (error) {
      errors.push(error);
    }
    if (fixture.kind === "rpc") {
      const rpc = fixture.rpc;
      const closeOutcome = yield* Effect.exit(
        Effect.gen(function* () {
          const result: RpcCloseResult = yield* Effect.promise(() =>
            rpc.close(),
          );
          if (
            result.exit.code !== 0 ||
            result.exit.signal !== null ||
            result.forced ||
            result.treeCleanupError !== undefined
          ) {
            errors.push(
              new Error(
                `Pi RPC did not exit naturally: ${JSON.stringify(result)}\n${rpc.diagnostics()}`,
              ),
            );
          }
        }),
      );
      if (Exit.isFailure(closeOutcome))
        errors.push(Cause.squash(closeOutcome.cause));
    } else {
      const terminal = fixture.terminal;
      const closeOutcome = yield* Effect.exit(
        Effect.gen(function* () {
          const result: TerminalCloseResult = yield* Effect.promise(() =>
            terminal.close(),
          );
          if (
            result.code !== 0 ||
            result.forced ||
            result.failure !== undefined
          ) {
            errors.push(
              new Error(
                `Pi TUI did not exit naturally: ${JSON.stringify(result)}\n${terminal.diagnostics()}`,
              ),
            );
          }
        }),
      );
      if (Exit.isFailure(closeOutcome))
        errors.push(Cause.squash(closeOutcome.cause));
    }
    const providerOutcome = yield* Effect.exit(fixture.provider.close());
    if (Exit.isFailure(providerOutcome))
      errors.push(Cause.squash(providerOutcome.cause));
    return errors;
  });
}

function removeFixture(fixture: FixtureBase): Effect.Effect<unknown[]> {
  return Effect.gen(function* () {
    const errors: unknown[] = [];
    const removeOutcome = yield* Effect.exit(
      Effect.gen(function* () {
        yield* Effect.promise(() =>
          removeDirectoryEventually(fixture.directory),
        );
        assert.equal(
          existsSync(fixture.directory),
          false,
          "the owned compaction fixture directory must be removed",
        );
      }),
    );
    if (Exit.isFailure(removeOutcome))
      errors.push(Cause.squash(removeOutcome.cause));
    return errors;
  });
}

function reportFailure(options: {
  scenarioId: string;
  message: string;
  errors: unknown[];
  evidence: FixtureEvidence[];
  details?: JsonObject;
}): Effect.Effect<never> {
  return Effect.gen(function* () {
    let reportDirectory: string;
    try {
      mkdirSync(evidenceRoot, { recursive: true });
      reportDirectory = mkdtempSync(
        path.join(evidenceRoot, `${options.scenarioId}-failure-`),
      );
    } catch (error) {
      throw new AggregateError(
        [...options.errors, error],
        `${options.message}; failure evidence directory could not be created`,
      );
    }
    throwScenarioFailure({
      directory: reportDirectory,
      message: options.message,
      errors: options.errors,
      diagnostics: JSON.stringify(
        {
          scenarioId: options.scenarioId,
          node: process.version,
          platform: process.platform,
          details: options.details,
          fixtures: options.evidence.map((evidence) => evidence.snapshot),
          probePlans: options.evidence.map((evidence) => evidence.probePlan),
          probeEvents: options.evidence.map((evidence) => evidence.probeEvents),
          evidenceCaptureErrors: options.evidence.map(
            (evidence) => evidence.captureErrors,
          ),
        },
        null,
        2,
      ).slice(0, 48_000),
    });
  });
}

function captureFailureEvidence(fixtures: Fixture[]): FixtureEvidence[] {
  return fixtures.map((fixture) => {
    const captureErrors: string[] = [];
    let snapshot: JsonObject = {};
    let probePlan: JsonObject = {};
    let probeEvents: ProbeEvent[] = [];
    try {
      snapshot = processSnapshot(fixture);
    } catch (error) {
      captureErrors.push(
        `process snapshot: ${errorText(error).slice(0, 2_000)}`,
      );
    }
    try {
      probePlan = readJsonObject(fixture.planFile, "compaction probe plan");
    } catch (error) {
      captureErrors.push(`probe plan: ${errorText(error).slice(0, 2_000)}`);
    }
    try {
      probeEvents = readProbeEvents(fixture).slice(-80);
    } catch (error) {
      captureErrors.push(`probe events: ${errorText(error).slice(0, 2_000)}`);
    }
    return { snapshot, probePlan, probeEvents, captureErrors };
  });
}

function assertOnlySettledReceipts(
  entries: JsonObject[],
  expectedOutcome: string,
  label: string,
): JsonObject[] {
  const receipts = entries.flatMap((entry) => {
    if (entry.type !== "custom" || entry.customType !== "killeros-worked-for")
      return [];
    return [record(entry.data, `${label} worked-for data`)];
  });
  assert.equal(
    receipts.length,
    1,
    `${label}: one receipt is written at final settlement`,
  );
  assert.equal(
    receipts[0]?.outcome,
    expectedOutcome,
    `${label}: receipt outcome`,
  );
  return receipts;
}

test(
  "Percentage threshold gates compaction until /auto-compact changes the next eligibility check",
  { timeout: 240_000 },
  (t: TestContext) =>
    Effect.runPromise(
      Effect.gen(function* () {
        assert.equal(
          process.platform,
          "win32",
          "KillerOS supports Windows only",
        );
        const environmentBefore = captureEnvironment();
        const fixtures: RpcFixture[] = [];
        let primaryError: unknown;
        const observations: JsonObject = {};

        const scenario = Effect.gen(function* () {
          const percentage = yield* startRpcFixture({
            label: "threshold-percentage",
            percentRemaining: 15,
            reserveTokens: 10_000,
            keepRecentTokens: 1,
            compactActions: ["custom"],
            signal: t.signal,
          });
          fixtures.push(percentage);
          percentage.provider.enqueue({
            kind: "text",
            content: "84k remains outside the trigger window.",
            usageTokens: 84_000,
          });
          percentage.provider.enqueue({
            kind: "text",
            content: "The updated percentage triggers at the next prompt.",
            usageTokens: 84_000,
            callsTool: true,
          });
          percentage.provider.enqueue({
            kind: "text",
            content: "The continuation after the updated threshold finished.",
            usageTokens: 30_000,
          });

          let cursor = yield* submitRpcPrompt(
            percentage,
            "Check the 15 percent trigger boundary.",
          );
          yield* waitForProviderRequest(percentage, 1);
          yield* waitForSettlements(
            percentage,
            cursor,
            1,
            "84k below the 15 percent threshold",
          );
          assert.equal(
            probeCount(percentage, "session_before_compact"),
            0,
            "84k/100k leaves 16k, above the 15k trigger boundary",
          );
          assert.equal(percentage.provider.requests.length, 1);
          const belowThresholdEntries = yield* getRpcEntries(percentage);
          assert.equal(compactionEntries(belowThresholdEntries).length, 0);
          assert.equal(
            customMessageStarts(percentage, "killeros-auto-compaction").length,
            0,
          );
          const belowThresholdState = yield* getRpcState(percentage);
          assertIdle(belowThresholdState, "below the percentage threshold");

          cursor = percentage.rpc.currentSequence;
          const commandResponse = yield* rpcCommand(percentage, "prompt", {
            message: "/auto-compact 20",
          });
          assert.equal(
            record(commandResponse.data, "/auto-compact 20 response")
              .disposition,
            "handled",
          );
          yield* waitForNotification(
            percentage,
            cursor,
            (message) =>
              message === "Automatic compaction threshold: 20% remaining (on)",
            "changed threshold",
            "info",
          );
          assert.equal(
            probeCount(percentage, "session_before_compact"),
            0,
            "/auto-compact changes only the next eligibility check",
          );
          assert.equal(
            percentage.provider.requests.length,
            1,
            "the setting command must not call the model",
          );
          const afterCommandState = yield* getRpcState(percentage);
          assertIdle(afterCommandState, "after /auto-compact 20");

          cursor = yield* submitRpcPrompt(
            percentage,
            "Check the changed 20 percent boundary.",
          );
          yield* waitForProviderRequest(percentage, 2);
          yield* waitForSettlements(
            percentage,
            cursor,
            2,
            "changed percentage compaction and continuation",
          );
          const entries = yield* getRpcEntries(percentage);
          assert.equal(
            compactionEntries(entries).length,
            1,
            "84k is within the new 20 percent threshold",
          );
          assert.equal(
            customMessageStarts(percentage, "killeros-auto-compaction").length,
            1,
          );
          assert.equal(
            percentage.provider.requests.length,
            3,
            "one initial prompt, the changed-threshold prompt, and its hidden continuation",
          );
          assert.equal(probeCount(percentage, "session_before_compact"), 1);
          acknowledgeRpcBatch(percentage, "percentage and changed command");
          assert.equal(
            captureEnvironment(),
            environmentBefore,
            "Fixture setup must not mutate the runner environment",
          );
        });
        const outcome = yield* Effect.exit(scenario);
        if (Exit.isFailure(outcome)) primaryError = Cause.squash(outcome.cause);

        const evidence = captureFailureEvidence(fixtures);
        const cleanupErrors: unknown[] = [];
        for (const fixture of [...fixtures].reverse()) {
          const closeErrors = yield* closeFixture(fixture);
          cleanupErrors.push(...closeErrors);
          const removeErrors = yield* removeFixture(fixture);
          cleanupErrors.push(...removeErrors);
        }
        if (primaryError !== undefined || cleanupErrors.length > 0) {
          yield* reportFailure({
            scenarioId: "compaction-threshold-reserve-gating-percentage",
            message:
              "Threshold and reserve gating E2E scenario failed or did not clean up naturally",
            errors: [
              ...(primaryError === undefined ? [] : [primaryError]),
              ...cleanupErrors,
            ],
            evidence,
            details: observations,
          });
        }
        assert.equal(
          fixtures.length,
          1,
          "the percentage scenario uses exactly one independent RPC history",
        );
        assert.equal(
          fixtures.reduce(
            (count, fixture) => count + fixture.provider.requests.length,
            0,
          ),
          3,
        );
        assert.ok(
          fixtures.every((fixture) => fixture.rpc.currentSequence <= 256),
          "all RPC evidence stays within the bounded record limit",
        );
        t.diagnostic(
          JSON.stringify({
            scenarioId: "compaction-threshold-reserve-gating-percentage",
            piLaunches: fixtures.length,
            providerRequests: 3,
            ...observations,
          }),
        );
      }),
    ),
);

test(
  "Native reserve triggers compaction when remaining context falls below reserveTokens",
  { timeout: 240_000 },
  (t: TestContext) =>
    Effect.runPromise(
      Effect.gen(function* () {
        assert.equal(
          process.platform,
          "win32",
          "KillerOS supports Windows only",
        );
        const environmentBefore = captureEnvironment();
        const fixtures: RpcFixture[] = [];
        let primaryError: unknown;
        const observations: JsonObject = {};

        const scenario = Effect.gen(function* () {
          const reserve = yield* startRpcFixture({
            label: "threshold-reserve",
            percentRemaining: 1,
            reserveTokens: 10_000,
            keepRecentTokens: 1,
            compactActions: ["custom"],
            signal: t.signal,
          });
          fixtures.push(reserve);
          reserve.provider.enqueue({
            kind: "text",
            content: "The reserve boundary triggers compaction.",
            usageTokens: 90_500,
          });
          const cursor = yield* submitRpcPrompt(
            reserve,
            "Check the 10000-token native reserve.",
          );
          yield* waitForProviderRequest(reserve, 1);
          yield* waitForSettlements(
            reserve,
            cursor,
            1,
            "reserve-triggered compaction",
          );
          const entries = yield* getRpcEntries(reserve);
          assert.equal(
            compactionEntries(entries).length,
            1,
            "9500 remaining triggers even though the 1 percent threshold is only 1000",
          );
          assert.equal(
            customMessageStarts(reserve, "killeros-auto-compaction").length,
            0,
          );
          assert.equal(reserve.provider.requests.length, 1);
          assert.equal(probeCount(reserve, "session_before_compact"), 1);
          acknowledgeRpcBatch(reserve, "reserve trigger");
          assert.equal(
            captureEnvironment(),
            environmentBefore,
            "Fixture setup must not mutate the runner environment",
          );
        });
        const outcome = yield* Effect.exit(scenario);
        if (Exit.isFailure(outcome)) primaryError = Cause.squash(outcome.cause);

        const evidence = captureFailureEvidence(fixtures);
        const cleanupErrors: unknown[] = [];
        for (const fixture of [...fixtures].reverse()) {
          const closeErrors = yield* closeFixture(fixture);
          cleanupErrors.push(...closeErrors);
          const removeErrors = yield* removeFixture(fixture);
          cleanupErrors.push(...removeErrors);
        }
        if (primaryError !== undefined || cleanupErrors.length > 0) {
          yield* reportFailure({
            scenarioId: "compaction-threshold-reserve-gating-reserve",
            message:
              "Threshold and reserve gating E2E scenario failed or did not clean up naturally",
            errors: [
              ...(primaryError === undefined ? [] : [primaryError]),
              ...cleanupErrors,
            ],
            evidence,
            details: observations,
          });
        }
        assert.equal(
          fixtures.length,
          1,
          "the reserve scenario uses exactly one independent RPC history",
        );
        assert.equal(
          fixtures.reduce(
            (count, fixture) => count + fixture.provider.requests.length,
            0,
          ),
          1,
        );
        assert.ok(
          fixtures.every((fixture) => fixture.rpc.currentSequence <= 256),
          "all RPC evidence stays within the bounded record limit",
        );
        t.diagnostic(
          JSON.stringify({
            scenarioId: "compaction-threshold-reserve-gating-reserve",
            piLaunches: fixtures.length,
            providerRequests: 1,
            ...observations,
          }),
        );
      }),
    ),
);

test(
  "Threshold and reserve gating use the live context window, Pi enablement, and command changes",
  { timeout: 240_000 },
  (t: TestContext) =>
    Effect.runPromise(
      Effect.gen(function* () {
        assert.equal(
          process.platform,
          "win32",
          "KillerOS supports Windows only",
        );
        const environmentBefore = captureEnvironment();
        const fixtures: RpcFixture[] = [];
        let primaryError: unknown;
        let observations: JsonObject = {};

        const scenario = Effect.gen(function* () {
          const liveWindow = yield* startRpcFixture({
            label: "threshold-live-window",
            percentRemaining: 15,
            reserveTokens: 10_000,
            keepRecentTokens: 1,
            contextWindows: [100_000, 128_000, 200_000],
            compactActions: ["custom", "custom"],
            signal: t.signal,
          });
          fixtures.push(liveWindow);
          const mediumModel = yield* rpcCommand(liveWindow, "set_model", {
            provider: fixtureProvider,
            modelId: "medium",
          });
          assert.equal(
            record(mediumModel.data, "128k-model selection").contextWindow,
            128_000,
          );
          liveWindow.provider.enqueue({
            kind: "text",
            content: "100k of 128k remains above the threshold.",
            usageTokens: 100_000,
          });
          let cursor = yield* submitRpcPrompt(
            liveWindow,
            "Check the original 100000-of-128000 idle boundary.",
          );
          const idleRecords = observeRpcRecords(liveWindow, cursor);
          yield* waitForSettlements(
            liveWindow,
            cursor,
            1,
            "100k of 128k below the threshold",
          );
          assert.equal(probeCount(liveWindow, "session_before_compact"), 0);
          const idleBoundaryEntries = yield* getRpcEntries(liveWindow);
          assert.equal(compactionEntries(idleBoundaryEntries).length, 0);
          assert.equal(
            customMessageStarts(liveWindow, "killeros-auto-compaction").length,
            0,
          );
          assert.equal(liveWindow.provider.requests.length, 1);
          const idleBoundaryState = yield* getRpcState(liveWindow);
          assertIdle(idleBoundaryState, "128k idle boundary");
          assert.deepEqual(
            idleRecords
              .stop()
              .filter(
                (entry) =>
                  entry.type === "extension_ui_request" &&
                  entry.method === "notify",
              ),
            [],
            "The original 100k/128k idle vector must emit no notification",
          );
          const modelResponse = yield* rpcCommand(liveWindow, "set_model", {
            provider: fixtureProvider,
            modelId: "large",
          });
          assert.equal(
            record(modelResponse.data, "large-model selection").id,
            "large",
          );
          liveWindow.provider.enqueue({
            kind: "text",
            content: "The live 200k context reaches the 15 percent threshold.",
            usageTokens: 170_000,
            callsTool: true,
          });
          liveWindow.provider.enqueue({
            kind: "text",
            content: "The 200k continuation finished.",
            usageTokens: 20_000,
          });
          cursor = yield* submitRpcPrompt(
            liveWindow,
            "Check the current 200000-token model window.",
          );
          yield* waitForProviderRequest(liveWindow, 2);
          yield* waitForSettlements(
            liveWindow,
            cursor,
            2,
            "large-model percentage compaction",
          );
          const entries = yield* getRpcEntries(liveWindow);
          assert.equal(
            compactionEntries(entries).length,
            1,
            "170k/200k leaves 30k, the 15 percent boundary",
          );
          assert.equal(
            customMessageStarts(liveWindow, "killeros-auto-compaction").length,
            1,
          );

          const smallModel = yield* rpcCommand(liveWindow, "set_model", {
            provider: fixtureProvider,
            modelId: "local",
          });
          assert.equal(
            record(smallModel.data, "small-model selection").id,
            "local",
          );
          yield* rpcCommand(liveWindow, "set_auto_compaction", {
            enabled: false,
          });
          liveWindow.provider.enqueue({
            kind: "text",
            content: "Pi-disabled compaction must remain idle.",
            usageTokens: 99_000,
          });
          cursor = yield* submitRpcPrompt(
            liveWindow,
            "Pi automatic compaction is disabled.",
          );
          yield* waitForProviderRequest(liveWindow, 4);
          yield* waitForSettlements(
            liveWindow,
            cursor,
            1,
            "Pi-disabled compaction",
          );
          assert.equal(
            probeCount(liveWindow, "session_before_compact"),
            1,
            "KillerOS must not call ctx.compact while Pi compaction is disabled",
          );
          const piDisabledEntries = yield* getRpcEntries(liveWindow);
          assert.equal(compactionEntries(piDisabledEntries).length, 1);
          assert.equal(
            customMessageStarts(liveWindow, "killeros-auto-compaction").length,
            1,
            "Disabling Pi compaction must not enqueue another hidden continuation",
          );
          assert.equal(liveWindow.provider.requests.length, 4);
          const piDisabledState = yield* getRpcState(liveWindow);
          assertIdle(piDisabledState, "Pi-disabled compaction");

          yield* rpcCommand(liveWindow, "compact");
          assert.equal(probeCount(liveWindow, "session_before_compact"), 2);
          const manualCompactEntries = yield* getRpcEntries(liveWindow);
          assert.equal(compactionEntries(manualCompactEntries).length, 2);
          yield* rpcCommand(liveWindow, "set_auto_compaction", {
            enabled: true,
          });
          const nullThresholdCursor = yield* submitRpcPrompt(
            liveWindow,
            "/auto-compact 100",
            "handled",
          );
          yield* waitForNotification(
            liveWindow,
            nullThresholdCursor,
            (message) =>
              message === "Automatic compaction threshold: 100% remaining (on)",
            "unknown-reading threshold",
            "info",
          );
          liveWindow.provider.enqueue({
            kind: "text",
            content: "No post-compaction usage has been reported.",
            usageTokens: undefined,
          });
          cursor = yield* submitRpcPrompt(
            liveWindow,
            "Keep the unknown post-compaction reading idle.",
          );
          yield* waitForProviderRequest(liveWindow, 5);
          yield* waitForSettlements(
            liveWindow,
            cursor,
            1,
            "null post-compaction context reading",
          );
          const nullUsageEvent = last(
            readProbeEvents(liveWindow).filter(
              (event) => event.type === "turn_end",
            ),
            "null usage observation",
          );
          const nullUsage = record(
            nullUsageEvent.usage,
            "post-compaction context usage",
          );
          assert.equal(
            nullUsage.tokens,
            null,
            "This vector must actually reach Pi's unknown-token state",
          );
          assert.equal(
            probeCount(liveWindow, "session_before_compact"),
            2,
            "Unknown tokens must not request another compaction",
          );
          assert.equal(
            customMessageStarts(liveWindow, "killeros-auto-compaction").length,
            1,
          );
          const unknownReadingState = yield* getRpcState(liveWindow);
          assertIdle(unknownReadingState, "unknown post-compaction reading");
          yield* submitRpcPrompt(liveWindow, "/auto-compact 15", "handled");

          yield* rpcCommand(liveWindow, "new_session");
          yield* rpcCommand(liveWindow, "set_auto_compaction", {
            enabled: true,
          });
          liveWindow.provider.enqueue({
            kind: "text",
            content: "The provider omits usage for this observation.",
            usageTokens: undefined,
          });
          cursor = yield* submitRpcPrompt(
            liveWindow,
            "Observe Pi context usage when provider usage is absent.",
          );
          yield* waitForProviderRequest(liveWindow, 6);
          yield* waitForSettlements(
            liveWindow,
            cursor,
            1,
            "missing-usage observation",
          );
          const usageEvent = last(
            readProbeEvents(liveWindow).filter(
              (event) => event.type === "turn_end",
            ),
            "turn_end usage observation",
          );
          const observedUsage =
            usageEvent.usage === null
              ? null
              : record(usageEvent.usage, "observed context usage");
          const missingUsageTokens = observedUsage?.tokens;
          assert.equal(
            probeCount(liveWindow, "session_before_compact"),
            2,
            "the small missing-usage turn must not trigger compaction",
          );
          const freshSessionEntries = yield* getRpcEntries(liveWindow);
          assert.equal(
            compactionEntries(freshSessionEntries).length,
            0,
            "The fresh-session reset must discard historical compactions",
          );
          const freshSessionState = yield* getRpcState(liveWindow);
          assertIdle(freshSessionState, "fresh missing-usage observation");
          observations = {
            liveWindow: {
              selectedModelContextWindows: [100_000, 128_000, 200_000],
              postCompactionMissingUsageContext: nullUsage,
              postCompactionMissingUsageThreshold: 100,
              missingProviderUsageContext: observedUsage,
              missingProviderUsageTokens: missingUsageTokens,
            },
            launches: fixtures.length,
          };
          assert.equal(
            captureEnvironment(),
            environmentBefore,
            "Fixture setup must not mutate the runner environment",
          );
        });
        const outcome = yield* Effect.exit(scenario);
        if (Exit.isFailure(outcome)) primaryError = Cause.squash(outcome.cause);

        const evidence = captureFailureEvidence(fixtures);
        const cleanupErrors: unknown[] = [];
        for (const fixture of [...fixtures].reverse()) {
          const closeErrors = yield* closeFixture(fixture);
          cleanupErrors.push(...closeErrors);
          const removeErrors = yield* removeFixture(fixture);
          cleanupErrors.push(...removeErrors);
        }
        if (primaryError !== undefined || cleanupErrors.length > 0) {
          yield* reportFailure({
            scenarioId: "compaction-threshold-reserve-gating",
            message:
              "Threshold and reserve gating E2E scenario failed or did not clean up naturally",
            errors: [
              ...(primaryError === undefined ? [] : [primaryError]),
              ...cleanupErrors,
            ],
            evidence,
            details: observations,
          });
        }
        assert.equal(
          fixtures.length,
          1,
          "the live-window scenario uses exactly one independent RPC history",
        );
        assert.equal(
          fixtures.reduce(
            (count, fixture) => count + fixture.provider.requests.length,
            0,
          ),
          6,
        );
        assert.ok(
          fixtures.every((fixture) => fixture.rpc.currentSequence <= 256),
          "all RPC evidence stays within the bounded record limit",
        );
        t.diagnostic(
          JSON.stringify({
            scenarioId: "compaction-threshold-reserve-gating",
            piLaunches: fixtures.length,
            providerRequests: 6,
            ...observations,
          }),
        );
      }),
    ),
);

test(
  "One hidden ordinary continuation, settlement ordering, and 100 percent rearm",
  { timeout: 240_000 },
  (t: TestContext) =>
    Effect.runPromise(
      Effect.gen(function* () {
        assert.equal(
          process.platform,
          "win32",
          "KillerOS supports Windows only",
        );
        const fixtures: Fixture[] = [];
        let primaryError: unknown;
        let orderEvidence: JsonObject = {};

        const scenario = Effect.gen(function* () {
          const always = yield* startRpcFixture({
            label: "continuation-100-percent",
            percentRemaining: 100,
            reserveTokens: 1,
            keepRecentTokens: 1,
            compactActions: ["custom", "default"],
            signal: t.signal,
          });
          fixtures.push(always);
          always.provider.enqueue({
            kind: "text",
            content: "The first ordinary response finished.",
            usageTokens: 50_000,
            callsTool: true,
          });
          always.provider.enqueue({
            kind: "text",
            content: "The first hidden continuation finished.",
            usageTokens: 50_000,
          });
          always.provider.enqueue({
            kind: "text",
            content: "A later ordinary response finished.",
            usageTokens: 50_000,
            callsTool: true,
          });
          const summaryBarrier = always.provider.holdNext({
            kind: "text",
            content: "A native provider summary for the held compaction.",
          });
          always.provider.enqueue({
            kind: "text",
            content: "Native summary preserved the split-turn context.",
          });
          always.provider.enqueue({
            kind: "text",
            content: "The later hidden continuation finished.",
            usageTokens: 30_000,
          });

          let cursor = yield* submitRpcPrompt(
            always,
            "Run the first ordinary compaction-triggered request.",
          );
          const firstRecords = observeRpcRecords(always, cursor);
          yield* waitForProviderRequest(always, 1);
          const firstCompaction = yield* waitForProbe(
            always,
            (event) => event.type === "session_compact",
            "first native compaction completion",
          );
          yield* waitForSettlements(
            always,
            cursor,
            2,
            "first 100 percent compaction and hidden continuation",
          );
          const firstSettled = yield* waitForProbe(
            always,
            (event) => event.type === "agent_settled",
            "first ordinary settlement",
          );
          assert.ok(
            firstSettled.sequence < firstCompaction.sequence,
            "Pi settles the ordinary request before completing its asynchronous compaction",
          );
          let entries = yield* getRpcEntries(always);
          assert.equal(compactionEntries(entries).length, 1);
          const firstHidden = customMessageStarts(
            always,
            "killeros-auto-compaction",
          );
          assert.equal(
            firstHidden.length,
            1,
            "one hidden continuation follows the successful ordinary compaction",
          );
          assert.equal(
            firstHidden[0]?.display,
            false,
            "the continuation is not displayed as user-facing text",
          );
          assert.ok(
            firstSettled.sequence <
              (firstHidden[0]?.sequence ?? Number.POSITIVE_INFINITY) &&
              firstCompaction.sequence <
                (firstHidden[0]?.sequence ?? Number.POSITIVE_INFINITY),
            "the hidden continuation starts after both settlement and compaction",
          );
          assert.equal(
            always.provider.requests.length,
            2,
            "the hidden continuation starts exactly one new provider request",
          );
          assert.equal(
            probeCount(always, "session_before_compact"),
            1,
            "the first compaction uses the immediate public custom summary",
          );
          assert.equal(probeCount(always, "agent_start"), 2);
          assertHiddenContinuationEntries(entries, 1);
          assert.deepEqual(
            firstRecords
              .stop()
              .filter(
                (entry) =>
                  entry.type === "extension_ui_request" &&
                  entry.method === "notify" &&
                  entry.notifyType === "error",
              ),
            [],
          );
          const firstTriggerState = yield* getRpcState(always);
          assertIdle(firstTriggerState, "first 100 percent trigger");
          acknowledgeRpcBatch(always, "first 100 percent trigger");

          cursor = yield* submitRpcPrompt(
            always,
            "Start a later ordinary request after the hidden continuation.",
          );
          const laterRecords = observeRpcRecords(always, cursor);
          yield* waitForProviderRequest(always, 3);
          const settlement = yield* Effect.promise(() =>
            always.rpc.waitForRecord(
              (entry) => entry.type === "agent_settled",
              {
                after: cursor,
                timeoutMs: observerTimeoutMs,
                signal: t.signal,
              },
            ),
          );
          const summaryRequest = yield* waitForProviderRequest(always, 4);
          assert.equal(
            summaryRequest.index,
            4,
            "the second compaction must reach the real summary provider",
          );
          assert.equal(
            always.provider.requests.length,
            4,
            "no continuation request starts while the summary response is held",
          );
          const compactingState = yield* getRpcState(always);
          assert.equal(
            compactingState.isCompacting,
            true,
            "the held provider keeps native compaction in progress",
          );
          assert.equal(
            customMessageStarts(always, "killeros-auto-compaction").length,
            1,
            "the hidden continuation waits for compaction completion",
          );
          summaryBarrier.release();
          const compacted = yield* Effect.promise(() =>
            always.rpc.waitForRecord(
              (entry) => entry.type === "compaction_end",
              {
                after: settlement.sequence,
                timeoutMs: observerTimeoutMs,
                signal: t.signal,
              },
            ),
          );
          assert.equal(compacted.value.aborted, false);
          const hidden = yield* Effect.promise(() =>
            always.rpc.waitForRecord(
              (entry) =>
                entry.type === "message_start" &&
                isRecord(entry.message) &&
                entry.message.role === "custom" &&
                entry.message.customType === "killeros-auto-compaction",
              {
                after: compacted.sequence,
                timeoutMs: observerTimeoutMs,
                signal: t.signal,
              },
            ),
          );
          assert.equal(
            record(hidden.value.message, "hidden continuation event").display,
            false,
          );
          const sixth = yield* waitForProviderRequest(always, 6);
          assert.equal(sixth.index, 6);
          const finalSettled = yield* Effect.promise(() =>
            always.rpc.waitForRecord(
              (entry) => entry.type === "agent_settled",
              {
                after: hidden.sequence,
                timeoutMs: observerTimeoutMs,
                signal: t.signal,
              },
            ),
          );
          const secondTriggerState = yield* getRpcState(always);
          assertIdle(
            secondTriggerState,
            "second 100 percent compaction and continuation",
          );
          entries = yield* getRpcEntries(always);
          assert.equal(
            compactionEntries(entries).length,
            2,
            "the later ordinary request rearms compaction once",
          );
          assert.equal(
            customMessageStarts(always, "killeros-auto-compaction").length,
            2,
          );
          assert.equal(probeCount(always, "agent_start"), 4);
          assertHiddenContinuationEntries(entries, 2);
          assert.deepEqual(
            laterRecords
              .stop()
              .filter(
                (entry) =>
                  entry.type === "extension_ui_request" &&
                  entry.method === "notify" &&
                  entry.notifyType === "error",
              ),
            [],
          );
          assert.ok(
            settlement.sequence < compacted.sequence &&
              compacted.sequence < hidden.sequence,
            "the held provider makes the native settlement-before-compaction order observable",
          );
          assert.ok(
            hidden.sequence < finalSettled.sequence,
            "the continuation settles after its hidden message is delivered",
          );
          assert.deepEqual(always.provider.faults, []);
          assert.equal(always.provider.remainingPlans, 0);
          orderEvidence = {
            firstCompactionSequence: firstCompaction.sequence,
            firstSettledSequence: firstSettled.sequence,
            firstSettlementBeforeCompactionCompletion:
              firstSettled.sequence < firstCompaction.sequence,
            firstSettlementSequence: settlement.sequence,
            compactionEndSequence: compacted.sequence,
            secondSettlementBeforeCompactionCompletion: true,
            hiddenContinuationSequence: hidden.sequence,
            continuationSettlementSequence: finalSettled.sequence,
            providerRequests: always.provider.requests.length,
          };
          acknowledgeRpcBatch(always, "100 percent rearm and ordering");
        });
        const outcome = yield* Effect.exit(scenario);
        if (Exit.isFailure(outcome)) primaryError = Cause.squash(outcome.cause);

        const evidence = captureFailureEvidence(fixtures);
        const cleanupErrors: unknown[] = [];
        for (const fixture of [...fixtures].reverse()) {
          fixture.provider.releaseAll();
          const closeErrors = yield* closeFixture(fixture);
          cleanupErrors.push(...closeErrors);
          const removeErrors = yield* removeFixture(fixture);
          cleanupErrors.push(...removeErrors);
        }
        if (primaryError !== undefined || cleanupErrors.length > 0) {
          yield* reportFailure({
            scenarioId: "compaction-ordinary-continuation-rearm",
            message:
              "Ordinary compaction continuation E2E scenario failed or did not clean up naturally",
            errors: [
              ...(primaryError === undefined ? [] : [primaryError]),
              ...cleanupErrors,
            ],
            evidence,
            details: orderEvidence,
          });
        }
        assert.equal(
          fixtures.length,
          1,
          "the 100 percent scenario uses exactly one independent RPC history",
        );
        assert.equal(
          fixtures.reduce(
            (count, fixture) => count + fixture.provider.requests.length,
            0,
          ),
          6,
        );
        t.diagnostic(
          JSON.stringify({
            scenarioId: "compaction-ordinary-continuation-rearm",
            piLaunches: fixtures.length,
            providerRequests: 6,
            orderEvidence,
          }),
        );
      }),
    ),
);

test(
  "15 percent compaction rearms after a below-threshold reading and retriggers once",
  { timeout: 240_000 },
  (t: TestContext) =>
    Effect.runPromise(
      Effect.gen(function* () {
        assert.equal(
          process.platform,
          "win32",
          "KillerOS supports Windows only",
        );
        const fixtures: Fixture[] = [];
        let primaryError: unknown;
        const orderEvidence: JsonObject = {};

        const scenario = Effect.gen(function* () {
          const fifteen = yield* startRpcFixture({
            label: "continuation-15-percent",
            percentRemaining: 15,
            reserveTokens: 1,
            keepRecentTokens: 1,
            compactActions: ["custom", "custom"],
            signal: t.signal,
          });
          fixtures.push(fifteen);
          fifteen.provider.enqueue({
            kind: "text",
            content: "90k reaches the 15 percent boundary.",
            usageTokens: 90_000,
            callsTool: true,
          });
          fifteen.provider.enqueue({
            kind: "text",
            content:
              "The first continuation retains the high reading while disarmed.",
            usageTokens: 90_000,
          });
          fifteen.provider.enqueue({
            kind: "text",
            content: "70k remains below the trigger boundary.",
            usageTokens: 70_000,
          });
          fifteen.provider.enqueue({
            kind: "text",
            content: "A later 90k reading reaches the trigger boundary again.",
            usageTokens: 90_000,
            callsTool: true,
          });
          fifteen.provider.enqueue({
            kind: "text",
            content: "The second continuation finished.",
            usageTokens: 70_000,
          });

          let cursor = yield* submitRpcPrompt(
            fifteen,
            "Start the first 15 percent threshold request.",
          );
          yield* waitForProviderRequest(fifteen, 1);
          yield* waitForSettlements(
            fifteen,
            cursor,
            2,
            "first 15 percent compaction and continuation",
          );
          assert.equal(
            probeCount(fifteen, "session_before_compact"),
            1,
            "The hidden continuation's still-high 90k reading must remain disarmed",
          );
          assert.equal(fifteen.provider.requests.length, 2);
          const stillHighState = yield* getRpcState(fifteen);
          assertIdle(stillHighState, "still-high 15 percent continuation");

          cursor = yield* submitRpcPrompt(
            fifteen,
            "Observe the lower 70k post-compaction reading.",
          );
          yield* waitForProviderRequest(fifteen, 3);
          yield* waitForSettlements(
            fifteen,
            cursor,
            1,
            "70k remains below the 15 percent threshold",
          );
          assert.equal(
            probeCount(fifteen, "session_before_compact"),
            1,
            "70k rearms without retriggering",
          );
          assert.equal(fifteen.provider.requests.length, 3);
          const belowThresholdRearmState = yield* getRpcState(fifteen);
          assertIdle(belowThresholdRearmState, "below-threshold rearm");

          cursor = yield* submitRpcPrompt(
            fifteen,
            "Observe the later 90k reading.",
          );
          yield* waitForProviderRequest(fifteen, 4);
          yield* waitForSettlements(
            fifteen,
            cursor,
            2,
            "later 90k retrigger and continuation",
          );
          const entries = yield* getRpcEntries(fifteen);
          assert.equal(compactionEntries(entries).length, 2);
          assert.equal(
            customMessageStarts(fifteen, "killeros-auto-compaction").length,
            2,
          );
          assert.equal(fifteen.provider.requests.length, 5);
          assert.equal(probeCount(fifteen, "session_before_compact"), 2);
          assert.equal(fifteen.provider.remainingPlans, 0);
          assertHiddenContinuationEntries(entries, 2);
          const laterRetriggerState = yield* getRpcState(fifteen);
          assertIdle(laterRetriggerState, "later 15 percent retrigger");
          acknowledgeRpcBatch(fifteen, "15 percent rearm");
        });
        const outcome = yield* Effect.exit(scenario);
        if (Exit.isFailure(outcome)) primaryError = Cause.squash(outcome.cause);

        const evidence = captureFailureEvidence(fixtures);
        const cleanupErrors: unknown[] = [];
        for (const fixture of [...fixtures].reverse()) {
          fixture.provider.releaseAll();
          const closeErrors = yield* closeFixture(fixture);
          cleanupErrors.push(...closeErrors);
          const removeErrors = yield* removeFixture(fixture);
          cleanupErrors.push(...removeErrors);
        }
        if (primaryError !== undefined || cleanupErrors.length > 0) {
          yield* reportFailure({
            scenarioId: "compaction-ordinary-continuation-rearm-15-percent",
            message:
              "Ordinary compaction continuation E2E scenario failed or did not clean up naturally",
            errors: [
              ...(primaryError === undefined ? [] : [primaryError]),
              ...cleanupErrors,
            ],
            evidence,
            details: orderEvidence,
          });
        }
        assert.equal(
          fixtures.length,
          1,
          "the 15 percent scenario uses exactly one independent RPC history",
        );
        assert.equal(
          fixtures.reduce(
            (count, fixture) => count + fixture.provider.requests.length,
            0,
          ),
          5,
        );
        t.diagnostic(
          JSON.stringify({
            scenarioId: "compaction-ordinary-continuation-rearm-15-percent",
            piLaunches: fixtures.length,
            providerRequests: 5,
            orderEvidence,
          }),
        );
      }),
    ),
);

const withTriggerFixture = (
  t: TestContext,
  label: string,
  compactActions: string[],
  body: (fixture: RpcFixture) => Effect.Effect<void>,
  contextWindows?: readonly number[],
  percentRemaining: number | "default" = 15,
  tools?: string,
  probeFirst?: boolean,
) =>
  Effect.gen(function* () {
    const fixture = yield* startRpcFixture({
      label,
      tools,
      probeFirst,
      contextWindows,
      percentRemaining:
        percentRemaining === "default" ? undefined : percentRemaining,
      reserveTokens: 1,
      keepRecentTokens: 1,
      compactActions,
      signal: t.signal,
    });
    const outcome = yield* Effect.exit(body(fixture));
    const evidence = captureFailureEvidence([fixture]);
    fixture.provider.releaseAll();
    const errors = [
      ...(Exit.isFailure(outcome) ? [Cause.squash(outcome.cause)] : []),
      ...(yield* closeFixture(fixture)),
      ...(yield* removeFixture(fixture)),
    ];
    if (errors.length > 0)
      yield* reportFailure({
        scenarioId: label,
        message: `${label} failed or did not clean up naturally`,
        errors,
        evidence,
        details: {},
      });
  });

const expectCompactions = Effect.fnUntraced(function* (
  fixture: RpcFixture,
  usageTokens: readonly number[],
  compactions: number,
  label: string,
) {
  for (const [index, tokens] of usageTokens.entries())
    fixture.provider.enqueue({
      kind: "text",
      content: label,
      usageTokens: tokens,
      callsTool: index < usageTokens.length - 1,
    });
  const cursor = yield* submitRpcPrompt(fixture, label);
  yield* waitForSettlements(fixture, cursor, usageTokens.length, label);
  assert.equal(
    probeCount(fixture, "session_before_compact"),
    compactions,
    label,
  );
});

for (const { contextWindow, threshold } of [
  { contextWindow: 100_000, threshold: 75_000 },
  { contextWindow: 1_000_000, threshold: 400_000 },
])
  test(
    `the default threshold compacts a ${contextWindow}-token window at ${threshold} tokens`,
    { timeout: 240_000 },
    (t: TestContext) =>
      Effect.runPromise(
        withTriggerFixture(
          t,
          `compaction-default-${contextWindow}`,
          ["custom"],
          (fixture) =>
            Effect.gen(function* () {
              yield* expectCompactions(
                fixture,
                [threshold - 1],
                0,
                "Below the default threshold.",
              );
              yield* expectCompactions(
                fixture,
                [threshold, 10_000],
                1,
                "At the default threshold.",
              );
            }),
          [contextWindow],
          "default",
        ),
      ),
  );

for (const { ending, callsTool } of [
  { ending: "a final answer", callsTool: false },
  { ending: "a tool call that ends the request", callsTool: true },
])
  test(
    `automatic compaction never restarts a request finished by ${ending}`,
    { timeout: 240_000 },
    (t: TestContext) =>
      Effect.runPromise(
        withTriggerFixture(
          t,
          `compaction-finished-${callsTool ? "tool" : "answer"}`,
          ["custom"],
          (fixture) =>
            Effect.gen(function* () {
              fixture.provider.enqueue({
                kind: "text",
                content: "The review is finished.",
                usageTokens: 90_000,
                callsTool,
              });
              fixture.provider.enqueue({
                kind: "text",
                content: "Here is the next answer.",
                usageTokens: 10_000,
              });
              let cursor = yield* submitRpcPrompt(fixture, "Review this.");
              yield* waitForSettlements(fixture, cursor, 1, "finished request");
              yield* waitForProbe(
                fixture,
                (event) => event.type === "session_compact",
                "compaction of the finished request",
              );
              yield* Effect.sleep(1_000);
              assert.equal(fixture.provider.requests.length, 1);
              cursor = yield* submitRpcPrompt(fixture, "Now a new question.");
              yield* waitForSettlements(fixture, cursor, 1, "next request");
              assert.equal(fixture.provider.requests.length, 2);
              assert.match(
                JSON.stringify(fixture.provider.requests[1]?.body.messages),
                /Local compaction fixture summary.*Now a new question/u,
              );
              assertHiddenContinuationEntries(yield* getRpcEntries(fixture), 0);
            }),
          undefined,
          15,
          "fixture_tool",
        ),
      ),
  );

test(
  "a message queued behind a compacted answer is still answered",
  { timeout: 240_000 },
  (t: TestContext) =>
    Effect.runPromise(
      withTriggerFixture(
        t,
        "compaction-queued-message",
        ["custom"],
        (fixture) =>
          Effect.gen(function* () {
            const barrier = fixture.provider.holdNext({
              kind: "text",
              content: "The first answer.",
              usageTokens: 90_000,
            });
            fixture.provider.enqueue({
              kind: "text",
              content: "The queued answer.",
              usageTokens: 10_000,
            });
            const cursor = yield* submitRpcPrompt(fixture, "First question.");
            yield* waitForProviderRequest(fixture, 1);
            yield* rpcCommand(fixture, "follow_up", {
              message: "Queued question.",
            });
            barrier.release();
            yield* waitForSettlements(fixture, cursor, 2, "queued question");
            assert.equal(probeCount(fixture, "session_compact"), 1);
            assert.equal(fixture.provider.requests.length, 2);
            assert.match(
              JSON.stringify(fixture.provider.requests[1]?.body.messages),
              /Queued question/u,
            );
          }),
      ),
    ),
);

test(
  "a message another extension sends after slow settled work is still answered",
  { timeout: 240_000 },
  (t: TestContext) =>
    Effect.runPromise(
      withTriggerFixture(
        t,
        "compaction-settled-extension",
        ["cancel-on-abort"],
        (fixture) =>
          Effect.gen(function* () {
            writeProbePlan(fixture.planFile, {
              compactActions: ["cancel-on-abort"],
              settledPrompt: "The checks failed. Fix them.",
            });
            fixture.provider.enqueue({
              kind: "text",
              content: "The change is finished.",
              usageTokens: 90_000,
            });
            fixture.provider.enqueue({
              kind: "text",
              content: "The checks are fixed.",
              usageTokens: 10_000,
            });
            const cursor = yield* submitRpcPrompt(fixture, "Change this.");
            yield* waitForSettlements(fixture, cursor, 2, "extension message");
            assert.equal(probeCount(fixture, "session_before_compact"), 0);
            assert.equal(fixture.provider.requests.length, 2);
            assert.match(
              JSON.stringify(fixture.provider.requests[1]?.body.messages),
              /The checks failed\. Fix them\./u,
            );
          }),
      ),
    ),
);

test(
  "an extension prompt that fails at settlement shows no auto-compact usage error",
  { timeout: 240_000 },
  (t: TestContext) =>
    Effect.runPromise(
      withTriggerFixture(
        t,
        "compaction-late-settled-check",
        [],
        (fixture) =>
          Effect.gen(function* () {
            writeProbePlan(fixture.planFile, {
              compactActions: [],
              settledPrompt: "Run the checks.",
            });
            fixture.provider.enqueue({
              kind: "text",
              content: "The change is finished.",
              usageTokens: 10_000,
            });
            fixture.provider.enqueue({
              kind: "error",
              status: 400,
              message: "Rejected by the fixture",
            });
            const after = fixture.rpc.currentSequence;
            const cursor = yield* submitRpcPrompt(fixture, "Change this.");
            yield* waitForSettlements(fixture, cursor, 2, "failed prompt");
            yield* rpcCommand(fixture, "prompt", {
              message: "/auto-compact status",
            });
            const notice = yield* waitForNotification(
              fixture,
              after,
              (message) => /^(?:Usage|Automatic compaction: on)/u.test(message),
              "first auto-compact notice",
            );
            assert.match(String(notice.message), /^Automatic compaction: on/u);
          }),
        undefined,
        15,
        undefined,
        true,
      ),
    ),
);

for (const goal of [false, true])
  test(
    `output from a tool that ends ${goal ? "a goal turn" : "a request"} compacts past Pi's own reserve`,
    { timeout: 240_000 },
    (t: TestContext) =>
      Effect.runPromise(
        withTriggerFixture(
          t,
          `compaction-ending-tool-${goal ? "goal" : "request"}`,
          ["custom"],
          (fixture) =>
            Effect.gen(function* () {
              writeProbePlan(fixture.planFile, {
                compactActions: ["custom"],
                toolOutputLength: 204_000,
              });
              if (goal)
                fixture.provider.enqueue({
                  kind: "goal",
                  decision: {
                    status: "continue",
                    evidence: "The first file is read",
                    nextAction: "Read the second file",
                  },
                  usageTokens: 10_000,
                });
              fixture.provider.enqueue({
                kind: "text",
                content: "Reading a large file.",
                usageTokens: 50_000,
                callsTool: true,
              });
              fixture.provider.enqueue({
                kind: "text",
                content: "The next answer.",
                usageTokens: 10_000,
              });
              if (goal) {
                yield* rpcCommand(fixture, "prompt", {
                  message: "/goal Read both files",
                });
              } else {
                const cursor = yield* submitRpcPrompt(fixture, "Read this.");
                yield* waitForSettlements(fixture, cursor, 1, "ending tool");
                yield* waitForProbe(
                  fixture,
                  (event) => event.type === "session_compact",
                  "compaction after the ending tool",
                );
                yield* submitRpcPrompt(fixture, "Next question.");
              }
              const next = yield* waitForProviderRequest(fixture, goal ? 3 : 2);
              assert.match(
                JSON.stringify(next.body.messages),
                /Local compaction fixture summary/u,
              );
              assert.equal(probeCount(fixture, "session_before_compact"), 1);
              assertHiddenContinuationEntries(yield* getRpcEntries(fixture), 0);
            }),
          undefined,
          15,
          "killeros_goal_update,fixture_tool",
        ),
      ),
  );

for (const { limit, toolOutputLength } of [
  { limit: "the threshold", toolOutputLength: 160_000 },
  { limit: "Pi's own reserve", toolOutputLength: 204_000 },
])
  test(
    `a goal cancelled during an ending tool stays paused past ${limit}`,
    { timeout: 240_000 },
    (t: TestContext) =>
      Effect.runPromise(
        withTriggerFixture(
          t,
          `compaction-cancelled-tool-${toolOutputLength}`,
          ["custom"],
          (fixture) =>
            Effect.gen(function* () {
              writeProbePlan(fixture.planFile, {
                compactActions: ["custom"],
                toolOutputLength,
                toolWaitsForCancel: true,
              });
              fixture.provider.enqueue({
                kind: "goal",
                decision: {
                  status: "continue",
                  evidence: "The first file is read",
                  nextAction: "Read the second file",
                },
                usageTokens: 10_000,
              });
              fixture.provider.enqueue({
                kind: "text",
                content: "Reading a large file.",
                usageTokens: 50_000,
                callsTool: true,
              });
              fixture.provider.enqueue({
                kind: "text",
                content: "The goal restarted.",
                usageTokens: 10_000,
              });
              const cursor = fixture.rpc.currentSequence;
              yield* rpcCommand(fixture, "prompt", {
                message: "/goal Read both files",
              });
              yield* waitForProbe(
                fixture,
                (event) => event.type === "tool_waiting",
                "the ending tool",
              );
              yield* rpcCommand(fixture, "abort");
              yield* waitForNotification(
                fixture,
                cursor,
                (message) =>
                  message.startsWith(
                    "Goal paused: the agent request was cancelled",
                  ),
                "cancelled goal",
              );
              yield* Effect.sleep(1_000);
              assert.equal(fixture.provider.requests.length, 2);
              assert.equal(probeCount(fixture, "session_before_compact"), 0);
            }),
          undefined,
          15,
          "killeros_goal_update,fixture_tool",
        ),
      ),
  );

test(
  "a finished request still compacts when another extension registers /auto-compact",
  { timeout: 240_000 },
  (t: TestContext) =>
    Effect.runPromise(
      withTriggerFixture(t, "compaction-rival-command", ["custom"], (fixture) =>
        Effect.gen(function* () {
          writeProbePlan(fixture.planFile, {
            compactActions: ["custom"],
            rivalCommand: true,
          });
          fixture.provider.enqueue({
            kind: "text",
            content: "The review is finished.",
            usageTokens: 90_000,
          });
          const cursor = yield* submitRpcPrompt(fixture, "Review this.");
          yield* waitForSettlements(fixture, cursor, 1, "finished request");
          yield* waitForProbe(
            fixture,
            (event) => event.type === "session_compact",
            "compaction beside a rival command",
          );
          assert.equal(fixture.provider.requests.length, 1);
        }),
      ),
    ),
);

test(
  "a goal set while a full request finishes still starts",
  { timeout: 240_000 },
  (t: TestContext) =>
    Effect.runPromise(
      withTriggerFixture(
        t,
        "compaction-goal-start",
        ["cancel-on-abort"],
        (fixture) =>
          Effect.gen(function* () {
            const barrier = fixture.provider.holdNext({
              kind: "text",
              content: "The question is answered.",
              usageTokens: 90_000,
            });
            fixture.provider.enqueue({
              kind: "goal",
              decision: {
                status: "blocked",
                blockerKey: "fixture",
                evidence: "Stop here",
              },
              usageTokens: 10_000,
            });
            fixture.provider.enqueue({
              kind: "text",
              content: "The goal turn ran.",
              usageTokens: 10_000,
            });
            yield* submitRpcPrompt(fixture, "Answer this.");
            yield* waitForProviderRequest(fixture, 1);
            void fixture.rpc.send({
              type: "prompt",
              id: "goal-start",
              message: '/goal Update "summary.md"',
            });
            yield* Effect.sleep(500);
            barrier.release();
            const request = yield* waitForProviderRequest(fixture, 2);
            assert.match(
              JSON.stringify(request.body.messages),
              /# Active KillerOS goal/u,
            );
          }),
        undefined,
        15,
        "killeros_goal_update",
      ),
    ),
);

test(
  "work that crosses Pi's own reserve is compacted once and continues",
  { timeout: 240_000 },
  (t: TestContext) =>
    Effect.runPromise(
      withTriggerFixture(
        t,
        "compaction-pi-reserve",
        ["custom", "custom"],
        (fixture) =>
          Effect.gen(function* () {
            fixture.provider.enqueue({
              kind: "text",
              content: "Reading a large file.",
              usageTokens: 99_999,
              callsTool: true,
            });
            fixture.provider.enqueue({
              kind: "text",
              content: "The work is finished.",
              usageTokens: 10_000,
            });
            yield* submitRpcPrompt(fixture, "Do the work.");
            yield* waitForProviderRequest(fixture, 2);
            yield* Effect.sleep(1_000);
            assert.equal(probeCount(fixture, "session_before_compact"), 1);
            assert.equal(fixture.provider.requests.length, 2);
          }),
      ),
    ),
);

test(
  "a finished TUI request keeps its receipt and completion sound when it compacts",
  { timeout: 240_000 },
  (t: TestContext) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const tui = yield* startTuiFixture({
          label: "compaction-finished-tui",
          percentRemaining: 15,
          reserveTokens: 1,
          keepRecentTokens: 1,
          compactActions: ["custom"],
          completionSound: true,
          signal: t.signal,
        });
        const outcome = yield* Effect.exit(
          Effect.gen(function* () {
            tui.provider.enqueue({
              kind: "text",
              content: "The review is finished.",
              usageTokens: 90_000,
            });
            tui.terminal.write("Review this.\x1b[13u");
            yield* waitForProbe(
              tui,
              (event) => event.type === "session_compact",
              "TUI compaction of the finished request",
            );
            yield* Effect.sleep(1_000);
            assert.equal(tui.provider.requests.length, 1);
            const saved = sessionFileEntries(tui);
            assertHiddenContinuationEntries(saved, 0);
            assertOnlySettledReceipts(saved, "done", "finished request");
            assert.equal(tui.terminal.bellCount, 1);
          }),
        );
        const evidence = captureFailureEvidence([tui]);
        const errors = [
          ...(Exit.isFailure(outcome) ? [Cause.squash(outcome.cause)] : []),
          ...(yield* closeFixture(tui)),
          ...(yield* removeFixture(tui)),
        ];
        if (errors.length > 0)
          yield* reportFailure({
            scenarioId: "compaction-finished-tui",
            message: "Finished TUI request failed or did not clean up",
            errors,
            evidence,
            details: {},
          });
      }),
    ),
);

test(
  "a compaction that frees little waits for context to grow before the next one",
  { timeout: 240_000 },
  (t: TestContext) =>
    Effect.runPromise(
      withTriggerFixture(
        t,
        "compaction-little-freed",
        ["custom", "custom"],
        (fixture) =>
          Effect.gen(function* () {
            yield* expectCompactions(
              fixture,
              [80_000, 74_000],
              1,
              "The first compaction frees 6k of a 75k threshold.",
            );
            yield* expectCompactions(
              fixture,
              [78_000],
              1,
              "Growth below 7.5k does not compact again.",
            );
            yield* expectCompactions(
              fixture,
              [82_000, 10_000],
              2,
              "Growth past 7.5k compacts again.",
            );
          }),
        undefined,
        "default",
      ),
    ),
);

test(
  "context that stays above the threshold after a compaction compacts again once it grows",
  { timeout: 240_000 },
  (t: TestContext) =>
    Effect.runPromise(
      withTriggerFixture(
        t,
        "compaction-still-high",
        ["custom", "custom"],
        (fixture) =>
          Effect.gen(function* () {
            yield* expectCompactions(
              fixture,
              [90_000, 80_000],
              1,
              "The first compaction leaves 80k against a 75k threshold.",
            );
            yield* expectCompactions(
              fixture,
              [88_000],
              1,
              "Growth below a tenth of the window does not compact again.",
            );
            yield* expectCompactions(
              fixture,
              [92_000, 10_000],
              2,
              "Growth past a tenth of the window compacts again.",
            );
          }),
        undefined,
        "default",
      ),
    ),
);

const goalObjective = (fixture: RpcFixture) =>
  Effect.map(getRpcEntries(fixture), (entries) => {
    const saved = entries
      .filter((entry) => entry.customType === "killeros-goal")
      .at(-1);
    const state = record(record(saved?.data, "goal entry").state, "goal state");
    return `${stringField(state, "status")}: ${stringField(state, "objective")}`;
  });

const startHeldGoalTurn = Effect.fnUntraced(function* (
  fixture: RpcFixture,
  decided: boolean,
  held: ProviderReply = {
    kind: "text",
    content: "The goal turn ends.",
    usageTokens: 10_000,
  },
) {
  fixture.provider.enqueue({
    kind: "text",
    content: "Hello.",
    usageTokens: 10_000,
  });
  const cursor = yield* submitRpcPrompt(fixture, "Hello.");
  yield* waitForSettlements(fixture, cursor, 1, "first request");
  if (decided)
    fixture.provider.enqueue({
      kind: "goal",
      decision: {
        status: "continue",
        evidence: "The first step is done",
        nextAction: "Take the second step",
      },
      usageTokens: 10_000,
    });
  const barrier = fixture.provider.holdNext(held);
  yield* submitRpcPrompt(fixture, "/goal Original objective", "handled");
  yield* waitForProviderRequest(fixture, decided ? 3 : 2);
  return barrier;
});

const enqueueGoalTurnEnd = (fixture: RpcFixture): void =>
  fixture.provider.enqueue({
    kind: "text",
    content: "The goal turn ran.",
    usageTokens: 10_000,
  });

const goalTools = "killeros_goal_update";

test(
  "/compact after an accepted turn decision starts the next goal turn",
  { timeout: 240_000 },
  (t: TestContext) =>
    Effect.runPromise(
      withTriggerFixture(
        t,
        "manual-compaction-decided",
        ["custom"],
        (fixture) =>
          Effect.gen(function* () {
            const barrier = yield* startHeldGoalTurn(fixture, true);
            enqueueGoalTurnEnd(fixture);
            yield* rpcCommand(fixture, "compact");
            barrier.release();
            const request = yield* waitForProviderRequest(fixture, 4);
            assert.match(
              JSON.stringify(request.body.messages),
              /Turn: 2.*Take the second step/u,
            );
          }),
        undefined,
        15,
        goalTools,
      ),
    ),
);

for (const { compaction, action } of [
  { compaction: "manual compaction", action: "held-custom" },
  { compaction: "manual compaction that is cancelled", action: "held-cancel" },
  { compaction: "automatic compaction", action: "held-custom" },
  {
    compaction: "automatic compaction that is cancelled",
    action: "held-cancel",
  },
])
  test(
    `a goal resumed during ${compaction} starts its next turn once`,
    { timeout: 240_000 },
    (t: TestContext) =>
      Effect.runPromise(
        withTriggerFixture(
          t,
          "goal-resumed-during-compaction",
          [action],
          (fixture) =>
            Effect.gen(function* () {
              const automatic = compaction.startsWith("automatic");
              const barrier = yield* startHeldGoalTurn(
                fixture,
                false,
                automatic
                  ? {
                      kind: "text",
                      content: "This fills the context.",
                      usageTokens: 90_000,
                      callsTool: true,
                    }
                  : undefined,
              );
              enqueueGoalTurnEnd(fixture);
              if (automatic) barrier.release();
              else void fixture.rpc.send({ type: "compact", id: "held" });
              yield* waitForProbe(
                fixture,
                (event) => event.type === "compaction_held",
                "held compaction",
              );
              barrier.release();
              yield* submitRpcPrompt(fixture, "/goal resume", "handled");
              const cursor = yield* submitRpcPrompt(
                fixture,
                "/fixture-compaction-release",
                "handled",
              );
              const request = yield* waitForProviderRequest(fixture, 3);
              assert.match(JSON.stringify(request.body.messages), /Turn: 2/u);
              yield* waitForSettlements(fixture, cursor, 1, "resumed turn");
              yield* Effect.sleep(500);
              assert.equal(fixture.provider.requests.length, 3);
            }),
          undefined,
          15,
          goalTools,
        ),
      ),
  );

test(
  "a goal edit applies when the running turn ends by pausing the goal",
  { timeout: 240_000 },
  (t: TestContext) =>
    Effect.runPromise(
      withTriggerFixture(
        t,
        "goal-edit-paused",
        [],
        (fixture) =>
          Effect.gen(function* () {
            const barrier = yield* startHeldGoalTurn(fixture, false);
            const cursor = fixture.rpc.currentSequence;
            void fixture.rpc.send({
              type: "prompt",
              id: "edit",
              message: "/goal edit Revised objective",
            });
            yield* Effect.sleep(500);
            barrier.release();
            yield* waitForNotification(
              fixture,
              cursor,
              (message) =>
                message ===
                "Goal objective updated. The goal is paused; run /goal resume to continue.",
              "edit of a paused goal",
            );
            assert.equal(
              yield* goalObjective(fixture),
              "paused: Revised objective",
            );
          }),
        undefined,
        15,
        goalTools,
      ),
    ),
);

test(
  "the newest of two waiting goal edits applies",
  { timeout: 240_000 },
  (t: TestContext) =>
    Effect.runPromise(
      withTriggerFixture(
        t,
        "goal-edit-twice",
        [],
        (fixture) =>
          Effect.gen(function* () {
            const barrier = yield* startHeldGoalTurn(fixture, true);
            enqueueGoalTurnEnd(fixture);
            for (const objective of ["First revision", "Second revision"]) {
              void fixture.rpc.send({
                type: "prompt",
                id: objective,
                message: `/goal edit ${objective}`,
              });
              yield* Effect.sleep(300);
            }
            barrier.release();
            const request = yield* waitForProviderRequest(fixture, 4);
            const sent = JSON.stringify(request.body.messages);
            assert.match(sent, /Second revision/u);
            assert.doesNotMatch(sent, /First revision/u);
          }),
        undefined,
        15,
        goalTools,
      ),
    ),
);

test(
  "a goal edit waiting through automatic compaction applies and the goal continues",
  { timeout: 240_000 },
  (t: TestContext) =>
    Effect.runPromise(
      withTriggerFixture(
        t,
        "goal-edit-compaction",
        ["held-custom"],
        (fixture) =>
          Effect.gen(function* () {
            const barrier = yield* startHeldGoalTurn(fixture, false, {
              kind: "text",
              content: "This fills the context.",
              usageTokens: 90_000,
              callsTool: true,
            });
            enqueueGoalTurnEnd(fixture);
            void fixture.rpc.send({
              type: "prompt",
              id: "edit",
              message: "/goal edit Revised objective",
            });
            yield* Effect.sleep(500);
            barrier.release();
            yield* waitForProbe(
              fixture,
              (event) => event.type === "compaction_held",
              "held compaction",
            );
            yield* submitRpcPrompt(
              fixture,
              "/fixture-compaction-release",
              "handled",
            );
            const request = yield* waitForProviderRequest(fixture, 3);
            const sent = JSON.stringify(request.body.messages);
            assert.match(sent, /Revised objective/u);
            assert.doesNotMatch(sent, /Original objective/u);
          }),
        undefined,
        15,
        goalTools,
      ),
    ),
);

for (const { turn, decided, action, pause, slow } of [
  { turn: "an undecided turn", decided: false, action: "held-custom" },
  { turn: "a decided turn", decided: true, action: "held-custom" },
  {
    turn: "a turn whose compaction is cancelled",
    decided: false,
    action: "held-cancel",
  },
  {
    turn: "a turn the user then pauses",
    decided: false,
    action: "held-custom",
    pause: true,
  },
  {
    turn: "a turn before the edit's file check ends",
    decided: false,
    action: "held-custom",
    slow: true,
  },
])
  test(
    `a goal edit waiting when /compact stops ${turn} saves the objective and continues only when allowed`,
    { timeout: 240_000 },
    (t: TestContext) =>
      Effect.runPromise(
        withTriggerFixture(
          t,
          "goal-edit-manual-compaction",
          [action],
          (fixture) =>
            Effect.gen(function* () {
              const objective = slow
                ? "Revised objective: update `large.bin`"
                : "Revised objective";
              if (slow)
                writeFileSync(
                  path.join(fixture.project, "large.bin"),
                  Buffer.alloc(60_000_000),
                );
              const barrier = yield* startHeldGoalTurn(fixture, decided);
              enqueueGoalTurnEnd(fixture);
              const cursor = fixture.rpc.currentSequence;
              void fixture.rpc.send({
                type: "prompt",
                id: "edit",
                message: `/goal edit ${objective}`,
              });
              yield* Effect.sleep(500);
              void fixture.rpc.send({ type: "compact", id: "held" });
              yield* waitForProbe(
                fixture,
                (event) => event.type === "compaction_held",
                "held compaction",
              );
              barrier.release();
              if (!slow) {
                yield* waitForNotification(
                  fixture,
                  cursor,
                  (message) => message.startsWith("Goal objective updated."),
                  "edit before the compaction ends",
                );
                assert.equal(
                  yield* goalObjective(fixture),
                  "paused: Revised objective",
                );
              }
              if (pause)
                yield* submitRpcPrompt(fixture, "/goal pause", "handled");
              const released = yield* submitRpcPrompt(
                fixture,
                "/fixture-compaction-release",
                "handled",
              );
              const sentBefore = decided ? 3 : 2;
              if (pause || action === "held-cancel") {
                yield* waitForProbe(
                  fixture,
                  (event) =>
                    event.type ===
                    (pause ? "session_compact" : "session_compact_failed"),
                  "end of the compaction",
                );
                yield* Effect.sleep(500);
                assert.equal(
                  yield* goalObjective(fixture),
                  "paused: Revised objective",
                );
                assert.equal(fixture.provider.requests.length, sentBefore);
                return;
              }
              const request = yield* waitForProviderRequest(
                fixture,
                sentBefore + 1,
              );
              const sent = JSON.stringify(request.body.messages);
              assert.match(sent, /Turn: 2/u);
              assert.match(sent, /Revised objective/u);
              assert.doesNotMatch(sent, /Original objective/u);
              yield* waitForSettlements(fixture, released, 1, "edited turn");
              yield* Effect.sleep(500);
              assert.equal(fixture.provider.requests.length, sentBefore + 1);
            }),
          undefined,
          15,
          goalTools,
        ),
      ),
  );

test(
  "a message queued during /compact carries the interrupted goal turn and its continuation",
  { timeout: 240_000 },
  (t: TestContext) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const tui = yield* startTuiFixture({
          label: "goal-message-during-compaction",
          tools: goalTools,
          percentRemaining: 15,
          reserveTokens: 1,
          keepRecentTokens: 1,
          compactActions: ["held-custom"],
          signal: t.signal,
        });
        const outcome = yield* Effect.exit(
          Effect.gen(function* () {
            const submit = (text: string) =>
              Effect.promise(() =>
                tui.terminal.submitEditorText(text, { signal: t.signal }),
              );
            writeProbePlan(tui.planFile, {
              compactActions: ["held-custom"],
              compactionEndDelay: 300,
            });
            const answer = (content: string): ProviderReply => ({
              kind: "text",
              content,
              usageTokens: 10_000,
            });
            tui.provider.enqueue(answer("Hello."));
            yield* submit("Hello.");
            yield* waitForProbe(
              tui,
              (event) => event.type === "agent_settled",
              "first request",
            );
            const goalTurn = tui.provider.holdNext(
              answer("The goal turn ends."),
            );
            const userAnswer = tui.provider.holdNext(answer("Four."));
            tui.provider.enqueue(answer("The goal turn ran."));
            yield* submit("/goal Original objective");
            yield* waitForProviderRequest(tui, 2);
            yield* submit("/compact");
            const held = yield* waitForProbe(
              tui,
              (event) => event.type === "compaction_held",
              "held compaction",
            );
            goalTurn.release();
            yield* submit("What is two plus two?");
            yield* submit("/fixture-compaction-release");
            yield* waitForProviderRequest(tui, 3);
            yield* Effect.sleep(200);
            userAnswer.release();
            yield* waitForProbe(
              tui,
              (event) => event.type === "agent_settled",
              "queued request",
              held.sequence,
            );
            assert.deepEqual(
              readProbeEvents(tui)
                .filter(
                  (event) =>
                    event.sequence > held.sequence &&
                    ["message_start", "agent_start"].includes(event.type),
                )
                .map((event) => event.customType ?? event.role ?? event.type),
              [
                "agent_start",
                "user",
                "killeros-goal-turn",
                "assistant",
                "killeros-goal-continuation",
                "assistant",
              ],
            );
          }),
        );
        const evidence = captureFailureEvidence([tui]);
        const errors = [
          ...(Exit.isFailure(outcome) ? [Cause.squash(outcome.cause)] : []),
          ...(yield* closeFixture(tui)),
          ...(yield* removeFixture(tui)),
        ];
        if (errors.length > 0)
          yield* reportFailure({
            scenarioId: "goal-message-during-compaction",
            message:
              "Message queued during /compact failed or did not clean up",
            errors,
            evidence,
            details: {},
          });
      }),
    ),
);

test(
  "failed automatic compaction runs again in the next request and after /auto-compact on",
  { timeout: 240_000 },
  (t: TestContext) =>
    Effect.runPromise(
      withTriggerFixture(
        t,
        "compaction-retry-after-failure",
        ["cancel", "cancel", "custom"],
        (fixture) =>
          Effect.gen(function* () {
            for (const attempt of [1, 2]) {
              fixture.provider.enqueue({
                kind: "text",
                content: "Context is nearly full.",
                usageTokens: 99_000,
                callsTool: true,
              });
              const cursor = yield* submitRpcPrompt(
                fixture,
                `Request ${attempt} fails to compact.`,
              );
              yield* waitForNotification(
                fixture,
                cursor,
                (message) =>
                  message ===
                  "Automatic compaction failed: Compaction cancelled",
                "compaction failure",
                "error",
              );
              yield* waitForSettlements(fixture, cursor, 1, "failed request");
              assert.equal(
                probeCount(fixture, "session_before_compact"),
                attempt,
                "Each request makes one attempt",
              );
            }
            for (const setting of ["off", "on"])
              yield* submitRpcPrompt(
                fixture,
                `/auto-compact ${setting}`,
                "handled",
              );
            for (const usageTokens of [99_000, 10_000])
              fixture.provider.enqueue({
                kind: "text",
                content: "Continue.",
                usageTokens,
                callsTool: usageTokens === 99_000,
              });
            const cursor = yield* submitRpcPrompt(
              fixture,
              "The next request compacts.",
            );
            yield* waitForSettlements(
              fixture,
              cursor,
              2,
              "successful retry and continuation",
            );
            assert.equal(probeCount(fixture, "session_before_compact"), 3);
            assert.equal(
              compactionEntries(yield* getRpcEntries(fixture)).length,
              1,
            );
          }),
      ),
    ),
);

test(
  "each separate settings failure is reported once",
  { timeout: 240_000 },
  (t: TestContext) =>
    Effect.runPromise(
      withTriggerFixture(t, "compaction-settings-episodes", [], (fixture) =>
        Effect.gen(function* () {
          const settings = path.join(fixture.agent, "killeros.json");
          const valid = readFileSync(settings, "utf8");
          const reports = observeRpcRecords(
            fixture,
            fixture.rpc.currentSequence,
          );
          for (const contents of [
            "{broken",
            "{broken",
            valid,
            "{broken",
            "{broken",
          ]) {
            writeFileSync(settings, contents);
            fixture.provider.enqueue({
              kind: "text",
              content: "Settled.",
              usageTokens: 1_000,
            });
            const cursor = yield* submitRpcPrompt(fixture, "Run a request.");
            yield* waitForSettlements(fixture, cursor, 1, "settings episode");
          }
          assert.equal(
            reports
              .stop()
              .filter(
                (entry) =>
                  entry.method === "notify" &&
                  typeof entry.message === "string" &&
                  entry.message.startsWith(
                    "Automatic compaction settings could not be read:",
                  ),
              ).length,
            2,
          );
        }),
      ),
    ),
);

test(
  "automatic compaction follows Pi settings edits after they were reused",
  { timeout: 240_000 },
  (t: TestContext) =>
    Effect.runPromise(
      withTriggerFixture(
        t,
        "compaction-live-pi-settings",
        ["cancel", "cancel", "cancel"],
        (fixture) =>
          Effect.gen(function* () {
            const settings = path.join(fixture.agent, "settings.json");
            const projectSettings = path.join(
              fixture.project,
              ".pi",
              "settings.json",
            );
            const contents = (reserveTokens: number, enabled = true) =>
              JSON.stringify({
                cacheWarming: "off",
                compaction: { enabled, reserveTokens, keepRecentTokens: 1 },
                retry: { enabled: false },
              });
            const expectAttempts = Effect.fnUntraced(function* (
              attempts: number,
              label: string,
            ) {
              fixture.provider.enqueue({
                kind: "text",
                content: "Half of the context is used.",
                usageTokens: 50_000,
              });
              const cursor = yield* submitRpcPrompt(fixture, label);
              yield* waitForSettlements(fixture, cursor, 1, label);
              assert.equal(
                probeCount(fixture, "session_before_compact"),
                attempts,
                label,
              );
            });
            const waitUntilOld = Effect.gen(function* () {
              while (Date.now() - statSync(settings).ctimeMs < 2_200)
                yield* Effect.sleep(50);
            });
            const reuse = Effect.fnUntraced(function* (
              attempts: number,
              label: string,
            ) {
              yield* waitUntilOld;
              yield* expectAttempts(attempts, `${label}: first read`);
              yield* expectAttempts(attempts, `${label}: reused read`);
            });

            writeFileSync(settings, contents(10_000));
            const modified = new Date("2026-01-01T00:00:00Z");
            utimesSync(settings, modified, modified);
            yield* reuse(0, "low reserve");
            writeFileSync(settings, contents(90_000));
            utimesSync(settings, modified, modified);
            yield* waitUntilOld;
            yield* expectAttempts(
              1,
              "same-size edit with its old modified time",
            );

            writeFileSync(settings, contents(10_000));
            yield* reuse(1, "restored reserve");
            mkdirSync(path.dirname(projectSettings), { recursive: true });
            writeFileSync(projectSettings, contents(90_000));
            yield* expectAttempts(2, "new project settings");
            rmSync(projectSettings);
            yield* expectAttempts(2, "deleted project settings");

            writeFileSync(settings, "{broken");
            yield* expectAttempts(2, "broken settings use Pi defaults");
            writeFileSync(settings, contents(90_000));
            yield* expectAttempts(3, "repaired settings");
          }),
      ),
    ),
);

test(
  "automatic compaction uses Pi's token reserve for the selected model",
  { timeout: 240_000 },
  (t: TestContext) =>
    Effect.runPromise(
      withTriggerFixture(
        t,
        "compaction-model-overrides",
        ["cancel", "cancel"],
        (fixture) =>
          Effect.gen(function* () {
            const settings = path.join(fixture.agent, "settings.json");
            const writeReserves = (ordinary: number, local: number) =>
              writeFileSync(
                settings,
                JSON.stringify({
                  cacheWarming: "off",
                  compaction: {
                    enabled: true,
                    reserveTokens: ordinary,
                    keepRecentTokens: 1,
                    modelOverrides: {
                      [`${fixtureProvider}/local`]: { reserveTokens: local },
                    },
                  },
                  retry: { enabled: false },
                }),
              );
            const expectAttempts = Effect.fnUntraced(function* (
              attempts: number,
              label: string,
            ) {
              fixture.provider.enqueue({
                kind: "text",
                content: "Half of the context is used.",
                usageTokens: 50_000,
              });
              const cursor = yield* submitRpcPrompt(fixture, label);
              yield* waitForSettlements(fixture, cursor, 1, label);
              assert.equal(
                probeCount(fixture, "session_before_compact"),
                attempts,
                label,
              );
            });
            const selectModel = (modelId: string) =>
              rpcCommand(fixture, "set_model", {
                provider: fixtureProvider,
                modelId,
              });

            writeReserves(90_000, 10_000);
            while (Date.now() - statSync(settings).ctimeMs < 2_200)
              yield* Effect.sleep(50);
            yield* expectAttempts(0, "lower reserve for the selected model");
            yield* selectModel("medium");
            yield* expectAttempts(1, "ordinary reserve for another model");
            yield* selectModel("local");
            yield* expectAttempts(1, "lower reserve after switching back");
            writeReserves(10_000, 90_000);
            yield* expectAttempts(2, "higher reserve for the selected model");
          }),
        [100_000, 128_000],
      ),
    ),
);

test(
  "TUI hidden ordinary continuations settle before compaction and complete twice",
  { timeout: 240_000 },
  (t: TestContext) =>
    Effect.runPromise(
      Effect.gen(function* () {
        assert.equal(
          process.platform,
          "win32",
          "KillerOS supports Windows only",
        );
        const fixtures: Fixture[] = [];
        let primaryError: unknown;
        const orderEvidence: JsonObject = {};

        const scenario = Effect.gen(function* () {
          const tui = yield* startTuiFixture({
            label: "continuation-tui-100-percent",
            percentRemaining: 100,
            reserveTokens: 1,
            keepRecentTokens: 1,
            compactActions: ["custom", "custom"],
            signal: t.signal,
          });
          fixtures.push(tui);
          const tuiOrders: JsonObject[] = [];
          for (const round of [1, 2]) {
            const beforeProbe = readProbeEvents(tui).at(-1)?.sequence ?? 0;
            const beforeScreen = tui.terminal.sequence;
            const answer = `TUI hidden continuation ${round} finished.`;
            tui.provider.enqueue({
              kind: "text",
              content: `TUI ordinary response ${round} finished.`,
              usageTokens: 50_000,
              callsTool: true,
            });
            tui.provider.enqueue({
              kind: "text",
              content: answer,
              usageTokens: 50_000,
            });
            tui.terminal.write(
              `Run ordinary TUI compaction round ${round}.\x1b[13u`,
            );
            yield* waitForProviderRequest(tui, round * 2);
            const first = yield* waitForProbe(
              tui,
              (event) => event.type === "agent_settled",
              "TUI interrupted settlement",
              beforeProbe,
            );
            const compact = yield* waitForProbe(
              tui,
              (event) => event.type === "session_compact",
              "TUI compaction completion",
              beforeProbe,
            );
            const hidden = yield* waitForProbe(
              tui,
              (event) =>
                event.type === "message_start" &&
                event.role === "custom" &&
                event.customType === "killeros-auto-compaction",
              "TUI hidden continuation",
              beforeProbe,
            );
            const second = yield* waitForProbe(
              tui,
              (event) => event.type === "agent_settled",
              "TUI continuation settlement",
              hidden.sequence,
            );
            const screen = yield* waitForTerminalScreen(
              tui,
              (value) => value.includes(answer) && value.includes("❯"),
              "TUI completed continuation screen",
              beforeScreen,
            );
            assert.equal(
              screen.includes(
                "Continue the interrupted task from the compacted context.",
              ),
              false,
            );
            assert.equal(screen.includes("Automatic compaction failed"), false);
            assert.equal(hidden.display, false);
            assert.ok(
              first.sequence < compact.sequence &&
                compact.sequence < hidden.sequence &&
                hidden.sequence < second.sequence,
            );
            assert.equal(second.idle, true);
            assert.equal(second.pending, false);
            assert.equal(probeCount(tui, "agent_start"), round * 2);
            assert.equal(probeCount(tui, "session_before_compact"), round);
            assert.equal(probeCount(tui, "session_compact_failed"), 0);
            assert.equal(
              customMessageStarts(tui, "killeros-auto-compaction").length,
              round,
            );
            assert.equal(tui.provider.requests.length, round * 2);
            assert.equal(tui.provider.remainingPlans, 0);
            const saved = sessionFileEntries(tui);
            assert.equal(compactionEntries(saved).length, round);
            assertHiddenContinuationEntries(saved, round);
            tuiOrders.push({
              round,
              settlement: first.sequence,
              compaction: compact.sequence,
              hidden: hidden.sequence,
              continuationSettlement: second.sequence,
            });
          }
          orderEvidence.tui = tuiOrders;
        });
        const outcome = yield* Effect.exit(scenario);
        if (Exit.isFailure(outcome)) primaryError = Cause.squash(outcome.cause);

        const evidence = captureFailureEvidence(fixtures);
        const cleanupErrors: unknown[] = [];
        for (const fixture of [...fixtures].reverse()) {
          fixture.provider.releaseAll();
          const closeErrors = yield* closeFixture(fixture);
          cleanupErrors.push(...closeErrors);
          const removeErrors = yield* removeFixture(fixture);
          cleanupErrors.push(...removeErrors);
        }
        if (primaryError !== undefined || cleanupErrors.length > 0) {
          yield* reportFailure({
            scenarioId: "compaction-ordinary-continuation-rearm-tui",
            message:
              "Ordinary compaction continuation E2E scenario failed or did not clean up naturally",
            errors: [
              ...(primaryError === undefined ? [] : [primaryError]),
              ...cleanupErrors,
            ],
            evidence,
            details: orderEvidence,
          });
        }
        assert.equal(
          fixtures.length,
          1,
          "the TUI scenario uses exactly one independent TUI history",
        );
        assert.equal(
          fixtures.reduce(
            (count, fixture) => count + fixture.provider.requests.length,
            0,
          ),
          4,
        );
        t.diagnostic(
          JSON.stringify({
            scenarioId: "compaction-ordinary-continuation-rearm-tui",
            piLaunches: fixtures.length,
            providerRequests: 4,
            orderEvidence,
          }),
        );
      }),
    ),
);

const runCancellation = Effect.fnUntraced(function* (
  scenario: (
    fixtures: Fixture[],
    parsers: Map<TuiFixture, PiTerminalProcess>,
  ) => Effect.Effect<JsonObject>,
  t: TestContext,
) {
  assert.equal(process.platform, "win32", "KillerOS supports Windows only");
  const environmentBefore = captureEnvironment();
  const fixtures: Fixture[] = [];
  const parsers = new Map<TuiFixture, PiTerminalProcess>();
  let primaryError: unknown;
  let stageEvidence: JsonObject | undefined;
  const outcome = yield* Effect.exit(
    Effect.gen(function* () {
      stageEvidence = yield* scenario(fixtures, parsers);
      assert.equal(
        captureEnvironment(),
        environmentBefore,
        "TUI and RPC fixtures must not mutate the runner environment",
      );
    }),
  );
  if (Exit.isFailure(outcome)) primaryError = Cause.squash(outcome.cause);

  const evidence = captureFailureEvidence(fixtures);
  const cleanupErrors: unknown[] = [];
  for (const [fixture] of parsers) {
    const closeErrors = yield* closeFixture(fixture);
    cleanupErrors.push(...closeErrors);
    const removeErrors = yield* removeFixture(fixture);
    cleanupErrors.push(...removeErrors);
  }
  for (const fixture of fixtures) {
    if (parsers.has(fixture as TuiFixture)) continue;
    if (fixture.kind === "rpc" && existsSync(fixture.directory)) {
      const closeErrors = yield* closeFixture(fixture);
      cleanupErrors.push(...closeErrors);
      const removeErrors = yield* removeFixture(fixture);
      cleanupErrors.push(...removeErrors);
    }
  }
  if (primaryError !== undefined || cleanupErrors.length > 0) {
    yield* reportFailure({
      scenarioId: "compaction-cancellation-aborted-settlement",
      message:
        "Compaction cancellation E2E scenario failed or did not clean up naturally",
      errors: [
        ...(primaryError === undefined ? [] : [primaryError]),
        ...cleanupErrors,
      ],
      evidence,
      details: { stage: stageEvidence },
    });
  }
  assert.equal(fixtures.length, 1);
  t.diagnostic(
    JSON.stringify({
      scenarioId: "compaction-cancellation-aborted-settlement",
      piLaunches: fixtures.length,
      stageEvidence,
    }),
  );
});

test(
  "Cancelled ordinary and goal compaction cannot recover after an aborted settlement (RPC)",
  { timeout: 240_000 },
  (t: TestContext) =>
    Effect.runPromise(
      runCancellation(
        (fixtures) =>
          Effect.gen(function* () {
            const rpc = yield* startRpcFixture({
              label: "cancel-rpc-controls",
              percentRemaining: 15,
              reserveTokens: 1,
              keepRecentTokens: 1,
              compactActions: ["cancel-on-abort", "custom", "cancel-on-abort"],
              signal: t.signal,
              tools: "killeros_goal_update",
            });
            fixtures.push(rpc);
            rpc.provider.enqueue({
              kind: "text",
              content: "The ordinary compaction is cancelled.",
              usageTokens: 90_000,
              callsTool: true,
            });
            rpc.provider.enqueue({
              kind: "text",
              content: "The context drops below the trigger before rearming.",
              usageTokens: 10_000,
            });
            rpc.provider.enqueue({
              kind: "text",
              content:
                "A later ordinary prompt proves compaction can run again.",
              usageTokens: 90_000,
              callsTool: true,
            });
            rpc.provider.enqueue({
              kind: "text",
              content: "The later ordinary continuation finished.",
              usageTokens: 10_000,
            });
            rpc.provider.enqueue({
              kind: "goal",
              decision: {
                status: "continue",
                evidence: "The first authorized step completed.",
                nextAction: "Continue the original objective.",
              },
              usageTokens: 90_000,
            });

            let cursor = yield* submitRpcPrompt(
              rpc,
              "Cancel this ordinary context recovery.",
            );
            yield* waitForProviderRequest(rpc, 1);
            yield* waitForProbe(
              rpc,
              (event) =>
                event.type === "session_before_compact" &&
                event.action === "cancel-on-abort",
              "ordinary RPC compaction hook",
            );
            yield* rpcCommand(rpc, "abort");
            yield* waitForSettlements(
              rpc,
              cursor,
              1,
              "cancelled ordinary RPC compaction",
            );
            assert.equal(probeCount(rpc, "compaction_cancel_signal"), 1);
            assert.equal(
              customMessageStarts(rpc, "killeros-auto-compaction").length,
              0,
              "a cancelled ordinary compaction cannot send a hidden recovery message",
            );
            assert.equal(rpc.provider.requests.length, 1);
            acknowledgeRpcBatch(rpc, "cancelled ordinary RPC compaction");

            cursor = yield* submitRpcPrompt(
              rpc,
              "Drop context usage below the threshold to rearm compaction.",
            );
            yield* waitForProviderRequest(rpc, 2);
            yield* waitForSettlements(
              rpc,
              cursor,
              1,
              "below-threshold rearm after cancellation",
            );
            assert.equal(probeCount(rpc, "session_before_compact"), 1);
            acknowledgeRpcBatch(
              rpc,
              "below-threshold rearm after cancellation",
            );

            cursor = yield* submitRpcPrompt(
              rpc,
              "A later ordinary prompt can request fresh compaction.",
            );
            yield* waitForProviderRequest(rpc, 3);
            yield* waitForSettlements(
              rpc,
              cursor,
              2,
              "later ordinary successful compaction",
            );
            assert.equal(probeCount(rpc, "session_before_compact"), 2);
            assert.equal(
              customMessageStarts(rpc, "killeros-auto-compaction").length,
              1,
              "a later request can create a new successful continuation after cancellation",
            );
            assert.equal(rpc.provider.requests.length, 4);
            acknowledgeRpcBatch(
              rpc,
              "fresh ordinary compaction after cancellation",
            );

            const goalProbeAfter = readProbeEvents(rpc).at(-1)?.sequence ?? 0;
            cursor = yield* submitRpcPrompt(
              rpc,
              "/goal Continue after the cancelled goal compaction.",
              "handled",
            );
            yield* waitForProviderRequest(rpc, 5);
            yield* waitForProbe(
              rpc,
              (event) =>
                event.type === "session_before_compact" &&
                event.action === "cancel-on-abort",
              "goal RPC compaction hook",
              goalProbeAfter,
            );
            yield* rpcCommand(rpc, "abort");
            yield* waitForSettlements(
              rpc,
              cursor,
              1,
              "cancelled goal compaction",
            );
            const rpcEntries = yield* getRpcEntries(rpc);
            const finalGoal = last(
              goalStates(rpcEntries),
              "cancelled goal RPC history",
            );
            assert.equal(finalGoal.status, "paused");
            assert.equal(finalGoal.turns, 1);
            assert.notEqual(finalGoal.resumeAfterManualCompaction, true);
            assert.equal(
              customMessageStarts(rpc, "killeros-auto-compaction").length,
              1,
              "goal compaction cancellation must not add another ordinary continuation",
            );
            assert.equal(
              rpc.provider.requests.length,
              5,
              "only one provider request belongs to the cancelled goal turn",
            );
            const rpcStateAfterGoalCancellation = yield* getRpcState(rpc);
            assert.equal(
              record(
                rpcStateAfterGoalCancellation,
                "RPC state after goal cancellation",
              ).pendingMessageCount,
              0,
            );
            acknowledgeRpcBatch(rpc, "cancelled goal RPC compaction");
            return {
              kind: "rpc-controls",
              providerRequests: rpc.provider.requests.length,
              compactionAttempts: probeCount(rpc, "session_before_compact"),
              hiddenContinuations: customMessageStarts(
                rpc,
                "killeros-auto-compaction",
              ).length,
              goalState: finalGoal,
            };
          }),
        t,
      ),
    ),
);

const cancellationStages = [
  {
    kind: "normal-result",
    name: "final normal-result boundary",
    compactionAction: "none",
    prompt: "/goal Verify the result boundary.",
    usage: 10_000,
    requests: 2,
  },
  {
    kind: "provider-retry",
    name: "provider retry pending",
    compactionAction: "none",
    prompt: "/goal Verify retry cancellation.",
    usage: 10_000,
    requests: 1,
  },
  {
    kind: "goal-compaction",
    name: "goal compaction pending",
    compactionAction: "cancel-on-abort",
    prompt: "/goal Verify goal compaction cancellation.",
    usage: 50_000,
    requests: 1,
  },
  {
    kind: "ordinary-compaction",
    name: "ordinary compaction pending",
    compactionAction: "cancel-on-abort",
    prompt: "Verify ordinary compaction cancellation.",
    usage: 50_000,
    requests: 1,
  },
  {
    kind: "production-entrypoint",
    name: "production entrypoint",
    compactionAction: "none",
    prompt: "/goal Verify the full production extension entrypoint.",
    usage: 10_000,
    requests: 2,
  },
] satisfies CancellationStage[];

for (const [index, stage] of cancellationStages.entries())
  test(
    `Cancelled ordinary and goal compaction cannot recover after an aborted settlement (${stage.kind})`,
    { timeout: 240_000 },
    (t: TestContext) =>
      Effect.runPromise(
        runCancellation(
          (fixtures, parsers) =>
            Effect.gen(function* () {
              const tui = yield* startTuiFixture({
                label: `cancel-stage-${index + 1}`,
                percentRemaining: 100,
                reserveTokens: 1,
                keepRecentTokens: 1,
                compactActions:
                  stage.compactionAction === "none"
                    ? []
                    : [stage.compactionAction],
                compactionEnabled: stage.compactionAction !== "none",
                holdAtAgentEnd:
                  stage.kind === "normal-result" ||
                  stage.kind === "production-entrypoint",
                completionSound: true,
                retry: stage.kind === "provider-retry" ? "slow" : "off",
                signal: t.signal,
                tools: "killeros_goal_update",
              });
              fixtures.push(tui);
              const parser = tui.terminal;
              parsers.set(tui, parser);
              yield* waitForTerminalScreen(
                tui,
                (screen) => screen.includes("❯"),
                `${stage.name} TUI ready`,
                -1,
              );
              const soundDialogAfter = tui.terminal.sequence;
              yield* Effect.promise(() =>
                tui.terminal.submitEditorText("/notification", {
                  signal: t.signal,
                }),
              );
              yield* waitForTerminalScreen(
                tui,
                (screen) =>
                  screen.includes("Completion sound") &&
                  screen.includes("↑↓ navigate"),
                `${stage.name} completion sound dialog`,
                soundDialogAfter,
              );
              const soundEnabledAfter = tui.terminal.sequence;
              tui.terminal.write("\x1b[13u");
              yield* waitForTerminalScreen(
                tui,
                (screen) => screen.includes("Completion sound: On"),
                `${stage.name} completion sound enabled`,
                soundEnabledAfter,
              );
              assert.ok(
                parser.titles.some((title) => title.includes("󰂚")),
                `${stage.name}: completion sound preference appears in the parsed title`,
              );
              assert.equal(
                parser.bellCount,
                0,
                `${stage.name}: startup title BEL does not count as a completion bell`,
              );

              if (
                stage.kind === "normal-result" ||
                stage.kind === "production-entrypoint"
              ) {
                tui.provider.enqueue({
                  kind: "goal",
                  decision: {
                    status: "continue",
                    evidence: "The first authorized step passed.",
                    nextAction: "Verify the final response.",
                  },
                  usageTokens: stage.usage,
                });
                tui.provider.enqueue({
                  kind: "text",
                  content: "The normal assistant result reached agent_end.",
                  usageTokens: stage.usage,
                });
              } else if (stage.kind === "provider-retry") {
                tui.provider.enqueue({
                  kind: "error",
                  status: 429,
                  message: "controlled retry cancellation",
                });
              } else if (stage.kind === "goal-compaction") {
                tui.provider.enqueue({
                  kind: "goal",
                  decision: {
                    status: "continue",
                    evidence: "The first compaction-stage step passed.",
                    nextAction: "Continue after compaction.",
                  },
                  usageTokens: stage.usage,
                });
              } else {
                tui.provider.enqueue({
                  kind: "text",
                  content: `${stage.name} response reached its cancellation boundary.`,
                  usageTokens: stage.usage,
                  callsTool: true,
                });
              }

              const before = tui.terminal.sequence;
              yield* Effect.promise(() =>
                tui.terminal.submitEditorText(stage.prompt, {
                  signal: t.signal,
                }),
              );
              const firstRequest = yield* waitForProviderRequest(tui, 1);
              if (
                stage.kind === "normal-result" ||
                stage.kind === "production-entrypoint"
              ) {
                const agentEnd = yield* waitForFileChange(
                  path.join(tui.directory, "agent-end.ack"),
                  t.signal,
                  `${stage.name} observed agent_end boundary`,
                  () =>
                    existsSync(path.join(tui.directory, "agent-end.ack"))
                      ? readFileSync(
                          path.join(tui.directory, "agent-end.ack"),
                          "utf8",
                        )
                      : undefined,
                );
                assert.equal(agentEnd, "agent-end-control-token\n");
                assert.equal(
                  tui.provider.requests.length,
                  2,
                  `${stage.name}: normal-result workflow uses exactly two model calls`,
                );
                const secondRequest = yield* waitForProviderRequest(tui, 2);
                assert.equal(secondRequest.index, 2);
                tui.terminal.write("/fixture-compaction-abort\r");
                yield* waitForProbe(
                  tui,
                  (event) => event.type === "abort_requested",
                  `${stage.name} public abort request`,
                );
              } else if (stage.kind === "provider-retry") {
                yield* Effect.promise(() => firstRequest.completion);
                yield* waitForTerminalScreen(
                  tui,
                  (screen) => screen.includes("Retrying (1/1) in"),
                  "native Pi provider retry pending",
                  before,
                );
                tui.terminal.write("/fixture-compaction-abort\r");
              } else {
                yield* waitForProbe(
                  tui,
                  (event) =>
                    event.type === "session_before_compact" &&
                    event.action === "cancel-on-abort",
                  `${stage.name} real compaction hook`,
                );
                tui.terminal.write("/fixture-compaction-abort\r");
              }

              const settledEvents = yield* waitForFileChange(
                tui.observerFile,
                t.signal,
                `${stage.name} aborted agent_settled`,
                () =>
                  readProbeEvents(tui).find(
                    (event) =>
                      event.type === "agent_settled" && event.aborted === true,
                  ),
              );
              assert.equal(
                settledEvents.idle,
                true,
                `${stage.name}: Pi reports idle at aborted settlement`,
              );
              assert.equal(
                settledEvents.pending,
                false,
                `${stage.name}: no follow-up remains queued`,
              );
              assert.equal(
                tui.provider.requests.length,
                stage.requests,
                `${stage.name}: exact model request count`,
              );
              assert.equal(
                parser.bellCount,
                0,
                `${stage.name}: aborted settlement does not ring the parsed terminal bell`,
              );
              if (stage.compactionAction !== "none") {
                yield* waitForProbe(
                  tui,
                  (event) => event.type === "compaction_cancel_signal",
                  `${stage.name} acknowledged compaction abort signal`,
                );
                const compactFailure = yield* waitForProbe(
                  tui,
                  (event) => event.type === "session_compact_failed",
                  `${stage.name} native compaction cancellation completion`,
                );
                assert.equal(
                  compactFailure.aborted,
                  true,
                  `${stage.name}: Pi confirms native compaction cancellation`,
                );
                assert.equal(
                  probeCount(tui, "compaction_cancel_signal"),
                  1,
                  `${stage.name}: native abort reaches the compaction hook signal`,
                );
                assert.equal(
                  probeCount(tui, "session_compact"),
                  0,
                  `${stage.name}: cancellation never claims compaction succeeded`,
                );
              }

              if (stage.kind !== "ordinary-compaction") {
                const pendingGoalState = last(
                  goalStates(sessionFileEntries(tui)),
                  `${stage.name} persisted goal state`,
                );
                assert.equal(
                  pendingGoalState.status,
                  "paused",
                  `${stage.name}: interrupted goal remains paused`,
                );
                assert.equal(
                  pendingGoalState.turns,
                  1,
                  `${stage.name}: interrupted goal records one turn`,
                );
                assert.equal(pendingGoalState.maxTurns, 20);
                assert.notEqual(
                  pendingGoalState.resumeAfterManualCompaction,
                  true,
                );
              }

              if (
                stage.kind === "normal-result" ||
                stage.kind === "production-entrypoint"
              ) {
                const entriesAtBoundary = sessionFileEntries(tui);
                assertOnlySettledReceipts(
                  entriesAtBoundary,
                  "stopped",
                  stage.name,
                );
                assert.equal(
                  customMessageStarts(tui, "killeros-auto-compaction").length,
                  0,
                );
                assert.equal(
                  customMessageStarts(tui, "killeros-goal-continuation").length,
                  1,
                  "only the initial authorized goal message is dispatched before cancellation",
                );
                assert.ok(
                  probeCount(tui, "agent_end") >= 1,
                  `${stage.name}: public agent_end was observed before PTY abort`,
                );
              }

              const closed = yield* closeFixture(tui);
              assert.deepEqual(
                closed,
                [],
                `${stage.name}: terminal and provider close naturally`,
              );
              const savedEntries = sessionFileEntries(tui);
              assert.deepEqual(
                readProbeEvents(tui)
                  .filter((event) => event.type === "agent_settled")
                  .map((event) => event.aborted),
                [true],
                `${stage.name}: exactly one aborted settlement and no later successful settlement`,
              );
              assert.equal(
                customMessageStarts(tui, "killeros-auto-compaction").length,
                0,
                `${stage.name}: cancellation must never dispatch an ordinary recovery`,
              );
              assert.equal(
                customMessageStarts(tui, "killeros-goal-continuation").length,
                stage.kind === "ordinary-compaction" ? 0 : 1,
                `${stage.name}: only the initial authorized goal message may dispatch`,
              );
              assert.equal(
                tui.provider.requests.length,
                stage.requests,
                `${stage.name}: shutdown must not dispatch another provider request`,
              );
              assertOnlySettledReceipts(savedEntries, "stopped", stage.name);
              if (stage.kind !== "ordinary-compaction") {
                const finalState = last(
                  goalStates(savedEntries),
                  `${stage.name} final goal state`,
                );
                assert.equal(finalState.status, "paused");
                assert.equal(finalState.turns, 1);
              }
              assert.equal(
                parser.bellCount,
                0,
                `${stage.name}: no final completion bell after saved settlement`,
              );
              assert.equal(
                tui.provider.remainingPlans,
                0,
                `${stage.name}: all planned external responses were consumed`,
              );
              const evidence = {
                stage: stage.name,
                mode: "tui",
                providerRequests: tui.provider.requests.length,
                settledAborted: true,
                receipts: savedEntries.filter(
                  (entry) =>
                    entry.type === "custom" &&
                    entry.customType === "killeros-worked-for",
                ).length,
                parserBells: parser.bellCount,
                compactionCancelSignals: probeCount(
                  tui,
                  "compaction_cancel_signal",
                ),
                cleanup: "natural",
              };
              parsers.delete(tui);
              const removeFixtureErrors = yield* removeFixture(tui);
              cleanupErrorsForFixture(tui, removeFixtureErrors);
              return evidence;
            }),
          t,
        ),
      ),
  );

function cleanupErrorsForFixture(_fixture: Fixture, errors: unknown[]): void {
  if (errors.length > 0)
    throw new AggregateError(errors, "owned compaction fixture cleanup failed");
}
