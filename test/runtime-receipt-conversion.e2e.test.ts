import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { removeDirectoryEventually } from "./support/FileCleanup.ts";
import { nodeExecutable } from "./support/NodeRuntime.ts";
import { PiTerminalProcess } from "./support/PiTerminalProcess.ts";
import { Effect } from "effect";

const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));
const cliPath = path.join(
  repositoryRoot,
  "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
);

type Family = {
  directory: string;
  project: string;
  agent: string;
  sessions: string;
  env: NodeJS.ProcessEnv;
};

function createFamily(): Family {
  const directory = realpathSync.native(
    mkdtempSync(
      path.join(
        realpathSync.native(os.tmpdir()),
        "killeros-receipt-conversion-",
      ),
    ),
  );
  const project = path.join(directory, "project");
  const agent = path.join(directory, "agent");
  const sessions = path.join(directory, "sessions");
  const temporary = path.join(directory, "tmp");
  for (const folder of [project, agent, sessions, temporary]) mkdirSync(folder);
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
        "legacy-local": {
          baseUrl: "http://127.0.0.1:1/v1",
          api: "openai-completions",
          apiKey: "legacy-fixture-only",
          models: [
            {
              id: "receipt-model",
              name: "receipt model",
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
  return { directory, project, agent, sessions, env };
}

function seedLegacySession(family: Family): string {
  const session = SessionManager.create(family.project, family.sessions);
  session.appendModelChange("legacy-local", "receipt-model");
  session.appendThinkingLevelChange("off");
  session.appendMessage({
    role: "user",
    content: "Seed the legacy receipt history.",
    timestamp: Date.now(),
  });
  session.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "Seeded legacy response." }],
    api: "openai-completions",
    provider: "legacy-local",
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
  session.appendCustomEntry("killeros-worked-for", {
    version: 4,
    milliseconds: 84_000,
    outcome: "done",
    tokens: 18_200,
    outputTokens: 367,
    decodeMilliseconds: 5_000,
    model: "legacy model",
    changes: {
      state: "available",
      totalFiles: 1,
      additions: 3,
      deletions: 2,
      files: [
        {
          kind: "added",
          path: "legacy-file.ts",
          additions: 3,
          deletions: 2,
        },
      ],
      omittedFiles: 0,
    },
    checks: [{ label: "npm test", outcome: "passed" }],
    omittedChecks: { passed: 0, failed: 0 },
  });
  session.appendCustomEntry("killeros-worked-for", {
    version: 4,
    milliseconds: 2_000,
    outcome: "done",
    tokens: 5,
    changes: {
      state: "available",
      totalFiles: 99,
      additions: 1,
      deletions: 1,
      files: [],
      omittedFiles: 0,
    },
    checks: [],
    omittedChecks: { passed: 0, failed: 0 },
  });
  const file = session.getSessionFile();
  assert.ok(typeof file === "string");
  return file;
}

test(
  "real Pi loads a saved receipt with a changes field without showing it",
  { timeout: 120_000 },
  (t: TestContext) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const family = createFamily();
        let terminal: PiTerminalProcess | undefined;
        const body = Effect.gen(function* () {
          const sessionFile = seedLegacySession(family);
          const created = new PiTerminalProcess({
            file: nodeExecutable(),
            args: [
              cliPath,
              "--model",
              "legacy-local/receipt-model",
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
          });
          terminal = created;
          const screen = yield* Effect.promise(() =>
            created.waitForScreen(
              (value) =>
                value.includes(
                  "✓ Done · 1m 24s · ↑ 18.2k tokens · 73.4 tok/s · legacy model",
                ) &&
                value.includes("✓ Done · 2s · ↑ 5 tokens") &&
                value.includes("Check passed: npm test ✓"),
              { signal: t.signal },
            ),
          );
          assert.doesNotMatch(
            screen,
            /legacy-file\.ts|Changed 1 file|No files changed/u,
            "Saved changes are never shown",
          );
          const before = created.sequence;
          created.write("\x0f");
          const expanded = yield* Effect.promise(() =>
            created.waitForScreen((value) => value.includes("✓ npm test"), {
              signal: t.signal,
              after: before,
            }),
          );
          assert.doesNotMatch(
            expanded,
            /legacy-file\.ts|Changed 1 file/u,
            "Expanded saved receipts never show saved changes",
          );
          const closed = yield* Effect.promise(() => created.close());
          assert.deepEqual(closed, { code: 0, forced: false });
          terminal = undefined;
        });
        const cleanup = Effect.gen(function* () {
          if (terminal) {
            const active = terminal;
            yield* Effect.promise(() => active.close());
          }
          yield* Effect.promise(() =>
            removeDirectoryEventually(family.directory),
          );
        });
        yield* body.pipe(Effect.ensuring(cleanup));
      }),
    ),
);
