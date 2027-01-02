import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import * as Effect from "effect/Effect";
import { visibleWidth } from "@earendil-works/pi-tui";
import { test, wait } from "./support/EffectTest.ts";
import { has, record, stringField, type Json } from "./support/JsonRecord.ts";
import {
  say,
  type ProviderCall,
  type ProviderReply,
} from "./support/LocalProvider.ts";
import { fixtureProvider, seedMessages } from "./support/ScenarioPi.ts";
import { scenarioRunner, type ScenarioPi } from "./support/ScenarioPi.ts";

const run = scenarioRunner("killeros-activity-");
const frames = [..."⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"];
const mapping = "Mapping… (esc to interrupt · understanding request)";
const reviewing = "Reviewing… (esc to interrupt · reading the result)";
const recovering = "Recovering… (esc to interrupt · tool failed)";
const responding = "Responding… (esc to interrupt · assembling the answer)";
const using = (tool: string) => `Working… (esc to interrupt · using ${tool})`;
const accent = "\\x1b\\[38;(?:2;215;119;87|5;173)m";
const styledGlyph = new RegExp(
  `${accent}([${frames.join("")}])(?: |(?:\\x1b\\[[\\d;]*m| )*${accent})Mapping…`,
  "gu",
);
const styledHint =
  /\x1b\[38;(?:2;128;128;128|5;244)m\(\x1b\[1mesc\x1b\[22m to interrupt · understanding request\)/u;
const thinkingMark = "<thinking>";

const probe = (
  options: { tools?: string[]; models?: string[]; followUp?: string } = {},
): string => `
import { existsSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
const { tools = [], models = [], followUp } = ${JSON.stringify(options)};
const fetchNow = globalThis.fetch;
globalThis.fetch = async (...request) => {
  const response = await fetchNow(...request);
  const body = response.body
    ?.pipeThrough(new TextDecoderStream())
    .pipeThrough(new TransformStream({
      transform: (chunk, controller) =>
        controller.enqueue(chunk.replace('"content":"${thinkingMark}', '"reasoning_content":"')),
    }))
    .pipeThrough(new TextEncoderStream());
  return new Response(body, response);
};
export default function activityProbe(pi) {
  let calls = 0;
  let followed = false;
  const select = (ctx, index) =>
    pi.setModel(ctx.modelRegistry.find("${fixtureProvider}", models[index]));
  for (const name of tools)
    pi.registerTool({
      name,
      label: "Activity fixture",
      description: "Perform one controlled operation",
      parameters: { type: "object", properties: {} },
      execute: async (_id, _params, _signal, _update, ctx) => {
        if (name === "failing-tool") throw new Error("The controlled tool failed");
        if (name === "switch-model") await select(ctx, 1);
        return { content: [{ type: "text", text: "Done" }] };
      },
    });
  pi.registerCommand("select-model", {
    description: "Select a fixture model",
    handler: async (index, ctx) => {
      await select(ctx, Number(index));
      ctx.ui.notify("Selected model " + index, "info");
    },
  });
  pi.registerCommand("queue-follow-up", {
    description: "Queue a follow-up message",
    handler: async (text) => pi.sendUserMessage(text, { deliverAs: "followUp" }),
  });
  pi.on("tool_call", async () => {
    const release = new URL("tool-" + ++calls + ".release", import.meta.url);
    while (!existsSync(release)) await sleep(5);
  });
  pi.on("agent_before_settle", () => {
    if (!followUp || followed) return;
    followed = true;
    pi.sendUserMessage(followUp, { deliverAs: "followUp" });
  });
}
`;

function activity(screen: string): string[] {
  return screen
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => frames.includes(line.slice(0, 1)))
    .map((line) => line.slice(1).trim());
}

const shows = (pi: ScenarioPi, copy: string, model = "gpt-5.4") =>
  pi.screenUntil((screen) =>
    isDeepStrictEqual(activity(screen), [`${copy} · ${model}`]),
  );

const settles = Effect.fnUntraced(function* (pi: ScenarioPi, after: number) {
  yield* pi.settled(after);
  yield* pi.screenUntil((screen) => activity(screen).length === 0);
});

const selectModel = Effect.fnUntraced(function* (
  pi: ScenarioPi,
  index: number,
) {
  yield* pi.prompt(`/select-model ${index}`);
  yield* pi.screen(`Selected model ${index}`);
});

type Step = [
  tool: string,
  args: Json,
  started: string,
  finished: string,
  model?: string,
];

const runTools = Effect.fnUntraced(function* (
  pi: ScenarioPi,
  steps: Step[],
  answer: ProviderReply,
) {
  const answers = [
    ...steps.map(([name, args]): ProviderReply => {
      const calls: ProviderCall[] = [{ name, arguments: args }];
      return { kind: "calls", calls };
    }),
    answer,
  ].map((reply) => pi.provider.hold(reply));
  const before = yield* pi.prompt("Run each controlled tool.");
  yield* shows(pi, mapping);
  for (const [index, [, , started, finished]] of steps.entries()) {
    answers[index].release();
    yield* shows(pi, started);
    writeFileSync(path.join(pi.directory, `tool-${index + 1}.release`), "");
    yield* pi.request(index + 2);
    yield* shows(pi, finished);
  }
  answers[steps.length].release();
  return before;
});

const rawOutput = (pi: ScenarioPi): string =>
  Buffer.from(
    stringField(record(JSON.parse(pi.terminal.diagnostics())), "rawBase64"),
    "base64",
  ).toString("utf8");

test("Activity lifecycle copy tracks real request progress and settles truthfully", function* (t) {
  const models = ["gpt-5.4", "gpt-5.5"];
  yield* run(
    t,
    {
      mode: "tui",
      model: models[0],
      windows: { [models[0]]: 100_000, [models[1]]: 100_000 },
      tools: "+read,+powershell",
      extension: probe({
        tools: [
          "bash",
          "powershell",
          "my-tool",
          "switch-model",
          "failing-tool",
        ],
        models,
        followUp: "Continue with the queued work.",
      }),
    },
    function* (pi) {
      const target = path.join(pi.project, "target.txt");
      writeFileSync(target, "before\n");
      const edits = [{ oldText: "before", newText: "after" }];
      const first = pi.provider;
      const before = yield* runTools(
        pi,
        [
          [
            "read",
            { path: "target.txt" },
            "Inspecting… (esc to interrupt · reading relevant code)",
            reviewing,
          ],
          [
            "edit",
            { path: "target.txt", edits },
            "Changing… (esc to interrupt · editing)",
            reviewing,
          ],
          [
            "bash",
            { command: "echo fixture" },
            "Running… (esc to interrupt · command)",
            reviewing,
          ],
          [
            "powershell",
            { command: "echo fixture" },
            "Running… (esc to interrupt · command)",
            reviewing,
          ],
          ["my-tool", {}, using("my-tool"), reviewing],
          ["switch-model", {}, using("switch-model"), reviewing],
          ["failing-tool", {}, using("failing-tool"), recovering],
        ],
        { kind: "text", content: "The controlled work is finished." },
      );
      const followUp = first.hold();
      has((yield* pi.request(9)).body, { model: models[1] });
      yield* shows(pi, mapping);
      assert.equal(pi.events("agent_settled").length, 0);
      followUp.release();
      yield* settles(pi, before);
      assert.equal(readFileSync(target, "utf8"), "after\n");

      const thinking = first.holdPartialResponse(`${thinkingMark}Consider it`);
      const next = yield* pi.prompt("Run independently after the switch.");
      yield* pi.screen("Consider it");
      yield* shows(pi, mapping, models[1]);
      thinking.release();
      yield* settles(pi, next);

      const partial = first.holdPartialResponse("The answer starts");
      const last = yield* pi.prompt("Answer slowly.");
      yield* pi.screen("The answer starts");
      yield* shows(pi, responding, models[1]);
      partial.release();
      yield* settles(pi, last);
    },
  );
}, 120_000);

test("Activity keeps the original model while a settled request leaves pending work", function* (t) {
  const models = ["gpt-5.4", "gpt-5.5"];
  yield* run(
    t,
    {
      mode: "tui",
      model: models[0],
      windows: { [models[0]]: 100_000, [models[1]]: 100_000 },
      settings: { compaction: { enabled: false } },
      extension: probe({ models }),
    },
    function* (pi) {
      pi.provider.hold();
      const before = yield* pi.prompt("Start the interrupted request.");
      yield* shows(pi, mapping);
      yield* pi.prompt("/queue-follow-up Pending follow-up");
      yield* pi.screen("Follow-up: Pending follow-up");
      yield* pi.prompt("/compact");
      yield* pi.screen("Nothing to compact", "Follow-up: Pending follow-up");
      const settled = yield* pi.event("agent_settled", {}, before);
      has(settled, { idle: true, pending: true });
      yield* pi.screenUntil((screen) => activity(screen).length === 0);

      yield* selectModel(pi, 1);
      const retained = pi.provider.hold();
      const pending = pi.provider.hold();
      const next = yield* pi.prompt("Continue the interrupted request.");
      has((yield* pi.request(2)).body, { model: models[1] });
      yield* shows(pi, mapping);
      retained.release();
      yield* pi.request(3);
      yield* shows(pi, responding);
      pending.release();
      yield* settles(pi, next);
    },
  );
}, 120_000);

test("Activity stays out of RPC, print and JSON output", function* (t) {
  yield* run(t, {}, function* (pi) {
    const words = /esc to interrupt|Mapping…|Responding…|[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/u;
    pi.provider.queueStop();
    const seen: unknown[] = [];
    const settled = pi.rpc.waitForRecord(
      ({ type }) => {
        seen.push(type);
        return type === "agent_settled";
      },
      { after: pi.rpc.currentSequence, signal: t.signal },
    );
    const before = yield* pi.prompt("Answer in RPC mode.");
    yield* wait(settled);
    yield* pi.settled(before);
    assert.ok(!seen.includes("extension_ui_request"));
    for (const mode of ["print", "json"] as const) {
      pi.provider.queueStop();
      const output = yield* pi.oneShot(mode, `Answer in ${mode} mode.`);
      assert.match(output, /The scripted request has settled\./u);
      assert.doesNotMatch(output, words);
    }
  });
});

test("Activity renders the orange glyph loop and contextual status styling", function* (t) {
  yield* run(
    t,
    {
      mode: "tui",
      model: "gpt-5.4",
      windows: { "gpt-5.4": 100_000 },
      settings: { hideThinkingBlock: true },
      extension: probe(),
      seed: (session) => seedMessages(session),
    },
    function* (pi) {
      const start = pi.provider.hold({
        kind: "text",
        content: `${thinkingMark}A hidden thought`,
      });
      const before = yield* pi.prompt("Show the styled activity.");
      const glyphs = (): string[] =>
        [...rawOutput(pi).matchAll(styledGlyph)]
          .map(([, glyph]) => glyph)
          .filter((glyph, index, all) => glyph !== all[index - 1]);
      yield* pi.screenUntil(() => glyphs().length > frames.length);
      const loop = glyphs();
      const offset = frames.indexOf(loop[0]);
      assert.deepEqual(
        loop,
        loop.map((_, index) => frames[(offset + index) % frames.length]),
      );
      assert.match(rawOutput(pi), styledHint);
      start.release();
      yield* settles(pi, before);
      const hidden = yield* pi.screen("└ Thinking…");
      assert.ok(!hidden.includes("A hidden thought"));

      const partial = pi.provider.holdPartialResponse("Styled response");
      const next = yield* pi.prompt("Resize the terminal.");
      yield* shows(pi, responding);
      const narrow = yield* pi.resize(44, 32);
      const [line] = activity(narrow);
      assert.ok(line.startsWith("Responding…") && !line.includes("gpt-5.4"));
      assert.ok(narrow.split("\n").every((line) => visibleWidth(line) <= 44));
      partial.release();
      yield* settles(pi, next);
    },
  );
}, 120_000);

test("Activity sanitizes custom tool names and appends the model suffix to every state", function* (t) {
  const controls = Array.from({ length: 32 }, (_, index) =>
    String.fromCharCode(128 + index),
  ).join("");
  const models = [
    "local",
    "  GPT-5.4  ",
    "\x1b[31mGPT\n5.4\x1b]2;activity-model\x07\0",
    "   ",
  ];
  const names = [
    `custom${controls}tool`,
    "custom中".repeat(20),
    `${"danger\n\0  name ".repeat(10)}e\u0301😀中\x1b[31mred\x1b]2;title\x07`,
  ];
  yield* run(
    t,
    {
      mode: "tui",
      windows: Object.fromEntries(models.map((model) => [model, 100_000])),
      tools: "+read",
      extension: probe({ tools: names, models }),
    },
    function* (pi) {
      yield* selectModel(pi, 1);
      const shown = [
        "customtool",
        "custom中custom中custom中custom…",
        "danger name danger name danger …",
      ];
      const before = yield* runTools(
        pi,
        names.map((name, index) => [name, {}, using(shown[index]), reviewing]),
        { kind: "text", content: "Every name was shown." },
      );
      yield* settles(pi, before);
      for (const [index, suffix] of [
        [2, "gpt5.4"],
        [3, "unknown model"],
      ] as const) {
        yield* selectModel(pi, index);
        const response = pi.provider.hold();
        const next = yield* pi.prompt(`Use model ${index}.`);
        has((yield* pi.request(index + 3)).body, { model: models[index] });
        yield* shows(pi, mapping, suffix);
        response.release();
        yield* settles(pi, next);
      }
    },
  );
}, 120_000);

test("Activity working message shows the running Task list step", function* (t) {
  const step = "(esc to interrupt · Build the parser fix)";
  yield* run(
    t,
    {
      mode: "tui",
      model: "gpt-5.4",
      windows: { "gpt-5.4": 100_000 },
      tools: "+read",
      extension: probe({ tools: ["failing-tool"] }),
    },
    function* (pi) {
      const steps = [
        { text: "Build the parser fix", status: "running" },
        { text: "Verify the release", status: "pending" },
      ];
      const before = yield* runTools(
        pi,
        [
          [
            "killeros_task_list",
            { steps },
            using("killeros_task_list"),
            `Reviewing… ${step}`,
          ],
          ["failing-tool", {}, `Working… ${step}`, recovering],
        ],
        { kind: "text", content: "The first step is done." },
      );
      yield* pi.settled(before);
      const partial = pi.provider.holdPartialResponse("The next answer");
      const next = yield* pi.prompt("Continue the running step.");
      yield* shows(pi, `Responding… ${step}`);
      partial.release();
      yield* settles(pi, next);
    },
  );
}, 120_000);

test("The working message names the key that interrupts", function* (t) {
  yield* run(t, { mode: "tui" }, function* (pi) {
    const bind = Effect.fnUntraced(function* (keys: string | string[]) {
      writeFileSync(
        path.join(pi.agent, "keybindings.json"),
        JSON.stringify({ "app.interrupt": keys }),
      );
      const after = pi.terminal.sequence;
      yield* pi.prompt("/reload");
      yield* pi.screenUntil((screen) => screen.includes("Reloaded"), after);
    });
    yield* bind([]);
    const unbound = pi.provider.hold(say("Answered without the key."));
    const started = yield* pi.prompt("Answer without the key.");
    yield* pi.screen("Mapping… (understanding request)");
    unbound.release();
    yield* pi.settled(started);

    yield* bind(["ctrl+q", "escape"]);
    const answer = pi.provider.hold(say("Never shown."));
    const before = yield* pi.prompt("Wait for the key.");
    yield* pi.screen("Mapping… (ctrl+q/esc to interrupt · ");
    pi.terminal.write("\x11");
    yield* pi.event("agent_settled", { aborted: true }, before);
    answer.release();
  });
});
