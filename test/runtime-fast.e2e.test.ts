import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import * as Effect from "effect/Effect";
import { test } from "./support/EffectTest.ts";
import { has, record, records, stringField } from "./support/JsonRecord.ts";
import { scenarioRunner, type ScenarioPi } from "./support/ScenarioPi.ts";

const run = scenarioRunner("killeros-fast-");
const settings = { compaction: { enabled: false } };
const canonical = "https://api.openai.com/v1";
const priority = { service_tier: "priority" };
const usage = "Usage: /codex-fast [status]";
const noPayload = "undefined";

const urls = {
  canonical,
  slash: `${canonical}/`,
  "other-host": "https://example.invalid/v1",
  insecure: "http://api.openai.com/v1",
  "double-slash": `${canonical}//`,
  "responses-path": `${canonical}/responses`,
  query: `${canonical}?test=1`,
};
const responses = "openai-responses";
const providers = {
  openai: [
    ...Object.entries(urls).map(([id, baseUrl]) => ({
      id,
      baseUrl,
      api: responses,
    })),
    { id: "completions", baseUrl: canonical, api: "openai-completions" },
    { id: "virtual", baseUrl: canonical, api: "virtual" },
  ],
  "openai-codex": [
    { id: "codex-local", baseUrl: urls["other-host"], api: responses },
  ],
  ...Object.fromEntries(
    ["anthropic", "OpenAI", "azure"].map((name) => [
      name,
      [{ id: "excluded", baseUrl: canonical, api: responses }],
    ]),
  ),
};

const extension = `import { createAssistantMessageEventStream } from ${JSON.stringify(import.meta.resolve("@earendil-works/pi-ai"))};
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const streamSimple = (model, context, options) => {
  const stream = createAssistantMessageEventStream();
  const { content } = context.messages.findLast(({ role }) => role === "user");
  const prompt = typeof content === "string" ? content : content[0].text;
  const payload = prompt === ${JSON.stringify(noPayload)} ? undefined : JSON.parse(prompt);
  void (async () => {
    const text = JSON.stringify({ sent: await options.onPayload(payload, model) });
    stream.push({ type: "done", reason: "stop", message: {
      role: "assistant", content: [{ type: "text", text }], api: model.api, provider: model.provider, model: model.id,
      usage: { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } }, stopReason: "stop", timestamp: Date.now(),
    } });
  })();
  return stream;
};
export default function (pi) {
  for (const [id, models] of Object.entries(${JSON.stringify(providers)}))
    pi.registerProvider({
      id, name: id, stream: streamSimple, streamSimple,
      auth: { apiKey: { name: "Fixture key", resolve: async () => ({ auth: { apiKey: "fast-fixture-only" }, source: "fixture" }) } },
      getModels: () => models.map((model) => ({
        name: model.id, provider: id, reasoning: false, input: ["text"], cost, contextWindow: 100000, maxTokens: 2000, ...model,
      })),
    });
}`;

const send = Effect.fnUntraced(function* (pi: ScenarioPi, payload: unknown) {
  const text = payload === undefined ? noPayload : JSON.stringify(payload);
  yield* pi.settled(yield* pi.prompt(text));
  const answers = pi.branch().filter(({ type }) => type === "message");
  const { content, errorMessage } = record(answers.at(-1)?.message);
  assert.equal(errorMessage, undefined);
  return stringField(records(content)[0], "text");
});

const sent = (value: unknown): string => JSON.stringify({ sent: value });

const command = Effect.fnUntraced(function* (
  pi: ScenarioPi,
  text: string,
  message: string,
  type: string = "info",
) {
  yield* pi.notices();
  yield* pi.prompt(text);
  assert.deepEqual(yield* pi.notices(), [{ message, type }]);
});

const select = Effect.fnUntraced(function* (
  pi: ScenarioPi,
  provider: string,
  modelId: string,
) {
  has(yield* pi.command("set_model", { provider, modelId }), { id: modelId });
});

test("real Pi /codex-fast controls process-local state, status, and footer", function* (t) {
  yield* run(t, { mode: "tui", settings, extension }, function* (pi) {
    const payload = { model: "codex-local", input: [] };
    const footer = (label: string) =>
      pi.screenUntil((screen) =>
        screen
          .split("\n")
          .some((line) => line.includes("ctx") && line.includes(label)),
      );
    yield* pi.prompt("/model openai-codex/codex-local");
    yield* footer("codex-local openai");
    assert.equal(yield* send(pi, payload), sent(payload));
    yield* pi.prompt("/codex-fast");
    yield* pi.screen("Fast enabled");
    yield* footer("codex-local fast openai");
    assert.equal(yield* send(pi, payload), sent({ ...payload, ...priority }));
    yield* pi.prompt("/codex-fast on");
    yield* pi.screen(usage);
    const before = pi.cursor();
    yield* pi.prompt("/probe-reload");
    yield* pi.event("session_start", { reason: "reload" }, before);
    yield* pi.prompt("/codex-fast status");
    yield* pi.screen("Codex fast mode: enabled");
    yield* footer("codex-local fast openai");
    assert.equal(yield* send(pi, payload), sent({ ...payload, ...priority }));
    yield* pi.prompt("/codex-fast");
    yield* pi.screen("Fast disabled");
    yield* footer("codex-local openai");
    assert.equal(yield* send(pi, payload), sent(payload));
  });
});

test("real Pi /codex-fast stays local to one RPC process", function* (t) {
  yield* run(t, { settings, extension }, function* (pi) {
    const payload = { model: "codex-local", input: [] };
    const plain = sent(payload);
    const fast = sent({ ...payload, ...priority });
    const status = (state: string) =>
      command(pi, "/codex-fast status", `Codex fast mode: ${state}`);
    yield* select(pi, "openai-codex", "codex-local");
    yield* status("disabled");
    assert.equal(yield* send(pi, payload), plain);
    yield* command(pi, "/codex-fast", "Fast enabled");
    yield* command(pi, "/codex-fast   status  ", "Codex fast mode: enabled");
    assert.equal(yield* send(pi, payload), fast);
    for (const argument of ["on", "off now"]) {
      yield* command(pi, `/codex-fast ${argument}`, usage, "error");
      assert.equal(yield* send(pi, payload), fast);
    }
    yield* command(pi, "/codex-fast", "Fast disabled");
    assert.equal(yield* send(pi, payload), plain);
    yield* command(pi, "/codex-fast", "Fast enabled");
    yield* select(pi, "azure", "excluded");
    yield* status("enabled");
    assert.doesNotMatch(
      readFileSync(path.join(pi.agent, "killeros.json"), "utf8"),
      /fast|codex/iu,
    );
    yield* pi.restart();
    yield* status("disabled");
    yield* select(pi, "openai-codex", "codex-local");
    assert.equal(yield* send(pi, payload), plain);
  });
});

for (const mode of ["print", "json"] as const)
  test(`real Pi /codex-fast status makes no request in ${mode} mode`, function* (t) {
    yield* run(t, { settings }, function* (pi) {
      const output = yield* pi.oneShot(mode, "/codex-fast status");
      assert.doesNotMatch(output, /usage: \/codex-fast|unknown command/iu);
      pi.counts({ requests: 0 });
    });
  });

test("real Pi /codex-fast transforms only eligible payloads and survives reload", function* (t) {
  yield* run(t, { settings, extension }, function* (pi) {
    const exact = Effect.fnUntraced(function* (
      provider: string,
      id: string,
      payloads: readonly unknown[],
      eligible: boolean,
    ) {
      yield* select(pi, provider, id);
      for (const payload of payloads)
        assert.equal(
          yield* send(pi, payload),
          sent(eligible ? { ...record(payload), ...priority } : payload),
          `${provider}/${id} ${JSON.stringify(payload)}`,
        );
    });
    const tiers = (model: string) => [
      { model, input: [], metadata: { task: "test" } },
      ...["flex", "default", "priority"].map((service_tier) => ({
        model,
        service_tier,
        input: [],
      })),
    ];
    const values = [null, [], "request", 42, undefined];
    const withoutModel = { input: [], service_tier: "flex" };

    yield* exact("openai", "canonical", tiers("canonical"), false);
    yield* command(pi, "/codex-fast", "Fast enabled");
    for (const id of ["canonical", "slash"])
      yield* exact("openai", id, tiers(id), true);
    yield* exact("openai-codex", "codex-local", tiers("codex-local"), true);
    yield* exact("openai-codex", "codex-local", [withoutModel], true);
    yield* exact("openai-codex", "codex-local", values, false);
    yield* exact(
      "openai",
      "canonical",
      [
        withoutModel,
        { ...withoutModel, model: "another-model" },
        { ...withoutModel, model: null },
        ...values,
      ],
      false,
    );
    for (const id of [
      "other-host",
      "insecure",
      "double-slash",
      "responses-path",
      "query",
      "completions",
      "virtual",
    ])
      yield* exact("openai", id, tiers(id).slice(0, 2), false);
    for (const provider of ["anthropic", "OpenAI", "azure"])
      yield* exact(provider, "excluded", tiers("excluded").slice(0, 2), false);

    const before = pi.cursor();
    yield* pi.prompt("/probe-reload");
    yield* pi.event("session_start", { reason: "reload" }, before);
    yield* exact("openai", "canonical", tiers("canonical"), true);
    yield* command(pi, "/codex-fast", "Fast disabled");
    for (const [provider, id] of [
      ["openai", "canonical"],
      ["openai-codex", "codex-local"],
    ])
      yield* exact(provider, id, tiers(id).slice(0, 2), false);
  });
}, 120_000);
