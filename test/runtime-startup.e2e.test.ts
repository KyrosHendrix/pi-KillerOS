import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as Effect from "effect/Effect";
import { test } from "./support/EffectTest.ts";
import { has, record } from "./support/JsonRecord.ts";
import {
  decide,
  LocalProvider,
  say,
  type ProviderReply,
} from "./support/LocalProvider.ts";
import {
  cliPath,
  isolatedArguments,
  isolatedEnvironment,
  localModel,
  repositoryRoot,
  writeAgentFiles,
} from "./support/PiLaunch.ts";
import { PiRpcProcess } from "./support/PiRpcProcess.ts";
import { declares, goalTool, ScenarioPi } from "./support/ScenarioPi.ts";
import { closeNaturally, sharedPi } from "./support/SharedPi.ts";
import { supervised } from "./support/Supervised.ts";

const personalMarker = "KILLEROS_STARTUP_PERSONAL_INSTRUCTIONS";
const setupMarker = "KILLEROS_STARTUP_SYSTEM_SECTION";
const queuedMarker = "KILLEROS_STARTUP_QUEUED_NOTE";
const probePath = fileURLToPath(
  new URL("./support/ScenarioProbe.ts", import.meta.url),
);
const primeSource = `export default (pi) => {
  let cancelNext = false;
  pi.registerCommand("prime", { handler: async (args) => {
    cancelNext = args === "abort";
    pi.sendMessage({ customType: "startup-note", content: "${queuedMarker}", display: false }, { deliverAs: "nextTurn" });
  } });
  pi.on("before_agent_start", (event, ctx) => {
    pi.appendEntry("startup-probe", { messageType: event.messageType, idle: ctx.isIdle() });
    if (cancelNext) { cancelNext = false; ctx.abort(); }
    return {
      systemPrompt: event.systemPrompt + "\\n${setupMarker}",
      message: { customType: "startup-handler-note", content: "Startup handler ran", display: false },
    };
  });
};`;
const shared = sharedPi("killeros-startup-");

const run = Effect.fnUntraced(function* (
  trusted: boolean,
  signal: AbortSignal,
  body: (pi: ScenarioPi) => Generator<Effect.Effect<unknown>, void, never>,
) {
  const folders = shared.folders();
  const { agent, directory, home, project, sessions } = folders;
  const provider = new LocalProvider();
  yield* provider.listen();
  writeAgentFiles(agent, {
    provider: "startup",
    baseUrl: provider.baseUrl,
    models: [localModel("local", { contextWindow: 100_000 })],
    settings: {
      compaction: { enabled: true, reserveTokens: 1_000, keepRecentTokens: 1 },
    },
  });
  writeFileSync(
    path.join(agent, "killeros.json"),
    JSON.stringify({ autoCompaction: { enabled: true, percentRemaining: 50 } }),
  );
  writeFileSync(path.join(agent, "probe-directory"), directory);
  writeFileSync(
    path.join(directory, "plan.json"),
    JSON.stringify({ actions: ["custom"] }),
  );
  writeFileSync(path.join(directory, "probe.jsonl"), "");
  writeFileSync(path.join(project, "AGENTS.local.md"), personalMarker);
  const primePath = path.join(directory, "prime.mjs");
  writeFileSync(primePath, primeSource);
  const sessionFile = path.join(sessions, "startup.jsonl");
  const launch = () =>
    new PiRpcProcess({
      cliPath,
      cwd: project,
      env: isolatedEnvironment(home, agent),
      args: isolatedArguments({
        mode: "rpc",
        model: "startup/local",
        tools: `read,${goalTool}`,
        session: sessionFile,
        trusted,
        extensions: [repositoryRoot, probePath, primePath],
      }),
    });
  const child = launch();
  const pi = new ScenarioPi(folders, {
    provider,
    child,
    relaunch: launch,
    sessionFile,
    signal,
  });
  yield* supervised(
    "Pi startup",
    Effect.gen(function* () {
      yield* pi.idle();
      yield* Effect.gen(() => body(pi));
      assert.deepEqual(yield* pi.extensionErrors(), []);
    }),
    () => [closeNaturally(child), provider.close()],
    () => pi.diagnostics(),
  );
});

for (const [scenario, trusted] of [
  ["continuation", true],
  ["startup abort", true],
  ["continuation", false],
  ["startup abort", false],
] as const)
  test(`installed Pi preserves ${scenario}, trust, and reload (trusted: ${trusted})`, function* (t) {
    yield* run(trusted, t.signal, function* (pi) {
      const { provider } = pi;
      const continued = scenario === "continuation";
      const done = say("The response is finished.", 2_000);
      const goalReplies: ProviderReply[] = [
        decide({ status: "complete", evidence: "All requests verified" }),
        done,
      ];
      if (continued)
        goalReplies.unshift(
          decide({
            status: "continue",
            evidence: "First request verified",
            nextAction: "Verify the second request",
          }),
          done,
        );
      yield* pi.prompt(`/prime ${continued ? "" : "abort"}`);
      if (!continued) {
        const aborted = yield* pi.settled(
          yield* pi.prompt("/goal Verify startup lifecycle"),
        );
        assert.equal(aborted.aborted, true);
        assert.equal(provider.requestCount, 0);
        has(pi.goal(), { status: "paused" });
      }
      provider.enqueue(...goalReplies);
      yield* pi.settled(
        yield* pi.prompt(
          continued ? "/goal Verify startup lifecycle" : "/goal resume",
        ),
        continued ? 2 : 1,
      );
      has(pi.goal(), { status: "complete", turns: 2 });
      assert.equal(provider.requestCount, goalReplies.length);
      const texts = () =>
        provider.requests.map(({ body }) => JSON.stringify(body.messages));
      if (continued) assert.ok(texts()[0].includes(queuedMarker));

      yield* pi.prompt("/probe-reload");
      yield* pi.idle();
      has(pi.goal(), { status: "complete", turns: 2 });
      const ordinaryReplies: ProviderReply[] = continued
        ? [
            {
              kind: "calls",
              calls: [{ name: "read", arguments: { path: "missing.txt" } }],
              usageTokens: 90_000,
            },
            done,
          ]
        : [done];
      provider.enqueue(...ordinaryReplies);
      const before = yield* pi.prompt("Verify an ordinary request.");
      const last = yield* pi.request(
        goalReplies.length + ordinaryReplies.length,
      );
      yield* pi.settled(continued ? (yield* pi.compacted(1)).sequence : before);
      yield* pi.idle();
      if (continued)
        assert.match(JSON.stringify(last.body.messages), /Fixture summary\./u);
      has(pi.goal(), { status: "complete", turns: 2 });
      pi.counts({
        requests: goalReplies.length + ordinaryReplies.length,
        compactions: continued ? 1 : 0,
      });
      assert.deepEqual(
        provider.requests.map((request) => declares(request, goalTool)),
        [
          ...goalReplies.map((_, index) => index < goalReplies.length - 1),
          ...ordinaryReplies.map(() => false),
        ],
      );
      for (const text of texts())
        assert.deepEqual(
          [personalMarker, setupMarker].map(
            (marker) => text.split(marker).length - 1,
          ),
          [trusted ? 1 : 0, 1],
        );
      assert.deepEqual(
        pi
          .branch()
          .filter(({ customType }) => customType === "startup-probe")
          .map(({ data }) => record(data)),
        ["custom", "custom", "user", ...(continued ? ["custom"] : [])].map(
          (messageType) => ({ messageType, idle: false }),
        ),
      );
    });
  });
