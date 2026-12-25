import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  contextPercentRemaining,
  formatContextProgress,
  formatCost,
} from "../index.ts";
import { test, wait } from "./support/EffectTest.ts";
import { removeDirectoryEventually } from "./support/FileCleanup.ts";
import { has, record } from "./support/JsonRecord.ts";
import { shareLaunchCaches } from "./support/LaunchCaches.ts";
import { materializePackedConsumer } from "./support/PackedPackage.ts";
import {
  cliPath,
  isolatedArguments,
  isolatedEnvironment,
  repositoryRoot,
} from "./support/PiLaunch.ts";
import { PiRpcProcess } from "./support/PiRpcProcess.ts";
import { PiTerminalProcess } from "./support/PiTerminalProcess.ts";

const readJson = (file: string) =>
  record(JSON.parse(readFileSync(file, "utf8")));
const piVersion = readJson(
  path.join(
    repositoryRoot,
    "node_modules/@earendil-works/pi-coding-agent/package.json",
  ),
).version;

for (const mode of ["tui", "rpc", "print", "json"] as const)
  test(`packed KillerOS activates, reloads, and preserves Pi display preferences in ${mode} mode`, function* (t) {
    const directory = mkdtempSync(
      path.join(repositoryRoot, "node_modules/.killeros-runtime-package-"),
    );
    t.after(() => removeDirectoryEventually(directory));
    const installed = materializePackedConsumer(
      path.join(directory, "consumer"),
    );
    has(readJson(path.join(installed, "package.json")), {
      name: "killeros",
      version: readJson(path.join(repositoryRoot, "package.json")).version,
      os: ["win32"],
    });
    for (const file of ["README.md", "CHANGELOG.md", "themes/killeros.json"])
      assert.deepEqual(
        readFileSync(path.join(installed, file)),
        readFileSync(path.join(repositoryRoot, file)),
      );

    const project = path.join(directory, "project");
    const agent = path.join(directory, "agent");
    mkdirSync(project);
    mkdirSync(agent);
    const settings = path.join(agent, "settings.json");
    writeFileSync(settings, "{}\n");
    const history = path.join(directory, "history.jsonl");
    const probe = path.join(directory, "consumer/probe.ts");
    writeFileSync(
      probe,
      `import { appendFileSync } from "node:fs";
import * as entry from "killeros";
import * as sourceEntry from "killeros/src/index.ts";
const save = (value) => appendFileSync(${JSON.stringify(history)}, JSON.stringify(value) + "\\n");
export default function (pi) {
  pi.registerCommand("package-reload", { handler: (_args, ctx) => ctx.reload() });
  pi.registerCommand("package-exit", { handler: async (_args, ctx) => ctx.shutdown() });
  pi.on("session_shutdown", ({ reason }) => save({ event: "shutdown:" + reason }));
  pi.on("session_start", ({ reason }, ctx) => {
    save({
      event: "start:" + reason,
      mode: ctx.mode,
      exports: Object.keys(entry).filter((name) => typeof entry[name] === "function").sort(),
      sourceExports: Object.keys(sourceEntry).filter((name) => typeof sourceEntry[name] === "function").sort(),
      goalCommands: pi.getCommands().filter(({ name }) => name === "goal").length,
      goalTools: pi.getAllTools().filter(({ name }) => name === "killeros_goal_update").map(({ exposure }) => exposure),
      settings: pi.getSettings(),
    });
    if (ctx.mode === "tui") ctx.ui.notify("PACKAGE_READY_" + reason, "info");
  });
}`,
    );
    const launch = {
      cwd: project,
      env: isolatedEnvironment(directory, agent),
    };
    const args = isolatedArguments({
      mode: mode === "print" ? "text" : mode,
      session: path.join(directory, "session.jsonl"),
      extensions: [installed, probe],
    });
    const reloads = mode === "tui" || mode === "rpc";
    if (mode === "tui") {
      const terminal = new PiTerminalProcess({
        ...launch,
        file: process.execPath,
        args: [cliPath, ...args],
      });
      const shows = (text: string, after = 0) =>
        wait(
          terminal.waitForScreen((screen) => screen.includes(text), {
            signal: t.signal,
            after,
          }),
        );
      yield* shows("PACKAGE_READY_startup");
      const after = terminal.sequence;
      yield* wait(
        terminal.submitEditorText("/package-reload", { signal: t.signal }),
      );
      yield* shows("Reloaded keybindings, extensions, skills", after);
      assert.deepEqual(
        yield* wait(terminal.close()),
        { code: 0, forced: false },
        terminal.diagnostics(),
      );
    } else if (mode === "rpc") {
      const rpc = new PiRpcProcess({ ...launch, cliPath, args });
      yield* wait(rpc.command("get_state"));
      yield* wait(rpc.command("prompt", { message: "/package-reload" }));
      yield* wait(rpc.command("get_state"));
      const { exit, forced } = yield* wait(rpc.close());
      has({ ...exit, forced }, { code: 0, signal: null, forced: false });
    } else {
      for (let index = 0; index < 2; index += 1) {
        const child = promisify(execFile)(
          process.execPath,
          [cliPath, "--print", ...args, "/package-exit"],
          { ...launch, env: shareLaunchCaches(launch.env), signal: t.signal },
        );
        child.child.stdin?.end();
        assert.doesNotMatch((yield* wait(child)).stderr, /Error|Failed/u);
      }
    }

    const expectedSettings =
      mode === "tui"
        ? { lastChangelogVersion: piVersion, theme: "killeros" }
        : {};
    assert.deepEqual(readJson(settings), expectedSettings);
    const expectedExports = [
      "contextPercentRemaining",
      "default",
      "formatContextProgress",
      "formatCost",
    ];
    const start = (reason: string) => ({
      event: `start:${reason}`,
      mode,
      exports: expectedExports,
      sourceExports: expectedExports,
      goalCommands: 1,
      goalTools: ["model-only"],
      settings: expectedSettings,
    });
    assert.deepEqual(
      readFileSync(history, "utf8")
        .trim()
        .split("\n")
        .map((line) => record(JSON.parse(line))),
      [
        start("startup"),
        { event: reloads ? "shutdown:reload" : "shutdown:quit" },
        start(reloads ? "reload" : "startup"),
        { event: "shutdown:quit" },
      ],
    );
  }, 180_000);

test("exported context and cost functions keep their public results", () => {
  for (const [usage, expected] of [
    [{ tokens: 89_600, contextWindow: 128_000 }, 30],
    [{ tokens: 64_000, contextWindow: 128_000 }, 50],
    [{ tokens: 200_000, contextWindow: 128_000 }, 0],
    [{ tokens: -1, contextWindow: 128_000 }, 100],
    [{ tokens: null, contextWindow: 128_000 }, null],
    [{ tokens: 1, contextWindow: 0 }, null],
    [undefined, null],
  ] as const)
    assert.equal(
      contextPercentRemaining({
        getContextUsage: () => usage && { ...usage, percent: null },
      }),
      expected,
    );
  assert.equal(
    contextPercentRemaining({
      getContextUsage: () => {
        throw new Error("unavailable");
      },
    }),
    null,
  );
  assert.deepEqual([0, 1.234, NaN, Infinity, -Infinity].map(formatCost), [
    "$0.00",
    "$1.23",
    "$—",
    "$—",
    "$—",
  ]);

  const theme = {
    fg: (color: string, text: string) => `${color}: ${text}`,
  } as Theme;
  for (const [tokens, capacity, expected] of [
    [-1, 1_000_000, "success: ctx 100% (1M/1M)"],
    [0, 1_000_000, "success: ctx 100% (1M/1M)"],
    [50_000, 1_050_000, "success: ctx 95% (1M/1.05M)"],
    [300_000, 1_000_000, "success: ctx 70% (700K/1M)"],
    [500_000, 1_000_000, "warning: ctx 50% (500K/1M)"],
    [800_000, 1_000_000, "warning: ctx 20% (200K/1M)"],
    [810_000, 1_000_000, "error: ctx 19% (190K/1M)"],
    [999_999.5, 1_000_000, "error: ctx 0% (0/1M)"],
    [1_100_000, 1_000_000, "error: ctx 0% (0/1M)"],
    [0, 0, "dim: ctx —%"],
    [0, -1, "dim: ctx —%"],
    [64_000, NaN, "dim: ctx —%"],
    [64_000, Infinity, "dim: ctx —%"],
    [null, 1_000_000, "dim: ctx —% (1M)"],
    [NaN, 1_000_000, "dim: ctx —% (1M)"],
    [-Infinity, 1_000_000, "dim: ctx —% (1M)"],
  ] as const)
    assert.equal(formatContextProgress(tokens, capacity, theme), expected);
  const plain = { fg: (_color: string, text: string) => text } as Theme;
  assert.deepEqual(
    [
      formatContextProgress(845_001, 1_000_000, plain, true),
      formatContextProgress(844_999, 1_000_000, plain, true),
      formatContextProgress(850_000, 1_000_000, plain, true, "capacity"),
      formatContextProgress(850_000, 1_000_000, plain, true, "percentage"),
    ],
    [
      "ctx 15% (154.99K/1M) · /compact",
      "ctx 16% (155K/1M)",
      "ctx 15% (1M) · /compact",
      "ctx 15% · /compact",
    ],
  );
});
