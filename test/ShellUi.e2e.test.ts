import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import os from "node:os";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { VERSION as PI_VERSION } from "./support/PiModules.ts";
import { nodeExecutable } from "./support/NodeRuntime.ts";
import { PiTerminalProcess } from "./support/PiTerminalProcess.ts";
import { removeDirectoryEventually } from "./support/FileCleanup.ts";
import { throwScenarioFailure } from "./support/ScenarioFailure.ts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

const root = fileURLToPath(new URL("../", import.meta.url));
const cli = path.join(
  root,
  "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
);

function fixture() {
  const directory = mkdtempSync(path.join(os.tmpdir(), "killeros-shell-"));
  const agent = path.join(directory, "agent");
  const project = path.join(directory, "pi-KillerOS");
  const temporary = path.join(directory, "tmp");
  for (const item of [agent, project, temporary]) mkdirSync(item);
  mkdirSync(path.join(project, ".pi"));
  writeFileSync(path.join(project, ".pi/settings.json"), "{}");
  writeFileSync(
    path.join(agent, "settings.json"),
    JSON.stringify({
      cacheWarming: "off",
      compaction: { enabled: false },
      retry: { enabled: false },
    }),
  );
  writeFileSync(
    path.join(agent, "models.json"),
    JSON.stringify({
      providers: {
        "shell-fixture": {
          api: "openai-completions",
          apiKey: "unused",
          baseUrl: "http://127.0.0.1:1/v1",
          models: [
            {
              id: "test-model",
              name: "test-model",
              reasoning: true,
              input: ["text"],
              contextWindow: 100000,
              maxTokens: 16,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            },
          ],
        },
      },
    }),
  );
  const extension = path.join(directory, "observe.ts");
  writeFileSync(
    extension,
    `import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
export default function (pi: ExtensionAPI) {
  pi.on("project_trust", () => ({ trusted: process.env.SHELL_UNTRUSTED === "1" ? "no" : "yes", remember: false }));
  pi.registerCommand("shell-observe", { description: "Observe native session readiness", handler: (args, ctx) => {
    ctx.ui.notify("shell-observed-" + args + "-trusted=" + ctx.isProjectTrusted() + "-theme=" + ctx.ui.theme.name, "info");
  } });
}
`,
  );
  const env: NodeJS.ProcessEnv = {
    HOME: directory,
    USERPROFILE: directory,
    TEMP: temporary,
    TMP: temporary,
    PATH: process.env.PATH,
    PI_CODING_AGENT_DIR: agent,
    PI_OFFLINE: "1",
    PI_SKIP_VERSION_CHECK: "1",
    PI_TELEMETRY: "0",
    COLORTERM: "truecolor",
  };
  for (const key of ["SystemRoot", "WINDIR", "ComSpec", "PATHEXT"]) {
    const value = Object.entries(process.env).find(
      ([name]) => name.toLowerCase() === key.toLowerCase(),
    )?.[1];
    if (value !== undefined) env[key] = value;
  }
  const start = (cwd = project, extraEnv: NodeJS.ProcessEnv = {}) =>
    new PiTerminalProcess({
      file: nodeExecutable(),
      args: [
        cli,
        "--model",
        "shell-fixture/test-model",
        "--thinking",
        "high",
        "--tools",
        "read",
        "--no-session",
        "--offline",
        "--no-context-files",
        "--no-skills",
        "--no-prompt-templates",
        "--no-themes",
        "--no-mcp",
        "--no-extensions",
        "--extension",
        root,
        "--extension",
        extension,
      ],
      cwd,
      env: { ...env, ...extraEnv },
      cols: 120,
      rows: 45,
    });
  return { directory, project, agent, start };
}

test(
  "Header masthead and startup tips stay fixed per session and exhaust their decks",
  { timeout: 120_000 },
  (t) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const setup = fixture();
        const terminal = setup.start();
        const errors: unknown[] = [];
        const screens: Record<string, string> = {};
        const tips: string[] = [];
        const suggestions: string[] = [];
        const body = Effect.gen(function* () {
          screens.startup = yield* Effect.promise(() =>
            terminal.waitForScreen(
              (screen) =>
                screen.includes("Tip:") && screen.includes('❯\u00a0Try "'),
              { signal: t.signal },
            ),
          );
          const manifest: unknown = JSON.parse(
            readFileSync(path.join(root, "package.json"), "utf8"),
          );
          assert.ok(
            typeof manifest === "object" &&
              manifest !== null &&
              "version" in manifest &&
              typeof manifest.version === "string",
          );
          const lines = screens.startup.split("\n");
          const first = lines.findIndex((line) => line.startsWith("██████"));
          assert.equal(
            lines[first],
            `██████   Pi ${PI_VERSION} | KillerOS ${manifest.version}`,
          );
          assert.equal(lines[first + 1], "▓▓▓▓▓▓   model: test-model high");
          assert.equal(lines[first + 2], "░░░░░░   directory: ~\\pi-KillerOS");
          assert.equal(lines[first + 3], "");
          assert.match(lines[first + 4] ?? "", /^Tip: /u);
          const header = lines.slice(first, first + 5).join("\n");
          assert.doesNotMatch(
            header,
            /context|╭|╰|│|READY|MCP adapter|Web access|KILLEROS/u,
          );
          const diagnostic: unknown = JSON.parse(terminal.diagnostics());
          assert.ok(
            typeof diagnostic === "object" &&
              diagnostic !== null &&
              "rawBase64" in diagnostic &&
              typeof diagnostic.rawBase64 === "string",
          );
          const raw = Buffer.from(diagnostic.rawBase64, "base64").toString(
            "utf8",
          );
          assert.doesNotMatch(
            raw.slice(raw.indexOf("██████"), raw.indexOf("▓▓▓▓▓▓")),
            /\x1b\[1m/u,
            "identity is not bold",
          );
          assert.match(
            raw,
            /\x1b\[38;2;242;242;242mPi ?\x1b\[38;2;128;128;128m/u,
            "native text color for Pi",
          );
          assert.ok(
            raw.includes("\x1b[38;2;128;128;128mmodel: \x1b[38;2;242;242;242m"),
            "native dim model label",
          );
          // ConPTY's physical minimum is two columns.
          for (let width = 2; width <= 100; width++) {
            const after = terminal.sequence;
            terminal.resize(width, 300);
            const screen = yield* Effect.promise(() =>
              terminal.waitForScreen(
                (value) =>
                  value
                    .split("\n")
                    .some((line) => line === "─".repeat(width)) &&
                  (width < 28
                    ? value
                        .split("\n")
                        .find((line) => line.trim().length > 0)
                        ?.trimEnd() === "KillerOS".slice(0, width)
                    : value.includes("██████")),
                { signal: t.signal, after },
              ),
            );
            assert.ok(
              screen.split("\n").every((line) => [...line].length <= width),
              `width ${width}: rows fit`,
            );
            if (width < 28) {
              const firstVisibleLine = screen
                .split("\n")
                .find((line) => line.trim().length > 0);
              assert.equal(
                firstVisibleLine?.trimEnd(),
                "KillerOS".slice(0, width),
                `width ${width}: compact masthead`,
              );
            }
            screens[`width-${width}`] = screen;
          }
          terminal.resize(160, 45);
          yield* Effect.promise(() =>
            terminal.waitForScreen(
              (screen) =>
                screen.includes("Tip:") && screen.includes('❯\u00a0Try "'),
              { signal: t.signal },
            ),
          );
          for (let index = 0; index < 10; index++) {
            if (index > 0) {
              const after = terminal.sequence;
              yield* Effect.promise(() =>
                terminal.submitEditorText("/new", { signal: t.signal }),
              );
              yield* Effect.promise(() =>
                terminal.waitForScreen(
                  (screen) =>
                    screen.includes("New session started") &&
                    screen.includes("Tip:") &&
                    screen.includes('❯\u00a0Try "') &&
                    !screen.includes(`shell-observed-${index - 1}-`),
                  { signal: t.signal, after },
                ),
              );
            }
            const current = terminal.screen();
            const tip = current
              .split("\n")
              .find((line) => line.startsWith("Tip:"));
            const suggestion = current
              .split("\n")
              .find((line) => line.startsWith('❯\u00a0Try "'));
            assert.ok(tip && suggestion);
            tips.push(tip);
            suggestions.push(suggestion);
            const after = terminal.sequence;
            yield* Effect.promise(() =>
              terminal.submitEditorText(`/shell-observe ${index}`, {
                signal: t.signal,
              }),
            );
            screens[`session-${index}`] = yield* Effect.promise(() =>
              terminal.waitForScreen(
                (screen) =>
                  screen.includes(
                    `shell-observed-${index}-trusted=true-theme=killeros`,
                  ) &&
                  screen
                    .split("\n")
                    .some((line) => line.startsWith('❯\u00a0Try "')),
                { signal: t.signal, after },
              ),
            );
            const rendered = screens[`session-${index}`]?.split("\n") ?? [];
            assert.equal(
              rendered.find((line) => line.startsWith("Tip:")),
              tip,
              `session ${index}: tip survives native render`,
            );
            assert.equal(
              rendered.find((line) => line.startsWith('❯\u00a0Try "')),
              suggestion,
              `session ${index}: suggestion survives native render`,
            );
          }
          assert.equal(new Set(tips.slice(0, 9)).size, 9);
          assert.equal(new Set(tips).size, 9);
          assert.equal(new Set(suggestions).size, 10);
        });
        const outcome = yield* Effect.exit(body);
        const terminalDiagnostics = terminal.diagnostics();
        const closeOutcome = yield* Effect.exit(
          Effect.gen(function* () {
            const closed = yield* Effect.promise(() => terminal.close());
            assert.deepEqual(closed, { code: 0, forced: false });
          }),
        );
        if (Exit.isFailure(closeOutcome)) {
          errors.push(Cause.squash(closeOutcome.cause));
        }
        const cleanupOutcome = yield* Effect.exit(
          Effect.gen(function* () {
            yield* Effect.promise(() =>
              removeDirectoryEventually(setup.directory),
            );
            assert.equal(existsSync(setup.directory), false);
          }),
        );
        if (Exit.isFailure(cleanupOutcome)) {
          errors.push(Cause.squash(cleanupOutcome.cause));
        }
        const allErrors = [
          ...(Exit.isFailure(outcome) ? [Cause.squash(outcome.cause)] : []),
          ...errors,
        ];
        if (allErrors.length)
          throwScenarioFailure({
            directory: mkdtempSync(
              path.join(root, "node_modules", ".killeros-SH-02-failure-"),
            ),
            message: "SH-02 failed",
            errors: allErrors,
            diagnostics: JSON.stringify({
              screens,
              tips,
              suggestions,
              terminal: terminalDiagnostics,
            }),
          });
        t.diagnostic(
          JSON.stringify({
            scenarioId: "SH-02",
            piLaunches: 1,
            sessions: 10,
            widths: 99,
            providerRequests: 0,
            cleanup: "natural",
          }),
        );
      }),
    ),
);
