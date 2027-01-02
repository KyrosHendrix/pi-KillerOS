import { visibleWidth } from "@earendil-works/pi-tui";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import * as Effect from "effect/Effect";
import { test } from "./support/EffectTest.ts";
import { goalState } from "./support/GoalFixtures.ts";
import { record } from "./support/JsonRecord.ts";
import { say } from "./support/LocalProvider.ts";
import {
  scenarioRunner,
  seedMessages,
  tokenUsage,
  type ScenarioPi,
} from "./support/ScenarioPi.ts";

const run = scenarioRunner("killeros-footer-");
const million = { local: 1_000_000 };
const settings = { compaction: { enabled: false, keepRecentTokens: 0 } };

const usageRow = (screen: string): string =>
  screen
    .split("\n")
    .filter((row) => /ctx (?:\d+|—)%/u.test(row))
    .at(-1) ?? "";
const footer = (
  pi: ScenarioPi,
  matches: (row: string, screen: string) => boolean,
  after?: number,
) =>
  Effect.map(
    pi.screenUntil((screen) => {
      const row = usageRow(screen);
      return row !== "" && matches(row, screen);
    }, after),
    usageRow,
  );
const resize = Effect.fnUntraced(function* (pi: ScenarioPi, width: number) {
  const screen = yield* pi.resize(width, 34);
  const rows = screen.split("\n");
  assert.ok(
    rows.every((row) => visibleWidth(row) <= width),
    `the screen fits ${width} columns`,
  );
  const start = rows.lastIndexOf("─".repeat(width)) + 1;
  return { usage: rows[start] ?? "", workspace: rows[start + 1] ?? "" };
});

test("installed Pi terminal updates context capacity and the settings-driven compact hint", function* (t) {
  const windows = { ...million, fractional: 1_050_000 };
  yield* run(t, { mode: "tui", settings, windows }, function* (pi) {
    const file = path.join(pi.agent, "killeros.json");
    const save = (enabled: boolean) =>
      writeFileSync(
        file,
        JSON.stringify({ autoCompaction: { enabled, percentRemaining: 80 } }),
      );
    const show = Effect.fnUntraced(function* (
      text: string,
      hint: boolean,
      ...shown: string[]
    ) {
      const after = pi.terminal.sequence;
      yield* pi.prompt(text);
      return yield* footer(
        pi,
        (row, screen) =>
          row.includes("/compact") === hint &&
          shown.every((value) => screen.includes(value)),
        after,
      );
    });
    const ask = (
      text: string,
      tokens: number,
      hint: boolean,
      usage: string,
    ) => {
      pi.provider.enqueue(say(`${text} answered.`, tokens));
      return show(text, hint, `${text} answered.`, usage);
    };
    yield* ask("Low budget", 850_000, false, "ctx 15% (150K/1M)");
    yield* show("/auto-compact off", true, "ctx 15% (150K/1M) · /compact");
    yield* show("/auto-compact 80", true, "threshold: 80%");
    yield* show("/auto-compact on", false, "on at 80%");
    yield* show("/auto-compact off", true, "off (threshold 80%)");
    yield* ask("Higher budget", 800_000, false, "ctx 20% (200K/1M)");
    yield* pi.prompt("/model compaction/fractional");
    yield* footer(
      pi,
      (row) => row.includes("fractional") && row.includes("/1.05M)"),
    );
    yield* ask("Fractional budget", 1_000_000, true, "ctx 5% (50K/1.05M)");
    const malformed = "{ invalid settings";
    writeFileSync(file, malformed);
    yield* show("/auto-compact on", true, "could not be saved");
    yield* show("/auto-compact status", false, "could not be read");
    save(false);
    yield* show("/reload", true, "ctx 5% (50K/1.05M)");
    save(true);
    yield* ask("Enabled outside", 1_000_000, false, "ctx 5%");
    save(false);
    yield* ask("Disabled outside", 1_000_000, true, "ctx 5%");
    writeFileSync(file, malformed);
    yield* ask("Unreadable", 1_000_000, false, "settings could not be read");
    assert.equal(readFileSync(file, "utf8"), malformed);
    save(false);
    yield* show("/auto-compact status", true, "off (threshold 80%)");
    assert.match((yield* resize(pi, 67)).usage, /ctx 5% \(1\.05M\)/u);
    const narrow = (yield* resize(pi, 34)).usage;
    assert.match(narrow, /ctx 5% · \/compact/u);
    assert.doesNotMatch(narrow, /1\.05M/u);
    pi.counts({ requests: 6 });
  });
}, 90_000);

test("Footer preserves cost, context, goal, and priority information across widths", function* (t) {
  const usage = (total: number) => tokenUsage(0, total);
  const extension = `export default (pi) => pi.registerCommand("footer-summarize", { handler: async (id, ctx) => { await ctx.navigateTree(id.trim(), { summarize: true }); } });`;
  let firstUser = "";
  yield* run(
    t,
    {
      mode: "tui",
      settings,
      windows: million,
      tokenCost: 1,
      extension,
      seed: (session) => {
        firstUser = seedMessages(session);
        session.appendMessage({
          role: "assistant",
          content: [
            { type: "toolCall", id: "seeded", name: "read", arguments: {} },
          ],
          api: "openai-completions",
          provider: "compaction",
          model: "local",
          usage: usage(1),
          stopReason: "toolUse",
          timestamp: 1,
        });
        session.appendMessage({
          role: "toolResult",
          toolCallId: "seeded",
          toolName: "read",
          content: [{ type: "text", text: "Seeded result" }],
          usage: usage(2),
          isError: false,
          timestamp: 1,
        });
        session.appendCompaction("Seeded", firstUser, 1, {}, false, usage(3));
        session.branchWithSummary(firstUser, "Seeded", {}, false, usage(4));
        session.appendUsage("subagent", "compaction", "local", usage(5));
        session.appendCustomEntry("killeros-goal", {
          version: 1,
          event: "set",
          state: { ...goalState("active", 2), maxTurns: 8 },
        });
      },
    },
    function* (pi) {
      const costs = (total: number, ...shown: string[]) =>
        footer(
          pi,
          (row, screen) =>
            row.includes(`$${total}.00`) &&
            shown.every((value) => screen.includes(value)),
        );
      const held = pi.provider.hold(say("The goal turn ends.", 2));
      yield* costs(15, "/goal active · 3/8");
      for (const width of [64, 40, 26])
        assert.match(
          (yield* resize(pi, width)).workspace,
          /\/goal active · 3\/8/u,
        );
      yield* resize(pi, 120);
      held.release();
      yield* costs(17, "/goal paused");

      const beforeCompact = pi.cursor();
      pi.provider.enqueue(
        say("A history summary.", 2),
        say("A turn prefix summary.", 2),
      );
      yield* pi.prompt("/compact");
      yield* pi.event("session_compact", {}, beforeCompact);
      yield* costs(21);

      pi.provider.enqueue(say("The context is measured.", 2));
      yield* pi.settled(yield* pi.prompt("Measure the context"));
      const wide = yield* costs(23);
      const [detail] = /ctx \d+% \([^()]+\/[^()]+\)/u.exec(wide) ?? [];
      assert.ok(detail);
      let showsCost = false;
      for (let width = 2; width <= 120; width += 1) {
        const { usage: row } = yield* resize(pi, width);
        assert.ok(
          !showsCost || row.includes("$"),
          `the cost disappears again at width ${width}`,
        );
        showsCost = row.includes("$");
        if (width >= 12) assert.match(row, /ctx \d+%/u, `width ${width}`);
        if (width >= 18) assert.match(row, /local/u, `width ${width}`);
        if (width === 120) assert.ok(showsCost && row.includes(detail));
      }

      const compaction = pi
        .branch()
        .filter(({ type }) => type === "compaction")
        .at(-1);
      pi.provider.enqueue(say("A tree summary.", 2));
      yield* pi.prompt(`/footer-summarize ${String(record(compaction).id)}`);
      yield* costs(25);
      assert.equal(pi.saved({ type: "branch_summary" }), 2);
      pi.counts({ requests: 5 });
    },
  );
}, 120_000);

const canonical = "https://api.openai.com/v1";
const responses = "openai-responses";
const unsafe = (text: string) => `${text}\x1b]2;owned\x07\x1b[31m`;
const fastModels = [
  ["openai", "gpt-6.1-sol", responses, canonical, "gpt-6.1-sol openai"],
  ["openai", "gpt-5.6-sol", responses, `${canonical}/`, "gpt-5.6-sol openai"],
  ["openai-codex", "codex", responses, canonical, "codex openai"],
] as const;
const slowModels = [
  ["azure", "excluded", responses, canonical, "excluded azure"],
  ["anthropic", "excluded", responses, canonical, "excluded anthropic"],
  ["openai", "chat", "openai-completions", canonical, "chat openai"],
  ["openai", "virtual", "virtual", canonical, "virtual openai"],
  [
    "openai",
    "other-host",
    responses,
    "https://example.invalid/v1",
    "other-host openai",
  ],
  ["openai", "no-endpoint", responses, undefined, "no-endpoint openai"],
  [
    `${unsafe("future_")}private\x1b[0m`,
    `${unsafe("Next")} Model\x1b[0m`,
    responses,
    canonical,
    "next model future private",
  ],
  ["future_provider", "future", responses, canonical, "future future provider"],
  ["constructor", "inherited", responses, canonical, "inherited constructor"],
  ["__proto__", "inherited", responses, canonical, "inherited proto"],
  ["deepseek", "flash", responses, canonical, "flash deepseek"],
] as const;
const capacities = ["200000", "undefined", "0", "-1", "NaN", "Infinity"];
const models = [
  ...[...fastModels, ...slowModels].map(([provider, id, api, baseUrl]) => ({
    provider,
    id,
    api,
    baseUrl,
    contextWindow: "1000000",
  })),
  ...capacities.map((contextWindow) => ({
    provider: "capacity",
    id: `window-${contextWindow.toLowerCase()}`,
    api: responses,
    baseUrl: canonical,
    contextWindow,
  })),
];
const modelExtension = `const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const models = ${JSON.stringify(models)}.map((model) => ({
  name: model.id, reasoning: false, input: ["text"], cost, maxTokens: 2000, ...model, contextWindow: eval(model.contextWindow),
}));
const refuse = () => { throw new Error("The footer test must not start a request"); };
export default function (pi) {
  for (const id of new Set(models.map(({ provider }) => provider)))
    pi.registerProvider({
      id, name: id, stream: refuse, streamSimple: refuse,
      auth: { apiKey: { name: "Fixture key", resolve: async () => ({ auth: { apiKey: "footer-fixture-only" }, source: "fixture" }) } },
      getModels: () => models.filter(({ provider }) => provider === id),
    });
  pi.registerCommand("footer-select", { handler: async (index) => {
    if (!await pi.setModel(models[Number(index)])) throw new Error("Pi rejected the model");
  } });
}`;

test("Footer preserves model and fast mode information across widths", function* (t) {
  yield* run(
    t,
    { mode: "tui", settings, extension: modelExtension },
    function* (pi) {
      const select = Effect.fnUntraced(function* (
        index: number,
        label: string,
      ) {
        yield* pi.prompt(`/footer-select ${index}`);
        return yield* footer(pi, (row) => row.includes(label));
      });
      yield* resize(pi, 120);
      assert.doesNotMatch(yield* select(0, fastModels[0][4]), /\bfast\b/u);
      assert.doesNotMatch((yield* resize(pi, 28)).usage, /\bfast\b/u);
      yield* resize(pi, 120);
      yield* pi.prompt("/codex-fast");
      yield* pi.screen("Fast enabled");
      for (const [index, [, id, , , label]] of fastModels.entries()) {
        yield* select(index, label.replace(" openai", " fast openai"));
        const { usage } = yield* resize(pi, 28);
        assert.ok(usage.includes(`${id} fast`), usage);
        assert.doesNotMatch(usage, /openai/u);
        yield* resize(pi, 120);
      }
      assert.deepEqual(
        ["fast", "openai"].map((text) =>
          pi.terminal.foreground("fast openai", text),
        ),
        [["f2f2f2"], ["808080"]],
      );
      for (const [offset, [, , , , label]] of slowModels.entries()) {
        const row = yield* select(fastModels.length + offset, label);
        assert.doesNotMatch(row, /\bfast\b/u, label);
      }
      const first = fastModels.length + slowModels.length;
      for (const [offset, capacity] of capacities.entries()) {
        const label = `window-${capacity.toLowerCase()} capacity`;
        const row = yield* select(first + offset, label);
        if (capacity === "200000") assert.match(row, /200K/u);
        else {
          assert.match(row, /ctx —%/u, capacity);
          assert.doesNotMatch(row, /\/compact|\(|\b\d+(?:\.\d+)?[KM]\b/u);
        }
      }
      yield* pi.prompt("/codex-fast");
      yield* pi.screen("Fast disabled");
      yield* select(0, fastModels[0][4]);
      pi.counts({ requests: 0 });
    },
  );
}, 120_000);

test("Footer shows the status that other extensions set", function* (t) {
  const extension = `export default function (pi) {
  pi.registerCommand("build-status", {
    handler: async (text, ctx) => {
      ctx.ui.setStatus("z-build", text ? ctx.ui.theme.fg("success", text + "\\n2 warnings") : undefined);
      ctx.ui.setStatus("a-branch", text ? "release branch" : undefined);
    },
  });
}`;
  yield* run(t, { mode: "tui", settings, extension }, function* (pi) {
    yield* pi.screen("❯", "ctx");
    yield* pi.prompt("/build-status Build passed");
    yield* pi.screen("\n release branch Build passed 2 warnings");
    const narrow = yield* pi.resize(20, 34);
    assert.ok(narrow.includes("\n release branch Bu…"), narrow);
    yield* pi.resize(110, 34);
    yield* pi.prompt("/build-status");
    yield* pi.screenUntil((screen) => !screen.includes("release branch"));
  });
});
