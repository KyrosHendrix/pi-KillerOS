import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "./support/EffectTest.ts";
import { goalState } from "./support/GoalFixtures.ts";
import { has, record, records, type Json } from "./support/JsonRecord.ts";
import { decide, say, streamFailure } from "./support/LocalProvider.ts";
import {
  declares,
  goalTool,
  scenarioRunner,
  seedMessages,
  type ScenarioPi,
} from "./support/ScenarioPi.ts";

const run = scenarioRunner("killeros-native-provider-");
const testKey = "local-test-key";
const goalObjective = "Verify provider retry recovery";
const working = /(?:esc to interrupt|Retrying)/u;

function nativeExtension(options: {
  provider: "openai" | "azure" | "mistral";
  transport: string;
  model?: Json;
  stream: Json;
}): string {
  const { provider, transport, model = {}, stream } = options;
  return `import fs from "node:fs";
import { ${provider}Provider } from ${JSON.stringify(import.meta.resolve(`@earendil-works/pi-ai/providers/${provider}`))};
process.env.${provider === "azure" ? "AZURE_OPENAI" : provider.toUpperCase()}_API_KEY = ${JSON.stringify(testKey)};
const native = ${provider}Provider();
let calls = 0;
const send = async (request, body) => { ${transport} };
const localFetch = async (input, init) => {
  const request = new Request(input, init);
  const body = await request.text();
  calls += 1;
  fs.appendFileSync(new URL("./native.jsonl", import.meta.url), JSON.stringify({
    method: request.method, url: request.url, body: JSON.parse(body),
    authorization: request.headers.get("authorization"), apiKey: request.headers.get("api-key"),
  }) + "\\n");
  return send(request, body);
};
export default (pi) => pi.registerProvider({
  ...native,
  streamSimple: (model, context, options) => native.streamSimple(
    { ...model, ...${JSON.stringify(model)} }, context,
    { ...options, ...${JSON.stringify(stream)}, fetch: localFetch },
  ),
});`;
}

const nativeRequests = (pi: ScenarioPi): Json[] =>
  readFileSync(path.join(pi.directory, "native.jsonl"), "utf8")
    .split("\n")
    .slice(0, -1)
    .map((line) => record(JSON.parse(line)));

const rejection = "Priority is not available for this test account";
const reject = (status: number): string =>
  `return Response.json({ error: { message: ${JSON.stringify(rejection)}, type: "invalid_request_error", code: "priority_rejected" } },
    { status: ${status}, headers: { "retry-after-ms": "1" } });`;

const openai = {
  provider: "openai",
  api: "openai-responses",
  modelId: "gpt-6.1-sol",
  model: "gpt-6.1-sol",
  url: "https://api.openai.com/v1/responses",
  authorization: `Bearer ${testKey}`,
  apiKey: null,
  tier: "priority",
  stream: { maxRetries: 1 },
} as const;
const azure = {
  ...openai,
  provider: "azure",
  model: "local-deployment",
  tier: undefined,
} as const;
const azureStream = (modelId: string) => ({
  maxRetries: 0,
  env: {
    AZURE_OPENAI_BASE_URL: "https://killeros-test.ai.azure.com",
    AZURE_OPENAI_DEPLOYMENT_NAME_MAP: `${modelId}=local-deployment`,
  },
});
const oauthToken = "local-test-chatgpt-token";
const signIn = `
fs.writeFileSync(process.env.PI_CODING_AGENT_DIR + "/auth.json", JSON.stringify({ openai: {
  type: "oauth", access: "${oauthToken}", refresh: "local-test-refresh-token",
  expires: Date.now() + 3_600_000, clientId: "local-test-client", scopes: ["chatgpt.tokens.use.direct"],
} }));`;

for (const { title, status, attempts, target, setup } of [
  {
    title:
      "native OpenAI API-key 400 preserves high and low sampling without retry",
    status: 400,
    attempts: 1,
    target: openai,
    setup: "",
  },
  {
    title:
      "native OpenAI OAuth 400 preserves high and low sampling without retry",
    status: 400,
    attempts: 1,
    target: { ...openai, authorization: `Bearer ${oauthToken}` },
    setup: signIn,
  },
  {
    title:
      "native OpenAI 429 retries once with unchanged high and low sampling",
    status: 429,
    attempts: 2,
    target: openai,
    setup: "",
  },
  {
    title: "native Azure Responses excludes priority before and after reload",
    status: 400,
    attempts: 1,
    target: {
      ...azure,
      api: "azure-openai-responses",
      url: "https://killeros-test.ai.azure.com/openai/v1/responses",
      authorization: null,
      apiKey: testKey,
      stream: azureStream(azure.modelId),
    },
    setup: "",
  },
  {
    title: "native Azure Foundry excludes priority before and after reload",
    status: 400,
    attempts: 1,
    target: {
      ...azure,
      api: "openai-completions",
      modelId: "deepseek-v4-pro",
      url: "https://killeros-test.ai.azure.com/openai/v1/chat/completions",
      stream: azureStream("deepseek-v4-pro"),
    },
    setup: "",
  },
] as const)
  test(title, function* (t) {
    const { provider, api, modelId, authorization, apiKey } = target;
    const extension =
      nativeExtension({
        provider,
        transport: reject(status),
        model: {
          samplingParams: { temperature: 1, top_p: 0.95 },
          samplingParamsByThinkingLevel: {
            high: { temperature: 0.6 },
            low: { temperature: 0.2, top_p: 0.8 },
          },
        },
        stream: target.stream,
      }) + setup;
    yield* run(t, { extension }, function* (pi) {
      yield* pi.command("set_model", { provider, modelId });
      yield* pi.prompt("/codex-fast");
      let seen = 0;
      for (const [level, temperature, topP] of [
        ["high", 0.6, 0.95],
        ["low", 0.2, 0.8],
      ] as const) {
        yield* pi.command("set_thinking_level", { level });
        yield* pi.settled(yield* pi.prompt("Test the rejection locally"));
        const requests = nativeRequests(pi).slice(seen);
        seen += attempts;
        assert.equal(requests.length, attempts);
        for (const { url, body, ...headers } of requests) {
          assert.deepEqual(headers, { method: "POST", authorization, apiKey });
          const { origin, pathname } = new URL(String(url));
          assert.equal(`${origin}${pathname}`, target.url);
          has(record(body), {
            model: target.model,
            service_tier: target.tier,
            temperature,
            top_p: topP,
          });
        }
        const answer = record(pi.branch().at(-1)?.message);
        has(answer, {
          role: "assistant",
          provider,
          api,
          model: modelId,
          stopReason: "error",
        });
        assert.match(String(answer.errorMessage), new RegExp(rejection, "u"));
        yield* pi.prompt("/probe-reload");
        yield* pi.prompt("/codex-fast status");
        assert.deepEqual((yield* pi.notices()).at(-1), {
          message: "Codex fast mode: enabled",
          type: "info",
        });
      }
    });
  });

const mistral = nativeExtension({
  provider: "mistral",
  transport: `const { providers } = JSON.parse(fs.readFileSync(process.env.PI_CODING_AGENT_DIR + "/models.json", "utf8"));
  const { baseUrl, apiKey } = providers.compaction;
  const failing = calls === 1;
  const response = await fetch(baseUrl + "/chat/completions", {
    method: "POST", body, signal: request.signal,
    headers: { "content-type": "application/json", authorization: "Bearer " + apiKey },
  });
  const answer = await response.text();
  return new Response(
    failing ? answer.replace('"finish_reason":"stop"', '"finish_reason":"error"') : answer,
    { headers: { "content-type": "text/event-stream" } },
  );`,
  stream: {},
});

for (const { title, status, native } of [
  {
    title:
      "active faux provider retries preserve goal ownership until settlement",
    status: "active",
    native: false,
  },
  {
    title:
      "faux provider retry capacity-blocked preserves completion permission until settlement",
    status: "blocked",
    native: false,
  },
  {
    title:
      "active native Mistral retry preserves goal ownership until settlement",
    status: "active",
    native: true,
  },
  {
    title:
      "blocked native Mistral retry preserves completion permission until settlement",
    status: "blocked",
    native: true,
  },
] as const)
  test(title, function* (t) {
    const capacity = "Selected model is at capacity";
    yield* run(
      t,
      {
        mode: "tui",
        settings: {
          compaction: { enabled: false },
          retry: {
            enabled: true,
            maxRetries: 1,
            baseDelayMs: 1,
            maxAgentDelayMs: 1,
          },
        },
        killeros: { completionSound: true },
        seed: (session) => {
          seedMessages(session);
          if (status === "blocked")
            session.appendCustomEntry("killeros-goal", {
              version: 1,
              event: "blocked",
              state: { ...goalState("blocked", 1), objective: goalObjective },
            });
        },
        ...(native ? { extension: mistral } : {}),
      },
      function* (pi) {
        const receipts = () =>
          pi.saved({ type: "custom", customType: "killeros-worked-for" });
        if (native) {
          yield* pi.prompt("/model mistral/mistral-small-latest");
          yield* pi.screen("Model: mistral-small-latest");
        }
        const holds = [
          native ? say("") : streamFailure(capacity),
          decide({ status: "complete", evidence: "Recovered and verified" }),
          say("Goal finished after recovery"),
        ].map((reply) => pi.provider.hold(reply));
        const before = yield* pi.prompt(
          status === "active"
            ? `/goal ${goalObjective}`
            : "The prerequisite is resolved. Verify and complete the original goal.",
        );
        for (const [index, saved] of [status, status, "complete"].entries()) {
          const request = yield* pi.request(index + 1);
          assert.equal(declares(request, goalTool), index < 2);
          yield* pi.screenUntil((screen) => working.test(screen));
          has(pi.goal(), {
            status: saved,
            turns: 1,
            maxTurns: 20,
            objective: goalObjective,
          });
          assert.deepEqual(
            [
              pi.events("agent_settled").length,
              receipts(),
              pi.terminal.bellCount,
            ],
            [0, 0, 0],
          );
          holds[index].release();
        }
        yield* pi.settled(before);
        yield* pi.screenUntil(
          (screen) =>
            pi.terminal.bellCount > 0 &&
            screen.includes("❯") &&
            !working.test(screen),
        );
        has(pi.goal(), { status: "complete", turns: 1, maxTurns: 20 });
        assert.deepEqual(
          pi
            .events("agent_end")
            .map(({ stopReason, errorMessage }) => [stopReason, errorMessage]),
          [
            ["error", native ? "Provider stopped with: error" : capacity],
            ["stop", undefined],
          ],
        );
        const [receipt] = pi
          .branch()
          .filter(({ customType }) => customType === "killeros-worked-for");
        has(record(receipt.data), { version: 4, outcome: "done" });
        assert.deepEqual(
          [
            pi.events("agent_settled").length,
            receipts(),
            pi.terminal.bellCount,
          ],
          [1, 1, 1],
        );
        if (native)
          for (const request of nativeRequests(pi)) {
            has(request, {
              url: "https://api.mistral.ai/v1/chat/completions",
              authorization: `Bearer ${testKey}`,
            });
            assert.ok(records(record(request.body).messages).length > 0);
          }
      },
    );
  });
