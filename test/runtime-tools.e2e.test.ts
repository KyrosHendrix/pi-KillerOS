import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import * as Effect from "effect/Effect";
import { test } from "./support/EffectTest.ts";
import { goalState } from "./support/GoalFixtures.ts";
import { has, record, records, type Json } from "./support/JsonRecord.ts";
import {
  say,
  type ProviderCall,
  type ProviderReply,
} from "./support/LocalProvider.ts";
import {
  goalTool,
  scenarioRunner,
  type ScenarioPi,
} from "./support/ScenarioPi.ts";

const run = scenarioRunner("killeros-tools-");
const done = say("The request is finished.");
const objectiveHeading = "Active KillerOS goal";
const goalRule =
  "Before ending this turn, choose exactly one accepted goal decision unless the user asked you to stop or wait, or a killeros_goal_update result in this request already accepted one. After an accepted decision, never call killeros_goal_update again in this request; follow the next step its result gives";

const extension = `import { readFileSync } from "node:fs";
import { createCodemodeExtension } from "@earendil-works/pi-coding-agent";
const goalTool = ${JSON.stringify(goalTool)};
const trace = [];
export default function (pi) {
  createCodemodeExtension()(pi);
  const parameters = { type: "object", properties: {} };
  const reply = (value) => ({ content: [{ type: "text", text: JSON.stringify(value) }], details: {} });
  const goals = (ctx) => ctx.sessionManager.getBranch().filter(({ customType }) => customType === "killeros-goal").length;
  for (const step of ["start", "end"])
    pi.on("tool_execution_" + step, ({ toolName, parentToolCallId }) => { if (toolName === goalTool && !parentToolCallId) trace.push("goal " + step); });
  pi.registerTool({
    name: "exposure_probe", label: "Exposure probe", description: "Tries a nested goal decision",
    parameters, exposure: "model-only", executionMode: "sequential",
    async execute(_id, _args, _signal, _update, ctx) {
      const before = goals(ctx);
      const nested = await ctx.executeTool(goalTool, { status: "complete", evidence: "Nested completion" });
      return reply({
        exposure: pi.getAllTools().find(({ name }) => name === goalTool)?.exposure,
        callable: ctx.tools.some(({ name }) => name === goalTool),
        isError: nested.isError,
        text: nested.result.content[0].text,
        saved: goals(ctx) - before,
      });
    },
  });
  pi.registerTool({
    name: "parallel_probe", label: "Parallel probe", description: "Runs beside a goal decision",
    parameters, exposure: "model-only", executionMode: "parallel",
    async execute() {
      trace.push("parallel start");
      await new Promise((resolve) => setTimeout(resolve, 50));
      trace.push("parallel end");
      return reply(trace);
    },
  });
  pi.registerTool({ name: "unrelated", label: "Unrelated", description: "An ordinary tool", parameters, execute: async () => reply("Unchanged") });
  pi.registerCommand("restore-goal", {
    description: "Saves a goal from a file, or the first active goal again, and reloads",
    handler: async (file, ctx) => {
      const saved = file ? { data: JSON.parse(readFileSync(file, "utf8")) } : ctx.sessionManager.getBranch().find(({ customType, data }) =>
        customType === "killeros-goal" && data?.state?.status === "active");
      pi.appendEntry("killeros-goal", saved.data);
      await ctx.reload();
    },
  });
}`;

const nestedDecision: ProviderCall = {
  name: "codemode",
  arguments: {
    code: `try { await tools.${goalTool}({ status: "complete", evidence: "Nested completion" }); text("Unexpected call"); } catch (error) { text(error.message); }`,
  },
};
const complete = (evidence: string): ProviderCall => ({
  name: goalTool,
  arguments: { status: "complete", evidence },
});
const plain = (name: string, args: Json = {}): ProviderCall => ({
  name,
  arguments: args,
});
const calls = (...list: ProviderCall[]): ProviderReply => ({
  kind: "calls",
  calls: list,
});

const ask = Effect.fnUntraced(function* (
  pi: ScenarioPi,
  message: string,
  ...replies: ProviderReply[]
) {
  pi.provider.enqueue(...replies);
  yield* pi.settled(yield* pi.prompt(message));
});

const reload = Effect.fnUntraced(function* (pi: ScenarioPi) {
  const { requestCount } = pi.provider;
  const before = pi.cursor();
  yield* pi.prompt("/probe-reload");
  yield* pi.event("session_start", { reason: "reload" }, before);
  assert.equal(pi.provider.requestCount, requestCount);
});

function requests(pi: ScenarioPi) {
  let checked = 0;
  return (tools: readonly string[], goal: boolean, ...declared: boolean[]) => {
    const made = pi.provider.requests.slice(checked);
    checked += made.length;
    assert.deepEqual(
      made.map(({ body }) =>
        records(body.tools)
          .map((tool) => record(tool.function).name)
          .sort(),
      ),
      declared.map((goalDeclared) =>
        [...tools, ...(goalDeclared ? [goalTool] : [])].sort(),
      ),
    );
    for (const { body } of made) {
      const prompt = JSON.stringify(body.messages);
      assert.equal(prompt.includes(objectiveHeading), goal);
      assert.equal(prompt.includes(goalRule), goal);
      for (const tool of records(body.tools)) {
        const { parameters } = record(tool.function);
        has(record(parameters), {
          type: "object",
          anyOf: undefined,
          oneOf: undefined,
        });
      }
    }
  };
}

function nestedRejections(pi: ScenarioPi, codemode: boolean) {
  const rejected = {
    exposure: "model-only",
    callable: false,
    isError: true,
    text: `Tool ${goalTool} not found`,
    saved: 0,
  };
  let probes = 0;
  let scripts = 0;
  return (count = 1): void => {
    const direct = pi.toolResults("exposure_probe").slice(probes);
    probes += direct.length;
    assert.deepEqual(
      direct.map(({ text }): unknown => JSON.parse(text)),
      Array.from({ length: count }, () => rejected),
    );
    const nested = pi
      .toolResults("codemode")
      .slice(scripts)
      .filter(({ text }) => text.includes(goalTool));
    scripts = pi.toolResults("codemode").length;
    assert.equal(nested.length, codemode ? 1 : 0);
    for (const { text } of nested) {
      assert.match(text, /tools\.killeros_goal_update does not exist/u);
      assert.doesNotMatch(text, /Unexpected call/u);
    }
  };
}

const probes = ["exposure_probe", "parallel_probe"];
const selections = {
  disabled: {
    tools: "killeros_*,exposure_probe,parallel_probe,unrelated,read,write",
    declared: [...probes, "killeros_task_list", "read", "unrelated", "write"],
  },
  on: {
    tools: "+codemode,+exposure_probe,+parallel_probe,+unrelated",
    declared: [
      ...probes,
      "bash",
      "codemode",
      "edit",
      "fixture_tool",
      "killeros_task_list",
      "read",
      "unrelated",
      "write",
    ],
  },
  only: {
    tools: "+codemode,+exposure_probe,+parallel_probe,+unrelated",
    declared: [...probes, "codemode", "killeros_task_list"],
  },
};

for (const [mode, codemode] of [
  ["tui", "on"],
  ["tui", "only"],
  ["rpc", "disabled"],
  ["rpc", "only"],
] as const)
  test(`real Pi ${mode} keeps model-only decisions sequential across codemode settings (${codemode})`, function* (t) {
    const { tools, declared } = selections[codemode];
    const settings = {
      compaction: { enabled: false },
      ...(codemode === "disabled" ? {} : { codemode: { mode: codemode } }),
    };
    yield* run(t, { mode, settings, tools, extension }, function* (pi) {
      const declares = requests(pi);
      const rejects = nestedRejections(pi, codemode !== "disabled");
      const probe = plain("exposure_probe");
      const nested = codemode === "disabled" ? [] : [nestedDecision];

      yield* ask(pi, "Inspect the project", done);
      declares(declared, false, false);

      const parallel = plain("parallel_probe");
      yield* ask(
        pi,
        "/goal Verify native tool exposure",
        calls(probe, probe, ...nested),
        calls(parallel, complete("The decision ran alone"), parallel),
        done,
      );
      declares(declared, true, true, true, false);
      rejects(2);
      const [, last] = pi.toolResults("parallel_probe");
      assert.deepEqual(JSON.parse(last.text), [
        "parallel start",
        "parallel end",
        "goal start",
        "goal end",
        "parallel start",
        "parallel end",
      ]);
      const first = pi.goal();
      has(first, { status: "complete", turns: 1 });

      yield* reload(pi);
      yield* ask(pi, "Inspect the completed goal", done);
      declares(declared, false, false);

      const blocked = yield* pi.block(
        "Write the Markdown file to `report.md` and verify its contents",
      );
      declares(declared, true, true, true, true, true, true, false);
      const goals = pi.goals();
      yield* reload(pi);
      assert.deepEqual(pi.goals(), goals);
      const report = { path: "report.md", content: "Verified report\n" };
      const work =
        codemode === "only"
          ? [
              calls(
                plain("codemode", {
                  code: `await tools.write(${JSON.stringify(report)}); text(await tools.read({ path: "report.md" }));`,
                }),
              ),
            ]
          : [
              calls(plain("write", report)),
              calls(plain("read", { path: "report.md" })),
            ];
      yield* ask(
        pi,
        "The prerequisite is resolved. Finish the report.",
        calls(probe, ...nested),
        ...work,
        calls(complete("The whole objective is verified")),
        done,
      );
      declares(declared, false, true, true, ...work.map(() => true), false);
      rejects();
      assert.equal(
        readFileSync(path.join(pi.project, "report.md"), "utf8"),
        report.content,
      );
      const finished = pi.goal();
      has(finished, {
        status: "complete",
        ...Object.fromEntries(
          [
            "objective",
            "createdAt",
            "verification",
            "baselineTokens",
            "turns",
            "maxTurns",
            "activeMilliseconds",
          ].map((field) => [field, blocked[field]]),
        ),
      });
      has(record(finished.lastDecision), { kind: "complete" });

      yield* pi.prompt("/goal clear");
      yield* reload(pi);
      assert.equal(pi.goals().at(-1), null);
      yield* ask(pi, "Inspect the cleared goal", done);
      declares(declared, false, false);

      yield* ask(pi, "/goal Pause before a turn decision", done);
      declares(declared, true, true);
      yield* reload(pi);
      has(pi.goal(), {
        status: "paused",
        turns: 1,
        stopReason: "no turn decision",
      });
      yield* ask(pi, "Inspect the paused goal", done);
      declares(declared, false, false);
      const decision = calls(probe, ...nested, complete("The goal is resumed"));
      yield* ask(pi, "/goal resume", decision, done);
      declares(declared, true, true, false);
      rejects();
      has(pi.goal(), { status: "complete", turns: 2 });

      yield* ask(pi, "/restore-goal", decision, done);
      declares(declared, true, true, false);
      rejects();
      has(pi.goal(), {
        status: "complete",
        objective: first.objective,
        turns: 1,
      });
    });
  }, 120_000);

test(`real Pi enforces tool exclusions in TUI (${goalTool})`, function* (t) {
  const settings = {
    compaction: { enabled: false },
    codemode: { mode: "only" },
  };
  const tools = "killeros_task_list,codemode";
  yield* run(t, { mode: "tui", settings, tools, extension }, function* (pi) {
    const declared = ["codemode", "killeros_task_list"];
    const declares = requests(pi);
    const rejects = nestedRejections(pi, true);
    const stopReason = `${goalTool} is unavailable`;
    yield* pi.prompt("/goal Verify the excluded tool");
    yield* pi.screen(stopReason, "/goal paused");
    pi.counts({ requests: 0 });
    yield* ask(pi, "Inspect the tools", calls(nestedDecision), done);
    declares(declared, false, false, false);
    rejects(0);
    has(pi.goal(), {
      status: "paused",
      turns: 0,
      stopReason,
      lastDecision: undefined,
      turnDecision: undefined,
    });

    const objective = "Finish the blocked objective";
    const blocked = { ...goalState("blocked", 3), objective };
    writeFileSync(
      path.join(pi.directory, "goal.json"),
      JSON.stringify({ version: 1, event: "blocked", state: blocked }),
    );
    yield* pi.prompt(`/restore-goal ${path.join(pi.directory, "goal.json")}`);
    yield* pi.event("session_start", { reason: "reload" });
    yield* ask(pi, "Work without the goal", calls(nestedDecision), done);
    declares(declared, false, false, false);
    rejects(0);
    for (const { body } of pi.provider.requests.slice(2))
      for (const part of ["Status: blocked", objective])
        assert.ok(JSON.stringify(body.messages).includes(part));
    assert.deepEqual(pi.goal(), blocked);
    pi.counts({ requests: 4 });
  });
});
