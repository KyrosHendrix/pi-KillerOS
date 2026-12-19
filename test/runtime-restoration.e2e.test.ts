import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { PiRpcProcess } from "./support/PiRpcProcess.ts";
import { removeDirectoryEventually } from "./support/FileCleanup.ts";
import { throwScenarioFailure } from "./support/ScenarioFailure.ts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

const root = fileURLToPath(new URL("../", import.meta.url));
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function record(value: unknown): Record<string, unknown> {
  assert.ok(isRecord(value));
  return value;
}
function records(value: unknown): Record<string, unknown>[] {
  assert.ok(Array.isArray(value));
  return value.map(record);
}
type ToolTraceEvent =
  | { kind: "start" | "end"; toolName: string }
  | { kind: "question-result"; toolName: "question"; isError: true };

test(
  "installed Pi restores saved tools without reviving goals",
  {
    timeout: 90_000,
  },
  (t) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const directory = mkdtempSync(
          path.join(root, "node_modules/.killeros-restore-"),
        );
        const cwd = path.join(directory, "project");
        const agentDir = path.join(directory, "agent");
        const probe = path.join(directory, "probe.ts");
        const session = path.join(directory, "session.jsonl");
        const env: NodeJS.ProcessEnv = {
          HOME: directory,
          USERPROFILE: directory,
          APPDATA: directory,
          LOCALAPPDATA: directory,
          TEMP: directory,
          TMP: directory,
          PI_CODING_AGENT_DIR: agentDir,
          PI_OFFLINE: "1",
          PI_TELEMETRY: "0",
          PI_SKIP_VERSION_CHECK: "1",
        };
        const inherited = new Map(
          Object.entries(process.env).map(([key, value]) => [
            key.toLowerCase(),
            value,
          ]),
        );
        for (const key of [
          "SystemRoot",
          "WINDIR",
          "ComSpec",
          "PATHEXT",
          "PATH",
        ])
          env[key] = inherited.get(key.toLowerCase());
        let expectedTools = ["read", "grep", "question"];
        let count = 0;
        const faults: string[] = [];
        const requestTools: string[][] = [];
        const toolTrace: ToolTraceEvent[] = [];
        let questionBarrierStartedTools: string[] | undefined;
        let resolveQuestionResult:
          | ((startedTools: string[]) => void)
          | undefined;
        const questionResultObserved = new Promise<string[]>((resolve) => {
          resolveQuestionResult = resolve;
        });
        let releaseQuestionResult: (() => void) | undefined;
        const server = createServer((request, response) => {
          void Effect.runPromise(
            Effect.gen(function* () {
              assert.equal(request.method, "POST");
              const chunks: Buffer[] = [];
              let size = 0;
              yield* Effect.promise(async () => {
                for await (const chunk of request) {
                  assert.ok(chunk instanceof Uint8Array);
                  size += chunk.length;
                  assert.ok(size <= 1_048_576);
                  chunks.push(Buffer.from(chunk));
                }
              });
              const body = record(
                JSON.parse(Buffer.concat(chunks).toString("utf8")),
              );
              if (request.url === "/fixture-event") {
                const kind = body.kind;
                const toolName = body.toolName;
                if (typeof kind !== "string" || typeof toolName !== "string")
                  throw new Error("Malformed fixture event");
                if (kind === "start" || kind === "end") {
                  toolTrace.push({ kind, toolName });
                } else if (kind === "question-result") {
                  assert.equal(toolName, "question");
                  assert.ok(body.isError === true);
                  toolTrace.push({
                    kind,
                    toolName: "question",
                    isError: true,
                  });
                  const startedTools = toolTrace
                    .filter((event) => event.kind === "start")
                    .map((event) => event.toolName);
                  const released = new Promise<void>((resolve) => {
                    releaseQuestionResult = resolve;
                  });
                  resolveQuestionResult?.(startedTools);
                  yield* Effect.promise(() => released);
                } else {
                  assert.fail(`Unexpected fixture event: ${String(kind)}`);
                }
                response.writeHead(204, { connection: "close" });
                response.end();
                return;
              }
              assert.equal(request.url, "/v1/chat/completions");
              assert.equal(
                request.headers.authorization,
                "Bearer restore-local-key",
              );
              const names = records(body.tools)
                .map((tool) => String(record(tool.function).name))
                .sort();
              requestTools.push(names);
              assert.deepEqual(
                names,
                expectedTools.filter((name) => name !== "question").sort(),
                "RPC keeps question active but leaves out its declaration",
              );
              const last = records(body.messages).at(-1);
              assert.ok(last);
              const lastText =
                typeof last.content === "string"
                  ? last.content
                  : records(last.content)
                      .map((part) => {
                        assert.ok(typeof part.text === "string");
                        return part.text;
                      })
                      .join("");
              let delta: Record<string, unknown> = {
                content: "Restored request finished",
              };
              let finish = "stop";
              if (names.includes("killeros_goal_update")) {
                delta = {
                  tool_calls: [
                    {
                      index: 0,
                      id: "restore-question",
                      type: "function",
                      function: {
                        name: "question",
                        arguments: JSON.stringify({
                          question: "Confirm the restored tool decision flow",
                          options: [{ label: "Continue" }],
                        }),
                      },
                    },
                    {
                      index: 1,
                      id: "restore-complete",
                      type: "function",
                      function: {
                        name: "killeros_goal_update",
                        arguments: JSON.stringify({
                          status: "complete",
                          evidence: "Restored tool selection verified",
                        }),
                      },
                    },
                  ],
                };
                finish = "tool_calls";
                expectedTools = expectedTools.filter(
                  (name) => name !== "killeros_goal_update",
                );
              } else if (
                last.role === "user" &&
                lastText === "Try nested decisions"
              ) {
                delta = {
                  tool_calls: [
                    {
                      index: 0,
                      id: "restore-nested",
                      type: "function",
                      function: {
                        name: "codemode",
                        arguments: JSON.stringify({
                          code: 'for (const name of ["question", "killeros_goal_update", "killeros_task_list"]) { try { await tools[name]({}); text("Unexpected nested call"); } catch(error) { text(error.message); } }',
                        }),
                      },
                    },
                  ],
                };
                finish = "tool_calls";
              }
              count++;
              response.writeHead(200, {
                "content-type": "text/event-stream",
                connection: "close",
              });
              response.end(
                `data: ${JSON.stringify({ id: `restore-${count}`, model: "local", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\ndata: [DONE]\n\n`,
              );
            }),
          ).catch((error: unknown) => {
            faults.push(String(error));
            if (!response.destroyed) {
              response.writeHead(500, { connection: "close" });
              response.end("Rejected fixture request");
            }
          });
        });
        let rpc: PiRpcProcess | undefined;
        const state = () =>
          Effect.gen(function* () {
            assert.ok(rpc);
            const currentRpc = rpc;
            return record(
              (yield* Effect.promise(() =>
                currentRpc.command("get_state", {}, { signal: t.signal }),
              )).data,
            );
          });
        const assertIdle = () =>
          Effect.gen(function* () {
            const current = yield* state();
            assert.equal(current.isStreaming, false);
            assert.equal(current.isCompacting, false);
            assert.equal(current.pendingMessageCount, 0);
          });
        const entries = () =>
          Effect.gen(function* () {
            assert.ok(rpc);
            const currentRpc = rpc;
            return records(
              record(
                (yield* Effect.promise(() =>
                  currentRpc.command("get_entries", {}, { signal: t.signal }),
                )).data,
              ).entries,
            );
          });
        const run = (message: string) =>
          Effect.gen(function* () {
            assert.ok(rpc);
            const currentRpc = rpc;
            const after = currentRpc.currentSequence;
            yield* Effect.promise(() =>
              currentRpc.command("prompt", { message }, { signal: t.signal }),
            );
            yield* Effect.promise(() =>
              currentRpc.waitFor((event) => event.type === "agent_settled", {
                after,
                signal: t.signal,
              }),
            );
            yield* assertIdle();
            assert.deepEqual(faults, []);
          });
        const runRestoredDecision = (message: string) =>
          Effect.gen(function* () {
            assert.ok(rpc);
            const currentRpc = rpc;
            toolTrace.length = 0;
            const after = currentRpc.currentSequence;
            const prompt = currentRpc.command(
              "prompt",
              { message },
              { signal: t.signal },
            );
            type PromptOutcome =
              | { kind: "success" }
              | { kind: "failure"; error: unknown };
            const promptOutcome: Promise<PromptOutcome> = prompt.then(
              (): PromptOutcome => ({ kind: "success" }),
              (error: unknown): PromptOutcome => ({ kind: "failure", error }),
            );
            let barrierTimer: ReturnType<typeof setTimeout> | undefined;
            yield* Effect.gen(function* () {
              const startedTools = yield* Effect.promise(() =>
                Promise.race([
                  questionResultObserved,
                  new Promise<never>((_resolve, reject) => {
                    barrierTimer = setTimeout(
                      () =>
                        reject(
                          new Error(
                            "Question result barrier was not acknowledged",
                          ),
                        ),
                      15_000,
                    );
                  }),
                ]),
              );
              questionBarrierStartedTools = startedTools;
              assert.deepEqual(
                startedTools,
                ["question"],
                "The following goal update must not start while the question result is held",
              );
            }).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  if (barrierTimer !== undefined) clearTimeout(barrierTimer);
                  const release = releaseQuestionResult;
                  releaseQuestionResult = undefined;
                  release?.();
                }),
              ),
            );
            const promptResult = yield* Effect.promise(() => promptOutcome);
            if (promptResult.kind === "failure") throw promptResult.error;
            yield* Effect.promise(() =>
              currentRpc.waitFor((event) => event.type === "agent_settled", {
                after,
                signal: t.signal,
              }),
            );
            yield* assertIdle();
            assert.deepEqual(toolTrace, [
              { kind: "start", toolName: "question" },
              {
                kind: "question-result",
                toolName: "question",
                isError: true,
              },
              { kind: "end", toolName: "question" },
              { kind: "start", toolName: "killeros_goal_update" },
              { kind: "end", toolName: "killeros_goal_update" },
            ]);
            assert.deepEqual(faults, []);
          });
        const close = () =>
          Effect.gen(function* () {
            if (!rpc) return;
            const currentRpc = rpc;
            const closed = yield* Effect.promise(() => currentRpc.close());
            assert.equal(closed.forced, false);
            assert.equal(closed.exit.code, 0);
            assert.equal(closed.treeCleanupError, undefined);
            rpc = undefined;
          });
        const start = (tools: string[] = []) =>
          Effect.gen(function* () {
            rpc = new PiRpcProcess({
              cliPath: path.join(
                root,
                "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
              ),
              cwd,
              env,
              args: [
                "--mode",
                "rpc",
                "--model",
                "restore-local/local",
                "--thinking",
                "off",
                "--session",
                session,
                "--offline",
                "--no-approve",
                "--no-context-files",
                "--no-skills",
                "--no-prompt-templates",
                "--no-themes",
                "--no-mcp",
                "--no-extensions",
                "--extension",
                root,
                "--extension",
                probe,
                "--extension",
                "builtin:codemode",
                ...tools,
              ],
            });
            yield* assertIdle();
          });
        const inventory = (decisionsRegistered = true) =>
          Effect.gen(function* () {
            assert.ok(rpc);
            const currentRpc = rpc;
            const requestsBefore = count;
            yield* Effect.promise(() =>
              currentRpc.command(
                "prompt",
                { message: "/restore-inspect" },
                { signal: t.signal },
              ),
            );
            yield* assertIdle();
            assert.equal(
              count,
              requestsBefore,
              "Tool inspection must not start provider work",
            );
            const entry = (yield* entries())
              .filter(
                (entry) =>
                  entry.type === "custom" &&
                  entry.customType === "restore-inventory",
              )
              .at(-1);
            assert.ok(entry);
            const data = record(entry.data);
            assert.deepEqual(
              records(data.tools).map((tool) => [tool.name, tool.exposure]),
              decisionsRegistered
                ? [
                    ["killeros_goal_update", "model-only"],
                    ["question", "model-only"],
                  ]
                : [],
            );
            assert.ok(Array.isArray(data.active));
            const active: unknown[] = data.active;
            assert.ok(active.every((name) => typeof name === "string"));
            assert.deepEqual([...active].sort(), [...expectedTools].sort());
          });
        const scenario = Effect.gen(function* () {
          mkdirSync(cwd);
          mkdirSync(agentDir);
          writeFileSync(
            path.join(agentDir, "settings.json"),
            JSON.stringify({
              defaultTools: ["read"],
              cacheWarming: "off",
              compaction: { enabled: false },
              retry: { enabled: false },
            }),
          );
          writeFileSync(
            probe,
            `export default function(pi) {
    pi.registerCommand("restore-loadout", {description:"Set native tools",handler:async()=>{pi.setActiveTools(["read","grep","question"]);}});
    pi.registerCommand("restore-inspect", {description:"Inspect native tools",handler:async()=>{pi.appendEntry("restore-inventory",{active:pi.getActiveTools(),tools:pi.getAllTools().filter(t=>["question","killeros_goal_update"].includes(t.name)).map(t=>({name:t.name,exposure:t.exposure}))});}});
    pi.registerCommand("restore-reload", {description:"Reload",handler:async(_args,ctx)=>{await ctx.reload();}});
    const fixtureUrl = process.env.RESTORATION_FIXTURE_URL;
    if (typeof fixtureUrl !== "string") throw new Error("RESTORATION_FIXTURE_URL is required");
    const report = async (event) => {
      const response = await fetch(fixtureUrl + "/fixture-event", {method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(event)});
      if (!response.ok) throw new Error("Fixture event endpoint returned " + response.status);
    };
    pi.on("tool_execution_start", event => report({kind:"start",toolName:event.toolName}));
    pi.on("tool_execution_end", event => report({kind:"end",toolName:event.toolName}));
    pi.on("tool_result", event => event.toolName === "question" && event.parentToolCallId === undefined
      ? report({kind:"question-result",toolName:event.toolName,isError:event.isError}) : undefined);
  }`,
          );
          yield* Effect.promise(
            () =>
              new Promise<void>((resolve, reject) => {
                server.once("error", reject);
                server.listen(0, "127.0.0.1", resolve);
              }),
          );
          const address = server.address();
          assert.ok(address && typeof address !== "string");
          env.RESTORATION_FIXTURE_URL = `http://127.0.0.1:${address.port}`;
          writeFileSync(
            path.join(agentDir, "models.json"),
            JSON.stringify({
              providers: {
                "restore-local": {
                  baseUrl: `http://127.0.0.1:${address.port}/v1`,
                  api: "openai-completions",
                  apiKey: "restore-local-key",
                  models: [
                    {
                      id: "local",
                      name: "Restore local",
                      reasoning: false,
                      input: ["text"],
                      contextWindow: 100000,
                      maxTokens: 1000,
                      cost: {
                        input: 0,
                        output: 0,
                        cacheRead: 0,
                        cacheWrite: 0,
                      },
                    },
                  ],
                },
              },
            }),
          );
          yield* start();
          assert.ok(rpc);
          const loadoutRpc = rpc;
          yield* Effect.promise(() =>
            loadoutRpc.command(
              "prompt",
              { message: "/restore-loadout" },
              { signal: t.signal },
            ),
          );
          yield* assertIdle();
          yield* run("Save native tools");
          assert.equal(count, 1);
          yield* close();
          expectedTools = [
            "grep",
            "question",
            "killeros_task_list",
            "codemode",
          ];
          yield* start(["--tools", "+codemode,-read"]);
          yield* inventory();
          assert.equal(
            count,
            1,
            "Restoration and inspection must not start provider work",
          );
          yield* run("Inspect restored tools");
          expectedTools.push("killeros_goal_update");
          yield* runRestoredDecision("/goal Verify restored loadout");
          const goal = (yield* entries())
            .filter(
              (entry) =>
                entry.type === "custom" && entry.customType === "killeros-goal",
            )
            .at(-1);
          assert.ok(goal);
          assert.equal(record(record(goal.data).state).status, "complete");
          assert.equal(record(record(goal.data).state).turns, 1);
          assert.ok(rpc);
          const decisionRpc = rpc;
          const decisionMessages = records(
            record(
              (yield* Effect.promise(() =>
                decisionRpc.command("get_messages", {}, { signal: t.signal }),
              )).data,
            ).messages,
          );
          const questionResult = decisionMessages.find(
            (message) =>
              message.role === "toolResult" &&
              message.toolCallId === "restore-question",
          );
          assert.ok(questionResult);
          assert.equal(questionResult.isError, true);
          assert.match(
            JSON.stringify(questionResult.content),
            /question tool requires interactive TUI/u,
          );
          const completedRequests = count;
          assert.ok(rpc);
          const reloadRpc = rpc;
          yield* Effect.promise(() =>
            reloadRpc.command(
              "prompt",
              { message: "/restore-reload" },
              { signal: t.signal },
            ),
          );
          yield* inventory();
          assert.equal(
            count,
            completedRequests,
            "Native reload must not resume a completed goal",
          );
          const reloadedGoal = (yield* entries())
            .filter(
              (entry) =>
                entry.type === "custom" && entry.customType === "killeros-goal",
            )
            .at(-1);
          assert.ok(reloadedGoal);
          assert.equal(
            record(record(reloadedGoal.data).state).status,
            "complete",
          );
          assert.equal(record(record(reloadedGoal.data).state).turns, 1);
          yield* run("Try nested decisions");
          assert.ok(rpc);
          const nestedRpc = rpc;
          const messages = records(
            record(
              (yield* Effect.promise(() =>
                nestedRpc.command("get_messages", {}, { signal: t.signal }),
              )).data,
            ).messages,
          );
          const nested = messages.find(
            (message) =>
              message.role === "toolResult" &&
              message.toolCallId === "restore-nested",
          );
          assert.ok(nested);
          assert.equal(nested.isError, false);
          const output = JSON.stringify(nested.content);
          assert.match(output, /tools\.question does not exist/u);
          assert.match(output, /tools\.killeros_goal_update does not exist/u);
          assert.match(output, /tools\.killeros_task_list does not exist/u);
          assert.doesNotMatch(output, /Unexpected nested call/u);
          yield* close();
          expectedTools = ["read"];
          yield* start(["--tools", "read", "--exclude-tools", "killeros_*"]);
          yield* inventory(false);
          const before = count;
          assert.ok(rpc);
          const excludedRpc = rpc;
          yield* Effect.promise(() =>
            excludedRpc.command(
              "prompt",
              { message: "/goal Excluded restored goal" },
              { signal: t.signal },
            ),
          );
          yield* assertIdle();
          const excluded = (yield* entries())
            .filter(
              (entry) =>
                entry.type === "custom" && entry.customType === "killeros-goal",
            )
            .at(-1);
          assert.ok(excluded);
          assert.equal(record(record(excluded.data).state).status, "paused");
          assert.equal(record(record(excluded.data).state).turns, 0);
          assert.equal(count, before);
          yield* run("Explicit selection remains authoritative");
          assert.equal(count, 7);
          assert.deepEqual(faults, []);
        });
        const outcome = yield* Effect.exit(scenario);
        const cleanupErrors: unknown[] = [];
        const closeOutcome = yield* Effect.exit(close());
        if (Exit.isFailure(closeOutcome))
          cleanupErrors.push(Cause.squash(closeOutcome.cause));
        if (server.listening) {
          try {
            server.closeAllConnections();
          } catch (error) {
            cleanupErrors.push(error);
          }
          const serverOutcome = yield* Effect.exit(
            Effect.promise(
              () =>
                new Promise<void>((resolve, reject) =>
                  server.close((error) => (error ? reject(error) : resolve())),
                ),
            ),
          );
          if (Exit.isFailure(serverOutcome))
            cleanupErrors.push(Cause.squash(serverOutcome.cause));
        }
        const removalOutcome = yield* Effect.exit(
          Effect.gen(function* () {
            yield* Effect.promise(() => removeDirectoryEventually(directory));
            assert.equal(
              existsSync(directory),
              false,
              "Remove the owned restoration project directory",
            );
          }),
        );
        if (Exit.isFailure(removalOutcome))
          cleanupErrors.push(Cause.squash(removalOutcome.cause));

        const errors = [
          ...(Exit.isFailure(outcome) ? [Cause.squash(outcome.cause)] : []),
          ...cleanupErrors,
        ];
        if (errors.length > 0) {
          let failureDirectory: string;
          try {
            failureDirectory = mkdtempSync(
              path.join(
                root,
                "node_modules",
                ".killeros-runtime.tool-restoration-",
              ),
            );
          } catch (error) {
            throw new AggregateError(
              [...errors, error],
              "runtime.tool-restoration could not create failure evidence",
            );
          }
          try {
            throwScenarioFailure({
              directory: failureDirectory,
              message: "Saved tool restoration failed",
              errors,
              diagnostics: JSON.stringify({
                node: process.version,
                requests: count,
                requestTools,
                questionBarrierStartedTools,
                toolTrace,
                faults,
                rpc: rpc?.diagnostics(),
              }),
            });
          } catch (error) {
            if (!existsSync(path.join(failureDirectory, "failure.txt"))) {
              const evidenceCleanup = yield* Effect.exit(
                Effect.promise(() =>
                  removeDirectoryEventually(failureDirectory),
                ),
              );
              if (Exit.isFailure(evidenceCleanup)) {
                throw new AggregateError(
                  [...errors, error, Cause.squash(evidenceCleanup.cause)],
                  "runtime.tool-restoration failed and failure evidence cleanup failed",
                );
              }
            }
            throw error;
          }
        }
        t.diagnostic(
          JSON.stringify({
            node: process.version,
            requests: count,
            requestTools,
            questionBarrierStartedTools,
            toolTrace,
          }),
        );
      }),
    ),
);
