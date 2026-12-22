import { makeBarrier, type Barrier } from "./support/Barrier.ts";
import { isRecord } from "./support/JsonRecord.ts";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  watch,
  writeFileSync,
} from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import path from "node:path";
import os from "node:os";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { SessionManager } from "./support/PiModules.ts";
import { nodeDirectory, nodeExecutable } from "./support/NodeRuntime.ts";
import { removeDirectoryEventually } from "./support/FileCleanup.ts";
import { PiRpcProcess, type PiRpcRecord } from "./support/PiRpcProcess.ts";
import { PiTerminalProcess } from "./support/PiTerminalProcess.ts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));
const cliPath = path.join(
  repositoryRoot,
  "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
);
const evidenceParent = path.join(
  repositoryRoot,
  ".pi",
  "compact-orchestrated-20261027",
  "c1",
);
mkdirSync(evidenceParent, { recursive: true });
const evidenceRoot = mkdtempSync(path.join(evidenceParent, "run-"));
const fixtureProvider = "compact-boundaries";
const fixtureKey = "compact-boundaries-local-only";
const contextWindow = 100_000;
const waitTimeoutMs = 60_000;

type Json = Record<string, unknown>;
type Mode = "rpc" | "tui";
type CompactionAction = "custom" | "default";
type Reply =
  | {
      kind: "text";
      content: string;
      usageTokens?: number;
      callsTool?: boolean;
    }
  | { kind: "goal"; decision: Json; usageTokens?: number }
  | { kind: "write"; filePath: string; content: string; usageTokens?: number }
  | { kind: "error"; status: number; message: string; errorType?: string };
type RequestPlan = Reply | { kind: "held"; barrier: Barrier; response: Reply };

type ProbeEvent = Json & { sequence: number; type: string };
type ProviderRequest = { index: number; body: Json };
type SeedResult = { file: string; firstUserId: string };
type TwoBranchSeed = SeedResult & {
  commonAncestorId: string;
  branchBLeafId: string;
  branchALeafId: string;
};
type BasePaths = {
  directory: string;
  project: string;
  agent: string;
  sessions: string;
  planFile: string;
  probeFile: string;
};
type FixtureBase = BasePaths & { sessionA: string; signal: AbortSignal };
type RpcFixture = FixtureBase &
  FixtureState & { kind: "rpc"; rpc: PiRpcProcess };
type TuiFixture = FixtureBase &
  FixtureState & { kind: "tui"; terminal: PiTerminalProcess };
type FixtureState = {
  sessionFile: string;
  provider: LocalProvider;
};
type Fixture = RpcFixture | TuiFixture;
type LaunchOptions = { label: string; sessionFile: string; tools: string };
type ScenarioOptions = {
  label: string;
  compactActions: readonly CompactionAction[];
  heldCompactions: readonly number[];
};
type LaunchRecord = {
  scenarioId: string;
  label: string;
  mode: Mode;
  naturalExit: boolean;
};
type ScenarioRecord = {
  scenarioId: string;
  label: string;
  launches: LaunchRecord[];
  providerRequests: number;
  naturalExit: boolean;
  scratchRemoved: boolean;
  elapsedMs: number;
};

function record(value: unknown, label: string): Json {
  if (!isRecord(value)) throw new Error(`${label} must be a JSON object`);
  return value;
}

function records(value: unknown, label: string): Json[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  return value.map((entry, index) => record(entry, `${label}[${index}]`));
}

function stringField(value: Json, field: string): string {
  const candidate = value[field];
  if (typeof candidate !== "string")
    throw new Error(`${field} must be a string`);
  return candidate;
}

function numberField(value: Json, field: string): number {
  const candidate = value[field];
  if (typeof candidate !== "number" || !Number.isFinite(candidate))
    throw new Error(`${field} must be a finite number`);
  return candidate;
}

function errorText(error: unknown): string {
  return error instanceof Error
    ? (error.stack ?? error.message)
    : String(error);
}

class LocalProvider {
  private readonly server: Server;
  private readonly plans: RequestPlan[] = [];
  private readonly activeBarriers = new Set<Barrier>();
  private readonly handlers = new Set<Promise<void>>();
  private baseUrl = "";
  readonly requests: ProviderRequest[] = [];
  readonly faults: string[] = [];

  constructor() {
    this.server = createServer((request, response) => {
      const handler = Effect.runPromise(this.handleRequest(request, response));
      this.handlers.add(handler);
      void handler.then(
        () => this.handlers.delete(handler),
        (error: unknown) => {
          this.faults.push(errorText(error).slice(0, 4_000));
          this.handlers.delete(handler);
        },
      );
    });
    this.server.requestTimeout = 30_000;
    this.server.headersTimeout = 10_000;
  }

  get url(): string {
    if (!this.baseUrl) throw new Error("The local provider is not listening");
    return this.baseUrl;
  }

  get remainingPlans(): number {
    return this.plans.length;
  }

  enqueue(plan: RequestPlan): void {
    this.plans.push(plan);
    if (plan.kind === "held") this.activeBarriers.add(plan.barrier);
  }

  listen(): Effect.Effect<void> {
    return Effect.promise(
      () =>
        new Promise<void>((resolve, reject) => {
          const onError = (error: Error): void => reject(error);
          this.server.once("error", onError);
          this.server.listen(0, "127.0.0.1", () => {
            this.server.off("error", onError);
            const address = this.server.address();
            if (!address || typeof address === "string") {
              reject(new Error("The local provider did not bind a TCP port"));
              return;
            }
            this.baseUrl = `http://127.0.0.1:${address.port}/v1`;
            resolve();
          });
        }),
    );
  }

  waitForRequest(
    count: number,
    signal: AbortSignal,
  ): Effect.Effect<ProviderRequest> {
    const requests = this.requests;
    return Effect.gen(function* () {
      if (!Number.isSafeInteger(count) || count < 1)
        throw new Error(`Invalid provider request count ${count}`);
      const ready = requests[count - 1];
      if (ready) return ready;
      if (signal.aborted)
        throw new Error("Provider wait was cancelled", {
          cause: signal.reason,
        });
      return yield* Effect.promise(
        () =>
          new Promise<ProviderRequest>((resolve, reject) => {
            const timeout = setTimeout(
              () =>
                finish(
                  new Error(`Timed out waiting for provider request ${count}`),
                ),
              waitTimeoutMs,
            );
            let poll: ReturnType<typeof setInterval> | undefined;
            const abort = (): void =>
              finish(
                new Error("Provider wait was cancelled", {
                  cause: signal.reason,
                }),
              );
            const finish = (error?: Error, request?: ProviderRequest): void => {
              clearTimeout(timeout);
              if (poll) clearInterval(poll);
              signal.removeEventListener("abort", abort);
              if (error) reject(error);
              else if (request) resolve(request);
              else
                reject(
                  new Error("Provider request wait finished without a result"),
                );
            };
            poll = setInterval(() => {
              const request = requests[count - 1];
              if (request) finish(undefined, request);
            }, 5);
            signal.addEventListener("abort", abort, { once: true });
            const request = requests[count - 1];
            if (request) finish(undefined, request);
          }),
      );
    });
  }

  close(): Effect.Effect<void> {
    return Effect.promise(async () => {
      this.releaseAll();
      if (this.server.listening) {
        const closed = new Promise<void>((resolve, reject) => {
          this.server.close((error) => (error ? reject(error) : resolve()));
        });
        this.server.closeAllConnections();
        await closed;
      }
      await Promise.all([...this.handlers]);
      assert.deepEqual(
        this.faults,
        [],
        "the loopback provider must not record fixture faults",
      );
    });
  }

  releaseAll(): void {
    for (const barrier of this.activeBarriers) barrier.release();
  }

  private readBody(request: IncomingMessage): Effect.Effect<Json> {
    return Effect.promise(async () => {
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of request) {
        assert.ok(chunk instanceof Uint8Array);
        bytes += chunk.byteLength;
        assert.ok(
          bytes <= 1_048_576,
          "provider request exceeded the 1 MiB bound",
        );
        chunks.push(Buffer.from(chunk));
      }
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
    const readBody = () => this.readBody(request);
    const resolveHeld = (plan: Extract<RequestPlan, { kind: "held" }>) =>
      this.resolveHeld(plan);
    return Effect.gen(function* () {
      assert.equal(request.method, "POST");
      assert.equal(request.url, "/v1/chat/completions");
      assert.equal(request.headers.authorization, `Bearer ${fixtureKey}`);
      const body = yield* readBody();
      assert.equal(body.model, "local");
      const plan = plans.shift();
      assert.ok(
        plan,
        `provider request ${requests.length + 1} has no scripted response`,
      );
      const observed = { index: requests.length + 1, body };
      requests.push(observed);
      const outcome = plan.kind === "held" ? yield* resolveHeld(plan) : plan;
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
                outcome.errorType ??
                (outcome.status === 429 ? "rate_limit_error" : "server_error"),
              ...(outcome.errorType === "context_length_exceeded"
                ? { code: "context_length_exceeded" }
                : {}),
            },
          }),
        );
        return;
      }
      const delta =
        outcome.kind === "goal"
          ? {
              tool_calls: [
                {
                  index: 0,
                  id: `compact-boundary-goal-${observed.index}`,
                  type: "function",
                  function: {
                    name: "killeros_goal_update",
                    arguments: JSON.stringify(outcome.decision),
                  },
                },
              ],
            }
          : outcome.kind === "write"
            ? {
                tool_calls: [
                  {
                    index: 0,
                    id: `compact-boundary-write-${observed.index}`,
                    type: "function",
                    function: {
                      name: "write",
                      arguments: JSON.stringify({
                        path: outcome.filePath,
                        content: outcome.content,
                      }),
                    },
                  },
                ],
              }
            : {
                content: outcome.content,
                ...(outcome.kind === "text" && outcome.callsTool
                  ? {
                      tool_calls: [
                        {
                          index: 0,
                          id: `compact-boundary-tool-${observed.index}`,
                          type: "function",
                          function: { name: "fixture_tool", arguments: "{}" },
                        },
                      ],
                    }
                  : {}),
              };
      const usage =
        outcome.kind === "text" ||
        outcome.kind === "goal" ||
        outcome.kind === "write"
          ? outcome.usageTokens === undefined
            ? undefined
            : {
                prompt_tokens: Math.max(0, outcome.usageTokens - 1),
                completion_tokens: 1,
                total_tokens: outcome.usageTokens,
              }
          : undefined;
      response.writeHead(200, {
        "content-type": "text/event-stream",
        connection: "close",
      });
      response.end(
        `data: ${JSON.stringify({
          id: `compact-boundaries-${observed.index}`,
          model: "local",
          choices: [
            {
              index: 0,
              delta,
              finish_reason:
                outcome.kind !== "text" || outcome.callsTool
                  ? "tool_calls"
                  : "stop",
            },
          ],
          ...(usage === undefined ? {} : { usage }),
        })}\n\ndata: [DONE]\n\n`,
      );
    });
  }

  private resolveHeld(
    plan: Extract<RequestPlan, { kind: "held" }>,
  ): Effect.Effect<Reply> {
    return Effect.gen(function* () {
      yield* Effect.promise(() => plan.barrier.released);
      return plan.response;
    });
  }
}

const probeExtensionSource = String.raw`import fs from "node:fs";
import path from "node:path";

const probeFile = process.env.KILLEROS_BOUNDARY_PROBE;
const planFile = process.env.KILLEROS_BOUNDARY_PLAN;
if (!probeFile || !planFile) throw new Error("Boundary probe paths are missing");

const armed = { switch: false, fork: false, tree: false };
let lastSequence = 0;

function fileLines() {
  try {
    return fs.readFileSync(probeFile, "utf8").split(/\r?\n/u).filter(Boolean);
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return [];
    throw error;
  }
}

function record(type, details = {}) {
  const lines = fileLines();
  if (lines.length < lastSequence) throw new Error("Probe log shrank unexpectedly");
  const sequence = Math.max(lastSequence, lines.length) + 1;
  lastSequence = sequence;
  fs.appendFileSync(probeFile, JSON.stringify({ sequence, type, ...details }) + "\n", "utf8");
}

function compactionOrdinal() {
  return fileLines().filter((line) => line.includes('"type":"session_before_compact"')).length;
}

function publish(name, token) {
  const target = path.join(path.dirname(probeFile), name);
  const temporary = target + "." + process.pid + ".tmp";
  fs.writeFileSync(temporary, token + "\n", { encoding: "utf8", flag: "wx" });
  fs.renameSync(temporary, target);
}

function waitForRelease(name, token) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      watcher.close();
      if (error) reject(error);
      else resolve();
    };
    const check = () => {
      try {
        if (fs.readFileSync(path.join(path.dirname(probeFile), name), "utf8") === token + "\n") finish();
      } catch (error) {
        if (!error || typeof error !== "object" || !("code" in error) || error.code !== "ENOENT") finish(error);
      }
    };
    const watcher = fs.watch(path.dirname(probeFile), { persistent: false }, (_event, filename) => {
      if (filename === null || filename.toString() === name) check();
    });
    watcher.on("error", finish);
    const timer = setTimeout(() => finish(new Error("summary release gate timed out")), 60_000);
    check();
  });
}

function readPlan() {
  try {
    return JSON.parse(fs.readFileSync(planFile, "utf8"));
  } catch {
    return {};
  }
}

export default function boundaryProbe(pi) {
  pi.on("session_start", (_event, ctx) => record("session_start", { mode: ctx.mode }));
  pi.on("agent_start", (_event, ctx) => record("agent_start", { mode: ctx.mode }));
  pi.on("message_start", (event) => record("message_start", {
    role: event.message.role,
    customType: event.message.role === "custom" ? event.message.customType : undefined,
    display: event.message.role === "custom" ? event.message.display : undefined,
  }));
  pi.on("turn_end", (event, ctx) => {
    let usageTokens = null;
    try {
      const usage = ctx.getContextUsage();
      if (usage && usage.tokens !== undefined && usage.tokens !== null) usageTokens = usage.tokens;
    } catch (error) {
      record("turn_end_usage_failed", { message: String(error && error.message || error).slice(0, 200) });
    }
    record("turn_end", { turnIndex: event.turnIndex, usageTokens });
  });
  pi.on("agent_end", (event) => {
    const messages = Array.isArray(event.messages) ? event.messages : [];
    const assistant = [...messages].reverse().find((message) => message && message.role === "assistant");
    record("agent_end", {
      stopReason: assistant?.stopReason ?? null,
      errorMessage: assistant?.errorMessage ?? null,
    });
  });
  pi.on("agent_settled", (event, ctx) => record("agent_settled", {
    aborted: event.aborted === true,
    idle: ctx.isIdle(),
    pending: ctx.hasPendingMessages(),
  }));
  pi.on("session_before_switch", (event) => {
    record("session_before_switch", {
      reason: event.reason,
      targetSessionFile: event.targetSessionFile ?? null,
      cancelledByProbe: armed.switch,
    });
    return armed.switch ? { cancel: true } : undefined;
  });
  pi.on("session_before_fork", (event) => {
    record("session_before_fork", {
      entryId: event.entryId,
      position: event.position,
      cancelledByProbe: armed.fork,
    });
    return armed.fork ? { cancel: true } : undefined;
  });
  pi.on("session_before_compact", async (event) => {
    const plan = readPlan();
    const index = compactionOrdinal() + 1;
    const action = plan.compactActions?.[index - 1] ?? "default";
    const hold = Array.isArray(plan.heldCompactions) && plan.heldCompactions.includes(index);
    const token = "summary-" + index;
    record("session_before_compact", {
      index,
      action,
      reason: event.reason,
      willRetry: event.willRetry,
      tokensBefore: event.preparation.tokensBefore,
      hasSummarizableMessages: event.preparation.messagesToSummarize.length > 0,
    });
    if (hold) {
      const onAbort = () => record("compaction_signal_aborted", { index });
      event.signal.addEventListener("abort", onAbort, { once: true });
      if (event.signal.aborted) onAbort();
      publish(token + ".ack", token);
      try {
        await waitForRelease(token + ".release", token);
      } finally {
        event.signal.removeEventListener("abort", onAbort);
      }
    }
    if (action === "custom") return { compaction: {
      summary: "Fixture summary. Preserve the current goal state and next authorized step.",
      firstKeptEntryId: event.preparation.firstKeptEntryId,
      tokensBefore: event.preparation.tokensBefore,
    } };
    return undefined;
  });
  pi.on("session_compact", (event) => record("session_compact", {
    index: compactionOrdinal(),
    reason: event.reason,
    fromExtension: event.fromExtension,
    summary: event.compactionEntry.summary,
  }));
  pi.on("session_compact_failed", (event) => record("session_compact_failed", {
    reason: event.reason,
    errorMessage: event.errorMessage ?? null,
    aborted: event.aborted,
    willRetry: event.willRetry,
    fromExtension: event.fromExtension,
  }));
  pi.on("session_before_tree", (event) => {
    record("session_before_tree", {
      targetId: event.preparation.targetId,
      oldLeafId: event.preparation.oldLeafId,
      commonAncestorId: event.preparation.commonAncestorId,
      summarizeCount: event.preparation.entriesToSummarize.length,
      userWantsSummary: event.preparation.userWantsSummary,
      signalAborted: event.signal.aborted,
      cancelledByProbe: armed.tree,
    });
    return armed.tree ? { cancel: true } : undefined;
  });
  pi.on("session_tree", (event) => record("session_tree", {
    newLeafId: event.newLeafId ?? null,
    oldLeafId: event.oldLeafId ?? null,
    summaryEntry: event.summaryEntry ? "present" : null,
  }));
  pi.on("session_shutdown", (event) => record("session_shutdown", {
    reason: event.reason,
    targetSessionFile: event.targetSessionFile ?? null,
  }));
  pi.registerCommand("boundary-armed-cancel", {
    description: "Arm one probe boundary cancellation",
    handler: async (args, _ctx) => {
      const mode = args.trim();
      armed.switch = mode === "switch";
      armed.fork = mode === "fork";
      armed.tree = mode === "tree";
      record("cancel_armed", { mode });
    },
  });
  pi.registerCommand("boundary-navigate", {
    description: "Navigate the session tree to a supplied entry id",
    handler: async (args, ctx) => {
      const targetId = args.trim();
      if (!targetId) {
        ctx.ui.notify("boundary-navigate requires an entry id", "error");
        return;
      }
      try {
        const result = await ctx.navigateTree(targetId, { summarize: false });
        record("navigation_result", { targetId, cancelled: result.cancelled });
      } catch (error) {
        record("navigation_result", {
          targetId,
          failed: String(error && error.message ? error.message : error).slice(0, 400),
        });
      }
    },
  });
  pi.registerCommand("boundary-abort", {
    description: "Abort the active agent run",
    handler: async (_args, ctx) => {
      ctx.abort();
      record("abort_requested", { mode: ctx.mode });
    },
  });
}
`;

function readProbeEvents(filePath: string): ProbeEvent[] {
  if (!existsSync(filePath)) return [];
  const lines = readFileSync(filePath, "utf8").split(/\r?\n/u).filter(Boolean);
  let previous = 0;
  return lines.map((line, index) => {
    const event = record(JSON.parse(line), `probe event ${index + 1}`);
    const sequence = numberField(event, "sequence");
    assert.ok(
      sequence > previous,
      `probe sequences must increase (${sequence} after ${previous})`,
    );
    previous = sequence;
    return { ...event, sequence, type: stringField(event, "type") };
  });
}

function waitForProbe(
  filePath: string,
  predicate: (event: ProbeEvent) => boolean,
  label: string,
  signal: AbortSignal,
  after = 0,
): Effect.Effect<ProbeEvent> {
  return Effect.gen(function* () {
    if (signal.aborted)
      throw new Error(`${label} was cancelled`, { cause: signal.reason });
    return yield* Effect.promise(
      () =>
        new Promise<ProbeEvent>((resolve, reject) => {
          let settled = false;
          let watcher: ReturnType<typeof watch> | undefined;
          const finish = (error?: Error, event?: ProbeEvent): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            watcher?.close();
            signal.removeEventListener("abort", abort);
            if (error) reject(error);
            else if (event) resolve(event);
            else reject(new Error(`${label} ended without an event`));
          };
          const check = (): void => {
            try {
              const event = readProbeEvents(filePath).find(
                (candidate) =>
                  candidate.sequence > after && predicate(candidate),
              );
              if (event) finish(undefined, event);
            } catch (error) {
              finish(error instanceof Error ? error : new Error(String(error)));
            }
          };
          const abort = (): void =>
            finish(
              new Error(`${label} was cancelled`, { cause: signal.reason }),
            );
          const timer = setTimeout(
            () => finish(new Error(`Timed out waiting for ${label}`)),
            waitTimeoutMs,
          );
          signal.addEventListener("abort", abort, { once: true });
          try {
            watcher = watch(
              path.dirname(filePath),
              { persistent: false },
              (_event, name) => {
                if (
                  name === null ||
                  name.toString() === path.basename(filePath)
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

function isolatedEnvironment(base: BasePaths): NodeJS.ProcessEnv {
  const inherited = new Map(
    Object.entries(process.env).map(([key, value]) => [
      key.toLowerCase(),
      value,
    ]),
  );
  const env: NodeJS.ProcessEnv = {
    HOME: base.directory,
    USERPROFILE: base.directory,
    APPDATA: path.join(base.directory, "appdata"),
    LOCALAPPDATA: path.join(base.directory, "localappdata"),
    TEMP: path.join(base.directory, "tmp"),
    TMP: path.join(base.directory, "tmp"),
    PATH: nodeDirectory(),
    PI_CODING_AGENT_DIR: base.agent,
    PI_OFFLINE: "1",
    PI_TELEMETRY: "0",
    PI_SKIP_VERSION_CHECK: "1",
    KILLEROS_BOUNDARY_PROBE: base.probeFile,
    KILLEROS_BOUNDARY_PLAN: base.planFile,
  };
  for (const key of ["SystemRoot", "WINDIR", "ComSpec", "PATHEXT"]) {
    const value = inherited.get(key.toLowerCase());
    if (value !== undefined) env[key] = value;
  }
  assert.deepEqual(
    Object.keys(env).filter((key) =>
      /(?:api.?key|token|secret|credential|mcp)/iu.test(key),
    ),
    [],
    "the child environment must not inherit provider credentials or MCP configuration",
  );
  mkdirSync(path.join(base.directory, "appdata"), { recursive: true });
  mkdirSync(path.join(base.directory, "localappdata"), { recursive: true });
  mkdirSync(path.join(base.directory, "tmp"), { recursive: true });
  return env;
}

function writeBaseConfiguration(
  base: BasePaths,
  options: ScenarioOptions,
): void {
  writeFileSync(
    path.join(base.agent, "settings.json"),
    JSON.stringify(
      {
        cacheWarming: "off",
        defaultThinkingLevel: "off",
        retry: { enabled: false, maxRetries: 0, provider: { maxRetries: 0 } },
        compaction: { enabled: true, reserveTokens: 1, keepRecentTokens: 1 },
      },
      null,
      2,
    ),
    "utf8",
  );
  writeFileSync(
    path.join(base.agent, "killeros.json"),
    JSON.stringify(
      {
        autoCompaction: { enabled: true, percentRemaining: 15 },
      },
      null,
      2,
    ),
    "utf8",
  );
  writeFileSync(
    base.planFile,
    JSON.stringify({
      compactActions: options.compactActions,
      heldCompactions: options.heldCompactions,
    }) + "\n",
    "utf8",
  );
  writeFileSync(base.probeFile, "", "utf8");
  writeFileSync(
    path.join(base.directory, "boundary-probe.mjs"),
    probeExtensionSource,
    "utf8",
  );
}

function writeModelsFile(base: BasePaths, providerUrl: string): void {
  writeFileSync(
    path.join(base.agent, "models.json"),
    JSON.stringify(
      {
        providers: {
          [fixtureProvider]: {
            api: "openai-completions",
            apiKey: fixtureKey,
            baseUrl: providerUrl,
            models: [
              {
                id: "local",
                name: "Compaction boundaries local",
                reasoning: false,
                input: ["text"],
                contextWindow,
                maxTokens: 2_000,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              },
            ],
          },
        },
      },
      null,
      2,
    ),
    "utf8",
  );
}

function seedHistory(
  project: string,
  sessions: string,
  label: string,
): SeedResult {
  const manager = SessionManager.create(project, sessions);
  const first = manager.appendMessage({
    role: "user",
    content: `Older saved work for ${label}. Retain this verified context.`,
    timestamp: Date.now() - 2_000,
  });
  manager.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "The older verification is complete." }],
    api: "openai-completions",
    provider: fixtureProvider,
    model: "local",
    stopReason: "stop",
    timestamp: Date.now() - 1_000,
    usage: {
      input: 2_000,
      output: 100,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2_100,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  });
  const sessionFile = manager.getSessionFile();
  assert.ok(
    sessionFile && existsSync(sessionFile),
    "seeded session must be durable before Pi starts",
  );
  assert.ok(first);
  return { file: sessionFile, firstUserId: first };
}

function seedTwoBranchSession(
  project: string,
  sessions: string,
): TwoBranchSeed {
  const manager = SessionManager.create(project, sessions);
  const first = manager.appendMessage({
    role: "user",
    content: "Root question saved for both branches.",
    timestamp: Date.now() - 9_000,
  });
  const commonAncestor = manager.appendMessage({
    role: "assistant",
    content: [
      { type: "text", text: "The root answer is shared by both branches." },
    ],
    api: "openai-completions",
    provider: fixtureProvider,
    model: "local",
    stopReason: "stop",
    timestamp: Date.now() - 8_000,
    usage: {
      input: 2_000,
      output: 100,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2_100,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  });
  assert.ok(commonAncestor);
  const branchAUser = manager.appendMessage({
    role: "user",
    content: "Branch A work request.",
    timestamp: Date.now() - 7_000,
  });
  assert.ok(branchAUser);
  manager.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "Branch A result is saved." }],
    api: "openai-completions",
    provider: fixtureProvider,
    model: "local",
    stopReason: "stop",
    timestamp: Date.now() - 6_000,
    usage: {
      input: 2_500,
      output: 120,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2_620,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  });
  const markerState = {
    version: 1,
    revision: 7,
    objective: "Resume the exact saved branch A goal",
    status: "paused",
    createdAt: Date.now() - 5_000,
    updatedAt: Date.now() - 4_000,
    activeMilliseconds: 1_000,
    turns: 1,
    blockedAuditStartTurn: 0,
    baselineTokens: 0,
    resumeAfterManualCompaction: true,
  };
  manager.appendCustomEntry("killeros-goal", {
    version: 1,
    event: "pause",
    state: markerState,
  });
  manager.appendCompaction(
    "Summary A. Preserve the goal state during restored navigation.",
    branchAUser,
    80_000,
  );
  const branchALeafId = manager.getBranch().at(-1)?.id ?? "";
  manager.branch(commonAncestor);
  const branchBUser = manager.appendMessage({
    role: "user",
    content: "Branch B work request.",
    timestamp: Date.now() - 5_000,
  });
  assert.ok(branchBUser);
  manager.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "Branch B result is saved." }],
    api: "openai-completions",
    provider: fixtureProvider,
    model: "local",
    stopReason: "stop",
    timestamp: Date.now() - 4_000,
    usage: {
      input: 2_200,
      output: 90,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2_290,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  });
  const detachedState = {
    ...markerState,
    revision: 9,
    objective: "Resume the exact saved branch B goal",
    resumeAfterManualCompaction: undefined,
  };
  manager.appendCustomEntry("killeros-goal", {
    version: 1,
    event: "pause",
    state: detachedState,
  });
  const branchBLeafId = manager.getBranch().at(-1)?.id ?? "";
  assert.ok(branchBLeafId);
  manager.branch(branchALeafId);
  const sessionFile = manager.getSessionFile();
  assert.ok(
    sessionFile && existsSync(sessionFile),
    "the two-branch session must be durable before Pi starts",
  );
  assert.notEqual(
    branchBLeafId,
    branchALeafId,
    "the seeded branches must end at different leaves",
  );
  return {
    file: sessionFile,
    firstUserId: first,
    commonAncestorId: commonAncestor,
    branchBLeafId,
    branchALeafId,
  };
}

function createBase(
  options: ScenarioOptions,
  signal: AbortSignal,
): Effect.Effect<FixtureBase> {
  return Effect.gen(function* () {
    assert.equal(process.platform, "win32", "KillerOS supports Windows only");
    const directory = realpathSync(
      mkdtempSync(
        path.join(realpathSync(os.tmpdir()), "killeros-compaction-boundaries-"),
      ),
    );
    for (let ancestor = directory; ; ancestor = path.dirname(ancestor)) {
      assert.equal(
        existsSync(path.join(ancestor, ".git")),
        false,
        "Boundary fixtures must not discover an ancestor repository",
      );
      if (path.dirname(ancestor) === ancestor) break;
    }
    const project = path.join(directory, "project");
    const agent = path.join(directory, "agent");
    const sessions = path.join(directory, "sessions");
    for (const child of [project, agent, sessions, path.join(directory, "tmp")])
      mkdirSync(child);
    const planFile = path.join(directory, "plan.json");
    const probeFile = path.join(directory, "probe.jsonl");
    const outcome = yield* Effect.exit(
      Effect.gen(function* () {
        const base: BasePaths = {
          directory,
          project,
          agent,
          sessions,
          planFile,
          probeFile,
        };
        writeBaseConfiguration(base, options);
        const seeded = seedHistory(
          project,
          sessions,
          "the primary identity file",
        );
        return { ...base, sessionA: seeded.file, signal };
      }),
    );
    if (Exit.isSuccess(outcome)) return outcome.value;
    yield* Effect.promise(() => removeDirectoryEventually(directory));
    throw Cause.squash(outcome.cause);
  });
}

function childArguments(
  base: FixtureBase,
  mode: Mode,
  sessionFile: string,
  tools: string,
): string[] {
  return [
    ...(mode === "rpc" ? ["--mode", "rpc"] : []),
    "--model",
    `${fixtureProvider}/local`,
    "--thinking",
    "off",
    "--tools",
    tools,
    "--session",
    sessionFile,
    "--session-dir",
    base.sessions,
    "--offline",
    "--approve",
    "--no-context-files",
    "--no-skills",
    "--no-prompt-templates",
    "--no-themes",
    "--no-mcp",
    "--no-extensions",
    "--extension",
    repositoryRoot,
    "--extension",
    path.join(base.directory, "boundary-probe.mjs"),
  ];
}

function startFixture(
  base: FixtureBase,
  mode: Mode,
  options: LaunchOptions,
): Effect.Effect<Fixture> {
  const provider = new LocalProvider();
  let child: PiRpcProcess | PiTerminalProcess | undefined;
  return Effect.gen(function* () {
    const body = Effect.gen(function* () {
      yield* provider.listen();
      writeModelsFile(base, provider.url);
      const env = isolatedEnvironment(base);
      const shared: FixtureState = {
        sessionFile: options.sessionFile,
        provider,
      };
      if (mode === "rpc") {
        const rpc = new PiRpcProcess({
          cliPath,
          cwd: base.project,
          env,
          args: childArguments(base, mode, options.sessionFile, options.tools),
        });
        child = rpc;
        const fixture: RpcFixture = { ...base, ...shared, kind: "rpc", rpc };
        const started = yield* waitForProbe(
          base.probeFile,
          (event) => event.type === "session_start",
          `${options.label}: RPC session_start`,
          base.signal,
        );
        assert.equal(
          started.mode,
          "rpc",
          `${options.label}: the child must start in RPC mode`,
        );
        assert.equal(
          provider.requests.length,
          0,
          `${options.label}: Pi startup must not call the provider`,
        );
        assertIdle(
          yield* getState(fixture),
          `${options.label}: startup after RPC session_start`,
        );
        return fixture;
      }
      const terminal = new PiTerminalProcess({
        file: nodeExecutable(),
        args: [
          cliPath,
          ...childArguments(base, mode, options.sessionFile, options.tools),
        ],
        cwd: base.project,
        env,
        cols: 110,
        rows: 34,
      });
      child = terminal;
      const fixture: TuiFixture = { ...base, ...shared, kind: "tui", terminal };
      const started = yield* waitForProbe(
        base.probeFile,
        (event) => event.type === "session_start",
        `${options.label}: TUI session_start`,
        base.signal,
      );
      assert.equal(
        started.mode,
        "tui",
        `${options.label}: the child must start in TUI mode`,
      );
      yield* Effect.promise(() =>
        terminal.waitForScreen((screen) => screen.includes("❯"), {
          signal: base.signal,
          timeoutMs: waitTimeoutMs,
        }),
      );
      assert.equal(
        provider.requests.length,
        0,
        `${options.label}: TUI startup must not call the provider`,
      );
      return fixture;
    });
    const outcome = yield* Effect.exit(body);
    if (Exit.isSuccess(outcome)) return outcome.value;
    const errors: unknown[] = [Cause.squash(outcome.cause)];
    const currentChild = child;
    if (currentChild instanceof PiRpcProcess) {
      const closeOutcome = yield* Effect.exit(
        Effect.gen(function* () {
          assert.deepEqual(
            yield* Effect.promise(() => currentChild.close()),
            { exit: { code: 0, signal: null }, forced: false },
            currentChild.diagnostics(),
          );
        }),
      );
      if (Exit.isFailure(closeOutcome))
        errors.push(Cause.squash(closeOutcome.cause));
    } else if (currentChild instanceof PiTerminalProcess) {
      const closeOutcome = yield* Effect.exit(
        Effect.gen(function* () {
          assert.deepEqual(
            yield* Effect.promise(() => currentChild.close()),
            { code: 0, forced: false },
            currentChild.diagnostics(),
          );
        }),
      );
      if (Exit.isFailure(closeOutcome))
        errors.push(Cause.squash(closeOutcome.cause));
    }
    const providerOutcome = yield* Effect.exit(provider.close());
    if (Exit.isFailure(providerOutcome))
      errors.push(Cause.squash(providerOutcome.cause));
    throw errors.length === 1
      ? errors[0]
      : new AggregateError(
          errors,
          `${options.label}: compaction boundary ${mode} startup failed`,
        );
  });
}

const launchRecordOf = new WeakMap<Fixture, LaunchRecord>();

function closeChildFixture(fixture: Fixture): Effect.Effect<void> {
  return Effect.gen(function* () {
    if (fixture.kind === "rpc") {
      const rpcFixture = fixture;
      assert.deepEqual(
        yield* Effect.promise(() => rpcFixture.rpc.close()),
        { exit: { code: 0, signal: null }, forced: false },
        rpcFixture.rpc.diagnostics(),
      );
    } else {
      const tuiFixture = fixture;
      assert.deepEqual(
        yield* Effect.promise(() => tuiFixture.terminal.close()),
        { code: 0, forced: false },
        tuiFixture.terminal.diagnostics(),
      );
    }
    const launchRecord = launchRecordOf.get(fixture);
    if (launchRecord) launchRecord.naturalExit = true;
  });
}

type Scenario = {
  scenarioId: string;
  label: string;
  base: FixtureBase;
  fixtures: Fixture[];
  launchRecords: LaunchRecord[];
  startedAt: number;
  heldCompactions: readonly number[];
  launch(mode: Mode, options: LaunchOptions): Effect.Effect<Fixture>;
  seedFile(label: string): SeedResult;
};

function createScenario(
  scenarioId: string,
  options: ScenarioOptions,
  signal: AbortSignal,
): Effect.Effect<Scenario> {
  return Effect.gen(function* () {
    const base = yield* createBase(options, signal);
    const scenario: Scenario = {
      scenarioId,
      label: options.label,
      base,
      fixtures: [],
      launchRecords: [],
      startedAt: Date.now(),
      heldCompactions: options.heldCompactions,
      launch(mode: Mode, launchOptions: LaunchOptions) {
        return Effect.gen(function* () {
          const fixture = yield* startFixture(base, mode, launchOptions);
          scenario.fixtures.push(fixture);
          const launchRecord: LaunchRecord = {
            scenarioId,
            label: launchOptions.label,
            mode,
            naturalExit: false,
          };
          scenario.launchRecords.push(launchRecord);
          launchRecordOf.set(fixture, launchRecord);
          return fixture;
        });
      },
      seedFile(seedLabel: string): SeedResult {
        return seedHistory(base.project, base.sessions, seedLabel);
      },
    };
    return scenario;
  });
}

function boundedDiagnostics(fixture: Fixture): Json | string {
  const text =
    fixture.kind === "rpc"
      ? fixture.rpc.diagnostics()
      : fixture.terminal.diagnostics();
  if (text.length <= 20_000) return text;
  try {
    return record(JSON.parse(text), "child diagnostics");
  } catch {
    return text.slice(0, 4_000);
  }
}

function closeScenario(
  scenario: Scenario,
  primaryError: unknown,
): Effect.Effect<ScenarioRecord> {
  return Effect.gen(function* () {
    const cleanupErrors: unknown[] = [];
    const gatesOutcome = yield* Effect.exit(
      releasePlannedSummaryGates(
        scenario.base.directory,
        scenario.heldCompactions,
      ),
    );
    if (Exit.isFailure(gatesOutcome))
      cleanupErrors.push(Cause.squash(gatesOutcome.cause));
    for (const fixture of scenario.fixtures.slice().reverse()) {
      const closeOutcome = yield* Effect.exit(closeChildFixture(fixture));
      if (Exit.isFailure(closeOutcome))
        cleanupErrors.push(Cause.squash(closeOutcome.cause));
    }
    for (const fixture of scenario.fixtures.slice().reverse()) {
      const providerOutcome = yield* Effect.exit(fixture.provider.close());
      if (Exit.isFailure(providerOutcome))
        cleanupErrors.push(Cause.squash(providerOutcome.cause));
    }
    const savedProbeEvents = (() => {
      try {
        return readProbeEvents(scenario.base.probeFile).slice(-140);
      } catch (error) {
        return [
          {
            sequence: 0,
            type: "probe-read-failed",
            detail: errorText(error),
          } satisfies ProbeEvent,
        ];
      }
    })();
    let scratchRemoved = false;
    const removeOutcome = yield* Effect.exit(
      Effect.gen(function* () {
        yield* Effect.promise(() =>
          removeDirectoryEventually(scenario.base.directory),
        );
        scratchRemoved = !existsSync(scenario.base.directory);
        assert.ok(
          scratchRemoved,
          `owned scratch directory remains: ${scenario.base.directory}`,
        );
      }),
    );
    if (Exit.isFailure(removeOutcome))
      cleanupErrors.push(Cause.squash(removeOutcome.cause));
    const record_: ScenarioRecord = {
      scenarioId: scenario.scenarioId,
      label: scenario.label,
      launches: scenario.launchRecords,
      providerRequests: scenario.fixtures.reduce(
        (total, fixture) => total + fixture.provider.requests.length,
        0,
      ),
      naturalExit:
        scenario.launchRecords.length > 0 &&
        scenario.launchRecords.every((launch) => launch.naturalExit),
      scratchRemoved,
      elapsedMs: Date.now() - scenario.startedAt,
    };
    mkdirSync(evidenceRoot, { recursive: true });
    try {
      writeFileSync(
        path.join(
          evidenceRoot,
          `runs-${record_.scenarioId}-${process.pid}.json`,
        ),
        JSON.stringify(record_, null, 2),
        "utf8",
      );
    } catch (error) {
      cleanupErrors.push(error);
    }
    if (primaryError !== undefined || cleanupErrors.length > 0) {
      try {
        const details = {
          scenarioId: record_.scenarioId,
          label: scenario.label,
          node: process.version,
          launches: scenario.launchRecords,
          fixtures: scenario.fixtures.map((fixture) => ({
            kind: fixture.kind,
            sessionFile: fixture.sessionFile,
            providerRequests: fixture.provider.requests
              .slice(0, 60)
              .map((request) => ({
                index: request.index,
                model: request.body.model,
                roles: Array.isArray(request.body.messages)
                  ? request.body.messages.map(
                      (message) => record(message, "message").role,
                    )
                  : [],
              })),
            providerFaults: fixture.provider.faults.slice(0, 8),
            child: boundedDiagnostics(fixture),
          })),
          probeEvents: savedProbeEvents,
          cleanupErrors: cleanupErrors.map(errorText),
        };
        writeFileSync(
          path.join(
            evidenceRoot,
            `failure-${record_.scenarioId}-${process.pid}-${Date.now()}.json`,
          ),
          JSON.stringify(details, null, 2),
          "utf8",
        );
      } catch (writeError) {
        cleanupErrors.push(writeError);
      }
      const errors = [
        ...(primaryError === undefined ? [] : [primaryError]),
        ...cleanupErrors,
      ];
      throw new AggregateError(
        errors,
        `${scenario.scenarioId}/${scenario.label} failed or did not clean up naturally`,
      );
    }
    assert.ok(
      record_.naturalExit,
      `${record_.scenarioId}: every launch must exit naturally`,
    );
    return record_;
  });
}

function runScenario(
  scenarioId: string,
  scenarioOptions: ScenarioOptions,
  t: TestContext,
  action: (scenario: Scenario) => Effect.Effect<void>,
): Effect.Effect<ScenarioRecord> {
  return Effect.gen(function* () {
    let scenario: Scenario | undefined;
    let primaryError: unknown = undefined;
    const body = Effect.gen(function* () {
      scenario = yield* createScenario(scenarioId, scenarioOptions, t.signal);
      const currentScenario = scenario;
      yield* action(currentScenario);
    });
    const outcome = yield* Effect.exit(body);
    if (Exit.isFailure(outcome)) primaryError = Cause.squash(outcome.cause);
    if (!scenario)
      throw new AggregateError(
        [primaryError],
        `${scenarioId}: scenario setup failed before any launch`,
      );
    const currentScenario = scenario;
    return yield* closeScenario(currentScenario, primaryError);
  });
}

function rpcCommand(
  fixture: RpcFixture,
  type: string,
  fields: PiRpcRecord = {},
): Effect.Effect<PiRpcRecord> {
  return Effect.promise(() =>
    fixture.rpc.command(type, fields, {
      timeoutMs: waitTimeoutMs,
      signal: fixture.signal,
    }),
  );
}

function getState(fixture: RpcFixture): Effect.Effect<Json> {
  return Effect.gen(function* () {
    const response = yield* rpcCommand(fixture, "get_state");
    return record(response.data, "RPC state");
  });
}

function assertSettledState(state: Json, label: string): void {
  assert.equal(state.isStreaming, false, `${label}: no active stream`);
  assert.equal(state.pendingMessageCount, 0, `${label}: no queued messages`);
}

function assertIdle(state: Json, label: string): void {
  assertSettledState(state, label);
  assert.equal(
    state.isCompacting,
    false,
    `${label}: no compaction remains active`,
  );
}

function prompt(fixture: RpcFixture, message: string): Effect.Effect<number> {
  return Effect.gen(function* () {
    const before = probeCursor(fixture);
    const response = yield* rpcCommand(fixture, "prompt", { message });
    const disposition = record(
      response.data,
      `${message} response`,
    ).disposition;
    assert.equal(
      disposition,
      message.startsWith("/") ? "handled" : "started",
      message,
    );
    return before;
  });
}

function settle(
  fixture: Fixture,
  afterProbe: number,
  count = 1,
  label = "agent settlement",
  currentState: "idle" | "continuing" = "idle",
): Effect.Effect<ProbeEvent[]> {
  return Effect.gen(function* () {
    const result: ProbeEvent[] = [];
    let cursor = afterProbe;
    for (let index = 0; index < count; index += 1) {
      const event = yield* waitForProbe(
        fixture.probeFile,
        (candidate) => candidate.type === "agent_settled",
        label,
        fixture.signal,
        cursor,
      );
      assert.equal(event.idle, true, `${label}: Pi reports idle at settlement`);
      assert.equal(
        event.pending,
        false,
        `${label}: Pi reports an empty follow-up queue`,
      );
      result.push(event);
      cursor = event.sequence;
    }
    if (fixture.kind === "rpc" && currentState === "idle") {
      const rpcFixture = fixture;
      assertSettledState(yield* getState(rpcFixture), label);
    }
    return result;
  });
}

function waitForProvider(
  fixture: Fixture,
  count: number,
): Effect.Effect<ProviderRequest> {
  return fixture.provider.waitForRequest(count, fixture.signal);
}

function probeEvents(fixture: Fixture): ProbeEvent[] {
  return readProbeEvents(fixture.probeFile);
}

function probeCursor(fixture: Fixture): number {
  return probeEvents(fixture).at(-1)?.sequence ?? 0;
}

function countProbe(fixture: Fixture, type: string): number {
  return probeEvents(fixture).filter((event) => event.type === type).length;
}

function entriesOf(file: string): Json[] {
  return SessionManager.open(file)
    .getBranch()
    .map((entry) => record(entry, "saved session entry"));
}

function entries(fixture: Fixture): Json[] {
  return entriesOf(fixture.sessionFile);
}

function flatEntries(file: string): Json[] {
  return SessionManager.open(file)
    .getEntries()
    .map((entry) => record(entry, "saved session entry"));
}

function goalStates(fixture: Fixture): Json[] {
  return entries(fixture).flatMap((entry) => {
    if (entry.type !== "custom" || entry.customType !== "killeros-goal")
      return [];
    const data = record(entry.data, "saved goal entry data");
    return [record(data.state, "saved goal state")];
  });
}

function last<T>(values: readonly T[], label: string): T {
  const value = values.at(-1);
  assert.ok(value, `${label}: expected a saved value`);
  return value;
}

function countMessages(
  fixture: Fixture,
  customType: string,
  after = 0,
): number {
  return probeEvents(fixture).filter(
    (event) =>
      event.sequence > after &&
      event.type === "message_start" &&
      event.role === "custom" &&
      event.customType === customType,
  ).length;
}

function countSavedMessages(file: string, customType: string): number {
  return flatEntries(file).filter(
    (entry) =>
      (entry.type === "custom_message" || entry.type === "custom") &&
      entry.customType === customType,
  ).length;
}

function compactionEntriesOf(file: string): Json[] {
  return flatEntries(file).filter((entry) => entry.type === "compaction");
}

function releaseSummary(fixture: Fixture, index: number): Effect.Effect<void> {
  return Effect.gen(function* () {
    const token = `summary-${index}`;
    const gate = path.join(fixture.directory, `${token}.release`);
    const temporary = `${gate}.${process.pid}.tmp`;
    writeFileSync(temporary, token + "\n", { encoding: "utf8", flag: "wx" });
    renameSync(temporary, gate);
  });
}

function releasePlannedSummaryGates(
  directory: string,
  heldCompactions: readonly number[],
): Effect.Effect<void> {
  return Effect.gen(function* () {
    for (const index of new Set(heldCompactions)) {
      const gate = path.join(directory, `summary-${index}.release`);
      if (existsSync(gate)) continue;
      const temporary = `${gate}.${process.pid}.tmp`;
      writeFileSync(temporary, `summary-${index}\n`, {
        encoding: "utf8",
        flag: "wx",
      });
      renameSync(temporary, gate);
    }
  });
}

function acknowledgeRpc(fixture: RpcFixture): void {
  fixture.rpc.acknowledge(fixture.rpc.currentSequence);
  assert.equal(
    fixture.rpc.retainedRecordCount,
    0,
    "completed protocol records are acknowledged at each stable boundary",
  );
}

function assertCancellationNotificationsThroughState(
  fixture: RpcFixture,
  after: number,
  label: string,
  expectedMessage: string,
): Effect.Effect<void> {
  return Effect.gen(function* () {
    const id = `boundary-state-${fixture.rpc.currentSequence}`;
    yield* Effect.promise(() => fixture.rpc.send({ id, type: "get_state" }));
    let cursor = after;
    let notifications = 0;
    while (true) {
      const observed = yield* Effect.promise(() =>
        fixture.rpc.waitForRecord(
          (event) =>
            (event.type === "extension_ui_request" &&
              event.method === "notify") ||
            (event.type === "response" && event.id === id),
          { after: cursor, timeoutMs: waitTimeoutMs, signal: fixture.signal },
        ),
      );
      if (observed.value.type === "response") {
        assert.equal(
          observed.value.success,
          true,
          `${label}: state request failed`,
        );
        return;
      }
      assert.equal(
        observed.value.message,
        expectedMessage,
        `${label}: only native cancellation may notify before reset`,
      );
      assert.equal(
        observed.value.notifyType,
        "error",
        `${label}: cancellation notification type`,
      );
      assert.equal(
        ++notifications,
        1,
        `${label}: cancellation must not notify twice`,
      );
      cursor = observed.sequence;
    }
  });
}

function switchRpcSession(
  fixture: RpcFixture,
  sessionFile: string,
): Effect.Effect<void> {
  return Effect.gen(function* () {
    const response = yield* rpcCommand(fixture, "switch_session", {
      sessionPath: sessionFile,
    });
    assert.equal(
      record(response.data, "switch_session response").cancelled,
      false,
      "committed session replacement must not be cancelled",
    );
    fixture.sessionFile = sessionFile;
    const state = yield* getState(fixture);
    assert.equal(
      path.resolve(stringField(state, "sessionFile")),
      path.resolve(sessionFile),
      "the active session must switch",
    );
    assert.equal(
      state.pendingMessageCount,
      0,
      "session restoration has no queued ordinary messages",
    );
  });
}

function assertNoErrorsThroughState(
  fixture: RpcFixture,
  after: number,
  label: string,
): Effect.Effect<void> {
  return Effect.gen(function* () {
    const id = `boundary-no-errors-${fixture.rpc.currentSequence}`;
    yield* Effect.promise(() => fixture.rpc.send({ id, type: "get_state" }));
    const observed = yield* Effect.promise(() =>
      fixture.rpc.waitForRecord(
        (event) =>
          event.type === "extension_error" ||
          (event.type === "extension_ui_request" &&
            event.method === "notify" &&
            event.notifyType === "error") ||
          (event.type === "response" && event.id === id),
        { after, timeoutMs: waitTimeoutMs, signal: fixture.signal },
      ),
    );
    assert.equal(
      observed.value.type,
      "response",
      `${label}: recovery emits no runtime or error notice`,
    );
    assert.equal(observed.value.success, true);
  });
}

function switchRpcSessionCancelled(
  fixture: RpcFixture,
  sessionFile: string,
  keepFile: string,
): Effect.Effect<void> {
  return Effect.gen(function* () {
    const response = yield* rpcCommand(fixture, "switch_session", {
      sessionPath: sessionFile,
    });
    assert.equal(
      record(response.data, "cancelled switch_session response").cancelled,
      true,
      "the armed cancellation must cancel the replacement",
    );
    fixture.sessionFile = keepFile;
    const state = yield* getState(fixture);
    assert.equal(
      path.resolve(stringField(state, "sessionFile")),
      path.resolve(keepFile),
      "a cancelled replacement keeps the source session",
    );
    assert.equal(
      state.pendingMessageCount,
      0,
      "a cancelled replacement leaves no queued messages",
    );
  });
}

function forkRpcCommitted(
  fixture: RpcFixture,
  entryId: string,
): Effect.Effect<string> {
  return Effect.gen(function* () {
    const response = yield* rpcCommand(fixture, "fork", { entryId });
    const data = record(response.data, "fork response");
    assert.equal(data.cancelled, false, "committed fork must not be cancelled");
    assert.ok(
      typeof data.text === "string",
      "committed fork returns the forked prompt text",
    );
    const state = yield* getState(fixture);
    const child = stringField(state, "sessionFile");
    assert.notEqual(
      path.resolve(child),
      path.resolve(fixture.sessionFile),
      "a committed fork selects a new child session",
    );
    fixture.sessionFile = child;
    return child;
  });
}

function forkRpcCancelled(
  fixture: RpcFixture,
  entryId: string,
  keepFile: string,
): Effect.Effect<void> {
  return Effect.gen(function* () {
    const response = yield* rpcCommand(fixture, "fork", { entryId });
    const data = record(response.data, "cancelled fork response");
    assert.equal(
      data.cancelled,
      true,
      "the armed cancellation must cancel the fork",
    );
    fixture.sessionFile = keepFile;
    const state = yield* getState(fixture);
    assert.equal(
      path.resolve(stringField(state, "sessionFile")),
      path.resolve(keepFile),
      "a cancelled fork keeps the source session",
    );
    assert.equal(
      state.pendingMessageCount,
      0,
      "a cancelled fork leaves no queued messages",
    );
  });
}

function waitForTerminalScreen(
  terminal: PiTerminalProcess,
  predicate: (screen: string) => boolean,
  options: { signal: AbortSignal; after?: number; timeoutMs?: number },
): Effect.Effect<string> {
  return Effect.promise(() => terminal.waitForScreen(predicate, options));
}

function writeTuiCommand(
  fixture: TuiFixture,
  command: string,
): Effect.Effect<void> {
  return Effect.promise(() =>
    fixture.terminal.submitEditorText(command, { signal: fixture.signal }),
  );
}

function tuiPrompt(
  fixture: TuiFixture,
  message: string,
): Effect.Effect<number> {
  return Effect.gen(function* () {
    const before = probeCursor(fixture);
    yield* Effect.promise(() =>
      fixture.terminal.submitEditorText(message, { signal: fixture.signal }),
    );
    return before;
  });
}

function armProbeCancel(
  fixture: RpcFixture,
  mode: "switch" | "fork" | "tree" | "off",
): Effect.Effect<void> {
  return Effect.gen(function* () {
    yield* prompt(fixture, `/boundary-armed-cancel ${mode}`);
  });
}

function probeNavigate(
  fixture: TuiFixture,
  targetId: string,
): Effect.Effect<void> {
  return Effect.gen(function* () {
    yield* writeTuiCommand(fixture, `/boundary-navigate ${targetId}`);
  });
}

function probeAbort(fixture: TuiFixture): Effect.Effect<void> {
  return Effect.gen(function* () {
    yield* writeTuiCommand(fixture, "/boundary-abort");
  });
}

function goalDecision(status: "continue", turn: number): Json {
  return {
    status,
    evidence: `Audited acceptance vector ${turn}.`,
    nextAction: `Run authorized step ${turn + 1}.`,
  };
}

function waitForPreparation(
  fixture: Fixture,
  index: number,
  label: string,
  after: number,
): Effect.Effect<ProbeEvent> {
  return waitForProbe(
    fixture.probeFile,
    (event) => event.type === "session_before_compact" && event.index === index,
    label,
    fixture.signal,
    after,
  );
}

function assertToolDeclared(
  request: ProviderRequest,
  name: string,
  expected: boolean,
  label: string,
): void {
  const tools = records(request.body.tools, "provider tools");
  assert.equal(
    tools.some(
      (tool) => record(tool.function, "provider tool function").name === name,
    ),
    expected,
    label,
  );
}

test(
  "Session replacement and forking leave real compaction continuations exactly once or inert",
  { timeout: 900_000 },
  (t) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const record_ = yield* runScenario(
          "compaction-session-replacement",
          {
            label: "single-rpc-launch",
            compactActions: [
              "custom",
              "custom",
              "custom",
              "custom",
              "custom",
              "default",
              "custom",
              "custom",
            ],
            heldCompactions: [1, 2, 3, 4, 5, 7, 8],
          },
          t,
          (scenario) =>
            Effect.gen(function* () {
              const fixture = yield* scenario.launch("rpc", {
                label: "rpc-replacement-single-launch",
                sessionFile: scenario.base.sessionA,
                tools: "write,killeros_goal_update",
              });
              assert.equal(fixture.kind, "rpc");
              const fileB = scenario.seedFile(
                "the committed replacement target",
              );

              fixture.provider.enqueue({
                kind: "text",
                content: "First settled work reaches the held summary.",
                usageTokens: 90_000,
                callsTool: true,
              });
              const errorsBeforeSwitch = fixture.rpc.currentSequence;
              const p1 = yield* prompt(
                fixture,
                "Settle uninterrupted work that triggers the first automatic compaction.",
              );
              yield* waitForProvider(fixture, 1);
              const held1 = yield* waitForPreparation(
                fixture,
                1,
                "held summary for the first replacement attempt",
                p1,
              );
              // Pi labels that request manual even though KillerOS initiated it automatically.
              assert.equal(
                held1.reason,
                "manual",
                "sw-cancelled: proactive compaction uses Pi's public compaction request",
              );
              const armCursor1 = probeCursor(fixture);
              yield* armProbeCancel(fixture, "switch");
              yield* waitForProbe(
                fixture.probeFile,
                (event) =>
                  event.type === "cancel_armed" && event.mode === "switch",
                "sw-cancelled armed boundary",
                fixture.signal,
                armCursor1,
              );
              yield* switchRpcSessionCancelled(
                fixture,
                fileB.file,
                fixture.sessionFile,
              );
              const armedBoundary1 = yield* waitForProbe(
                fixture.probeFile,
                (event) => event.type === "session_before_switch",
                "sw-cancelled armed replacement boundary",
                fixture.signal,
                armCursor1,
              );
              assert.equal(
                armedBoundary1.cancelledByProbe,
                true,
                "sw-cancelled: the armed extension cancelled the replacement",
              );
              const cancelledNew = yield* rpcCommand(fixture, "new_session");
              assert.equal(
                record(cancelledNew.data, "cancelled new session").cancelled,
                true,
              );
              assert.equal(
                path.resolve(
                  stringField(yield* getState(fixture), "sessionFile"),
                ),
                path.resolve(scenario.base.sessionA),
              );
              yield* settle(
                fixture,
                p1,
                1,
                "sw-cancelled interrupted request settlement",
              );
              const beforeRelease1 = probeCursor(fixture);
              fixture.provider.enqueue({
                kind: "text",
                content:
                  "The interrupted ordinary task settles after compaction.",
                usageTokens: 0,
              });
              yield* releaseSummary(fixture, 1);
              const resumed1 = yield* waitForProvider(fixture, 2);
              assert.match(
                JSON.stringify(resumed1.body.messages),
                /Continue the interrupted task/u,
                "sw-cancelled: the released summary dispatches the hidden continuation request",
              );
              yield* settle(
                fixture,
                beforeRelease1,
                1,
                "sw-cancelled continuation settlement",
              );
              assert.equal(
                countMessages(fixture, "killeros-auto-compaction"),
                1,
                "sw-cancelled: exactly one hidden continuation",
              );
              assert.equal(
                countSavedMessages(
                  scenario.base.sessionA,
                  "killeros-auto-compaction",
                ),
                1,
                "sw-cancelled: the continuation is saved only in the source file",
              );
              assert.equal(
                compactionEntriesOf(scenario.base.sessionA).length,
                1,
                "sw-cancelled: the custom summary landed in the source file",
              );
              assert.equal(
                fixture.provider.requests.length,
                2,
                "sw-cancelled: one prompt plus one follow-up POST",
              );
              assert.equal(
                probeEvents(fixture).filter(
                  (event) =>
                    event.sequence > p1 && event.type === "agent_start",
                ).length,
                2,
              );
              assertIdle(yield* getState(fixture), "sw-cancelled final idle");
              yield* assertNoErrorsThroughState(
                fixture,
                errorsBeforeSwitch,
                "cancelled switch/new session",
              );
              yield* armProbeCancel(fixture, "off");
              acknowledgeRpc(fixture);

              fixture.provider.enqueue({
                kind: "text",
                content:
                  "Committed replacement work reaches a held second summary.",
                usageTokens: 90_000,
                callsTool: true,
              });
              const p2 = yield* prompt(
                fixture,
                "Settled work whose pending summary witnesses a committed replacement.",
              );
              yield* waitForProvider(fixture, 3);
              yield* waitForPreparation(
                fixture,
                2,
                "held summary before the committed replacement",
                p2,
              );
              yield* settle(
                fixture,
                p2,
                1,
                "sw-committed interrupted request settlement",
              );
              const notificationCursor2 = fixture.rpc.currentSequence;
              const shutdownCursor = probeCursor(fixture);
              const switching = Effect.runPromise(
                switchRpcSession(fixture, fileB.file),
              ).then(
                () => ({ error: undefined }),
                (error: unknown) => ({ error }),
              );
              yield* waitForProbe(
                fixture.probeFile,
                (event) =>
                  event.type === "compaction_signal_aborted" &&
                  event.index === 2,
                "sw-committed: native teardown aborts the held summary",
                fixture.signal,
                shutdownCursor,
              );
              yield* releaseSummary(fixture, 2);
              const switched = yield* Effect.promise(() => switching);
              if (switched.error !== undefined)
                throw switched.error instanceof Error
                  ? switched.error
                  : new Error(errorText(switched.error), {
                      cause: switched.error,
                    });
              yield* waitForProbe(
                fixture.probeFile,
                (event) =>
                  event.type === "session_shutdown" &&
                  event.reason === "resume",
                "sw-committed: the replacement shuts the old runtime down as a resume",
                fixture.signal,
                shutdownCursor,
              );
              yield* assertCancellationNotificationsThroughState(
                fixture,
                notificationCursor2,
                "sw-committed",
                "Automatic compaction failed: Compaction cancelled",
              );
              assert.equal(
                fixture.provider.requests.length,
                3,
                "sw-committed: no new provider POST follows",
              );
              assert.equal(
                countSavedMessages(fileB.file, "killeros-auto-compaction"),
                0,
                "sw-committed: the destination file gains no continuation",
              );
              assert.equal(
                countSavedMessages(
                  scenario.base.sessionA,
                  "killeros-auto-compaction",
                ),
                1,
                "sw-committed: the source file keeps exactly its earlier continuation",
              );
              assertIdle(yield* getState(fixture), "sw-committed final idle");
              acknowledgeRpc(fixture);

              fixture.provider.enqueue({
                kind: "text",
                content: "Cancelled-fork work reaches the held third summary.",
                usageTokens: 90_000,
                callsTool: true,
              });
              const errorsBeforeFork = fixture.rpc.currentSequence;
              const p3 = yield* prompt(
                fixture,
                "Settle work in the replacement whose summary witnesses a cancelled fork.",
              );
              yield* waitForProvider(fixture, 4);
              yield* waitForPreparation(
                fixture,
                3,
                "held summary before the cancelled fork",
                p3,
              );
              yield* settle(
                fixture,
                p3,
                1,
                "fork-cancelled interrupted request settlement",
              );
              const armCursor3 = probeCursor(fixture);
              yield* armProbeCancel(fixture, "fork");
              yield* waitForProbe(
                fixture.probeFile,
                (event) =>
                  event.type === "cancel_armed" && event.mode === "fork",
                "fork-cancelled armed boundary",
                fixture.signal,
                armCursor3,
              );
              yield* forkRpcCancelled(
                fixture,
                fileB.firstUserId,
                fixture.sessionFile,
              );
              yield* forkRpcCancelled(
                fixture,
                "not-an-entry",
                fixture.sessionFile,
              );
              const armedBoundary3 = yield* waitForProbe(
                fixture.probeFile,
                (event) => event.type === "session_before_fork",
                "fork-cancelled armed fork boundary",
                fixture.signal,
                armCursor3,
              );
              assert.equal(
                armedBoundary3.cancelledByProbe,
                true,
                "fork-cancelled: the armed extension cancelled the fork",
              );
              yield* armProbeCancel(fixture, "off");
              const beforeRelease3 = probeCursor(fixture);
              fixture.provider.enqueue({
                kind: "text",
                content:
                  "The ordinary task settles in the preserved fork source.",
                usageTokens: 0,
              });
              yield* releaseSummary(fixture, 3);
              assert.match(
                JSON.stringify(
                  (yield* waitForProvider(fixture, 5)).body.messages,
                ),
                /Continue the interrupted task/u,
                "fork-cancelled: the released summary dispatches exactly one continuation",
              );
              yield* settle(
                fixture,
                beforeRelease3,
                1,
                "fork-cancelled continuation settlement",
              );
              assert.equal(
                countSavedMessages(fileB.file, "killeros-auto-compaction"),
                1,
                "fork-cancelled: exactly one continuation in the fork source",
              );
              assert.equal(
                compactionEntriesOf(fileB.file).length,
                1,
                "fork-cancelled: the custom summary landed in the fork source",
              );
              assert.equal(
                fixture.provider.requests.length,
                5,
                "fork-cancelled: one prompt plus one follow-up POST",
              );
              assert.equal(
                probeEvents(fixture).filter(
                  (event) =>
                    event.sequence > p3 && event.type === "agent_start",
                ).length,
                2,
              );
              assertIdle(yield* getState(fixture), "fork-cancelled final idle");
              yield* assertNoErrorsThroughState(
                fixture,
                errorsBeforeFork,
                "cancelled fork",
              );
              acknowledgeRpc(fixture);

              fixture.provider.enqueue({
                kind: "text",
                content: "Committed-fork work reaches the held fourth summary.",
                usageTokens: 90_000,
                callsTool: true,
              });
              const p4 = yield* prompt(
                fixture,
                "Settle work whose pending summary witnesses a committed fork.",
              );
              yield* waitForProvider(fixture, 6);
              yield* waitForPreparation(
                fixture,
                4,
                "held summary before the committed fork",
                p4,
              );
              yield* settle(
                fixture,
                p4,
                1,
                "fork-committed interrupted request settlement",
              );
              const notificationCursor4 = fixture.rpc.currentSequence;
              const forkCursor = probeCursor(fixture);
              const forking = Effect.runPromise(
                forkRpcCommitted(fixture, fileB.firstUserId),
              ).then(
                () => ({ error: undefined }),
                (error: unknown) => ({ error }),
              );
              yield* waitForProbe(
                fixture.probeFile,
                (event) =>
                  event.type === "compaction_signal_aborted" &&
                  event.index === 4,
                "fork-committed: native teardown aborts the held summary",
                fixture.signal,
                forkCursor,
              );
              yield* releaseSummary(fixture, 4);
              const forked = yield* Effect.promise(() => forking);
              if (forked.error !== undefined)
                throw forked.error instanceof Error
                  ? forked.error
                  : new Error(errorText(forked.error), { cause: forked.error });
              yield* assertCancellationNotificationsThroughState(
                fixture,
                notificationCursor4,
                "fork-committed",
                "Automatic compaction failed: Compaction cancelled",
              );
              assert.equal(
                fixture.provider.requests.length,
                6,
                "fork-committed: no new provider POST follows",
              );
              assert.equal(
                countSavedMessages(
                  fixture.sessionFile,
                  "killeros-auto-compaction",
                ),
                0,
                "fork-committed: the child gains no continuation",
              );
              assertIdle(yield* getState(fixture), "fork-committed final idle");
              acknowledgeRpc(fixture);
              const childSessionFile = fixture.sessionFile;

              fixture.provider.enqueue({
                kind: "goal",
                decision: goalDecision("continue", 1),
                usageTokens: 10_000,
              });
              fixture.provider.enqueue({
                kind: "text",
                content:
                  "The authorized goal step reaches the held fifth summary.",
                usageTokens: 90_000,
              });
              const p5 = yield* prompt(
                fixture,
                "/goal Exercise recovery while a committed replacement arrives.",
              );
              const decision = yield* waitForProvider(fixture, 7);
              assertToolDeclared(
                decision,
                "killeros_goal_update",
                true,
                "goal: the goal tool is declared",
              );
              yield* waitForProvider(fixture, 8);
              yield* waitForPreparation(
                fixture,
                5,
                "held summary after the accepted goal decision",
                p5,
              );
              yield* settle(
                fixture,
                p5,
                1,
                "goal interrupted request settlement",
              );
              const notificationCursor5 = fixture.rpc.currentSequence;
              const goalSwitchCursor = probeCursor(fixture);
              const goalSwitch = Effect.runPromise(
                switchRpcSession(fixture, scenario.base.sessionA),
              ).then(
                () => ({ error: undefined }),
                (error: unknown) => ({ error }),
              );
              yield* waitForProbe(
                fixture.probeFile,
                (event) =>
                  event.type === "compaction_signal_aborted" &&
                  event.index === 5,
                "goal: native teardown aborts the held summary",
                fixture.signal,
                goalSwitchCursor,
              );
              yield* releaseSummary(fixture, 5);
              const goalSwitched = yield* Effect.promise(() => goalSwitch);
              if (goalSwitched.error !== undefined)
                throw goalSwitched.error instanceof Error
                  ? goalSwitched.error
                  : new Error(errorText(goalSwitched.error), {
                      cause: goalSwitched.error,
                    });
              yield* assertCancellationNotificationsThroughState(
                fixture,
                notificationCursor5,
                "goal replacement",
                "Goal paused: automatic compaction failed: Compaction cancelled\nAutomatic continuation is stopped. Run /goal resume after resolving the compaction problem.",
              );
              assert.equal(
                countMessages(fixture, "killeros-goal-continuation"),
                1,
                "goal: only the initial authorization exists; the replacement denies the next turn",
              );
              assert.equal(
                goalStates(fixture).length,
                0,
                "goal: the goal-free source file holds no goal entries",
              );
              const childGoalStates = entriesOf(childSessionFile)
                .filter(
                  (entry) =>
                    entry.type === "custom" &&
                    entry.customType === "killeros-goal",
                )
                .map((entry) =>
                  record(
                    record(entry.data, "goal entry data").state,
                    "goal state",
                  ),
                );
              assert.equal(
                last(childGoalStates, "goal child state").status,
                "paused",
                "goal: the child goal stays paused",
              );
              assert.equal(
                fixture.provider.requests.length,
                8,
                "goal: no recovery request follows the replacement",
              );
              assertIdle(yield* getState(fixture), "goal after replacement");
              acknowledgeRpc(fixture);

              const destinationContinuations = countSavedMessages(
                fileB.file,
                "killeros-auto-compaction",
              );
              const sourceContinuations = countSavedMessages(
                fixture.sessionFile,
                "killeros-auto-compaction",
              );
              const staleSourceFile = fixture.sessionFile;
              fixture.provider.enqueue({
                kind: "text",
                content: "The final request leaves a native summary pending.",
                usageTokens: 90_000,
                callsTool: true,
              });
              const staleBarrier = makeBarrier();
              fixture.provider.enqueue({
                kind: "held",
                barrier: staleBarrier,
                response: {
                  kind: "error",
                  status: 503,
                  message: "replacement summary unavailable",
                },
              });
              const p6 = yield* prompt(
                fixture,
                "Settle final work whose native summary outlives its session.",
              );
              yield* waitForProvider(fixture, 9);
              yield* waitForProvider(fixture, 10);
              yield* settle(
                fixture,
                p6,
                1,
                "stale-native interrupted request settlement",
              );
              const notificationCursor6 = fixture.rpc.currentSequence;
              yield* switchRpcSession(fixture, fileB.file);
              staleBarrier.release();
              yield* assertCancellationNotificationsThroughState(
                fixture,
                notificationCursor6,
                "native failure replacement",
                "Automatic compaction failed: Compaction cancelled",
              );
              assert.equal(
                fixture.provider.requests.length,
                10,
                "stale-native: no recovery POST before the state response",
              );
              assert.equal(
                countSavedMessages(fileB.file, "killeros-auto-compaction"),
                destinationContinuations,
                "stale-native: the destination gains no continuation beyond its earlier cancelled-fork recovery",
              );
              assert.equal(
                countSavedMessages(staleSourceFile, "killeros-auto-compaction"),
                sourceContinuations,
                "stale-native: the source gains no continuation from the abandoned summary",
              );
              assertIdle(
                yield* getState(fixture),
                "stale native failure final idle",
              );
              acknowledgeRpc(fixture);

              for (const [offset, mode] of (
                ["switch", "fork"] as const
              ).entries()) {
                const source = scenario.seedFile(
                  `cancelled goal ${mode} source`,
                );
                yield* switchRpcSession(fixture, source.file);
                yield* armProbeCancel(fixture, mode);
                const beforeGoal = countMessages(
                  fixture,
                  "killeros-goal-continuation",
                );
                const beforeOrdinary = countMessages(
                  fixture,
                  "killeros-auto-compaction",
                );
                const initialRequests: number =
                  fixture.provider.requests.length;
                const proofFile = path.join(
                  fixture.project,
                  `cancelled-goal-${mode}.txt`,
                );
                fixture.provider.enqueue({
                  kind: "write",
                  filePath: proofFile,
                  content: `Executed ${mode} work.`,
                  usageTokens: 90_000,
                });
                const start = yield* prompt(
                  fixture,
                  `/goal Preserve automatic recovery after cancelled ${mode}.`,
                );
                const initial = yield* waitForProvider(
                  fixture,
                  initialRequests + 1,
                );
                assertToolDeclared(
                  initial,
                  "killeros_goal_update",
                  true,
                  `goal ${mode}: goal tool is declared`,
                );
                const held = yield* waitForPreparation(
                  fixture,
                  7 + offset,
                  `goal ${mode} held summary`,
                  start,
                );
                assert.equal(
                  readFileSync(proofFile, "utf8"),
                  `Executed ${mode} work.`,
                );
                yield* settle(
                  fixture,
                  start,
                  1,
                  `goal ${mode} interrupted settlement`,
                );
                const interrupted: ProbeEvent = last(
                  probeEvents(fixture).filter(
                    (event) =>
                      event.sequence > start && event.type === "agent_end",
                  ),
                  `goal ${mode} interrupted agent`,
                );
                assert.equal(interrupted.stopReason, "aborted");
                assert.equal(
                  interrupted.errorMessage,
                  "This operation was aborted",
                );
                const paused: Json = last(
                  goalStates(fixture),
                  `goal ${mode} paused state`,
                );
                assert.equal(paused.status, "paused");
                assert.equal(paused.turns, 1);
                if (mode === "switch")
                  yield* switchRpcSessionCancelled(
                    fixture,
                    fileB.file,
                    source.file,
                  );
                else
                  yield* forkRpcCancelled(
                    fixture,
                    source.firstUserId,
                    source.file,
                  );
                const boundary: ProbeEvent = yield* waitForProbe(
                  fixture.probeFile,
                  (event) => event.type === `session_before_${mode}`,
                  `goal ${mode} cancellation`,
                  fixture.signal,
                  held.sequence,
                );
                assert.equal(boundary.cancelledByProbe, true);
                yield* armProbeCancel(fixture, "off");
                const recovery = makeBarrier();
                fixture.provider.enqueue({
                  kind: "held",
                  barrier: recovery,
                  response: {
                    kind: "text",
                    content: `Goal ${mode} recovery completes.`,
                    usageTokens: 0,
                  },
                });
                const beforeRelease = probeCursor(fixture);
                yield* releaseSummary(fixture, 7 + offset);
                yield* waitForProvider(fixture, initialRequests + 2);
                const resumed: Json = last(
                  goalStates(fixture),
                  `goal ${mode} resumed state`,
                );
                assert.equal(resumed.status, "active");
                assert.equal(
                  resumed.turns,
                  paused.turns,
                  `goal ${mode}: recovery does not grant a new turn`,
                );
                assert.equal(
                  countMessages(fixture, "killeros-goal-continuation") -
                    beforeGoal,
                  2,
                  `goal ${mode}: initial authorization and one recovery`,
                );
                assert.equal(
                  countMessages(fixture, "killeros-auto-compaction"),
                  beforeOrdinary,
                );
                assert.equal(
                  fixture.provider.requests.length,
                  initialRequests + 2,
                );
                recovery.release();
                yield* settle(
                  fixture,
                  beforeRelease,
                  1,
                  `goal ${mode} recovery settlement`,
                );
                acknowledgeRpc(fixture);
              }

              for (const file of [
                scenario.base.sessionA,
                fileB.file,
                childSessionFile,
              ]) {
                assert.ok(
                  existsSync(file),
                  `the session file ${path.basename(file)} survives`,
                );
                assert.ok(
                  Array.isArray(SessionManager.open(file).getTree()),
                  `${path.basename(file)} parses its tree`,
                );
              }
            }),
        );

        assert.deepEqual(
          record_.launches.map((launch) => launch.mode),
          ["rpc"],
          "the replacement catalog owns one RPC launch",
        );
        assert.equal(
          record_.providerRequests,
          14,
          "the replacement ledger holds fourteen scripted provider requests",
        );
        t.diagnostic(
          JSON.stringify({
            scenarioId: record_.scenarioId,
            launches: record_.launches.length,
            providerRequests: record_.providerRequests,
            elapsedMs: record_.elapsedMs,
            assertedDomains: {
              cancellation: ["cancelled", "committed"],
              boundary: ["switch", "fork"],
              goal: ["denied", "cancelled-recovery"],
            },
            documentedGap:
              "state responses do not establish detached callback completion or stale exact-error coverage",
          }),
        );
      }),
    ),
);

test(
  "TUI ordinary and goal continuations survive reload and committed tree boundaries",
  { timeout: 900_000 },
  (t) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const record_ = yield* runScenario(
          "compaction-tui-reload-tree",
          {
            label: "two-tui-launches",
            compactActions: [
              "custom",
              "default",
              "custom",
              "custom",
              "custom",
              "custom",
            ],
            heldCompactions: [1, 3, 4, 5, 6],
          },
          t,
          (scenario) =>
            Effect.gen(function* () {
              const reloadTarget = scenario.seedFile("the TUI reload history");
              assert.ok(
                reloadTarget.firstUserId,
                "the reload history exposes a forkable first user entry",
              );

              const tui = yield* scenario.launch("tui", {
                label: "tui-reload-ordinary-history",
                sessionFile: reloadTarget.file,
                tools: "read",
              });
              assert.equal(tui.kind, "tui");

              tui.provider.enqueue({
                kind: "text",
                content: "The uninterrupted ordinary request completes.",
                usageTokens: 90_000,
                callsTool: true,
              });
              const pA = yield* tuiPrompt(
                tui,
                "Settle ordinary work whose summary witnesses the whole TUI workflow.",
              );
              yield* waitForProvider(tui, 1);
              yield* waitForPreparation(
                tui,
                1,
                "held TUI ordinary summary",
                pA,
              );
              yield* settle(
                tui,
                pA,
                1,
                "ordinary interrupted request settlement",
              );
              const beforeReleaseA = probeCursor(tui);
              tui.provider.enqueue({
                kind: "text",
                content: "The ordinary TUI task settles after compaction.",
                usageTokens: 0,
              });
              yield* releaseSummary(tui, 1);
              yield* waitForProvider(tui, 2);
              assert.match(
                JSON.stringify((yield* waitForProvider(tui, 2)).body.messages),
                /Continue the interrupted task/u,
                "ordinary-start: the released summary dispatches the hidden continuation",
              );
              yield* settle(
                tui,
                beforeReleaseA,
                1,
                "ordinary continuation settlement",
              );
              assert.equal(
                countSavedMessages(
                  reloadTarget.file,
                  "killeros-auto-compaction",
                ),
                1,
                "ordinary-start: exactly one hidden continuation is saved in the TUI history",
              );
              assert.equal(
                tui.provider.requests.length,
                2,
                "ordinary-start: one prompt plus one follow-up POST",
              );

              tui.provider.enqueue({
                kind: "text",
                content:
                  "The pre-reload request leaves a native summary pending.",
                usageTokens: 90_000,
                callsTool: true,
              });
              const reloadBarrier = makeBarrier();
              tui.provider.enqueue({
                kind: "held",
                barrier: reloadBarrier,
                response: {
                  kind: "error",
                  status: 503,
                  message: "reload summary unavailable",
                },
              });
              const pB = yield* tuiPrompt(
                tui,
                "Settle work whose native summary is held across the reload.",
              );
              yield* waitForProvider(tui, 3);
              yield* waitForProvider(tui, 4);
              yield* settle(
                tui,
                pB,
                1,
                "reload-pending interrupted request settlement",
              );
              const reloadCursor = probeCursor(tui);
              yield* writeTuiCommand(tui, "/reload");
              yield* waitForTerminalScreen(
                tui.terminal,
                (screen) =>
                  screen.includes(
                    "Wait for compaction to finish before reloading.",
                  ),
                { signal: tui.signal, timeoutMs: waitTimeoutMs },
              );
              reloadBarrier.release();
              yield* waitForProbe(
                tui.probeFile,
                (event) => event.type === "session_compact_failed",
                "reload-pending: the refused reload leaves native summary failure observable",
                tui.signal,
                reloadCursor,
              );
              assert.equal(
                probeEvents(tui).filter(
                  (event) =>
                    event.sequence > reloadCursor &&
                    event.type === "session_shutdown",
                ).length,
                0,
                "reload-pending: refused reload must not commit a session boundary",
              );
              yield* writeTuiCommand(tui, "/reload");
              yield* waitForTerminalScreen(
                tui.terminal,
                (screen) => screen.includes("Reloaded"),
                { signal: tui.signal, timeoutMs: waitTimeoutMs },
              );
              const reloadShutdown = yield* waitForProbe(
                tui.probeFile,
                (event) =>
                  event.type === "session_shutdown" &&
                  event.reason === "reload",
                "reload-pending: the reload tears the pre-reload runtime down as a reload",
                tui.signal,
                reloadCursor,
              );
              const restarted = yield* waitForProbe(
                tui.probeFile,
                (event) => event.type === "session_start",
                "the reloaded runtime session start",
                tui.signal,
                reloadShutdown.sequence,
              );
              assert.equal(
                restarted.mode,
                "tui",
                "reload-pending: the reloaded runtime stays in TUI mode",
              );
              assert.equal(
                tui.provider.requests.length,
                4,
                "reload-pending: no extra provider POST follows the reload",
              );
              assert.equal(
                countSavedMessages(
                  reloadTarget.file,
                  "killeros-auto-compaction",
                ),
                1,
                "reload-pending: no hidden continuation follows the reload",
              );
              yield* waitForTerminalScreen(
                tui.terminal,
                (screen) => screen.includes("❯"),
                {
                  signal: tui.signal,
                  timeoutMs: waitTimeoutMs,
                },
              );

              tui.provider.enqueue({
                kind: "text",
                content: "The post-reload request compacts freshly.",
                usageTokens: 90_000,
                callsTool: true,
              });
              const pC = yield* tuiPrompt(
                tui,
                "Settle work in the reloaded runtime that compacts and continues.",
              );
              yield* waitForProvider(tui, 5);
              const heldC = yield* waitForPreparation(
                tui,
                3,
                "held post-reload summary",
                pC,
              );
              assert.equal(
                numberField(heldC, "index"),
                3,
                "post-reload-recovery: the file-derived ordinal survives the reload",
              );
              yield* settle(
                tui,
                pC,
                1,
                "post-reload interrupted request settlement",
              );
              const beforeReleaseC = probeCursor(tui);
              tui.provider.enqueue({
                kind: "text",
                content: "The reloaded TUI task settles after compaction.",
                usageTokens: 0,
              });
              yield* releaseSummary(tui, 3);
              yield* waitForProvider(tui, 6);
              assert.match(
                JSON.stringify((yield* waitForProvider(tui, 6)).body.messages),
                /Continue the interrupted task/u,
                "post-reload-recovery: the lifecycle reset is clean and the continuation runs exactly once",
              );
              yield* settle(
                tui,
                beforeReleaseC,
                1,
                "post-reload continuation settlement",
              );
              assert.equal(
                countSavedMessages(
                  reloadTarget.file,
                  "killeros-auto-compaction",
                ),
                2,
                "post-reload-recovery: the new continuation joins the earlier one",
              );

              tui.provider.enqueue({
                kind: "text",
                content:
                  "The tree-navigation request leaves its summary pending.",
                usageTokens: 90_000,
                callsTool: true,
              });
              const pD = yield* tuiPrompt(
                tui,
                "Settle work whose summary outlives a committed tree navigation.",
              );
              yield* waitForProvider(tui, 7);
              const heldD = yield* waitForPreparation(
                tui,
                4,
                "held summary before the committed navigation",
                pD,
              );
              yield* settle(
                tui,
                pD,
                1,
                "tree-navigation interrupted request settlement",
              );
              yield* probeNavigate(tui, reloadTarget.firstUserId);
              const refusedTree = yield* waitForProbe(
                tui.probeFile,
                (event) =>
                  event.type === "navigation_result" &&
                  event.targetId === reloadTarget.firstUserId,
                "pending compaction refuses tree navigation",
                tui.signal,
                heldD.sequence,
              );
              assert.equal(
                refusedTree.failed,
                "Wait for the current compaction or tree navigation to finish before navigating the session tree.",
              );
              assert.equal(
                probeEvents(tui).filter(
                  (event) =>
                    event.sequence > heldD.sequence &&
                    event.type === "session_tree",
                ).length,
                0,
                "refused navigation must not commit a tree boundary",
              );
              tui.provider.enqueue({
                kind: "text",
                content: "Refused navigation preserves this ordinary recovery.",
                usageTokens: 0,
              });
              const recoveryCursor = probeCursor(tui);
              yield* releaseSummary(tui, 4);
              yield* waitForProvider(tui, 8);
              yield* settle(
                tui,
                recoveryCursor,
                1,
                "refused navigation recovery settlement",
              );
              assert.equal(
                countSavedMessages(
                  reloadTarget.file,
                  "killeros-auto-compaction",
                ),
                3,
                "refused navigation preserves exactly one new continuation",
              );
              const idleTreeCursor = probeCursor(tui);
              yield* probeNavigate(tui, reloadTarget.firstUserId);
              const committedTree = yield* waitForProbe(
                tui.probeFile,
                (event) => event.type === "session_tree",
                "idle navigation commits session_tree",
                tui.signal,
                idleTreeCursor,
              );
              assert.equal(
                committedTree.newLeafId,
                null,
                "committed-tree: navigating to the first user message rewinds to its null parent for re-editing",
              );
              assert.equal(
                tui.provider.requests.length,
                8,
                "committed-tree: idle navigation makes no provider request",
              );
              assert.equal(
                countSavedMessages(
                  reloadTarget.file,
                  "killeros-auto-compaction",
                ),
                3,
                "committed-tree: idle navigation appends no continuation",
              );
              yield* waitForTerminalScreen(
                tui.terminal,
                (screen) => screen.includes("❯"),
                {
                  signal: tui.signal,
                  timeoutMs: waitTimeoutMs,
                },
              );
              yield* closeChildFixture(tui);

              const goalTarget = scenario.seedFile("the TUI goal history");
              const goalTui = yield* scenario.launch("tui", {
                label: "tui-goal-history",
                sessionFile: goalTarget.file,
                tools: "read,write,killeros_goal_update",
              });
              assert.equal(goalTui.kind, "tui");
              const goalTerminal = goalTui.terminal;
              const launchTwoCursor = probeCursor(goalTui);

              const proofFile = path.join(
                goalTui.project,
                "goal-recovery-proof.txt",
              );
              const proofContent =
                "The public write tool executed before the compaction interrupted the run.";
              goalTui.provider.enqueue({
                kind: "write",
                filePath: proofFile,
                content: proofContent,
                usageTokens: 90_000,
              });
              goalTui.provider.enqueue({
                kind: "text",
                content:
                  "The same-turn goal recovery stops without another decision.",
                usageTokens: 0,
              });
              const pE = yield* tuiPrompt(
                goalTui,
                "/goal Verify one same-turn recovery in the TUI after automatic compaction.",
              );
              const writeRequest = yield* waitForProvider(goalTui, 1);
              assertToolDeclared(
                writeRequest,
                "killeros_goal_update",
                true,
                "goal-recovery: the goal tool is declared",
              );
              assertToolDeclared(
                writeRequest,
                "write",
                true,
                "goal-recovery: the public write tool is declared",
              );
              yield* waitForPreparation(
                goalTui,
                5,
                "held goal summary before the same-turn recovery",
                pE,
              );
              assert.equal(
                readFileSync(proofFile, "utf8"),
                proofContent,
                "goal-recovery: the public write executed before compaction",
              );
              yield* settle(
                goalTui,
                pE,
                1,
                "goal-recovery interrupted request settlement",
                "continuing",
              );
              const afterInterrupted = probeCursor(goalTui);
              const interrupted = last(
                probeEvents(goalTui).filter(
                  (event) => event.type === "agent_end" && event.sequence > pE,
                ),
                "goal-recovery interrupted agent_end",
              );
              assert.equal(
                interrupted.stopReason,
                "aborted",
                "goal-recovery: Pi classifies the interruption as aborted",
              );
              assert.equal(
                interrupted.errorMessage,
                "Operation aborted",
                "goal-recovery: the interruption is exact, not an arbitrary failure",
              );
              yield* releaseSummary(goalTui, 5);
              yield* waitForProvider(goalTui, 2);
              const resumed = yield* waitForProbe(
                goalTui.probeFile,
                (event) =>
                  event.type === "message_start" &&
                  event.role === "custom" &&
                  event.customType === "killeros-goal-continuation",
                "goal-recovery: the same-turn recovery follows the completed compaction",
                goalTui.signal,
                afterInterrupted,
              );
              assert.ok(
                resumed.sequence > afterInterrupted,
                "goal-recovery: the recovery starts only after the interrupted turn settles",
              );
              yield* settle(
                goalTui,
                resumed.sequence,
                1,
                "goal-recovery recovery settlement",
              );
              assert.equal(
                countMessages(
                  goalTui,
                  "killeros-goal-continuation",
                  launchTwoCursor,
                ),
                2,
                "goal-recovery: initial authorization plus exactly one same-turn recovery",
              );
              assert.equal(
                countMessages(
                  goalTui,
                  "killeros-auto-compaction",
                  launchTwoCursor,
                ),
                0,
                "goal-recovery: goal-owned compaction never emits the ordinary continuation",
              );
              const recoveredGoal = last(
                goalStates(goalTui),
                "goal-recovery final goal state",
              );
              assert.equal(
                recoveredGoal.status,
                "paused",
                "goal-recovery: the goal stays paused without a decision",
              );
              assert.equal(
                numberField(recoveredGoal, "turns"),
                1,
                "goal-recovery: the same-turn recovery grants no logical turn",
              );
              assert.equal(
                goalStates(goalTui)
                  .map((state) => state.status)
                  .join(","),
                "active,active,paused,active,paused",
                "goal-recovery: the save order for one same-turn recovery is exact",
              );

              goalTui.provider.enqueue({
                kind: "goal",
                decision: goalDecision("continue", 2),
                usageTokens: 10_000,
              });
              goalTui.provider.enqueue({
                kind: "text",
                content: "The authorized second step reaches the held summary.",
                usageTokens: 90_000,
              });
              const pF = yield* tuiPrompt(goalTui, "/goal resume");
              const resumedDecision = yield* waitForProvider(goalTui, 3);
              assertToolDeclared(
                resumedDecision,
                "killeros_goal_update",
                true,
                "goal-tree-pending: the goal tool is declared",
              );
              yield* waitForProvider(goalTui, 4);
              const heldF = yield* waitForPreparation(
                goalTui,
                6,
                "held summary while the next turn is pending",
                pF,
              );
              yield* settle(
                goalTui,
                pF,
                1,
                "goal-tree-pending interrupted request settlement",
              );
              yield* probeNavigate(goalTui, goalTarget.firstUserId);
              const refusedGoalTree = yield* waitForProbe(
                goalTui.probeFile,
                (event) =>
                  event.type === "navigation_result" &&
                  event.targetId === goalTarget.firstUserId,
                "pending goal compaction refuses navigation",
                goalTui.signal,
                heldF.sequence,
              );
              assert.equal(
                refusedGoalTree.failed,
                "Wait for the current compaction or tree navigation to finish before navigating the session tree.",
              );
              assert.equal(
                probeEvents(goalTui).filter(
                  (event) =>
                    event.sequence > heldF.sequence &&
                    event.type === "session_tree",
                ).length,
                0,
                "refused navigation cannot invalidate the accepted goal decision",
              );
              goalTui.provider.enqueue({
                kind: "text",
                content:
                  "The authorized goal recovery ends without a new decision.",
                usageTokens: 0,
              });
              const goalRecoveryCursor = probeCursor(goalTui);
              yield* releaseSummary(goalTui, 6);
              yield* waitForProvider(goalTui, 5);
              yield* settle(
                goalTui,
                goalRecoveryCursor,
                1,
                "preserved goal authorization recovery settlement",
              );
              assert.equal(
                countMessages(goalTui, "killeros-goal-continuation"),
                4,
                "goal-tree-pending: refusal preserves exactly one authorized continuation",
              );
              const finalGoal = last(
                goalStates(goalTui),
                "goal-tree-pending recovered goal",
              );
              assert.equal(
                finalGoal.turns,
                3,
                "the accepted continue grants exactly one additional logical turn",
              );
              assert.equal(
                finalGoal.status,
                "paused",
                "the recovered decisionless turn must pause",
              );
              assert.equal(
                countMessages(
                  goalTui,
                  "killeros-auto-compaction",
                  launchTwoCursor,
                ),
                0,
                "goal recovery remains goal-owned",
              );
              const idleGoalTreeCursor = probeCursor(goalTui);
              yield* probeNavigate(goalTui, goalTarget.firstUserId);
              const pendingTree = yield* waitForProbe(
                goalTui.probeFile,
                (event) => event.type === "session_tree",
                "idle goal navigation commits",
                goalTui.signal,
                idleGoalTreeCursor,
              );
              assert.equal(
                pendingTree.newLeafId,
                null,
                "navigation to the first user rewinds to its parent",
              );
              assert.equal(
                goalTui.provider.requests.length,
                5,
                "idle navigation grants no further recovery request",
              );
              assert.equal(
                countMessages(goalTui, "killeros-goal-continuation"),
                4,
                "idle navigation grants no goal turn",
              );
              yield* waitForTerminalScreen(
                goalTerminal,
                (screen) => screen.includes("❯"),
                {
                  signal: goalTui.signal,
                  timeoutMs: waitTimeoutMs,
                },
              );
              yield* closeChildFixture(goalTui);
            }),
        );

        assert.deepEqual(
          record_.launches.map((launch) => launch.mode),
          ["tui", "tui"],
          "the reload-tree catalog owns two TUI launches",
        );
        assert.equal(
          record_.providerRequests,
          13,
          "the reload-tree ledger holds eight ordinary and five goal requests",
        );
        t.diagnostic(
          JSON.stringify({
            scenarioId: record_.scenarioId,
            launches: record_.launches.length,
            providerRequests: record_.providerRequests,
            elapsedMs: record_.elapsedMs,
            assertedDomains: {
              lifecycle: ["reload"],
              navigation: ["committed"],
              request: ["ordinary", "goal"],
              compaction: ["pending", "extension", "native"],
              continuation: ["once-per-pause", "denied"],
            },
          }),
        );
      }),
    ),
);

test(
  "Tree navigation evaluates only the destination branch and cannot revive an old manual marker",
  { timeout: 900_000 },
  (t) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const record_ = yield* runScenario(
          "compaction-tui-tree-manual-recovery",
          {
            label: "two-tui-launches",
            compactActions: ["custom", "custom"],
            heldCompactions: [1, 2],
          },
          t,
          (scenario) =>
            Effect.gen(function* () {
              const restored = seedTwoBranchSession(
                scenario.base.project,
                scenario.base.sessions,
              );
              const restoredTui = yield* scenario.launch("tui", {
                label: "tui-restored-two-branch",
                sessionFile: restored.file,
                tools: "killeros_goal_update",
              });
              assert.equal(restoredTui.kind, "tui");

              yield* probeNavigate(restoredTui, restored.branchBLeafId);
              const navToB = yield* waitForProbe(
                restoredTui.probeFile,
                (event) => event.type === "session_tree",
                "the restored navigation commits branch B",
                restoredTui.signal,
              );
              assert.equal(
                navToB.newLeafId,
                restored.branchBLeafId,
                "restored-navigation: the leaf lands on branch B",
              );
              assert.equal(
                navToB.summaryEntry,
                null,
                "restored-navigation: navigation without a summary adds no summary entry",
              );
              yield* tuiPrompt(restoredTui, "/goal");
              yield* waitForTerminalScreen(
                restoredTui.terminal,
                (screen) =>
                  screen.includes("Resume the exact saved branch B goal") &&
                  screen.includes("→ Resume goal"),
                { signal: restoredTui.signal, timeoutMs: waitTimeoutMs },
              );
              restoredTui.terminal.write("\x1b");
              yield* waitForTerminalScreen(
                restoredTui.terminal,
                (screen) =>
                  !screen.includes("Resume goal") && screen.includes("❯"),
                { signal: restoredTui.signal, timeoutMs: waitTimeoutMs },
              );
              yield* probeNavigate(restoredTui, restored.branchALeafId);
              const navBackToA = yield* waitForProbe(
                restoredTui.probeFile,
                (event) =>
                  event.type === "session_tree" &&
                  event.newLeafId === restored.branchALeafId,
                "the restored navigation commits back to branch A",
                restoredTui.signal,
                navToB.sequence,
              );
              assert.equal(
                navBackToA.oldLeafId,
                restored.branchBLeafId,
                "restored-navigation: the return replaces the branch B leaf",
              );
              yield* tuiPrompt(restoredTui, "/goal");
              yield* waitForTerminalScreen(
                restoredTui.terminal,
                (screen) =>
                  screen.includes("Resume the exact saved branch A goal") &&
                  screen.includes("→ Resume goal"),
                { signal: restoredTui.signal, timeoutMs: waitTimeoutMs },
              );
              restoredTui.terminal.write("\x1b");
              yield* waitForTerminalScreen(
                restoredTui.terminal,
                (screen) =>
                  !screen.includes("Resume goal") && screen.includes("❯"),
                { signal: restoredTui.signal, timeoutMs: waitTimeoutMs },
              );
              yield* waitForTerminalScreen(
                restoredTui.terminal,
                (screen) => screen.includes("❯"),
                { signal: restoredTui.signal, timeoutMs: waitTimeoutMs },
              );

              assert.equal(
                restoredTui.provider.requests.length,
                0,
                "restored-navigation: no provider POST occurs (oracle 4)",
              );
              assert.equal(
                countMessages(restoredTui, "killeros-goal-continuation"),
                0,
                "restored-navigation: no sendMessage continuation follows either commitment",
              );
              assert.equal(
                countMessages(restoredTui, "killeros-auto-compaction"),
                0,
                "restored-navigation: no ordinary continuation follows either commitment",
              );
              assert.equal(
                countProbe(restoredTui, "session_before_compact"),
                0,
                "restored-navigation: navigation never prepares a compaction",
              );
              const restoredEntries = flatEntries(restored.file);
              const goalEntries = restoredEntries.filter(
                (entry) =>
                  entry.type === "custom" &&
                  entry.customType === "killeros-goal",
              );
              assert.equal(
                goalEntries.length,
                2,
                "restored-navigation: both seeded goal entries survive appends (oracle 1)",
              );
              const branchAGoal = record(
                record(
                  last(
                    goalEntries.filter(
                      (entry) =>
                        record(entry.data, "goal entry data").state !==
                          undefined &&
                        record(
                          record(entry.data, "goal entry data").state,
                          "goal state",
                        ).resumeAfterManualCompaction === true,
                    ),
                    "branch A marker entry",
                  ).data,
                  "goal entry data",
                ).state,
                "branch A goal state",
              );
              assert.equal(
                branchAGoal.status,
                "paused",
                "restored-navigation: the branch A goal stays paused (oracle 3)",
              );
              assert.equal(
                branchAGoal.revision,
                7,
                "restored-navigation: the marker entry is never rewritten by navigation",
              );
              assert.equal(
                goalStates(restoredTui).length,
                1,
                "restored-navigation: only branch A is evaluated from its own entries (oracle 2)",
              );
              assert.equal(
                last(goalStates(restoredTui), "branch A restored goal")
                  .resumeAfterManualCompaction === true,
                false,
                "restored-navigation: the selected saved branch does not expose the old recovery marker",
              );
              yield* closeChildFixture(restoredTui);

              const liveTarget = scenario.seedFile(
                "the live manual-recovery history",
              );
              const liveTui = yield* scenario.launch("tui", {
                label: "tui-live-manual-recovery",
                sessionFile: liveTarget.file,
                tools: "read,killeros_goal_update",
              });
              assert.equal(liveTui.kind, "tui");

              const liveBarrier = makeBarrier();
              liveTui.provider.enqueue({
                kind: "held",
                barrier: liveBarrier,
                response: {
                  kind: "text",
                  content:
                    "The live goal prompt never returns before the abort.",
                  usageTokens: 90_000,
                },
              });
              const pA = yield* tuiPrompt(
                liveTui,
                "/goal Verify one live manual-recovery race in the TUI.",
              );
              yield* waitForProvider(liveTui, 1);
              yield* probeAbort(liveTui);
              yield* waitForProbe(
                liveTui.probeFile,
                (event) => event.type === "abort_requested",
                "the public abort request",
                liveTui.signal,
                pA,
              );
              yield* settle(liveTui, pA, 1, "live-abort settlement");
              const pausedMarker = last(
                goalStates(liveTui),
                "live-abort paused state",
              );
              assert.equal(
                pausedMarker.status,
                "paused",
                "live-abort: the goal pauses",
              );
              assert.equal(
                pausedMarker.resumeAfterManualCompaction === true,
                true,
                "live-abort: the aborted turn parks manual-compaction recovery",
              );
              yield* waitForTerminalScreen(
                liveTui.terminal,
                (screen) =>
                  screen.includes("Goal paused because the turn was aborted"),
                { signal: liveTui.signal, timeoutMs: waitTimeoutMs },
              );
              assert.equal(
                liveTui.provider.requests.length,
                1,
                "live-abort: exactly one provider POST",
              );

              yield* writeTuiCommand(liveTui, "/compact");
              const heldB = yield* waitForPreparation(
                liveTui,
                1,
                "held manual summary for the abandoned marker",
                pA,
              );
              yield* probeNavigate(liveTui, liveTarget.firstUserId);
              const refusedB = yield* waitForProbe(
                liveTui.probeFile,
                (event) =>
                  event.type === "navigation_result" &&
                  event.targetId === liveTarget.firstUserId,
                "manual compaction refuses navigation",
                liveTui.signal,
                heldB.sequence,
              );
              assert.equal(
                refusedB.failed,
                "Wait for the current compaction or tree navigation to finish before navigating the session tree.",
              );
              liveTui.provider.enqueue({
                kind: "text",
                content:
                  "The first manual recovery settles without a new decision.",
                usageTokens: 0,
              });
              yield* releaseSummary(liveTui, 1);
              const compactB = yield* waitForProbe(
                liveTui.probeFile,
                (event) =>
                  event.type === "session_compact" && event.reason === "manual",
                "the released manual summary completes",
                liveTui.signal,
                heldB.sequence,
              );
              assert.equal(
                numberField(compactB, "index"),
                1,
                "abandoned-marker: the manual compaction entry was recorded as the first prepared ordinal",
              );
              yield* waitForProvider(liveTui, 2);
              yield* settle(
                liveTui,
                compactB.sequence,
                1,
                "first manual recovery settlement",
              );
              assert.equal(
                countMessages(liveTui, "killeros-goal-continuation"),
                2,
                "initial authorization plus exactly one manual recovery",
              );
              const historyAssistant = flatEntries(liveTarget.file).find(
                (entry) =>
                  entry.type === "message" &&
                  record(entry.message, "historical message").role ===
                    "assistant",
              );
              assert.ok(
                historyAssistant,
                "the seeded assistant exchange must remain available",
              );
              const historyLeafId = stringField(historyAssistant, "id");
              const idleB = probeCursor(liveTui);
              yield* probeNavigate(liveTui, historyLeafId);
              const committed = yield* waitForProbe(
                liveTui.probeFile,
                (event) => event.type === "session_tree",
                "idle navigation abandons recovered branch",
                liveTui.signal,
                idleB,
              );
              assert.equal(
                committed.newLeafId,
                historyLeafId,
                "the goal-free destination retains summarizable history",
              );
              assert.equal(
                liveTui.provider.requests.length,
                2,
                "idle navigation makes no extra recovery request",
              );
              const liveEntries = flatEntries(liveTarget.file);
              assert.equal(
                liveEntries.filter(
                  (entry) =>
                    entry.type === "custom" &&
                    entry.customType === "killeros-goal" &&
                    record(entry.data, "goal data").event === "resume",
                ).length,
                1,
                "abandoned-marker: only the completed recovery's resume entry exists",
              );

              const secondBarrier = makeBarrier();
              liveTui.provider.enqueue({
                kind: "held",
                barrier: secondBarrier,
                response: {
                  kind: "text",
                  content:
                    "The second live prompt never returns before the abort.",
                  usageTokens: 90_000,
                },
              });
              liveTui.terminal.write("\x15");
              const pC = yield* tuiPrompt(
                liveTui,
                "/goal Verify the preserved recovery marker after a cancelled navigation.",
              );
              yield* waitForProvider(liveTui, 3);
              yield* probeAbort(liveTui);
              yield* settle(liveTui, pC, 1, "second-marker settlement");
              const secondMarker = last(
                goalStates(liveTui),
                "second marker state",
              );
              assert.equal(
                secondMarker.resumeAfterManualCompaction === true,
                true,
                "second-marker: the fresh marker is saved",
              );
              assert.equal(
                liveTui.provider.requests.length,
                3,
                "second-marker: exactly one provider POST for the fresh goal start",
              );

              yield* writeTuiCommand(liveTui, "/boundary-armed-cancel tree");
              const armed = yield* waitForProbe(
                liveTui.probeFile,
                (event) => event.type === "cancel_armed",
                "the cancel toggle armed",
                liveTui.signal,
                compactB.sequence,
              );
              void armed;
              yield* writeTuiCommand(liveTui, "/compact");
              const heldD = yield* waitForPreparation(
                liveTui,
                2,
                "held manual summary for the preserved marker",
                compactB.sequence,
              );
              yield* probeNavigate(liveTui, liveTarget.firstUserId);
              const cancelled = yield* waitForProbe(
                liveTui.probeFile,
                (event) =>
                  event.type === "navigation_result" &&
                  event.targetId === liveTarget.firstUserId,
                "the refused pending navigation result",
                liveTui.signal,
                heldD.sequence,
              );
              assert.equal(
                cancelled.failed,
                "Wait for the current compaction or tree navigation to finish before navigating the session tree.",
              );
              assert.equal(
                cancelled.targetId,
                liveTarget.firstUserId,
                "preserved-marker: the cancellation is recorded per target",
              );
              assert.equal(
                probeEvents(liveTui).filter(
                  (event) =>
                    event.sequence > heldD.sequence &&
                    event.sequence < cancelled.sequence &&
                    event.type === "session_tree",
                ).length,
                0,
                "preserved-marker: the refused pending navigation never commits a tree change",
              );
              liveTui.provider.enqueue({
                kind: "text",
                content:
                  "The preserved-marker recovery request resumes the same turn.",
                usageTokens: 0,
              });
              yield* releaseSummary(liveTui, 2);
              const compactD = yield* waitForProbe(
                liveTui.probeFile,
                (event) =>
                  event.type === "session_compact" && event.reason === "manual",
                "the released second manual summary",
                liveTui.signal,
                compactB.sequence,
              );
              assert.ok(
                numberField(compactD, "index") >= 2,
                "preserved-marker: the second manual completion is distinct",
              );
              yield* waitForProvider(liveTui, 4);
              yield* settle(
                liveTui,
                compactD.sequence,
                1,
                "preserved-marker recovery settlement",
              );
              const idleD = probeCursor(liveTui);
              yield* probeNavigate(liveTui, liveTarget.firstUserId);
              yield* waitForProbe(
                liveTui.probeFile,
                (event) =>
                  event.type === "navigation_result" &&
                  event.cancelled === true,
                "idle navigation reaches the cancellation hook",
                liveTui.signal,
                idleD,
              );
              assert.equal(
                countMessages(liveTui, "killeros-goal-continuation"),
                4,
                "preserved-marker: each initial authorization has exactly one manual recovery",
              );
              assert.equal(
                liveTui.provider.requests.length,
                4,
                "preserved-marker: the recovery runs one final request",
              );
              const resumedStates = goalStates(liveTui);
              assert.equal(
                last(resumedStates, "preserved-marker final state").status,
                "paused",
                "preserved-marker: the resumed turn pauses again without a decision",
              );
              const resumeTargets = flatEntries(liveTarget.file).filter(
                (entry) =>
                  entry.type === "custom" &&
                  entry.customType === "killeros-goal" &&
                  record(entry.data, "goal data").event === "resume",
              );
              assert.equal(
                resumeTargets.length,
                2,
                "preserved-marker: each manual recovery appends exactly one resume entry",
              );
              yield* writeTuiCommand(liveTui, "/boundary-armed-cancel off");
              yield* waitForTerminalScreen(
                liveTui.terminal,
                (screen) => screen.includes("❯"),
                {
                  signal: liveTui.signal,
                  timeoutMs: waitTimeoutMs,
                },
              );
              secondBarrier.release();
              yield* closeChildFixture(liveTui);
            }),
        );

        assert.deepEqual(
          record_.launches.map((launch) => launch.mode),
          ["tui", "tui"],
          "the manual-recovery catalog owns two TUI launches",
        );
        assert.equal(
          record_.providerRequests,
          4,
          "the manual-recovery ledger holds two aborted and two recovery requests",
        );
        t.diagnostic(
          JSON.stringify({
            scenarioId: record_.scenarioId,
            launches: record_.launches.length,
            providerRequests: record_.providerRequests,
            elapsedMs: record_.elapsedMs,
            assertedDomains: {
              navigation: ["tree"],
              branch: ["A-to-B", "B-to-A"],
              marker: ["abandoned", "destination"],
              recovery: ["denied", "preserved"],
              race: ["restored", "live"],
            },
          }),
        );
      }),
    ),
);
