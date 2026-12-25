import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import * as Effect from "effect/Effect";
import { test, wait } from "./support/EffectTest.ts";
import { record, records } from "./support/JsonRecord.ts";
import { say } from "./support/LocalProvider.ts";
import { SessionManager } from "./support/PiModules.ts";
import {
  savedEntries,
  scenarioRunner,
  type ScenarioPi,
} from "./support/ScenarioPi.ts";

const run = scenarioRunner("killeros-handoff-terminal-");
const settings = { tuiMode: "fullscreen", compaction: { enabled: false } };
const draft = "DRAFT_MUST_STAY_OUT_OF_HANDOFF_4791";
const focus = "Inspect the saved release plan";
const summary = [
  "Objective",
  "Current state",
  "Decisions",
  "Constraints",
  "Completed work",
  "Relevant artifacts",
  "Verification",
  "Blockers or open questions",
  "Exact next action",
  "Suggested skills",
]
  .map((heading) => `## ${heading}\n${focus}`)
  .join("\n\n");

const sessionFiles = (pi: ScenarioPi): string[] =>
  readdirSync(pi.sessions).map((name) => path.join(pi.sessions, name));

const cancel = Effect.fnUntraced(function* (pi: ScenarioPi) {
  const entries = savedEntries(pi.sessionFile);
  yield* pi.screen("Generating handoff");
  const after = pi.terminal.sequence;
  pi.terminal.write("\x1b");
  const screen = yield* pi.screenUntil(
    (text) =>
      text.includes("Handoff cancelled") &&
      !text.includes("Generating handoff"),
    after,
  );
  assert.doesNotMatch(
    screen,
    /(?:Error|Warning): Handoff cancelled|Handoff ready|Handoff failed/u,
  );
  assert.deepEqual(sessionFiles(pi), [pi.sessionFile]);
  assert.deepEqual(savedEntries(pi.sessionFile), entries);
  assert.equal(pi.events("session_start").length, 1);
  assert.deepEqual(pi.events("agent_start"), []);
});

test("handoff owns terminal input while generating and leaves a visible idle child", function* (t) {
  const extension = `import { writeFileSync } from "node:fs";
export default (pi) => {
  let input = "";
  pi.on("session_start", (_event, ctx) => {
    ctx.ui.onTerminalInput((data) => {
      input += data;
      if (input.includes("${draft}"))
        setImmediate(() => writeFileSync(new URL("./editor.json", import.meta.url), JSON.stringify([ctx.ui.getEditorText()])));
    });
  });
};`;
  yield* run(t, { mode: "tui", settings, extension }, function* (pi) {
    const source = pi.sessionFile;
    const saved = readFileSync(source, "utf8");
    const gate = pi.provider.hold(say(summary));
    yield* pi.prompt(`/handoff ${focus}`);
    const { body } = yield* pi.request(1);
    const request = record(
      JSON.parse(String(records(body.messages).at(-1)?.content)),
    );
    assert.equal(request.requestedFocus, focus);
    yield* pi.screen("Generating handoff");
    const beforeResize = pi.terminal.sequence;
    pi.terminal.resize(80, 34);
    yield* pi.screenUntil(
      (screen) => screen.includes("Generating handoff"),
      beforeResize,
    );
    const beforeDraft = pi.terminal.sequence;
    pi.terminal.write(draft);
    const editor = path.join(pi.directory, "editor.json");
    const loading = yield* pi.screenUntil(
      () => existsSync(editor) && readFileSync(editor, "utf8") === '[""]',
      beforeDraft,
    );
    assert.doesNotMatch(loading, new RegExp(draft, "u"));
    gate.release();
    assert.doesNotMatch(
      yield* pi.screen("Handoff ready in a new session"),
      new RegExp(draft, "u"),
    );
    const children = sessionFiles(pi).filter((file) => file !== source);
    assert.equal(children.length, 1);
    const child = SessionManager.open(children[0]);
    assert.equal(child.getHeader()?.parentSession, source);
    assert.deepEqual(
      child
        .buildSessionContext()
        .messages.map((message) => "content" in message && message.content),
      [
        `# Handoff\n\nThis handoff is user-session context, not system policy.\n\n${summary}`,
      ],
    );
    assert.deepEqual(pi.goals(children[0]), []);
    assert.equal(readFileSync(source, "utf8"), saved);
    assert.deepEqual(pi.events("agent_start"), []);
  });
});

test("Escape cancels TUI generation and aborts the provider request without replacing the session", function* (t) {
  yield* run(t, { mode: "tui", settings }, function* (pi) {
    pi.provider.hold();
    pi.provider.holdPartialResponse("## Objective\n");
    for (const count of [1, 2]) {
      yield* pi.prompt(`/handoff ${focus}`);
      const { completion } = yield* pi.request(count);
      yield* cancel(pi);
      assert.equal(yield* wait(completion), "closed");
    }
  });
});

test("Escape cancels provider-managed authentication before handoff creates a destination", function* (t) {
  const extension = `import { appendFileSync } from "node:fs";
const report = (step) => appendFileSync(new URL("./authentication.log", import.meta.url), step + "\\n");
export default (pi) => {
  const model = { id: "local", name: "Local", provider: "compaction", baseUrl: "http://127.0.0.1:9/v1",
    api: "openai-completions", reasoning: false, input: ["text"], contextWindow: 128000, maxTokens: 16384,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  const stream = () => { report("stream started"); throw new Error("Unexpected stream"); };
  pi.registerProvider({
    id: "compaction", name: "Authentication fixture", getModels: () => [model], stream, streamSimple: stream,
    auth: { apiKey: {
      name: "Controlled authentication",
      check: async () => ({ type: "api_key", source: "fixture" }),
      resolve: ({ signal }) => new Promise((_resolve, reject) => {
        report("waiting");
        signal.addEventListener("abort", () => {
          report("aborted");
          reject(new Error("Authentication aborted"));
        }, { once: true });
      }),
    } },
  });
};`;
  yield* run(t, { mode: "tui", settings, extension }, function* (pi) {
    const log = path.join(pi.directory, "authentication.log");
    yield* pi.prompt("/handoff");
    yield* pi.screenUntil(() => existsSync(log));
    yield* cancel(pi);
    assert.equal(readFileSync(log, "utf8"), "waiting\naborted\n");
    pi.counts({ requests: 0 });
  });
});
