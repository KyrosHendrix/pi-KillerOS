import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as Effect from "effect/Effect";
import { test } from "./support/EffectTest.ts";
import { has, record, records } from "./support/JsonRecord.ts";
import {
  decide,
  LocalProvider,
  say,
  type ProviderReply,
  type ProviderRequest,
} from "./support/LocalProvider.ts";
import {
  cliPath,
  isolatedArguments,
  isolatedEnvironment,
  repositoryRoot,
  writeAgentFiles,
} from "./support/PiLaunch.ts";
import { PiRpcProcess } from "./support/PiRpcProcess.ts";
import { goalTool, ScenarioPi } from "./support/ScenarioPi.ts";
import { sharedPi } from "./support/SharedPi.ts";
import { supervised } from "./support/Supervised.ts";

const probePath = fileURLToPath(
  new URL("./support/ScenarioProbe.ts", import.meta.url),
);
const inspectSource = `export default (pi) => {
  pi.registerCommand("loadout", { handler: async () => pi.setActiveTools(["read", "grep"]) });
  pi.registerCommand("inspect", { handler: async () => pi.appendEntry("inventory", {
    active: pi.getActiveTools(),
    decisions: pi.getAllTools().filter(({ name }) => name === "${goalTool}").map(({ exposure }) => exposure),
  }) });
};`;
const shared = sharedPi("killeros-restoration-");
const done = say("The request is finished.");
const natural = (names: unknown[]): unknown[] =>
  names.filter((name) => name !== "fixture_tool").sort();
const toolsOf = ({ body }: ProviderRequest): unknown[] =>
  natural(records(body.tools).map((tool) => record(tool.function).name));

test("installed Pi restores saved tools without reviving goals", function* (t) {
  const folders = shared.folders();
  const { agent, directory, home, project, sessions } = folders;
  const provider = new LocalProvider();
  yield* provider.listen();
  writeAgentFiles(agent, {
    provider: "restoration",
    baseUrl: provider.baseUrl,
    settings: { defaultTools: ["read"] },
  });
  writeFileSync(path.join(agent, "probe-directory"), directory);
  writeFileSync(path.join(directory, "plan.json"), "{}");
  writeFileSync(path.join(directory, "probe.jsonl"), "");
  const inspectPath = path.join(directory, "inspect.mjs");
  writeFileSync(inspectPath, inspectSource);
  const sessionFile = path.join(sessions, "restoration.jsonl");
  let selection: string[] = [];
  let child: PiRpcProcess | undefined;
  const launch = () => {
    child = new PiRpcProcess({
      cliPath,
      cwd: project,
      env: isolatedEnvironment(home, agent),
      args: [
        ...isolatedArguments({
          mode: "rpc",
          model: "restoration/local",
          session: sessionFile,
          trusted: false,
          extensions: [
            repositoryRoot,
            probePath,
            inspectPath,
            "builtin:codemode",
          ],
        }),
        ...selection,
      ],
    });
    return child;
  };
  const pi = new ScenarioPi(folders, {
    provider,
    child: launch(),
    relaunch: launch,
    sessionFile,
    signal: t.signal,
  });
  const ask = Effect.fnUntraced(function* (
    message: string,
    ...replies: ProviderReply[]
  ) {
    const asked = provider.requestCount;
    provider.enqueue(...replies);
    yield* pi.settled(yield* pi.prompt(message));
    return provider.requests.slice(asked).map(toolsOf);
  });
  const assertInventory = Effect.fnUntraced(function* (
    active: string[],
    decisions: string[],
  ) {
    yield* pi.prompt("/inspect");
    const inventory = record(
      pi
        .branch()
        .filter(({ customType }) => customType === "inventory")
        .at(-1)?.data,
    );
    assert.ok(Array.isArray(inventory.active));
    assert.deepEqual(
      [natural(inventory.active), inventory.decisions],
      [active, decisions],
    );
  });

  yield* supervised(
    "Saved tool restoration",
    Effect.gen(function* () {
      yield* pi.idle();
      yield* pi.prompt("/loadout");
      assert.deepEqual(yield* ask("Save native tools", done), [
        ["grep", "read"],
      ]);

      selection = ["--tools", "+codemode,-read"];
      yield* pi.restart();
      const restored = ["codemode", "grep", "killeros_task_list"];
      const deciding = ["codemode", "grep", goalTool, "killeros_task_list"];
      yield* assertInventory(restored, ["model-only"]);
      assert.deepEqual(yield* ask("Inspect restored tools", done), [restored]);
      const evidence = "Restored tool selection verified";
      assert.deepEqual(
        yield* ask(
          "/goal Verify restored loadout",
          decide({ status: "complete", evidence }),
          done,
        ),
        [deciding, restored],
      );
      const completed = { status: "complete", turns: 1 };
      has(pi.goal(), completed);
      assert.deepEqual(
        pi.toolResults().map(({ isError }) => isError),
        [false],
      );

      yield* pi.prompt("/probe-reload");
      yield* assertInventory(restored, ["model-only"]);
      has(pi.goal(), completed);
      pi.counts({ requests: 4 });

      const code = `for (const name of ["${goalTool}", "killeros_task_list"]) {
  try { await tools[name]({}); text("Unexpected nested call"); } catch (error) { text(error.message); }
}`;
      yield* ask(
        "Try nested decisions",
        { kind: "calls", calls: [{ name: "codemode", arguments: { code } }] },
        done,
      );
      const [nested] = pi.toolResults("codemode");
      assert.equal(nested.isError, false);
      for (const name of [goalTool, "killeros_task_list"])
        assert.ok(nested.text.includes(`tools.${name} does not exist`));
      assert.ok(!nested.text.includes("Unexpected nested call"));

      selection = ["--tools", "read", "--exclude-tools", "killeros_*"];
      yield* pi.restart();
      yield* assertInventory(["read"], []);
      yield* pi.prompt("/goal Excluded restored goal");
      yield* pi.idle();
      has(pi.goal(), {
        objective: "Excluded restored goal",
        status: "paused",
        turns: 0,
      });
      pi.counts({ requests: 6 });
      assert.deepEqual(yield* ask("Use the explicit selection", done), [
        ["read"],
      ]);
      assert.deepEqual(yield* pi.extensionErrors(), []);
    }),
    () => [
      Effect.promise(async () => {
        const closed = await child?.close();
        assert.deepEqual(closed, {
          exit: { code: 0, signal: null },
          forced: false,
        });
      }),
      provider.close(),
    ],
    () => pi.diagnostics(),
  );
}, 90_000);
