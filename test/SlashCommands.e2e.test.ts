import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import * as Effect from "effect/Effect";
import { createSlashCommandResolver } from "../src/commands.ts";
import { test } from "./support/EffectTest.ts";
import { has, record, records, type Json } from "./support/JsonRecord.ts";
import { scenarioRunner, type ScenarioPi } from "./support/ScenarioPi.ts";

const run = scenarioRunner("killeros-slash-");
const enter = "\x1b[13u";
const extension = String.raw`import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { CURSOR_MARKER, visibleWidth, stripTerminalSequences } from ${JSON.stringify(import.meta.resolve("@earendil-works/pi-tui"))};
const here = (name) => fileURLToPath(new URL(name, import.meta.url));
const handler = async () => {};
export default (pi) => {
  fs.mkdirSync(here("./skills/review"), { recursive: true });
  fs.writeFileSync(here("./skills/review/SKILL.md"), "---\nname: review\ndescription: Review fixture\n---\nReview fixture");
  fs.writeFileSync(here("./release.md"), "---\ndescription: Release fixture\n---\nRelease fixture");
  pi.on("resources_discover", () => ({ skillPaths: [here("./skills")], promptPaths: [here("./release.md")] }));
  pi.registerCommand(fs.existsSync(here("./removed")) ? "new-command" : "variants", { description: "Dynamic fixture", handler });
  pi.registerCommand("unsafe\x1b]2;owned\x07", { description: "Unsafe fixture", handler });
  pi.registerCommand("constructor", { description: "Build", handler });
  pi.registerCommand("hostile", { description: "Run \x1b]2;owned\x07\x1b[31msafely\x1b[0m\0\nnext", handler });
  pi.on("session_start", (_event, ctx) => {
    let suggestions = { lines: [], items: [] };
    const factory = ctx.ui.getEditorComponent();
    const [open, close] = ctx.ui.theme.fg("mdLink", "STYLE").split("STYLE");
    ctx.ui.setEditorComponent((tui, theme, keys) => {
      const editor = factory(tui, theme, keys);
      const render = editor.render.bind(editor);
      const save = (width, rows) => fs.appendFileSync(here("./editor.jsonl"), JSON.stringify({
        text: editor.getText(), width, suggestions,
        plain: rows.map(stripTerminalSequences).join("\n"),
        widths: rows.map(visibleWidth),
        styled: rows.flatMap((row) => row.split(open).slice(1).map((part) => stripTerminalSequences(part.split(close)[0]))),
        cursor: rows.some((row) => row.includes(CURSOR_MARKER)),
      }) + "\n");
      let last = [100, []];
      editor.render = (width) => {
        last = [width, render(width)];
        save(...last);
        return last[1];
      };
      const set = editor.setAutocompleteProvider.bind(editor);
      editor.setAutocompleteProvider = (provider) => set({
        ...provider,
        getSuggestions: async (lines, ...rest) => {
          const result = await provider.getSuggestions(lines, ...rest);
          suggestions = { lines: [...lines], items: result?.items ?? [] };
          save(...last);
          return result;
        },
        applyCompletion: provider.applyCompletion.bind(provider),
      });
      return editor;
    });
  });
};`;

function editor(pi: ScenarioPi): Json {
  const file = path.join(pi.directory, "editor.jsonl");
  if (!existsSync(file)) return {};
  const line = readFileSync(file, "utf8").split("\n").at(-2);
  return line === undefined ? {} : record(JSON.parse(line));
}

const editorUntil = Effect.fnUntraced(function* (
  pi: ScenarioPi,
  matches: (state: Json) => boolean,
) {
  yield* pi.screenUntil(() => matches(editor(pi)));
  return editor(pi);
});

const draft = Effect.fnUntraced(function* (pi: ScenarioPi, text: string) {
  const { text: current } = editor(pi);
  const lines = typeof current === "string" ? current.split("\n").length : 1;
  pi.terminal.write("\x1b[F\x15\x7f".repeat(lines));
  yield* editorUntil(pi, (state) => state.text === "");
  pi.terminal.write(`\x1b[200~${text}\x1b[201~`);
  const shown = text.replaceAll("\t", "    ");
  return yield* editorUntil(pi, (state) => state.text === shown);
});

const itemsOf = (state: Json): Json[] =>
  records(record(state.suggestions).items);
const labelsOf = (state: Json): unknown[] =>
  itemsOf(state).map(({ label }) => label);

const suggest = Effect.fnUntraced(function* (pi: ScenarioPi, text: string) {
  yield* draft(pi, text);
  pi.terminal.write("\t");
  const shown = text.replaceAll("\t", "    ");
  return yield* editorUntil(
    pi,
    ({ suggestions = { lines: [] } }) =>
      JSON.stringify(record(suggestions).lines) === JSON.stringify([shown]),
  );
});

const replaceCommands = Effect.fnUntraced(function* (pi: ScenarioPi) {
  writeFileSync(path.join(pi.directory, "removed"), "");
  const before = pi.cursor();
  yield* draft(pi, "/reload");
  pi.terminal.write(enter);
  yield* pi.event("session_start", { reason: "reload" }, before);
  yield* editorUntil(pi, (state) => state.text === "");
  yield* pi.screen("Reloaded keybindings");
});

test("Slash tokenization, resolution, and highlighting agree in the live editor", function* (t) {
  yield* run(t, { mode: "tui", extension }, function* (pi) {
    for (const [text, expected] of [
      ["/goal review this file", ["/goal"]],
      ["/go", []],
      ["/goalx", []],
      ["/does-not-exist", []],
      ["/src/index.ts", []],
      ["/goal/index.ts", []],
      ["https://example.com", []],
      ["//comment", []],
      ["/goal,", []],
      ["prose /goal /variants", ["/goal", "/variants"]],
      [
        "/goal /variants\t/skill:review",
        ["/goal", "/variants", "/skill:review"],
      ],
      ["https://example.com /src/index.ts //comment", []],
      ["\t/goal", ["/goal"]],
      ["(/goal", []],
      ["!cmd /goal", []],
      [" !!cmd /goal", []],
      [
        "/settings /quit /handoff /release /skill:review",
        ["/settings", "/quit", "/handoff", "/release", "/skill:review"],
      ],
    ] as const) {
      const { styled, plain } = yield* draft(pi, text);
      assert.deepEqual(styled, expected, text);
      assert.ok(String(plain).includes(text.replaceAll("\t", "    ")), text);
    }

    const { widths } = yield* draft(pi, "x /goal args");
    const { sequence } = pi.terminal;
    pi.terminal.write("\x01\x1b[C\x1b[C\x1b[C\x1b[C");
    yield* pi.screenUntil(() => true, sequence);
    const split = yield* editorUntil(
      pi,
      ({ styled }) => Array.isArray(styled) && styled.length > 1,
    );
    has(split, { text: "x /goal args", cursor: true, widths });
    assert.ok(Array.isArray(split.styled));
    assert.equal(split.styled.join(""), "/goal");
    assert.ok(String(split.plain).includes("x /goal args"));

    for (const [text, offered] of [
      ["prefix /go", true],
      ["\t/goal", true],
      ["https://example.com", false],
      ["(/goal", false],
      ["!cmd /go", false],
    ] as const)
      assert.equal(
        labelsOf(yield* suggest(pi, text)).includes("/goal"),
        offered,
        text,
      );
    yield* suggest(pi, "prefix /vari");
    yield* editorUntil(pi, ({ text }) => text === "prefix /variants ");
    yield* replaceCommands(pi);
    const { styled } = yield* draft(pi, "/variants /new-command");
    assert.deepEqual(styled, ["/new-command"]);
    yield* suggest(pi, "prefix /new-com");
    yield* editorUntil(pi, ({ text }) => text === "prefix /new-command ");
  });
}, 120_000);

test("Editor and autocomplete use the shared resolver, theme role, and safe widths", function* (t) {
  yield* run(t, { mode: "tui", extension }, function* (pi) {
    const text = "/goal review\n/variants";
    has(yield* draft(pi, text), {
      styled: ["/goal", "/variants"],
      cursor: true,
    });
    for (let width = 1; width <= 100; width += 1) {
      pi.terminal.resize(width, 40);
      const state = yield* editorUntil(pi, (value) => value.width === width);
      assert.equal(state.text, text);
      assert.ok(Array.isArray(state.widths));
      assert.ok(Math.max(...state.widths.map(Number)) <= width, `${width}`);
    }
    has(yield* draft(pi, "/thinking /bug"), { styled: ["/thinking", "/bug"] });
    const suggested = yield* suggest(pi, "/");
    const descriptions = new Map(
      itemsOf(suggested).map(({ label, description }) => [label, description]),
    );
    for (const [label, description] of [
      ["/hostile", "[Extension] Run safely next"],
      ["/constructor", "[Extension] Build"],
      [
        "/goal",
        "[Extension] /goal [objective|edit|pause|resume|clear] — Set a non-command objective or view the current goal",
      ],
      ["/thinking", "[Built-in] /thinking [level] — Set the thinking level"],
      [
        "/bug",
        "[Built-in] /bug [description] — Report a bug to the Pi developers",
      ],
      ["/release", "[Prompt] Release fixture"],
      ["/skill:review", "[Skill] Review fixture"],
      [
        "/auto-compact",
        "[Extension] /auto-compact [status|on|off|default|<percent>] — Inspect or change automatic compaction",
      ],
      [
        "/codex-fast",
        "[Extension] /codex-fast [status] — Toggle or report Codex fast mode",
      ],
      [
        "/handoff",
        "[Extension] /handoff [next-session focus] — Create a fresh session with a continuation handoff",
      ],
    ])
      assert.equal(descriptions.get(label), description);
    assert.ok(descriptions.has("/variants"));
    assert.ok(!JSON.stringify([...descriptions.keys()]).includes("unsafe"));
    assert.ok(!pi.terminal.titles.includes("owned"));

    yield* replaceCommands(pi);
    const labels = labelsOf(yield* suggest(pi, "/"));
    assert.ok(labels.includes("/new-command") && labels.includes("/goal"));
    assert.ok(!labels.includes("/variants"));
    has(yield* draft(pi, "/variants"), { styled: [] });
  });
}, 120_000);

test("commands known only from another suggestion source stay safe and can be cleared", () => {
  const resolver = createSlashCommandResolver({ getCommands: () => [] }, {});
  resolver.updateFallbackCommands([
    {
      value: "/fallback ",
      label: "/fallback",
      description: "Fallback \x1b]2;owned\x07\x1b[31mcommand\x1b[0m\0",
    },
  ]);
  assert.deepEqual(resolver.getCommandCatalog().get("fallback"), {
    name: "fallback",
    description: "Fallback command",
    category: "Built-in",
  });
  resolver.updateFallbackCommands([]);
  assert.equal(resolver.getCommandCatalog().has("fallback"), false);
});

test("Pi lists the KillerOS commands and completes command subcommands", function* (t) {
  yield* run(t, { mode: "tui", extension }, function* (pi) {
    const { commands } = yield* pi.event("session_start");
    assert.ok(Array.isArray(commands));
    const others =
      /^(?:probe-.*|variants|hostile|constructor|unsafe.*|release|skill:review)$/su;
    assert.deepEqual(
      commands
        .map(String)
        .filter((name) => !others.test(name))
        .sort(),
      ["auto-compact", "codex-fast", "goal", "handoff", "notification"],
    );
    for (const [command, expected] of [
      ["/goal ", ["clear", "edit", "pause", "resume"]],
      ["/auto-compact ", ["default", "off", "on", "status"]],
      ["/codex-fast ", ["status"]],
    ] as const) {
      yield* draft(pi, `${command}x`);
      pi.terminal.write("\x7f");
      const completed = yield* editorUntil(
        pi,
        ({ text, suggestions }) =>
          text === command &&
          JSON.stringify(record(suggestions).lines) ===
            JSON.stringify([command]),
      );
      assert.deepEqual(
        itemsOf(completed).map(({ value }) => value),
        expected,
      );
    }
  });
}, 120_000);

test("files in the drive root are never offered or highlighted as commands", function* (t) {
  const rootFile = `
import { syncBuiltinESMExports } from "node:module";
const { readdirSync } = fs;
const file = { name: "pagefile.sys", isDirectory: () => false, isSymbolicLink: () => false };
fs.readdirSync = (folder, ...rest) => folder === "/" ? [file] : readdirSync(folder, ...rest);
syncBuiltinESMExports();`;
  yield* run(
    t,
    { mode: "tui", extension: extension + rootFile },
    function* (pi) {
      const labels = labelsOf(yield* suggest(pi, "look at /"));
      assert.ok(labels.includes("/goal"));
      assert.ok(!labels.includes("/pagefile.sys"));
      has(yield* draft(pi, "look at /pagefile.sys"), { styled: [] });
      const files = labelsOf(yield* suggest(pi, "look at /pagef"));
      assert.deepEqual(files, ["pagefile.sys"]);
    },
  );
}, 120_000);
