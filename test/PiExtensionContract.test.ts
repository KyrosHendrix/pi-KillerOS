import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { TestContext } from "node:test";
import * as Effect from "effect/Effect";
import { test, wait } from "./support/EffectTest.ts";
import { removeDirectoryEventually } from "./support/FileCleanup.ts";
import {
  has,
  record,
  records,
  stringField,
  type Json,
} from "./support/JsonRecord.ts";
import { decide, LocalProvider, say } from "./support/LocalProvider.ts";
import { nodeExecutable } from "./support/NodeRuntime.ts";
import { materializePackedConsumer } from "./support/PackedPackage.ts";
import {
  cliPath,
  isolatedArguments,
  isolatedEnvironment,
  repositoryRoot,
  writeAgentFiles,
} from "./support/PiLaunch.ts";
import { PiRpcProcess } from "./support/PiRpcProcess.ts";
import { PiTerminalProcess } from "./support/PiTerminalProcess.ts";
import { declares, goalTool, savedEntries } from "./support/ScenarioPi.ts";
import { closeNaturally } from "./support/SharedPi.ts";
import { supervised } from "./support/Supervised.ts";

const runInstalled = Effect.fnUntraced(function* (
  t: TestContext,
  mode: "rpc" | "tui",
  body: (installed: {
    launch: ConstructorParameters<typeof PiRpcProcess>[0];
    provider: LocalProvider;
    sessionFile: string;
    children: (PiRpcProcess | PiTerminalProcess)[];
  }) => Generator<Effect.Effect<unknown>, void, never>,
) {
  const directory = mkdtempSync(
    path.join(repositoryRoot, "node_modules", ".killeros-installed-"),
  );
  t.after(() => removeDirectoryEventually(directory));
  const [agent, project, sessions] = ["agent", "project", "sessions"].map(
    (name) => {
      const folder = path.join(directory, name);
      mkdirSync(folder);
      return folder;
    },
  );
  const provider = new LocalProvider({ apiKey: "killeros-installed-key" });
  yield* provider.listen();
  writeAgentFiles(agent, {
    provider: "killeros-installed",
    apiKey: "killeros-installed-key",
    baseUrl: provider.baseUrl,
    settings: { tuiMode: "fullscreen" },
  });
  writeFileSync(
    path.join(agent, "keybindings.json"),
    JSON.stringify({ "tui.altScreen.top": ["ctrl+home", "alt+t"] }),
  );
  const sessionFile = path.join(sessions, "installed.jsonl");
  const launch = {
    cliPath,
    cwd: project,
    env: isolatedEnvironment(directory, agent),
    args: isolatedArguments({
      mode,
      model: "killeros-installed/local",
      session: sessionFile,
      ...(mode === "rpc" ? { tools: goalTool } : {}),
      extensions: [materializePackedConsumer(path.join(directory, "consumer"))],
    }),
  };
  const children: (PiRpcProcess | PiTerminalProcess)[] = [];
  yield* supervised(
    `Installed ${mode} Pi`,
    Effect.gen(() => body({ launch, provider, sessionFile, children })),
    () => [
      ...children.map((child) => wait<unknown>(child.close())),
      provider.close(),
    ],
    () => ({
      provider: provider.summary(),
      children: children.map((child) => child.diagnostics()),
    }),
  );
});

const savedMessages = (sessionFile: string): Json[] =>
  savedEntries(sessionFile)
    .filter(({ type }) => type === "message")
    .map(({ message }) => record(message));

test("installed Pi terminal preserves drafts, transcript navigation, and session history", function* (t) {
  yield* runInstalled(t, "tui", function* (installed) {
    const { launch, provider, sessionFile, children } = installed;
    const terminal = new PiTerminalProcess({
      ...launch,
      file: nodeExecutable(),
      args: [cliPath, ...launch.args],
    });
    children.push(terminal);
    const { signal } = t;
    const shows = (texts: string[], hidden = "", after?: number) =>
      wait(
        terminal.waitForScreen(
          (screen) =>
            texts.every((text) => screen.includes(text)) &&
            (hidden === "" || !screen.includes(hidden)),
          { signal, after, timeoutMs: 30_000 },
        ),
      );
    const press = Effect.fnUntraced(function* (
      keys: string,
      texts: string[],
      hidden?: string,
    ) {
      const after = terminal.sequence;
      terminal.write(keys);
      yield* shows(texts, hidden, after);
    });
    const markers = Array.from(
      { length: 60 },
      (_, index) => `Transcript marker ${String(index).padStart(2, "0")}`,
    );
    const latest = ["Transcript marker 59", "Editor transcript ready"];
    const draft = ["edited alpha", "beta"];
    const scrolled = "Jump to latest message";
    provider.enqueue(
      say([...markers, "Editor transcript ready"].join("\n")),
      say("Editor interaction done"),
    );

    yield* shows(["KillerOS", "local killeros installed"]);
    yield* wait(
      terminal.submitEditorText("terminal transcript history", { signal }),
    );
    yield* shows(latest);
    const beforeResize = terminal.sequence;
    terminal.resize(80, 24);
    yield* shows(latest, "", beforeResize);
    yield* press("\x1b[200~alpha\nbeta\x1b[201~", ["alpha", "beta"]);
    yield* press("\x1b[A\x01edited ", draft);
    yield* press("\x1b[5~", [scrolled, ...draft], "Editor transcript ready");
    yield* press("\x1bt", [
      "terminal transcript history",
      "KillerOS",
      scrolled,
    ]);
    yield* press("\x1b[1;5F", [...latest, ...draft], scrolled);
    yield* press("\x1b[13u", ["Editor interaction done"]);
    assert.deepEqual(yield* wait(terminal.close()), { code: 0, forced: false });
    assert.deepEqual(
      savedMessages(sessionFile)
        .filter(({ role }) => role !== "system")
        .map(({ role, content }) => [
          role,
          typeof content === "string"
            ? content
            : records(content)
                .map((part) => part.text)
                .join(""),
        ]),
      [
        ["user", "terminal transcript history"],
        ["assistant", [...markers, "Editor transcript ready"].join("\n")],
        ["user", "edited alpha\nbeta"],
        ["assistant", "Editor interaction done"],
      ],
    );
  });
}, 120_000);

test("installed Pi CLI completes a goal and restores it without unsolicited model work", function* (t) {
  yield* runInstalled(t, "rpc", function* (installed) {
    const { launch, provider, sessionFile, children } = installed;
    const objective =
      "Verify the installed CLI persists a model-issued goal decision";
    const evidence = "The local scripted provider issued the decision.";
    const waiting = { signal: t.signal, timeoutMs: 45_000 };
    const open = Effect.fnUntraced(function* () {
      const rpc = new PiRpcProcess(launch);
      children.push(rpc);
      const { data } = yield* wait(rpc.command("get_state", {}, waiting));
      const state = record(data);
      assert.equal(state.isStreaming, false);
      assert.equal(
        path.resolve(stringField(state, "sessionFile")),
        path.resolve(sessionFile),
      );
      return rpc;
    });
    const command = Effect.fnUntraced(function* (
      rpc: PiRpcProcess,
      message: string,
    ) {
      const after = rpc.currentSequence;
      const { data } = yield* wait(rpc.command("prompt", { message }, waiting));
      assert.equal(record(data).disposition, "handled");
      return { after, ...waiting };
    });
    const assertSavedGoal = Effect.fnUntraced(function* (rpc: PiRpcProcess) {
      const { data } = yield* wait(rpc.command("get_entries", {}, waiting));
      const goal = record(
        records(record(data).entries)
          .filter(({ customType }) => customType === "killeros-goal")
          .at(-1)?.data,
      );
      assert.equal(goal.event, "complete");
      const state = record(goal.state);
      has(state, { status: "complete", objective, turns: 1 });
      has(record(state.lastDecision), { kind: "complete", evidence });
    });

    provider.enqueue(
      decide({ status: "complete", evidence }),
      say("The installed CLI saved the completed goal."),
    );
    const first = yield* open();
    const started = yield* command(first, `/goal ${objective}`);
    yield* wait(first.waitFor(({ type }) => type === "agent_settled", started));
    assert.equal(provider.requests.length, 2);
    const [request] = provider.requests;
    assert.ok(declares(request, goalTool));
    assert.ok(JSON.stringify(request.body.messages).includes(objective));
    const [result, ...others] = savedMessages(sessionFile).filter(
      ({ role }) => role === "toolResult",
    );
    has(result, { toolName: goalTool, isError: false });
    assert.match(
      JSON.stringify(result.content),
      /Goal marked complete \(model-reported\)/u,
    );
    assert.deepEqual(others, []);
    yield* assertSavedGoal(first);
    yield* closeNaturally(first);

    const reopened = yield* open();
    yield* assertSavedGoal(reopened);
    const { message } = yield* wait(
      reopened.waitFor(
        ({ method, message: text }) =>
          method === "notify" && String(text).includes(objective),
        yield* command(reopened, "/goal"),
      ),
    );
    for (const text of [
      "Goal complete",
      "Completion · model-reported",
      evidence,
    ])
      assert.ok(String(message).includes(text), text);
    yield* closeNaturally(reopened);
    assert.equal(provider.requests.length, 2);
  });
}, 120_000);
