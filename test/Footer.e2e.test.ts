import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { SessionManager } from "./support/PiModules.ts";
import type {
  AssistantMessage,
  ToolResultMessage,
  Usage,
} from "@earendil-works/pi-ai";
import { visibleWidth } from "@earendil-works/pi-tui";
import { nodeDirectory, nodeExecutable } from "./support/NodeRuntime.ts";
import { removeDirectoryEventually } from "./support/FileCleanup.ts";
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
const enter = "\x1b[13u";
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

test(
  "installed Pi terminal updates context capacity and the settings-driven compact hint",
  { timeout: 90_000 },
  (t) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const directory = mkdtempSync(
          path.join(repositoryRoot, "node_modules", ".killeros-footer-"),
        );
        const agent = path.join(directory, "agent");
        const temporary = path.join(directory, "tmp");
        mkdirSync(agent);
        mkdirSync(temporary);
        const env: NodeJS.ProcessEnv = {
          HOME: directory,
          USERPROFILE: directory,
          TEMP: temporary,
          TMP: temporary,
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
        let usedTokens = 850_000;
        let requestCount = 0;
        const faults: string[] = [];
        const server = createServer((request, response) => {
          void Effect.runPromise(
            Effect.gen(function* () {
              const chunks: Buffer[] = [];
              let size = 0;
              yield* Effect.promise(async () => {
                for await (const chunk of request) {
                  assert.ok(chunk instanceof Uint8Array);
                  size += chunk.length;
                  assert.ok(size < 1_048_576);
                  chunks.push(Buffer.from(chunk));
                }
              });
              assert.equal(request.url, "/v1/chat/completions");
              assert.equal(request.method, "POST");
              const body: unknown = JSON.parse(
                Buffer.concat(chunks).toString("utf8"),
              );
              assert.ok(
                typeof body === "object" && body !== null && "model" in body,
              );
              assert.ok(
                body.model === "million" || body.model === "fractional",
              );
              requestCount++;
              response.writeHead(200, {
                "content-type": "text/event-stream",
                connection: "close",
              });
              response.end(
                `data: ${JSON.stringify({
                  id: `footer-${requestCount}`,
                  model: body.model,
                  choices: [
                    {
                      index: 0,
                      delta: { content: `Budget response ${requestCount}` },
                      finish_reason: "stop",
                    },
                  ],
                  usage: {
                    prompt_tokens: usedTokens - 1,
                    completion_tokens: 1,
                    total_tokens: usedTokens,
                  },
                })}\n\ndata: [DONE]\n\n`,
              );
            }),
          ).catch((error: unknown) => {
            faults.push(error instanceof Error ? error.message : String(error));
            if (!response.destroyed) {
              response.writeHead(500, { connection: "close" });
              response.end("Footer fixture rejected request");
            }
          });
        });
        server.requestTimeout = 10_000;
        server.headersTimeout = 5_000;
        let terminal: PiTerminalProcess | undefined;
        let failure: unknown;
        const cleanupFailures: unknown[] = [];
        const screens: Record<string, string> = {};
        const scenario = Effect.gen(function* () {
          const port = yield* Effect.promise(
            () =>
              new Promise<number>((resolve, reject) => {
                server.once("error", reject);
                server.listen(0, "127.0.0.1", () => {
                  const address = server.address();
                  if (address && typeof address !== "string")
                    resolve(address.port);
                  else reject(new Error("No footer provider port"));
                });
              }),
          );
          writeFileSync(
            path.join(agent, "settings.json"),
            JSON.stringify({
              tuiMode: "fullscreen",
              cacheWarming: "off",
              compaction: { enabled: false },
              retry: { enabled: false },
              defaultThinkingLevel: "off",
            }),
          );
          writeFileSync(
            path.join(agent, "models.json"),
            JSON.stringify({
              providers: {
                "killeros-footer": {
                  baseUrl: `http://127.0.0.1:${port}/v1`,
                  api: "openai-completions",
                  apiKey: "footer-fixture-key",
                  models: [
                    { id: "million", contextWindow: 1_000_000 },
                    { id: "fractional", contextWindow: 1_050_000 },
                  ].map((model) => ({
                    ...model,
                    name: model.id,
                    reasoning: false,
                    input: ["text"],
                    maxTokens: 2_000,
                    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                  })),
                },
              },
            }),
          );
          const terminalProcess = new PiTerminalProcess({
            file: nodeExecutable(),
            args: [
              path.join(
                repositoryRoot,
                "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
              ),
              "--model",
              "killeros-footer/million",
              "--thinking",
              "off",
              "--tools",
              "read",
              "--session",
              path.join(directory, "session.jsonl"),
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
            cwd: directory,
            env,
            cols: 120,
            rows: 30,
          });
          terminal = terminalProcess;
          const footerLine = (screen: string): string =>
            screen.split("\n").find((line) => /ctx (?:\d+|—)%/u.test(line)) ??
            "";
          const command = Effect.fnUntraced(function* (
            text: string,
            predicate: (screen: string) => boolean,
          ) {
            assert.ok(terminalProcess);
            const after = terminalProcess.sequence;
            yield* Effect.promise(() =>
              terminalProcess.submitEditorText(text, { signal: t.signal }),
            );
            return yield* Effect.promise(() =>
              terminalProcess.waitForScreen(
                (screen) => footerLine(screen) !== "" && predicate(screen),
                { signal: t.signal, after },
              ),
            );
          });
          screens.startup = yield* Effect.promise(() =>
            terminalProcess.waitForScreen(
              (screen) => footerLine(screen).includes("(1M/1M)"),
              { signal: t.signal },
            ),
          );
          screens.default = yield* command("low budget", (screen) =>
            footerLine(screen).includes("ctx 15% (150K/1M)"),
          );
          assert.doesNotMatch(footerLine(screens.default), /\/compact/u);
          screens.off = yield* command("/auto-compact off", (screen) =>
            footerLine(screen).includes("/compact"),
          );
          assert.match(
            footerLine(screens.off),
            /ctx 15% \(150K\/1M\) · \/compact/u,
          );
          screens.threshold = yield* command("/auto-compact 80", (screen) =>
            screen.includes("threshold: 80%"),
          );
          assert.match(footerLine(screens.threshold), /\/compact/u);
          screens.on = yield* command(
            "/auto-compact on",
            (screen) =>
              screen.includes("on at 80%") &&
              !footerLine(screen).includes("/compact"),
          );
          screens.offAgain = yield* command("/auto-compact off", (screen) =>
            footerLine(screen).includes("/compact"),
          );
          usedTokens = 800_000;
          screens.warning = yield* command("higher budget", (screen) =>
            footerLine(screen).includes("ctx 20% (200K/1M)"),
          );
          assert.doesNotMatch(footerLine(screens.warning), /\/compact/u);
          const modelAfter = terminalProcess.sequence;
          yield* Effect.promise(() =>
            terminalProcess.submitEditorText(
              "/model killeros-footer/fractional",
              {
                signal: t.signal,
              },
            ),
          );
          // Model-argument completion can consume the first Enter without executing the command.
          terminalProcess.write("\x1b[13u");
          screens.switched = yield* Effect.promise(() =>
            terminalProcess.waitForScreen(
              (screen) =>
                footerLine(screen).includes("fractional") &&
                footerLine(screen).includes("/1.05M)"),
              { signal: t.signal, after: modelAfter },
            ),
          );
          usedTokens = 1_000_000;
          screens.fractional = yield* command("fractional budget", (screen) =>
            footerLine(screen).includes("ctx 5% (50K/1.05M)"),
          );
          assert.match(footerLine(screens.fractional), /\/compact/u);
          const settingsPath = path.join(agent, "killeros.json");
          const malformed = "{ invalid settings";
          writeFileSync(settingsPath, malformed);
          screens.failedWrite = yield* command("/auto-compact on", (screen) =>
            screen.includes("could not be saved"),
          );
          assert.match(
            footerLine(screens.failedWrite),
            /\/compact/u,
            "A failed write must retain the last displayed preference",
          );
          assert.equal(readFileSync(settingsPath, "utf8"), malformed);
          screens.failedRead = yield* command(
            "/auto-compact status",
            (screen) =>
              screen.includes("could not be read") &&
              !footerLine(screen).includes("/compact"),
          );
          assert.equal(readFileSync(settingsPath, "utf8"), malformed);
          screens.failedReload = yield* command(
            "/reload",
            (screen) =>
              screen.includes("Reloaded") &&
              !footerLine(screen).includes("/compact"),
          );
          assert.match(
            footerLine(screens.failedReload),
            /ctx 5% \(50K\/1\.05M\)/u,
          );
          writeFileSync(
            settingsPath,
            JSON.stringify({
              autoCompaction: { enabled: false, percentRemaining: 80 },
              unrelated: "preserved",
            }),
          );
          screens.reloaded = yield* command(
            "/reload",
            (screen) =>
              screen.includes("Reloaded") &&
              footerLine(screen).includes("/compact"),
          );
          writeFileSync(
            settingsPath,
            JSON.stringify({
              autoCompaction: { enabled: true, percentRemaining: 80 },
              unrelated: "preserved",
            }),
          );
          screens.externalOn = yield* command(
            "updated preference",
            (screen) =>
              screen.includes("Budget response 4") &&
              !footerLine(screen).includes("/compact"),
          );
          writeFileSync(
            settingsPath,
            JSON.stringify({
              autoCompaction: { enabled: false, percentRemaining: 80 },
              unrelated: "preserved",
            }),
          );
          screens.externalOff = yield* command(
            "updated preference again",
            (screen) =>
              screen.includes("Budget response 5") &&
              footerLine(screen).includes("/compact"),
          );
          writeFileSync(settingsPath, malformed);
          screens.turnReadFailure = yield* command(
            "unreadable preference",
            (screen) =>
              screen.includes("settings could not be read") &&
              !footerLine(screen).includes("/compact"),
          );
          assert.equal(readFileSync(settingsPath, "utf8"), malformed);
          writeFileSync(
            settingsPath,
            JSON.stringify({
              autoCompaction: { enabled: false, percentRemaining: 80 },
              unrelated: "preserved",
            }),
          );
          screens.restored = yield* command("/auto-compact status", (screen) =>
            footerLine(screen).includes("/compact"),
          );
          const afterResize = terminalProcess.sequence;
          terminalProcess.resize(58, 30);
          screens.capacityOnly = yield* Effect.promise(() =>
            terminalProcess.waitForScreen(
              (screen) => /ctx 5% \(1\.05M\)/u.test(footerLine(screen)),
              { signal: t.signal, after: afterResize },
            ),
          );
          const beforeNarrow = terminalProcess.sequence;
          terminalProcess.resize(34, 30);
          screens.percentageOnly = yield* Effect.promise(() =>
            terminalProcess.waitForScreen(
              (screen) =>
                /ctx 5% · \/compact/u.test(footerLine(screen)) &&
                !footerLine(screen).includes("1.05M"),
              { signal: t.signal, after: beforeNarrow },
            ),
          );
          assert.ok(
            screens.percentageOnly
              .split("\n")
              .every((line) => [...line].length <= 34),
          );
          assert.deepEqual(faults, []);
          assert.equal(
            requestCount,
            6,
            "Settings commands, model selection, and reload must not start model requests",
          );
          assert.deepEqual(
            yield* Effect.promise(() => terminalProcess.close()),
            { code: 0, forced: false },
          );
        });
        const outcome = yield* Effect.exit(scenario);
        if (Exit.isFailure(outcome)) {
          failure = Cause.squash(outcome.cause);
        }
        if (terminal) {
          const currentTerminal = terminal;
          const closeOutcome = yield* Effect.exit(
            Effect.gen(function* () {
              const result = yield* Effect.promise(() =>
                currentTerminal.close(),
              );
              if (result.code !== 0 || result.forced || result.failure)
                cleanupFailures.push(
                  new Error(
                    `Footer terminal cleanup: ${JSON.stringify(result)}`,
                  ),
                );
            }),
          );
          if (Exit.isFailure(closeOutcome)) {
            cleanupFailures.push(Cause.squash(closeOutcome.cause));
          }
        }
        if (server.listening) {
          const serverCloseOutcome = yield* Effect.exit(
            Effect.promise(
              () =>
                new Promise<void>((resolve, reject) => {
                  server.close((error) => (error ? reject(error) : resolve()));
                  server.closeAllConnections();
                }),
            ),
          );
          if (Exit.isFailure(serverCloseOutcome)) {
            cleanupFailures.push(Cause.squash(serverCloseOutcome.cause));
          }
        }
        if (
          failure !== undefined ||
          cleanupFailures.length > 0 ||
          faults.length > 0
        ) {
          throwScenarioFailure({
            directory,
            message: "Footer TUI scenario failed",
            errors: [
              ...(failure === undefined ? [] : [failure]),
              ...cleanupFailures,
              ...faults.map((fault) => new Error(fault)),
            ],
            diagnostics: JSON.stringify({
              directory,
              platform: process.platform,
              node: process.version,
              pi: piVersion,
              faults,
              requestCount,
              terminal: terminal?.diagnostics(),
              screens,
            }),
          });
        }
        yield* Effect.promise(() => removeDirectoryEventually(directory));
      }),
    ),
);

type FooterRecord = Record<string, unknown>;

type FooterFamily = {
  name: string;
  directory: string;
  project: string;
  agent: string;
  temporary: string;
  session: string;
  env: NodeJS.ProcessEnv;
};

function isFooterRecord(value: unknown): value is FooterRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function createFooterFamily(name: string): FooterFamily {
  const parent = os.tmpdir();
  const directory = mkdtempSync(path.join(parent, `.killeros-footer-${name}-`));
  const project = path.join(directory, "project");
  const agent = path.join(directory, "agent");
  const temporary = path.join(directory, "tmp");
  const sessions = path.join(directory, "sessions");
  for (const folder of [project, agent, temporary, sessions]) mkdirSync(folder);
  const env: NodeJS.ProcessEnv = {
    HOME: directory,
    USERPROFILE: directory,
    APPDATA: path.join(directory, "appdata"),
    LOCALAPPDATA: path.join(directory, "localappdata"),
    TEMP: temporary,
    TMP: temporary,
    PATH: process.env.PATH ?? "",
    PI_CODING_AGENT_DIR: agent,
    PI_OFFLINE: "1",
    PI_SKIP_VERSION_CHECK: "1",
    PI_TELEMETRY: "0",
    TERM: "xterm-256color",
    COLORTERM: "truecolor",
  };
  for (const key of ["SystemRoot", "WINDIR", "ComSpec", "PATHEXT"]) {
    const value = Object.entries(process.env).find(
      ([entry]) => entry.toLowerCase() === key.toLowerCase(),
    )?.[1];
    if (value !== undefined) env[key] = value;
  }
  return {
    name,
    directory,
    project,
    agent,
    temporary,
    session: path.join(sessions, "footer.jsonl"),
    env,
  };
}

function writeFooterSettings(
  agent: string,
  options: { completionSound?: boolean; keepRecentTokens?: number } = {},
): void {
  writeFileSync(
    path.join(agent, "settings.json"),
    JSON.stringify({
      tuiMode: "fullscreen",
      cacheWarming: "off",
      compaction: {
        enabled: false,
        ...(options.keepRecentTokens === undefined
          ? {}
          : { keepRecentTokens: options.keepRecentTokens }),
      },
      retry: { enabled: false },
      defaultThinkingLevel: "off",
    }),
    "utf8",
  );
  writeFileSync(
    path.join(agent, "killeros.json"),
    JSON.stringify({
      autoCompaction: { enabled: false, percentRemaining: 15 },
      completionSound: options.completionSound ?? false,
    }),
    "utf8",
  );
}

function writeFooterLocalModels(agent: string, port: number): void {
  const cost = {
    input: 1_000_000,
    output: 1_000_000,
    cacheRead: 0,
    cacheWrite: 0,
  };
  writeFileSync(
    path.join(agent, "models.json"),
    JSON.stringify({
      providers: {
        "footer-local": {
          baseUrl: `http://127.0.0.1:${port}/v1`,
          api: "openai-completions",
          apiKey: "footer-local-fixture-only",
          models: [
            {
              id: "local",
              name: "footer local",
              reasoning: false,
              input: ["text"],
              contextWindow: 1_000_000,
              maxTokens: 2_000,
              cost,
            },
          ],
        },
      },
    }),
    "utf8",
  );
}

function footerUsage(cost: number): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
  };
}

function footerSavedCompactionCount(sessionFile: string): number {
  return SessionManager.open(sessionFile)
    .getEntries()
    .filter((entry) => entry.type === "compaction").length;
}

function footerLastCompactionEntryId(sessionFile: string): string | undefined {
  return SessionManager.open(sessionFile)
    .getEntries()
    .filter((entry) => entry.type === "compaction")
    .at(-1)?.id;
}

function footerSavedBranchSummaryCount(sessionFile: string): number {
  return SessionManager.open(sessionFile)
    .getEntries()
    .filter((entry) => entry.type === "branch_summary").length;
}

class FooterFixtureProvider {
  readonly requests: FooterRecord[] = [];
  readonly errors: unknown[] = [];
  private readonly server = createServer((request, response) => {
    void Effect.runPromise(this.respond(request, response));
  });

  private readonly readTarget: string;
  private readonly firstResponse: Promise<void>;
  readonly releaseFirstResponse: () => void;

  constructor(readTarget: string) {
    this.readTarget = readTarget;
    let release: (() => void) | undefined;
    this.firstResponse = new Promise<void>((resolve) => {
      release = resolve;
    });
    assert.ok(release);
    this.releaseFirstResponse = release;
    this.server.requestTimeout = 15_000;
    this.server.headersTimeout = 5_000;
  }

  listen(): Effect.Effect<number> {
    const server = this.server;
    return Effect.gen(function* () {
      return yield* Effect.promise(
        () =>
          new Promise<number>((resolve, reject) => {
            server.once("error", reject);
            server.listen(0, "127.0.0.1", () => {
              const address = server.address();
              if (address && typeof address !== "string") resolve(address.port);
              else
                reject(
                  new Error("Footer fixture provider did not bind a TCP port"),
                );
            });
          }),
      );
    });
  }

  close(): Effect.Effect<void> {
    const server = this.server;
    const releaseFirstResponse = this.releaseFirstResponse;
    return Effect.gen(function* () {
      releaseFirstResponse();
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

  private respond(
    request: import("node:http").IncomingMessage,
    response: import("node:http").ServerResponse,
  ): Effect.Effect<void> {
    const requests = this.requests;
    const errors = this.errors;
    const readTarget = this.readTarget;
    const firstResponse = this.firstResponse;
    return Effect.gen(function* () {
      const outcome = yield* Effect.exit(
        Effect.gen(function* () {
          const chunks: Buffer[] = [];
          let size = 0;
          yield* Effect.promise(async () => {
            for await (const chunk of request) {
              assert.ok(chunk instanceof Uint8Array);
              size += chunk.length;
              assert.ok(
                size < 1_048_576,
                "Footer provider request exceeded its bounded body",
              );
              chunks.push(Buffer.from(chunk));
            }
          });
          assert.equal(request.url, "/v1/chat/completions");
          assert.equal(request.method, "POST");
          const body: unknown = JSON.parse(
            Buffer.concat(chunks).toString("utf8"),
          );
          assert.ok(isFooterRecord(body));
          requests.push(body);
          const ordinal = requests.length;
          assert.ok(
            ordinal <= 6,
            `Unexpected footer provider request ${ordinal}`,
          );
          assert.equal(body.model, "local");
          if (ordinal === 1) yield* Effect.promise(() => firstResponse);
          if (response.destroyed) return;

          const common = {
            id: `footer-fixture-${ordinal}`,
            model: "local",
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          };
          const payload =
            ordinal === 1
              ? {
                  ...common,
                  choices: [
                    {
                      index: 0,
                      delta: {
                        tool_calls: [
                          {
                            index: 0,
                            id: "footer-read-call",
                            type: "function",
                            function: {
                              name: "read",
                              arguments: JSON.stringify({
                                path: readTarget,
                              }),
                            },
                          },
                        ],
                      },
                      finish_reason: "tool_calls",
                    },
                  ],
                }
              : {
                  ...common,
                  choices: [
                    {
                      index: 0,
                      delta: {
                        content:
                          ordinal === 2
                            ? "Footer request settled"
                            : ordinal === 3
                              ? "Footer history summary"
                              : ordinal === 6
                                ? "Footer tree summary"
                                : "Footer turn-prefix summary",
                      },
                      finish_reason: "stop",
                    },
                  ],
                };
          response.writeHead(200, {
            "content-type": "text/event-stream",
            connection: "close",
          });
          response.end(`data: ${JSON.stringify(payload)}\n\ndata: [DONE]\n\n`);
        }),
      );
      if (Exit.isFailure(outcome)) {
        errors.push(Cause.squash(outcome.cause));
        if (!response.destroyed && !response.writableEnded) {
          response.writeHead(500, { connection: "close" });
          response.end("Footer fixture rejected request");
        }
      }
    });
  }
}

function writeFooterMetadataExtension(
  extensionPath: string,
  port: number,
  unsafeProvider: string,
  unsafeModelId: string,
): void {
  const source = `import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";

export default function (pi) {
const openai = openaiProvider();
const response = openai.getModels().find((model) => model.api === "openai-responses");
if (!response) throw new Error("Pi's native OpenAI Responses model is unavailable");
const { baseUrl: _baseUrl, contextWindow: _contextWindow, ...withoutEndpointAndCapacity } = response;
const nativeModels = [
  { ...response, id: "gpt-6.1-sol", name: "gpt-6.1-sol", baseUrl: "https://api.openai.com/v1", contextWindow: 1050000 },
  { ...response, id: "gpt-5.6-sol", name: "gpt-5.6-sol", baseUrl: "https://api.openai.com/v1/", contextWindow: 1050000 },
  { ...response, id: "invalid-host", name: "invalid-host", baseUrl: "https://example.invalid/v1" },
  { ...response, id: "completions-api", name: "completions-api", api: "openai-completions" },
  { ...response, id: "virtual-api", name: "virtual-api", api: "virtual" },
  { ...withoutEndpointAndCapacity, id: "no-endpoint", name: "no-endpoint" },
];
pi.registerProvider({ ...openai, getModels: () => nativeModels });

const codex = openaiCodexProvider();
const codexModel = codex.getModels()[0];
if (!codexModel) throw new Error("Pi's native Codex model is unavailable");
pi.registerProvider({ ...codex, getModels: () => [{ ...codexModel, id: "codex-footer", name: "codex-footer", contextWindow: 1000000 }] });

const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const simpleModel = (id, name, contextWindow) => ({ id, name, reasoning: false, input: ["text"],
  ...(contextWindow === "missing" ? {} : { contextWindow }), maxTokens: 2000, cost });
pi.registerProvider("footer-context", {
  baseUrl: "http://127.0.0.1:${port}/metadata/v1", api: "openai-completions", apiKey: "footer-metadata-fixture-only",
  models: [
    simpleModel("context-valid", "context valid", 200000),
    simpleModel("context-missing", "context missing", "missing"),
    simpleModel("context-zero", "context zero", 0),
    simpleModel("context-negative", "context negative", -1),
    simpleModel("context-nan", "context NaN", Number.NaN),
    simpleModel("context-infinite", "context infinite", Number.POSITIVE_INFINITY),
  ],
});
pi.registerProvider("azure", {
  baseUrl: "https://api.openai.com/v1", api: "openai-responses", apiKey: "footer-azure-fixture-only",
  models: [{ id: "azure-footer", name: "azure-footer", reasoning: false, input: ["text"], contextWindow: 1000000,
    maxTokens: 2000, cost }],
});
pi.registerProvider("anthropic", {
  baseUrl: "https://api.openai.com/v1", api: "openai-responses", apiKey: "footer-anthropic-fixture-only",
  models: [{ id: "anthropic-footer", name: "anthropic-footer", reasoning: false, input: ["text"], contextWindow: 1000000,
    maxTokens: 2000, cost }],
});
pi.registerProvider(${JSON.stringify(unsafeProvider)}, {
  baseUrl: "http://127.0.0.1:1/controls", api: "openai-completions", apiKey: "footer-controls-fixture-only",
  models: [{ id: ${JSON.stringify(unsafeModelId)}, name: "\\u001b]2;owned\\u0007\\u001b[31m\\u001b[0m", reasoning: false,
    input: ["text"], contextWindow: 1000000, maxTokens: 2000, cost }],
});
for (const id of ["constructor", "__proto__"]) pi.registerProvider(id, {
  baseUrl: "http://127.0.0.1:1/controls", api: "openai-completions", apiKey: "footer-controls-fixture-only",
  models: [simpleModel("inherited-" + id, "inherited-" + id, 1000000)],
});
pi.registerCommand("footer-controls", {
  description: "Select the control-character fixture through Pi's public model API",
  handler: async (_args, ctx) => {
    const model = ctx.modelRegistry.find(${JSON.stringify(unsafeProvider)}, ${JSON.stringify(unsafeModelId)});
    if (!model || !await pi.setModel(model)) throw new Error("Pi rejected the control-character fixture model");
    ctx.ui.notify("Footer controls selected", "info");
  },
});
pi.registerCommand("footer-model", {
  description: "Report the current native model metadata",
  handler: async (_args, ctx) => {
    const model = ctx.model;
    if (!model) throw new Error("No current model");
    ctx.ui.notify(["footer-model", JSON.stringify(model.provider), JSON.stringify(model.id),
      JSON.stringify(model.api), JSON.stringify(model.baseUrl ?? null)].join(" "), "info");
  },
});
pi.registerCommand("footer-navigate", {
  description: "Navigate the real session tree with a native branch summary",
  handler: async (args, ctx) => {
    const targetId = args.trim();
    if (!targetId) throw new Error("footer-navigate requires an entry id");
    const result = await ctx.navigateTree(targetId, { summarize: true });
    if (result.cancelled) throw new Error("Pi cancelled footer tree navigation");
    ctx.ui.notify("Footer tree navigated", "info");
  },
});
pi.registerProvider("future_provider", {
  baseUrl: "http://127.0.0.1:1/controls", api: "openai-completions", apiKey: "footer-controls-fixture-only",
  models: [simpleModel("future-model", "future model", 1000000)],
});
pi.registerProvider("deepseek", {
  baseUrl: "http://127.0.0.1:1/controls", api: "openai-completions", apiKey: "footer-controls-fixture-only",
  models: [simpleModel("deepseek-v4-flash", "deepseek v4 flash", 1000000)],
});
}
`;
  writeFileSync(extensionPath, source, "utf8");
}

function footerCliArgs(
  family: FooterFamily,
  model: string,
  extensionPath?: string,
  options: { trusted?: boolean; tools?: string } = {},
): string[] {
  return [
    cliPath,
    "--model",
    model,
    "--thinking",
    "off",
    "--tools",
    options.tools ?? "read",
    "--session",
    family.session,
    "--offline",
    options.trusted === false ? "--no-approve" : "--approve",
    "--no-context-files",
    "--no-skills",
    "--no-prompt-templates",
    "--no-themes",
    "--no-mcp",
    "--no-extensions",
    "--extension",
    path.join(repositoryRoot, "Killeros.ts"),
    ...(extensionPath === undefined ? [] : ["--extension", extensionPath]),
  ];
}

function footerLine(screen: string): string {
  return (
    screen
      .split("\n")
      .filter((line) => /ctx (?:\d+|—)%/u.test(line))
      .at(-1) ?? ""
  );
}

const submitFooterText = Effect.fnUntraced(function* (
  terminal: PiTerminalProcess,
  text: string,
  signal: AbortSignal,
) {
  yield* Effect.promise(() => terminal.submitEditorText(text, { signal }));
});

const selectFooterModel = Effect.fnUntraced(function* (
  terminal: PiTerminalProcess,
  model: string,
  signal: AbortSignal,
  predicate: (screen: string) => boolean,
) {
  const after = terminal.sequence;
  yield* submitFooterText(terminal, `/model ${model}`, signal);
  // The first Enter may accept Pi's argument completion rather than run /model.
  terminal.write(enter);
  return yield* Effect.promise(() =>
    terminal.waitForScreen(predicate, { signal, after }),
  );
});

const runFooterPrompt = Effect.fnUntraced(function* (
  terminal: PiTerminalProcess,
  text: string,
  signal: AbortSignal,
  predicate: (screen: string) => boolean,
) {
  const after = terminal.sequence;
  yield* submitFooterText(terminal, text, signal);
  return yield* Effect.promise(() =>
    terminal.waitForScreen(predicate, {
      signal,
      after,
      timeoutMs: 60_000,
    }),
  );
});

const costAndPriority = "cost, context, goal, and priority";
for (const part of [costAndPriority, "model and fast mode"])
  test(
    `Footer preserves ${part} information across widths`,
    { timeout: 240_000 },
    (t: TestContext) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const family = createFooterFamily("information");
          const readTarget = path.join(family.project, "footer-read.txt");
          writeFileSync(readTarget, "real Pi read-tool content\n", "utf8");
          const provider = new FooterFixtureProvider(readTarget);
          const extensionPath = path.join(
            family.directory,
            "footer-metadata.ts",
          );
          const unsafeProvider =
            "future_\x1b]2;owned\x07\x1b[31mprivate\x1b[0m";
          const unsafeModelId = "Next\x1b]2;owned\x07\x1b[31m Model\x1b[0m";
          writeFooterMetadataExtension(
            extensionPath,
            1,
            unsafeProvider,
            unsafeModelId,
          );
          let terminal: PiTerminalProcess | undefined;
          let terminalClose:
            | Awaited<ReturnType<PiTerminalProcess["close"]>>
            | undefined;
          let failure: unknown;
          const cleanupFailures: unknown[] = [];
          const screens: Record<string, string> = {};
          let piLaunches = 0;
          let providerClosed = false;
          const scenario = Effect.gen(function* () {
            symlinkSync(
              path.join(repositoryRoot, "node_modules"),
              path.join(family.directory, "node_modules"),
              "junction",
            );
            const port = yield* provider.listen();
            writeFooterLocalModels(family.agent, port);
            writeFooterSettings(family.agent, { keepRecentTokens: 0 });
            writeFileSync(
              path.join(family.agent, "auth.json"),
              JSON.stringify({
                openai: {
                  type: "oauth",
                  access: "footer-openai-fixture-access",
                  refresh: "footer-openai-fixture-refresh",
                  expires: Date.now() + 3_600_000,
                  clientId: "footer-fixture",
                  scopes: ["openid"],
                },
                "openai-codex": {
                  type: "oauth",
                  access: "footer-codex-fixture-access",
                  refresh: "footer-codex-fixture-refresh",
                  expires: Date.now() + 3_600_000,
                  clientId: "footer-fixture",
                  scopes: ["chatgpt.tokens.use.direct"],
                },
              }),
              "utf8",
            );

            const session = SessionManager.create(
              family.project,
              path.dirname(family.session),
            );
            const seededAt = Date.now();
            const userEntry = session.appendMessage({
              role: "user",
              content: "Seeded footer cost history",
              timestamp: seededAt,
            });
            const seededAssistant: AssistantMessage = {
              role: "assistant",
              content: [
                {
                  type: "toolCall",
                  id: "footer-seeded-call",
                  name: "read",
                  arguments: { path: readTarget },
                },
              ],
              api: "openai-completions",
              provider: "footer-local",
              model: "local",
              usage: footerUsage(1),
              stopReason: "toolUse",
              timestamp: seededAt,
            };
            session.appendMessage(seededAssistant);
            const seededToolResult: ToolResultMessage = {
              role: "toolResult",
              toolCallId: "footer-seeded-call",
              toolName: "read",
              content: [{ type: "text", text: "Seeded footer tool result" }],
              usage: footerUsage(2),
              isError: false,
              timestamp: seededAt,
            };
            session.appendMessage(seededToolResult);
            session.appendCompaction(
              "Seeded compaction usage",
              userEntry,
              1,
              {},
              false,
              footerUsage(3),
            );
            session.branchWithSummary(
              userEntry,
              "Seeded branch summary usage",
              {},
              false,
              footerUsage(4),
            );
            session.appendUsage(
              "subagent",
              "footer-local",
              "local",
              footerUsage(5),
            );
            session.appendCustomEntry("killeros-goal", {
              version: 1,
              event: "set",
              state: {
                version: 1,
                revision: 1,
                objective: "Footer turn-limit fixture",
                status: "active",
                createdAt: seededAt,
                updatedAt: seededAt,
                activeMilliseconds: 0,
                activeStartedAt: seededAt,
                turns: 2,
                blockedAuditStartTurn: 0,
                baselineTokens: 0,
                maxTurns: 8,
                turnPhase: "ready",
              },
            });
            const sessionFile = session.getSessionFile();
            assert.ok(sessionFile);
            family.session = sessionFile;

            const terminalProcess = new PiTerminalProcess({
              file: nodeExecutable(),
              args: footerCliArgs(family, "footer-local/local", extensionPath, {
                tools: "read,killeros_goal_update",
              }),
              cwd: family.project,
              env: family.env,
              cols: 120,
              rows: 34,
            });
            terminal = terminalProcess;
            piLaunches += 1;
            screens.startup = yield* Effect.promise(() =>
              terminalProcess.waitForScreen(
                (screen) =>
                  screen.includes("footer local") &&
                  screen.includes("/goal active · 3/8") &&
                  footerLine(screen) !== "",
                { signal: t.signal },
              ),
            );
            assert.match(footerLine(screens.startup), /1M/u);
            assert.match(
              screens.startup,
              /\$15\.00/u,
              "Assistant, tool, compaction, branch-summary, and extension usage history all contributes cost",
            );
            assert.match(
              screens.startup,
              /\/goal active · 3\/8/u,
              "A restored active goal displays its compact turn limit",
            );

            for (const width of [64, 40, 26]) {
              const after = terminalProcess.sequence;
              terminalProcess.resize(width, 34);
              screens[`active-goal-width-${width}`] = yield* Effect.promise(
                () =>
                  terminalProcess.waitForScreen(
                    (screen) =>
                      screen.split("\n").includes("─".repeat(width)) &&
                      screen.includes("/goal active · 3/8"),
                    { signal: t.signal, after },
                  ),
              );
              assert.match(
                screens[`active-goal-width-${width}`] ?? "",
                /\/goal active · 3\/8/u,
                `The restored active goal keeps its turn limit at width ${width}`,
              );
            }
            const restoreWide = terminalProcess.sequence;
            terminalProcess.resize(120, 34);
            yield* Effect.promise(() =>
              terminalProcess.waitForScreen(
                (screen) =>
                  screen.split("\n").includes("─".repeat(120)) &&
                  screen.includes("/goal active · 3/8"),
                { signal: t.signal, after: restoreWide },
              ),
            );

            const beforeRestoredReply = terminalProcess.sequence;
            provider.releaseFirstResponse();
            screens.prompt = yield* Effect.promise(() =>
              terminalProcess.waitForScreen(
                (screen) =>
                  screen.includes("Footer request settled") &&
                  /\$19\.00/u.test(footerLine(screen)) &&
                  screen.includes("/goal paused"),
                {
                  signal: t.signal,
                  after: beforeRestoredReply,
                  timeoutMs: 60_000,
                },
              ),
            );
            assert.equal(
              provider.requests.length,
              2,
              "The tool call and its assistant follow-up use exactly two model requests",
            );
            const firstRequest = provider.requests[0];
            const secondRequest = provider.requests[1];
            assert.ok(firstRequest && secondRequest);
            assert.equal(firstRequest.model, "local");
            assert.equal(secondRequest.model, "local");
            assert.match(
              JSON.stringify(firstRequest.tools),
              /read/u,
              "The real request declares Pi's read tool",
            );
            assert.match(
              JSON.stringify(secondRequest.messages),
              /real Pi read-tool content/u,
              "The continuation includes the public tool result",
            );
            assert.match(
              screens.prompt,
              /\$19\.00/u,
              "Settled assistant usage refreshes the displayed cost after session content changes",
            );

            const beforeCompact = terminalProcess.sequence;
            yield* submitFooterText(terminalProcess, "/compact", t.signal);
            let savedCompactionCount = 0;
            screens.compaction = yield* Effect.promise(() =>
              terminalProcess.waitForScreen(
                (screen) => {
                  savedCompactionCount =
                    footerSavedCompactionCount(sessionFile);
                  return (
                    savedCompactionCount === 2 &&
                    /\$23\.00/u.test(footerLine(screen))
                  );
                },
                { signal: t.signal, after: beforeCompact, timeoutMs: 60_000 },
              ),
            );
            assert.equal(
              savedCompactionCount,
              2,
              "Pi saved a second public session compaction entry",
            );
            assert.match(
              footerLine(screens.compaction),
              /\$23\.00/u,
              "Compaction refreshes the current footer cost independently of transcript history",
            );
            assert.equal(
              provider.requests.length,
              4,
              "Split-turn manual compaction makes one history and one turn-prefix request",
            );
            const historySummaryRequest = provider.requests[2];
            const turnPrefixRequest = provider.requests[3];
            assert.ok(historySummaryRequest && turnPrefixRequest);
            assert.equal(historySummaryRequest.model, "local");
            assert.equal(turnPrefixRequest.model, "local");
            assert.notDeepEqual(
              historySummaryRequest.messages,
              turnPrefixRequest.messages,
              "Pi sends distinct public requests for history and turn-prefix summaries",
            );
            if (part !== costAndPriority) {
              const settledRequests = provider.requests.length;
              const beforeFastResize = terminalProcess.sequence;
              terminalProcess.resize(120, 34);
              yield* Effect.promise(() =>
                terminalProcess.waitForScreen(
                  (screen) => screen.split("\n").includes("─".repeat(120)),
                  { signal: t.signal, after: beforeFastResize },
                ),
              );
              const initiallyDisabled = yield* selectFooterModel(
                terminalProcess,
                "openai/gpt-6.1-sol",
                t.signal,
                (screen) => footerLine(screen).includes("gpt-6.1-sol"),
              );
              assert.doesNotMatch(footerLine(initiallyDisabled), /\bfast\b/u);
              const initialNarrow = terminalProcess.sequence;
              terminalProcess.resize(26, 34);
              const initiallyDisabledNarrow = yield* Effect.promise(() =>
                terminalProcess.waitForScreen(
                  (screen) =>
                    screen.split("\n").includes("─".repeat(26)) &&
                    footerLine(screen) !== "",
                  { signal: t.signal, after: initialNarrow },
                ),
              );
              assert.doesNotMatch(
                footerLine(initiallyDisabledNarrow),
                /\bfast\b/u,
              );
              terminalProcess.resize(120, 34);
              yield* Effect.promise(() =>
                terminalProcess.waitForScreen(
                  (screen) => screen.split("\n").includes("─".repeat(120)),
                  { signal: t.signal },
                ),
              );
              const fastOn = terminalProcess.sequence;
              yield* submitFooterText(terminalProcess, "/codex-fast", t.signal);
              screens.fastOn = yield* Effect.promise(() =>
                terminalProcess.waitForScreen(
                  (screen) => screen.includes("Fast enabled"),
                  { signal: t.signal, after: fastOn },
                ),
              );
              const fastModels = [
                {
                  provider: "openai",
                  id: "gpt-6.1-sol",
                  label: "gpt-6.1-sol",
                  api: "openai-responses",
                  baseUrl: "https://api.openai.com/v1",
                  eligible: true,
                },
                {
                  provider: "openai",
                  id: "gpt-5.6-sol",
                  label: "gpt-5.6-sol",
                  api: "openai-responses",
                  baseUrl: "https://api.openai.com/v1/",
                  eligible: true,
                },
                {
                  provider: "openai-codex",
                  id: "codex-footer",
                  label: "codex-footer",
                  api: "openai-codex-responses",
                  baseUrl: "https://chatgpt.com/backend-api",
                  eligible: true,
                },
                {
                  provider: "azure",
                  id: "azure-footer",
                  label: "azure-footer",
                  api: "openai-responses",
                  baseUrl: "https://api.openai.com/v1",
                  eligible: false,
                },
                {
                  provider: "anthropic",
                  id: "anthropic-footer",
                  label: "anthropic-footer",
                  api: "openai-responses",
                  baseUrl: "https://api.openai.com/v1",
                  eligible: false,
                },
                {
                  provider: "openai",
                  id: "completions-api",
                  label: "completions-api",
                  api: "openai-completions",
                  baseUrl: "https://api.openai.com/v1",
                  eligible: false,
                },
                {
                  provider: "openai",
                  id: "virtual-api",
                  label: "virtual-api",
                  api: "virtual",
                  baseUrl: "https://api.openai.com/v1",
                  eligible: false,
                },
                {
                  provider: "openai",
                  id: "invalid-host",
                  label: "invalid-host",
                  api: "openai-responses",
                  baseUrl: "https://example.invalid/v1",
                  eligible: false,
                },
                {
                  provider: "openai",
                  id: "no-endpoint",
                  label: "no-endpoint",
                  api: "openai-responses",
                  baseUrl: null,
                  eligible: false,
                },
              ] as const;
              for (const item of fastModels) {
                terminalProcess.resize(120, 34);
                yield* Effect.promise(() =>
                  terminalProcess.waitForScreen(
                    (screen) => screen.split("\n").includes("─".repeat(120)),
                    { signal: t.signal },
                  ),
                );
                yield* selectFooterModel(
                  terminalProcess,
                  `${item.provider}/${item.id}`,
                  t.signal,
                  (screen) =>
                    footerLine(screen) !== "" &&
                    footerLine(screen).includes(item.label),
                );
                const marker = [
                  "footer-model",
                  JSON.stringify(item.provider),
                  JSON.stringify(item.id),
                  JSON.stringify(item.api),
                  JSON.stringify(item.baseUrl),
                ].join(" ");
                const selected = yield* runFooterPrompt(
                  terminalProcess,
                  "/footer-model",
                  t.signal,
                  (screen) =>
                    footerLine(screen).includes(item.label) &&
                    screen.includes(marker),
                );
                screens[`fast-wide-${item.id}`] = selected;
                assert.equal(
                  /\bfast\b/u.test(footerLine(selected)),
                  item.eligible,
                  `${item.provider}/${item.id} ${item.api}/${item.baseUrl} fast label at width 120`,
                );
                if (item.eligible)
                  assert.ok(
                    footerLine(selected).includes(`${item.label} fast openai`),
                    `${item.provider}/${item.id} renders the full eligible label`,
                  );
                if (item.eligible)
                  assert.ok(
                    footerRawOutput(terminalProcess).includes(
                      `${item.label} fast \x1b[2mopenai`,
                    ),
                    "The fast label shares the native model text style before the dim provider",
                  );
                const beforeNarrow = terminalProcess.sequence;
                terminalProcess.resize(26, 34);
                screens[`fast-narrow-${item.id}`] = yield* Effect.promise(() =>
                  terminalProcess.waitForScreen(
                    (screen) =>
                      screen.split("\n").includes("─".repeat(26)) &&
                      footerLine(screen).includes(item.label) &&
                      /\bfast\b/u.test(footerLine(screen)) === item.eligible,
                    { signal: t.signal, after: beforeNarrow },
                  ),
                );
                assert.equal(
                  /\bfast\b/u.test(
                    footerLine(screens[`fast-narrow-${item.id}`] ?? ""),
                  ),
                  item.eligible,
                  `${item.provider}/${item.id} ${item.api}/${item.baseUrl} fast label at width 26`,
                );
                if (item.eligible)
                  assert.ok(
                    footerLine(
                      screens[`fast-narrow-${item.id}`] ?? "",
                    ).includes(`${item.label} fast`),
                  );
                assert.doesNotMatch(
                  footerLine(screens[`fast-narrow-${item.id}`] ?? ""),
                  /openai/u,
                );
                terminalProcess.resize(120, 34);
                yield* Effect.promise(() =>
                  terminalProcess.waitForScreen(
                    (screen) => screen.split("\n").includes("─".repeat(120)),
                    { signal: t.signal },
                  ),
                );
                const beforeOff = terminalProcess.sequence;
                yield* submitFooterText(
                  terminalProcess,
                  "/codex-fast",
                  t.signal,
                );
                const offWide = yield* Effect.promise(() =>
                  terminalProcess.waitForScreen(
                    (screen) =>
                      screen.includes("Fast disabled") &&
                      footerLine(screen).includes(item.label) &&
                      !/\bfast\b/u.test(footerLine(screen)),
                    { signal: t.signal, after: beforeOff },
                  ),
                );
                assert.doesNotMatch(
                  footerLine(offWide),
                  /\bfast\b/u,
                  `${item.id} disabled at width 120`,
                );
                const beforeOffNarrow = terminalProcess.sequence;
                terminalProcess.resize(26, 34);
                const offNarrow = yield* Effect.promise(() =>
                  terminalProcess.waitForScreen(
                    (screen) =>
                      screen.split("\n").includes("─".repeat(26)) &&
                      footerLine(screen) !== "",
                    { signal: t.signal, after: beforeOffNarrow },
                  ),
                );
                assert.doesNotMatch(
                  footerLine(offNarrow),
                  /\bfast\b/u,
                  `${item.id} disabled at width 26`,
                );
                terminalProcess.resize(120, 34);
                yield* Effect.promise(() =>
                  terminalProcess.waitForScreen(
                    (screen) => screen.split("\n").includes("─".repeat(120)),
                    { signal: t.signal },
                  ),
                );
                const beforeOn = terminalProcess.sequence;
                yield* submitFooterText(
                  terminalProcess,
                  "/codex-fast",
                  t.signal,
                );
                yield* Effect.promise(() =>
                  terminalProcess.waitForScreen(
                    (screen) => screen.includes("Fast enabled"),
                    { signal: t.signal, after: beforeOn },
                  ),
                );
                assert.equal(
                  provider.requests.length,
                  settledRequests,
                  "Changing model metadata and fast preference starts no provider request",
                );
              }
              const beforeControlsResize = terminalProcess.sequence;
              terminalProcess.resize(120, 34);
              yield* Effect.promise(() =>
                terminalProcess.waitForScreen(
                  (screen) => screen.split("\n").includes("─".repeat(120)),
                  { signal: t.signal, after: beforeControlsResize },
                ),
              );
              const fastOff = terminalProcess.sequence;
              yield* submitFooterText(terminalProcess, "/codex-fast", t.signal);
              screens.fastOff = yield* Effect.promise(() =>
                terminalProcess.waitForScreen(
                  (screen) => screen.includes("Fast disabled"),
                  { signal: t.signal, after: fastOff },
                ),
              );
              const disabled = yield* selectFooterModel(
                terminalProcess,
                "openai/gpt-6.1-sol",
                t.signal,
                (screen) => footerLine(screen).includes("gpt-6.1-sol"),
              );
              assert.doesNotMatch(footerLine(disabled), /\bfast\b/u);

              const calibratedModels = [
                {
                  provider: unsafeProvider,
                  id: unsafeModelId,
                  label: "next model future private",
                },
                {
                  provider: "future_provider",
                  id: "future-model",
                  label: "future-model future provider",
                },
                {
                  provider: "constructor",
                  id: "inherited-constructor",
                  label: "inherited-constructor constructor",
                },
                {
                  provider: "__proto__",
                  id: "inherited-__proto__",
                  label: "inherited-__proto__ proto",
                },
                {
                  provider: "deepseek",
                  id: "deepseek-v4-flash",
                  label: "deepseek-v4-flash deepseek",
                },
              ] as const;
              for (const item of calibratedModels) {
                let selected: string;
                if (item.provider === unsafeProvider) {
                  selected = yield* runFooterPrompt(
                    terminalProcess,
                    "/footer-controls",
                    t.signal,
                    (screen) =>
                      screen.includes("Footer controls selected") &&
                      footerLine(screen).includes(item.label),
                  );
                } else {
                  selected = yield* selectFooterModel(
                    terminalProcess,
                    `${item.provider}/${item.id}`,
                    t.signal,
                    (screen) => footerLine(screen).includes(item.label),
                  );
                }
                assert.ok(
                  footerLine(selected).includes(item.label),
                  `${item.provider}/${item.id} renders its sanitized label`,
                );
              }
              assert.equal(
                provider.requests.length,
                settledRequests,
                "Display calibration selections start no provider request",
              );

              const contextModels = [
                { id: "context-valid", expected: /200K/u },
                { id: "context-missing", expected: /ctx —%/u },
                { id: "context-zero", expected: /ctx —%/u },
                { id: "context-negative", expected: /ctx —%/u },
                { id: "context-nan", expected: /ctx —%/u },
                { id: "context-infinite", expected: /ctx —%/u },
              ] as const;
              for (const item of contextModels) {
                screens[`context-${item.id}`] = yield* selectFooterModel(
                  terminalProcess,
                  `footer-context/${item.id}`,
                  t.signal,
                  (screen) => footerLine(screen).includes(item.id),
                );
                assert.match(
                  footerLine(screens[`context-${item.id}`] ?? ""),
                  item.expected,
                  `${item.id} context capacity`,
                );
                if (item.id !== "context-valid") {
                  assert.doesNotMatch(
                    footerLine(screens[`context-${item.id}`] ?? ""),
                    /\/compact/u,
                  );
                  assert.doesNotMatch(
                    footerLine(screens[`context-${item.id}`] ?? ""),
                    /\(/u,
                    `${item.id} must not render a full detail parenthetical`,
                  );
                  assert.doesNotMatch(
                    footerLine(screens[`context-${item.id}`] ?? ""),
                    /\b\d+(?:\.\d+)?[KM]\b/u,
                    `${item.id} must not render formatted capacity tokens`,
                  );
                }
                assert.equal(
                  provider.requests.length,
                  settledRequests,
                  "Context metadata selection starts no provider request",
                );
              }
            }
            if (part === costAndPriority) {
              yield* selectFooterModel(
                terminalProcess,
                "footer-local/local",
                t.signal,
                (screen) => footerLine(screen).includes("1M"),
              );
              yield* runFooterPrompt(
                terminalProcess,
                "Restore measured context after compaction",
                t.signal,
                (screen) => /ctx \d+% \(/u.test(footerLine(screen)),
              );
              assert.equal(
                provider.requests.length,
                5,
                "One ordinary request restores post-compaction context telemetry",
              );
              terminalProcess.resize(120, 34);
              const wideAnchor = yield* Effect.promise(() =>
                terminalProcess.waitForScreen(
                  (screen) =>
                    /ctx \d+% \([^()]+\/[^()]+\)/u.test(footerLine(screen)),
                  { signal: t.signal },
                ),
              );
              const wideMeta = footerLine(wideAnchor);
              const percentTokenMatch = wideMeta.match(/ctx \d+%/u);
              const ctxDetailMatch = wideMeta.match(
                /ctx \d+% \([^()]+\/[^()]+\)/u,
              );
              assert.ok(
                percentTokenMatch && ctxDetailMatch,
                "The wide footer anchor rendered full and percentage context tokens",
              );
              const ctxDetail = ctxDetailMatch[0];
              const widening = ["$"];
              const shown = new Set<string>();
              // ConPTY clamps its physical size to at least two columns.
              for (let width = 2; width <= 180; width += 1) {
                const after = terminalProcess.sequence;
                terminalProcess.resize(width, 34);
                const screen: string = yield* Effect.promise(() =>
                  terminalProcess.waitForScreen(
                    (value) => value.split("\n").includes("─".repeat(width)),
                    { signal: t.signal, after },
                  ),
                );
                const lines: string[] = screen.split("\n");
                assert.ok(
                  lines.every((line: string) => visibleWidth(line) <= width),
                  `screen clips to ${width} cells`,
                );
                const borderIndex = lines.lastIndexOf("─".repeat(width));
                const metaRow = lines[borderIndex + 1] ?? "";
                for (const token of widening) {
                  if (metaRow.includes(token)) shown.add(token);
                  else
                    assert.ok(
                      !shown.has(token),
                      `${token} stays visible at width ${width} once a narrower footer showed it`,
                    );
                }
                if (width === 120)
                  assert.ok(
                    metaRow.includes(ctxDetail) && metaRow.includes("$"),
                    "A wide footer shows full context detail and session cost",
                  );
                if (width >= 18)
                  assert.ok(
                    metaRow.includes("local"),
                    `the essential model label survives at width ${width}`,
                  );
                if (width >= 12)
                  assert.match(
                    metaRow,
                    /ctx \d+%/u,
                    `the context percentage survives at width ${width}`,
                  );
              }
              assert.equal(
                provider.requests.length,
                5,
                "Footer redraws across priority widths start no request",
              );
              const treeTarget = footerLastCompactionEntryId(sessionFile);
              assert.ok(
                treeTarget,
                "The footer session has a saved compaction entry to navigate to",
              );
              const beforeTree = terminalProcess.sequence;
              yield* submitFooterText(
                terminalProcess,
                `/footer-navigate ${treeTarget}`,
                t.signal,
              );
              screens.tree = yield* Effect.promise(() =>
                terminalProcess.waitForScreen(
                  (screen) =>
                    screen.includes("Footer tree navigated") &&
                    /\$27\.00/u.test(footerLine(screen)),
                  { signal: t.signal, after: beforeTree, timeoutMs: 60_000 },
                ),
              );
              assert.match(
                footerLine(screens.tree),
                /\$27\.00/u,
                "Native tree navigation refreshes session cost from the saved branch-summary usage",
              );
              assert.equal(
                provider.requests.length,
                6,
                "Native tree navigation makes one branch-summary request",
              );
              const treeSummaryRequest = provider.requests[5];
              assert.ok(treeSummaryRequest);
              assert.equal(treeSummaryRequest.model, "local");
              assert.equal(
                footerSavedBranchSummaryCount(sessionFile),
                2,
                "Native tree navigation saves a second public branch-summary entry",
              );
            }
            assert.deepEqual(provider.errors, []);
            terminalClose = yield* Effect.promise(() =>
              terminalProcess.close(),
            );
            assert.deepEqual(terminalClose, { code: 0, forced: false });
          });
          const outcome = yield* Effect.exit(scenario);
          if (Exit.isFailure(outcome)) {
            failure = Cause.squash(outcome.cause);
          }
          if (terminal) {
            const currentTerminal = terminal;
            const closeOutcome = yield* Effect.exit(
              Effect.gen(function* () {
                const result = yield* Effect.promise(() =>
                  currentTerminal.close(),
                );
                terminalClose = result;
                if (result.code !== 0 || result.forced || result.failure)
                  cleanupFailures.push(
                    new Error(
                      `Footer information terminal cleanup: ${JSON.stringify(result)}`,
                    ),
                  );
              }),
            );
            if (Exit.isFailure(closeOutcome)) {
              cleanupFailures.push(Cause.squash(closeOutcome.cause));
            }
          }
          const providerCloseOutcome = yield* Effect.exit(
            Effect.gen(function* () {
              yield* provider.close();
              providerClosed = true;
            }),
          );
          if (Exit.isFailure(providerCloseOutcome)) {
            cleanupFailures.push(Cause.squash(providerCloseOutcome.cause));
          }
          if (
            failure !== undefined ||
            cleanupFailures.length > 0 ||
            provider.errors.length > 0
          ) {
            throwScenarioFailure({
              directory: family.directory,
              message: "Footer information E2E failed",
              errors: [
                ...(failure === undefined ? [] : [failure]),
                ...cleanupFailures,
                ...provider.errors,
              ],
              diagnostics: JSON.stringify({
                directory: family.directory,
                platform: process.platform,
                node: process.version,
                pi: piVersion,
                providerRequests: provider.requests.length,
                piLaunches,
                providerErrors: provider.errors.map(String),
                terminalClose,
                terminal: terminal?.diagnostics(),
                screens,
              }),
            });
          }
          yield* Effect.promise(() =>
            removeDirectoryEventually(family.directory),
          );
          assert.equal(
            existsSync(family.directory),
            false,
            "The FT-02 scratch directory is removed after terminal and provider cleanup",
          );
          assert.equal(piLaunches, 1);
          assert.equal(providerClosed, true);
          assert.ok(terminal);
          const terminalCleanup = footerTerminalCleanup(terminal);
          assert.equal(terminalCleanup.exitCode, 0);
          assert.equal(terminalCleanup.nativeResources, 0);
          t.diagnostic(
            JSON.stringify({
              piLaunches,
              providerRequests: provider.requests.length,
              terminalClose,
              terminalCleanup,
              providerClosed,
              scratchDirectoryRemoved: true,
            }),
          );
        }),
      ),
  );

function footerRawOutput(terminal: PiTerminalProcess): string {
  const diagnostics: unknown = JSON.parse(terminal.diagnostics());
  assert.ok(isFooterRecord(diagnostics));
  assert.ok(typeof diagnostics.rawBase64 === "string");
  return Buffer.from(diagnostics.rawBase64, "base64").toString("utf8");
}

function footerTerminalCleanup(terminal: PiTerminalProcess): {
  exitCode: number;
  nativeResources: number;
  nativeResourcesCreated: number;
} {
  const diagnostics: unknown = JSON.parse(terminal.diagnostics());
  assert.ok(isFooterRecord(diagnostics));
  const { exitCode, nativeResources, nativeResourcesCreated } = diagnostics;
  assert.ok(typeof exitCode === "number");
  assert.ok(typeof nativeResources === "number");
  assert.ok(typeof nativeResourcesCreated === "number");
  return { exitCode, nativeResources, nativeResourcesCreated };
}
