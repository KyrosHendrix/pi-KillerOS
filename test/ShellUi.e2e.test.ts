import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import * as Effect from "effect/Effect";
import { test } from "./support/EffectTest.ts";
import { record, stringField } from "./support/JsonRecord.ts";
import { repositoryRoot } from "./support/PiLaunch.ts";
import { VERSION } from "./support/PiModules.ts";
import { say } from "./support/LocalProvider.ts";
import { scenarioRunner } from "./support/ScenarioPi.ts";

const run = scenarioRunner("killeros-shell-");
const suggestionStart = '❯\u00a0Try "';
const lineStarting = (screen: string, start: string): string => {
  const line = screen.split("\n").find((row) => row.startsWith(start));
  assert.ok(line);
  return line.trimEnd();
};

test("Header masthead and startup tips stay fixed per session and exhaust their decks", function* (t) {
  const extension = `export default function (pi) {
  pi.registerCommand("observe", { handler: async (args, ctx) => ctx.ui.notify("observed-" + args + "-theme=" + ctx.ui.theme.name, "info") });
}`;
  yield* run(t, { mode: "tui", unsaved: true, extension }, function* (pi) {
    const startup = yield* pi.screen("Tip:", suggestionStart);
    const manifest = record(
      JSON.parse(
        readFileSync(path.join(repositoryRoot, "package.json"), "utf8"),
      ),
    );
    const lines = startup.split("\n").map((line) => line.trimEnd());
    const first = lines.findIndex((line) => line.startsWith("██████"));
    const home = path.join(pi.project, "..");
    assert.deepEqual(lines.slice(first, first + 4), [
      `██████   Pi ${VERSION} | KillerOS ${stringField(manifest, "version")}`,
      "▓▓▓▓▓▓   model: local no reasoning",
      `░░░░░░   directory: ~${path.sep}${path.basename(home)}${path.sep}project`,
      "",
    ]);
    assert.match(lines[first + 4], /^Tip: /u);

    for (const width of [2, 7, 8, 9, 27, 28, 40, 100]) {
      const after = pi.terminal.sequence;
      pi.terminal.resize(width, 300);
      const compact = "KillerOS".slice(0, width);
      const screen = yield* pi.screenUntil((value) => {
        const rows = value.split("\n").map((row) => row.trimEnd());
        return (
          rows.includes("─".repeat(width)) &&
          (width < 28
            ? rows.find((row) => row !== "") === compact
            : value.includes("██████"))
        );
      }, after);
      assert.ok(screen.split("\n").every((row) => [...row].length <= width));
    }
    pi.terminal.resize(160, 45);
    yield* pi.screen("Tip:", suggestionStart);

    const tips: string[] = [];
    const suggestions: string[] = [];
    for (let session = 0; session < 10; session += 1) {
      if (session > 0) {
        const after = pi.terminal.sequence;
        yield* pi.prompt("/new");
        yield* pi.screenUntil(
          (screen) =>
            ["New session started", "Tip:", suggestionStart].every((text) =>
              screen.includes(text),
            ) && !screen.includes("observed-"),
          after,
        );
      }
      const shown = pi.terminal.screen();
      yield* pi.prompt(`/observe ${session}`);
      const later = yield* pi.screen(
        `observed-${session}-theme=killeros`,
        suggestionStart,
      );
      for (const [deck, start] of [
        [tips, "Tip:"],
        [suggestions, suggestionStart],
      ] as const) {
        deck.push(lineStarting(shown, start));
        assert.equal(lineStarting(later, start), deck.at(-1));
      }
    }
    assert.equal(new Set(tips.slice(0, 9)).size, 9);
    assert.equal(new Set(tips).size, 9);
    assert.equal(new Set(suggestions).size, 10);
    assert.deepEqual(pi.provider.requests, []);
  });
}, 120_000);

test("Alt+Enter queues a follow-up when the user binds it", function* (t) {
  yield* run(t, { mode: "tui" }, function* (pi) {
    writeFileSync(
      path.join(pi.agent, "keybindings.json"),
      JSON.stringify({ "app.message.followUp": "alt+enter" }),
    );
    yield* pi.prompt("/reload");
    yield* pi.screen("Reloaded");
    const answer = pi.provider.hold(say("The first answer."));
    pi.provider.enqueue(say("The second answer."));
    yield* pi.prompt("Answer first.");
    yield* pi.request(1);
    pi.terminal.write("Answer second.");
    yield* pi.screen("Answer second.");
    pi.terminal.write("\x1b\r");
    yield* pi.screen("Follow-up: Answer second.");
    answer.release();
    yield* pi.request(2);
    yield* pi.screen("The second answer.");
  });
});

test("The editor marks a draft that runs as a shell command", function* (t) {
  const extension = `import { appendFileSync } from "node:fs";
export default function (pi) {
  pi.on("session_start", (_event, ctx) => {
    const factory = ctx.ui.getEditorComponent();
    const colorOf = (row, colors) => colors.find((color) => row.startsWith(ctx.ui.theme.fg(color, "x").split("x")[0]));
    ctx.ui.setEditorComponent((tui, theme, keys) => {
      const editor = factory(tui, theme, keys);
      const render = editor.render.bind(editor);
      editor.render = (width) => {
        const rows = render(width);
        const state = [editor.getText(), colorOf(rows[0], ["bashMode", "borderMuted"]), colorOf(rows[1], ["bashMode", "text"])];
        appendFileSync(new URL("./editor.jsonl", import.meta.url), JSON.stringify(state) + "\\n");
        return rows;
      };
      return editor;
    });
  });
}`;
  yield* run(t, { mode: "tui", extension }, function* (pi) {
    const file = path.join(pi.directory, "editor.jsonl");
    const shows = (text: string, border: string, prompt: string) =>
      pi.screenUntil(
        () =>
          existsSync(file) &&
          readFileSync(file, "utf8").split("\n").at(-2) ===
            JSON.stringify([text, border, prompt]),
      );
    yield* shows("", "borderMuted", "text");
    pi.terminal.write(" !echo hi");
    yield* shows(" !echo hi", "bashMode", "bashMode");
    pi.terminal.write("\x15");
    yield* shows("", "borderMuted", "text");
    pi.terminal.write("Say hi!");
    yield* shows("Say hi!", "borderMuted", "text");
    assert.deepEqual(pi.provider.requests, []);
  });
});

test("A mouse click reaches the character or suggestion under the pointer", function* (t) {
  yield* run(t, { mode: "tui" }, function* (pi) {
    const click = Effect.fnUntraced(function* (text: string) {
      const rows = (yield* pi.screen(text)).split("\n");
      const row = rows.map((line) => line.includes(text)).lastIndexOf(true);
      const at = `0;${rows[row].indexOf(text) + 1};${row + 1}`;
      pi.terminal.write(`\x1b[<${at}M\x1b[<${at}m`);
    });
    pi.terminal.write("Fix the parser");
    yield* click("parser");
    pi.terminal.write("slow ");
    yield* pi.screen("❯\u00a0Fix the slow parser");

    pi.terminal.write("\x1b[F\x15");
    yield* pi.screen(suggestionStart);
    pi.terminal.write("/");
    yield* click("/changelog ");
    yield* pi.screen("❯\u00a0/changelog");

    pi.terminal.write("\x1b[F\x15");
    yield* pi.screen(suggestionStart);
    for (const tens of ["", "1"]) {
      const lines = Array.from(
        { length: 9 },
        (_, unit) => `line ${tens}${unit}!`,
      );
      pi.terminal.write(`\x1b[200~${lines.join("\n")}\n\x1b[201~`);
      yield* pi.screen(`line ${tens}8!`);
    }
    yield* pi.screen("↑ 9 more");
    yield* click("line 12!");
    pi.terminal.write("the ");
    yield* pi.screen("the line 12!");
  });
});
