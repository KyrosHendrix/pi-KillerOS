import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { shareLaunchCaches } from "./support/LaunchCaches.ts";
import { nodeExecutable } from "./support/NodeRuntime.ts";
import {
  materializePackedArchive,
  materializePackedConsumer,
  packedPackage,
} from "./support/PackedPackage.ts";
import { removeDirectoryEventually } from "./support/FileCleanup.ts";
import { PiRpcProcess } from "./support/PiRpcProcess.ts";
import { PiTerminalProcess } from "./support/PiTerminalProcess.ts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

const root = fileURLToPath(new URL("../", import.meta.url));
const cliPath = path.join(
  root,
  "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function record(value: unknown): Record<string, unknown> {
  assert.ok(isRecord(value));
  return value;
}

function readHistory(file: string): Record<string, unknown>[] {
  return readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((line) => record(JSON.parse(line)));
}

const runPackedMode = Effect.fnUntraced(function* (
  mode: "tui" | "rpc" | "print" | "json",
  t: TestContext,
) {
  const directory = mkdtempSync(
    path.join(root, "node_modules/.killeros-runtime-package-"),
  );
  const pack = path.join(directory, "pack");
  const consumer = path.join(directory, "consumer");
  const histories: Record<string, unknown>[] = [];
  let terminal: PiTerminalProcess | undefined;
  let rpc: PiRpcProcess | undefined;
  let piLaunches = 0;
  let archiveHash: string | undefined;
  const body = Effect.gen(function* () {
    const archive = materializePackedArchive(pack);
    archiveHash = createHash("sha256")
      .update(readFileSync(archive))
      .digest("hex");
    assert.equal(archiveHash, packedPackage().archiveHash);
    const installed = materializePackedConsumer(consumer);
    assert.equal(
      existsSync(path.join(consumer, "node_modules", "@earendil-works")),
      false,
    );
    const manifest = record(
      JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")),
    );
    const identity = record(
      JSON.parse(readFileSync(path.join(installed, "package.json"), "utf8")),
    );
    assert.equal(identity.name, "killeros");
    assert.equal(identity.version, manifest.version);
    assert.deepEqual(identity.os, ["win32"]);
    const piManifest = record(
      JSON.parse(
        readFileSync(
          path.join(
            root,
            "node_modules/@earendil-works/pi-coding-agent/package.json",
          ),
          "utf8",
        ),
      ),
    );
    assert.equal(typeof piManifest.version, "string");
    for (const file of [
      "Killeros.ts",
      "README.md",
      "CHANGELOG.md",
      "themes/killeros.json",
    ]) {
      assert.ok(
        existsSync(path.join(installed, file)),
        `Packed package is missing ${file}`,
      );
    }

    const owned = path.join(consumer, mode);
    const cwd = path.join(owned, "project");
    const agent = path.join(owned, "agent");
    const history = path.join(owned, "history.jsonl");
    const settings = path.join(agent, "settings.json");
    const probe = path.join(owned, "consumer.ts");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(agent);
    writeFileSync(settings, "{}\n");
    assert.equal(readFileSync(settings, "utf8"), "{}\n");
    const expectedSettings =
      mode === "tui"
        ? { lastChangelogVersion: piManifest.version, theme: "killeros" }
        : {};
    const inherited = new Map(
      Object.entries(process.env).map(([key, value]) => [
        key.toLowerCase(),
        value,
      ]),
    );
    const env: NodeJS.ProcessEnv = {
      HOME: owned,
      USERPROFILE: owned,
      APPDATA: owned,
      LOCALAPPDATA: owned,
      TEMP: owned,
      TMP: owned,
      PI_CODING_AGENT_DIR: agent,
      PI_OFFLINE: "1",
      PI_SKIP_VERSION_CHECK: "1",
      PI_TELEMETRY: "0",
    };
    for (const key of ["SystemRoot", "WINDIR", "ComSpec", "PATHEXT", "PATH"])
      env[key] = inherited.get(key.toLowerCase());
    writeFileSync(
      probe,
      `
import assert from "node:assert/strict";
import {appendFileSync, readFileSync} from "node:fs";
import * as entry from "killeros/Killeros.ts";
const history = ${JSON.stringify(history)};
const save = value => appendFileSync(history, JSON.stringify(value) + "\\n");
export default function(pi) {
  for (const name of ["default", "contextPercentRemaining", "formatCost", "formatContextProgress"]) assert.equal(typeof entry[name], "function", name);
  assert.equal("executeHook" in entry, false);
  for (const [tokens, contextWindow, expected] of [[89600,128000,30],[64000,128000,50],[200000,128000,0],[-1,128000,100],[null,128000,null],[1,0,null]]) {
    assert.equal(entry.contextPercentRemaining({getContextUsage:()=>({tokens,contextWindow})}), expected);
  }
  assert.equal(entry.contextPercentRemaining({getContextUsage:()=>undefined}), null);
  assert.equal(entry.contextPercentRemaining({getContextUsage:()=>{throw Error("unavailable")}}), null);
  for (const [value, expected] of [[0,"$0.00"],[1.234,"$1.23"],[NaN,"$—"],[Infinity,"$—"],[-Infinity,"$—"]]) assert.equal(entry.formatCost(value), expected);
  const theme = {fg:(color,text)=>"<"+color+">"+text+"</"+color+">"};
  for (const [tokens, capacity, expected] of ${JSON.stringify([
    [0, 1_000_000, "<success>ctx 100% (1M/1M)</success>"],
    [151_000, 1_000_000, "<success>ctx 85% (849K/1M)</success>"],
    [300_000, 1_000_000, "<success>ctx 70% (700K/1M)</success>"],
    [50_000, 1_050_000, "<success>ctx 95% (1M/1.05M)</success>"],
    [500_000, 1_000_000, "<warning>ctx 50% (500K/1M)</warning>"],
    [700_000, 1_000_000, "<warning>ctx 30% (300K/1M)</warning>"],
    [800_000, 1_000_000, "<warning>ctx 20% (200K/1M)</warning>"],
    [810_000, 1_000_000, "<error>ctx 19% (190K/1M)</error>"],
    [850_000, 1_000_000, "<error>ctx 15% (150K/1M)</error>"],
    [860_000, 1_000_000, "<error>ctx 14% (140K/1M)</error>"],
    [999_999.5, 1_000_000, "<error>ctx 0% (0/1M)</error>"],
    [1_000_000, 1_000_000, "<error>ctx 0% (0/1M)</error>"],
    [1_100_000, 1_000_000, "<error>ctx 0% (0/1M)</error>"],
    [-1, 1_000_000, "<success>ctx 100% (1M/1M)</success>"],
    [0, 0, "<dim>ctx —%</dim>"],
    [0, -1, "<dim>ctx —%</dim>"],
    [null, 1_000_000, "<dim>ctx —% (1M)</dim>"],
  ])}) assert.equal(entry.formatContextProgress(tokens, capacity, theme), expected);
  for (const invalid of [NaN,Infinity,-Infinity]) {
    assert.equal(entry.formatContextProgress(64000,invalid,theme), "<dim>ctx —%</dim>");
    assert.equal(entry.formatContextProgress(invalid,1000000,theme), "<dim>ctx —% (1M)</dim>");
  }
  const plain = {fg:(_color,text)=>text};
  assert.equal(entry.formatContextProgress(845001,1000000,plain,true), "ctx 15% (154.99K/1M) · /compact");
  assert.equal(entry.formatContextProgress(844999,1000000,plain,true), "ctx 16% (155K/1M)");
  assert.equal(entry.formatContextProgress(850000,1000000,plain,true,"capacity"), "ctx 15% (1M) · /compact");
  assert.equal(entry.formatContextProgress(850000,1000000,plain,true,"percentage"), "ctx 15% · /compact");
  assert.doesNotMatch(entry.formatContextProgress(50000,1050000,plain), /[█░]/u);
  pi.registerCommand("package-reload", {description:"Reload the native runtime", handler:async (_args,ctx)=>{await ctx.reload();}});
  pi.registerCommand("package-exit", {description:"Exit without a model request", handler:async (_args,ctx)=>{ctx.shutdown();}});
  pi.on("session_shutdown", (event,ctx)=>{
    save({kind:"shutdown",reason:event.reason});
    if(event.reason === "reload") globalThis.__killerosPackageOldContext = ctx;
  });
  pi.on("session_start", async (event,ctx)=>{
    try {
    assert.equal(ctx.mode, ${JSON.stringify(mode)});
    const settings = pi.getSettings();
    assert.equal(settings.tuiMode, undefined);
    assert.equal(settings.quietStartup, undefined);
    assert.deepEqual(settings, ${JSON.stringify(expectedSettings)});
    const diskSettings = JSON.parse(readFileSync(${JSON.stringify(settings)},"utf8"));
    assert.equal(diskSettings.tuiMode, undefined);
    assert.equal(diskSettings.quietStartup, undefined);
    assert.deepEqual(diskSettings, ${JSON.stringify(expectedSettings)});
    if(event.reason === "reload") {
      assert.ok(globalThis.__killerosPackageOldContext);
      assert.throws(()=>globalThis.__killerosPackageOldContext.mode,/stale/u);
      delete globalThis.__killerosPackageOldContext;
    }
    const commands = pi.getCommands().map(command=>command.name);
    assert.ok(commands.includes("goal"));
    assert.equal(new Set(commands).size, commands.length);
    const tools = pi.getAllTools().filter(tool=>["question","killeros_goal_update"].includes(tool.name)).map(tool=>({name:tool.name,exposure:tool.exposure}));
    assert.deepEqual(tools.map(tool=>tool.name).sort(), ["killeros_goal_update","question"]);
    assert.ok(tools.every(tool=>tool.exposure === "model-only"));
    save({kind:"start",reason:event.reason,mode:ctx.mode,commands,tools,settings,publicVectors:true});
    if(ctx.mode === "tui") ctx.ui.notify("PACKAGE_READY_"+event.reason,"info");
    } catch(error) { save({kind:"failure",error:String(error),stack:error.stack,settings:pi.getSettings()}); throw error; }
  });
}
`,
    );
    const args = [
      "--offline",
      "--approve",
      "--no-context-files",
      "--no-skills",
      "--no-prompt-templates",
      "--no-themes",
      "--no-mcp",
      "--no-extensions",
      "--extension",
      installed,
      "--extension",
      probe,
      "--session",
      path.join(owned, "session.jsonl"),
    ];
    if (mode === "tui") {
      piLaunches++;
      const createdTerminal = new PiTerminalProcess({
        file: nodeExecutable(),
        args: [cliPath, ...args],
        cwd,
        env,
      });
      terminal = createdTerminal;
      yield* Effect.promise(() =>
        createdTerminal.waitForScreen(
          (screen) => screen.includes("PACKAGE_READY_startup"),
          { signal: t.signal },
        ),
      );
      const after = createdTerminal.sequence;
      yield* Effect.promise(() =>
        createdTerminal.submitEditorText("/package-reload", {
          signal: t.signal,
        }),
      );
      yield* Effect.promise(() =>
        createdTerminal.waitForScreen(
          (screen) =>
            screen.includes(
              "Reloaded keybindings, extensions, skills, prompts, themes, and context files",
            ),
          { signal: t.signal, after },
        ),
      );
      const closed = yield* Effect.promise(() => createdTerminal.close());
      assert.deepEqual(
        closed,
        { code: 0, forced: false },
        createdTerminal.diagnostics(),
      );
      terminal = undefined;
    } else if (mode === "rpc") {
      piLaunches++;
      const createdRpc = new PiRpcProcess({
        cliPath,
        args: ["--mode", "rpc", ...args],
        cwd,
        env,
      });
      rpc = createdRpc;
      yield* Effect.promise(() =>
        createdRpc.command("get_state", {}, { signal: t.signal }),
      );
      yield* Effect.promise(() =>
        createdRpc.command(
          "prompt",
          { message: "/package-reload" },
          { signal: t.signal },
        ),
      );
      yield* Effect.promise(() =>
        createdRpc.command("get_state", {}, { signal: t.signal }),
      );
      const closed = yield* Effect.promise(() => createdRpc.close());
      assert.equal(closed.exit.code, 0, createdRpc.diagnostics());
      assert.equal(closed.exit.signal, null);
      assert.equal(closed.forced, false);
      assert.equal(closed.treeCleanupError, undefined);
      rpc = undefined;
    } else {
      for (let launch = 0; launch < 2; launch++) {
        piLaunches++;
        const invocation = promisify(execFile)(
          nodeExecutable(),
          [
            cliPath,
            "--print",
            ...(mode === "json" ? ["--mode", "json"] : []),
            ...args,
            "/package-exit",
          ],
          {
            cwd,
            env: shareLaunchCaches(env),
            timeout: 30_000,
            maxBuffer: 1_048_576,
            signal: t.signal,
          },
        );
        invocation.child.stdin?.end();
        const result = yield* Effect.promise(() => invocation);
        assert.doesNotMatch(
          result.stderr,
          /Extension error|Failed to load extension|AssertionError/u,
        );
      }
    }
    const finalSettings = record(JSON.parse(readFileSync(settings, "utf8")));
    assert.equal(finalSettings.tuiMode, undefined, mode);
    assert.equal(finalSettings.quietStartup, undefined, mode);
    assert.deepEqual(finalSettings, expectedSettings, mode);
    const events = readHistory(history);
    assert.deepEqual(
      events.map((event) => `${String(event.kind)}:${String(event.reason)}`),
      mode === "tui" || mode === "rpc"
        ? ["start:startup", "shutdown:reload", "start:reload", "shutdown:quit"]
        : ["start:startup", "shutdown:quit", "start:startup", "shutdown:quit"],
      mode,
    );
    const starts = events.filter((event) => event.kind === "start");
    assert.equal(starts.length, 2);
    assert.deepEqual(starts[0].commands, starts[1].commands, mode);
    assert.deepEqual(starts[0].tools, starts[1].tools, mode);
    assert.deepEqual(starts[0].settings, starts[1].settings, mode);
    assert.ok(
      starts.every(
        (event) => event.publicVectors === true && event.mode === mode,
      ),
    );
    histories.push({ mode, events });
    assert.equal(piLaunches, mode === "tui" || mode === "rpc" ? 1 : 2);
  });
  const outcome = yield* Effect.exit(body);
  const failed = Exit.isFailure(outcome);
  const primaryError = failed ? Cause.squash(outcome.cause) : undefined;
  if (failed) {
    const historyPath = path.join(consumer, mode, "history.jsonl");
    if (existsSync(historyPath))
      t.diagnostic(readFileSync(historyPath, "utf8"));
    t.diagnostic(
      primaryError instanceof Error
        ? primaryError.message.slice(0, 2_000)
        : String(primaryError),
    );
  }
  const cleanupErrors: unknown[] = [];
  if (terminal) {
    const closing = terminal;
    const closeOutcome = yield* Effect.exit(
      Effect.gen(function* () {
        const closed = yield* Effect.promise(() => closing.close());
        assert.deepEqual(closed, { code: 0, forced: false });
      }),
    );
    if (Exit.isFailure(closeOutcome)) {
      cleanupErrors.push(Cause.squash(closeOutcome.cause));
    }
  }
  if (rpc) {
    const closing = rpc;
    const closeOutcome = yield* Effect.exit(
      Effect.gen(function* () {
        const closed = yield* Effect.promise(() => closing.close());
        assert.equal(closed.exit.code, 0);
        assert.equal(closed.forced, false);
        assert.equal(closed.treeCleanupError, undefined);
      }),
    );
    if (Exit.isFailure(closeOutcome)) {
      cleanupErrors.push(Cause.squash(closeOutcome.cause));
    }
  }
  const removeOutcome = yield* Effect.exit(
    Effect.gen(function* () {
      yield* Effect.promise(() => removeDirectoryEventually(directory));
      assert.equal(existsSync(directory), false);
    }),
  );
  if (Exit.isFailure(removeOutcome)) {
    cleanupErrors.push(Cause.squash(removeOutcome.cause));
  }
  t.diagnostic(
    JSON.stringify({
      scenarioId: "runtime.package-preferences",
      archiveHash,
      piLaunches,
      histories,
      removed: !existsSync(directory),
    }),
  );
  const errors = [...(failed ? [primaryError] : []), ...cleanupErrors];
  if (errors.length > 0)
    throw new AggregateError(
      errors,
      "Packed package preferences scenario failed",
    );
});

test(
  "packed KillerOS activates, reloads, and preserves Pi display preferences in tui mode",
  { timeout: 180_000 },
  (t) =>
    Effect.runPromise(
      Effect.gen(function* () {
        yield* runPackedMode("tui", t);
      }),
    ),
);

test(
  "packed KillerOS activates, reloads, and preserves Pi display preferences in rpc mode",
  { timeout: 180_000 },
  (t) =>
    Effect.runPromise(
      Effect.gen(function* () {
        yield* runPackedMode("rpc", t);
      }),
    ),
);

test(
  "packed KillerOS activates, reloads, and preserves Pi display preferences in print mode",
  { timeout: 180_000 },
  (t) =>
    Effect.runPromise(
      Effect.gen(function* () {
        yield* runPackedMode("print", t);
      }),
    ),
);

test(
  "packed KillerOS activates, reloads, and preserves Pi display preferences in json mode",
  { timeout: 180_000 },
  (t) =>
    Effect.runPromise(
      Effect.gen(function* () {
        yield* runPackedMode("json", t);
      }),
    ),
);
