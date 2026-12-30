import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import * as Effect from "effect/Effect";
import { test, wait } from "./support/EffectTest.ts";
import { has, record } from "./support/JsonRecord.ts";
import { decide, fail, say } from "./support/LocalProvider.ts";
import { scenarioRunner, type ScenarioPi } from "./support/ScenarioPi.ts";

const run = scenarioRunner("killeros-notifications-");
const quiet = { compaction: { enabled: false } };
const sound = { completionSound: true };
const enter = "\x1b[13u";
const escape = "\x1b";
const titleOff = "π - project";
const titleOn = `${titleOff} \u{f009a}`;
const loadFailed = "Completion sound settings could not be read:";
const saveFailed = "Completion sound setting could not be saved:";

const settingsFile = (pi: ScenarioPi): string =>
  path.join(pi.agent, "killeros.json");
const saved = (pi: ScenarioPi): unknown =>
  JSON.parse(readFileSync(settingsFile(pi), "utf8"));
const title = (pi: ScenarioPi): string | undefined => pi.terminal.titles.at(-1);
const shownTitle = (pi: ScenarioPi, expected: string) =>
  pi.screenUntil(() => title(pi) === expected);
const flat = (screen: string): string => screen.replace(/\s+/gu, " ");

const openDialog = Effect.fnUntraced(function* (
  pi: ScenarioPi,
  current: "On" | "Off",
) {
  yield* pi.prompt("/notification");
  yield* pi.screen("Completion sound", "↑↓ navigate", `${current} ← current`);
});

const select = Effect.fnUntraced(function* (
  pi: ScenarioPi,
  current: "On" | "Off",
  choice: "On" | "Off",
  notice: string = `Completion sound: ${choice}`,
) {
  yield* openDialog(pi, current);
  pi.terminal.write(choice === "On" ? enter : `\x1b[B${enter}`);
  return yield* pi.screenUntil(
    (screen) => screen.includes(notice) && !screen.includes("↑↓ navigate"),
  );
});

const bells = (pi: ScenarioPi, count: number) =>
  pi
    .screenUntil(() => pi.terminal.bellCount >= count)
    .pipe(
      Effect.andThen(
        Effect.sync(() => assert.equal(pi.terminal.bellCount, count)),
      ),
    );

const restartSession = Effect.fnUntraced(function* (pi: ScenarioPi) {
  const before = pi.cursor();
  yield* pi.prompt("/new");
  yield* pi.event("session_start", { reason: "new" }, before);
});

test("Notification completion sound preference lifecycle persists and preserves unrelated settings", function* (t) {
  yield* run(t, { mode: "tui", settings: quiet }, function* (pi) {
    const original = readFileSync(settingsFile(pi), "utf8");
    const unrelated = record(saved(pi));
    yield* shownTitle(pi, titleOff);
    pi.provider.enqueue(say("The silent request is finished."));
    yield* pi.settled(yield* pi.prompt("Work without a sound"));
    yield* pi.screen("The silent request is finished.");

    yield* openDialog(pi, "Off");
    pi.terminal.write(escape);
    const dismissed = yield* pi.screenUntil(
      (screen) => !screen.includes("↑↓ navigate"),
    );
    assert.doesNotMatch(dismissed, /Completion sound: (?:On|Off)/u);
    assert.equal(readFileSync(settingsFile(pi), "utf8"), original);
    assert.equal(title(pi), titleOff);

    const enabled = yield* select(pi, "Off", "On");
    assert.equal(enabled.split("Completion sound: On").length, 2);
    assert.deepEqual(saved(pi), { ...unrelated, ...sound });
    assert.equal(title(pi), titleOn);
    yield* pi.prompt("/name release check");
    yield* shownTitle(pi, "π - release check - project \u{f009a}");

    yield* restartSession(pi);
    yield* shownTitle(pi, titleOn);
    const changed = { ...unrelated, ...sound, futureSetting: "keep" };
    writeFileSync(settingsFile(pi), JSON.stringify(changed));
    yield* select(pi, "On", "Off");
    assert.deepEqual(saved(pi), { ...changed, completionSound: false });
    assert.equal(title(pi), titleOff);
    assert.equal(pi.terminal.bellCount, 0);
    pi.counts({ requests: 1 });
  });
});

test("The terminal title is sent at most once a second while a request runs", function* (t) {
  yield* run(t, { mode: "tui", settings: quiet }, function* (pi) {
    yield* shownTitle(pi, titleOff);
    const held = pi.provider.hold(say("The long request is finished."));
    const before = yield* pi.prompt("Work for a while");
    yield* pi.request(1);
    const sent = pi.terminal.titles.length;
    const { sequence } = pi.terminal;
    const started = Date.now();
    yield* Effect.sleep(2_500);
    const seconds = (Date.now() - started) / 1_000;
    const resent = pi.terminal.titles.length - sent;
    assert.ok(pi.terminal.sequence > sequence, "the screen keeps drawing");
    assert.ok(
      resent >= 1 && resent <= seconds + 1,
      `${resent} titles in ${seconds}s`,
    );
    held.release();
    yield* pi.settled(before);
  });
});

test("Notification completion sound rejects malformed settings without saving", function* (t) {
  yield* run(t, { mode: "tui", killeros: sound }, function* (pi) {
    yield* shownTitle(pi, titleOn);
    for (const [malformed, reason] of [
      ["null", /JSON object/u],
      ["{broken", /Expected property name|Unexpected/u],
      ["[]", /JSON object/u],
    ] as const) {
      writeFileSync(settingsFile(pi), malformed);
      yield* restartSession(pi);
      yield* pi.screenUntil((screen) =>
        reason.test(flat(screen).split(loadFailed)[1] ?? ""),
      );
      yield* shownTitle(pi, titleOff);
      const saving = yield* select(pi, "Off", "On", saveFailed);
      assert.match(flat(saving).split(saveFailed)[1], reason);
      assert.doesNotMatch(saving, /Completion sound: On/u);
      assert.equal(readFileSync(settingsFile(pi), "utf8"), malformed);
      assert.equal(title(pi), titleOff);
    }
  });
});

test("Notification completion sound creates a missing nested agent directory", function* (t) {
  yield* run(t, { mode: "tui" }, function* (pi) {
    rmSync(pi.agent, { recursive: true, force: true });
    assert.equal(existsSync(pi.agent), false);
    yield* select(pi, "Off", "On");
    assert.deepEqual(saved(pi), sound);
  });
});

test("Notification command in RPC mode errors without a provider request", function* (t) {
  yield* run(t, { settings: quiet, killeros: sound }, function* (pi) {
    const [{ commands }] = pi.events("session_start");
    assert.ok(Array.isArray(commands) && commands.includes("notification"));
    const methods: unknown[] = [];
    yield* pi.prompt("/notification");
    yield* wait(
      pi.rpc.waitFor(
        ({ method }) => {
          methods.push(method);
          return method === "notify";
        },
        { after: 0, signal: t.signal },
      ),
    );
    assert.ok(!methods.includes("setTitle"));
    assert.deepEqual(yield* pi.notices(), [
      { message: "/notification requires TUI mode", type: "error" },
    ]);
    pi.counts({ requests: 0 });
    pi.provider.enqueue(say("The request is finished."));
    yield* pi.settled(yield* pi.prompt("Work in RPC mode"));
    yield* pi.idle();
  });
});

const retry = { enabled: true, maxRetries: 1, baseDelayMs: 1 };

test("Completion sound rings once at final settlement and never for aborts or retries", function* (t) {
  const settings = { ...quiet, retry };
  yield* run(t, { mode: "tui", settings }, function* (pi) {
    const target = String(pi.branch()[0].id);
    const navigate = Effect.fnUntraced(function* (result: object) {
      const before = pi.cursor();
      yield* pi.prompt(`/probe-navigate ${target}`);
      has(yield* pi.event("navigation_result", {}, before), { ...result });
    });
    yield* select(pi, "Off", "On");
    assert.equal(pi.terminal.bellCount, 0);
    pi.provider.enqueue(say("Finished."));
    yield* pi.settled(yield* pi.prompt("Finish normally"));
    yield* bells(pi, 1);

    yield* pi.prompt("/probe-cancel tree");
    yield* pi.event("cancel_armed");
    yield* navigate({ cancelled: true });
    const held = pi.provider.hold();
    const navigated = yield* pi.prompt("Work through a refused navigation");
    yield* pi.request(2);
    yield* navigate({
      failed:
        "Wait for the current response to finish before navigating the session tree.",
    });
    assert.equal(pi.terminal.bellCount, 1);
    held.release();
    yield* pi.settled(navigated);
    yield* bells(pi, 2);

    pi.provider.enqueue(
      fail(400, "The request is invalid", "invalid_request_error"),
    );
    const failed = yield* pi.prompt("Finish with a provider error");
    yield* pi.settled(failed);
    yield* pi.event("agent_end", { stopReason: "error" }, failed);
    yield* bells(pi, 3);

    pi.provider.enqueue(fail(503, "The provider is overloaded"));
    const retried = pi.provider.hold();
    const retrying = yield* pi.prompt("Finish after a retry");
    yield* pi.request(5);
    assert.equal(pi.events("agent_settled", {}, retrying).length, 0);
    assert.equal(pi.terminal.bellCount, 3);
    retried.release();
    yield* pi.settled(retrying);
    yield* bells(pi, 4);

    pi.provider.enqueue(
      decide({
        status: "continue",
        evidence: "The first step is complete",
        nextAction: "Finish the second step",
      }),
    );
    const recorded = pi.provider.hold();
    const goal = yield* pi.prompt("/goal Ring for each settled goal turn");
    yield* pi.request(7);
    assert.equal(pi.terminal.bellCount, 4);
    const second = pi.provider.hold(
      decide({ status: "complete", evidence: "Both steps are complete" }),
    );
    pi.provider.queueStop();
    recorded.release();
    yield* pi.request(8);
    yield* bells(pi, 5);
    second.release();
    yield* pi.settled(goal, 2);
    yield* bells(pi, 6);

    yield* pi.prompt("/probe-cancel none");
    yield* navigate({ cancelled: false });
    assert.equal(pi.terminal.bellCount, 6);
    pi.counts({ requests: 9 });
  });
}, 120_000);

const escapeNotice = `export default (pi) => pi.on("session_start", (_event, ctx) =>
  ctx.ui.onTerminalInput((data) => {
    if (data === "\\x1b") setImmediate(() => ctx.ui.notify("Escape processed"));
  }));`;

test("Cancellation after a normal agent result suppresses the settlement bell", function* (t) {
  yield* run(
    t,
    {
      mode: "tui",
      settings: quiet,
      killeros: sound,
      holdAtAgentEnd: true,
      extension: escapeNotice,
    },
    function* (pi) {
      const abort = Effect.fnUntraced(function* (after: number) {
        pi.terminal.write(escape);
        return yield* pi.event("agent_settled", { aborted: true }, after);
      });
      pi.provider.enqueue(say("The normal result is finished."));
      const finished = yield* pi.prompt("Finish before the cancellation");
      yield* pi.event("held", { token: "agent-end" }, finished);
      has(pi.events("agent_end")[0], { stopReason: "stop" });
      pi.terminal.write(escape);
      yield* pi.screen("Escape processed");
      pi.release("agent-end");
      yield* pi.event("agent_settled", { aborted: true }, finished);

      pi.provider.hold();
      const working = yield* pi.prompt("Stop this request");
      yield* pi.request(2);
      yield* abort(working);

      pi.provider.enqueue(
        decide({
          status: "continue",
          evidence: "The first step is complete",
          nextAction: "Start the second step",
        }),
      );
      pi.provider.hold();
      const goal = yield* pi.prompt("/goal Stop after an accepted decision");
      yield* pi.request(4);
      yield* abort(goal);
      yield* pi.screen("/goal paused");
      assert.equal(pi.terminal.bellCount, 0);
    },
  );
});
