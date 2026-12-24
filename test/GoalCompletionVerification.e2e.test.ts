import assert from "node:assert/strict";
import {
  mkdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import * as Effect from "effect/Effect";
import { test, wait } from "./support/EffectTest.ts";
import { goalState } from "./support/GoalFixtures.ts";
import { has, record, type Json } from "./support/JsonRecord.ts";
import { decide, say, type ProviderReply } from "./support/LocalProvider.ts";
import {
  savedEntries,
  scenarioRunner,
  type ScenarioPi,
} from "./support/ScenarioPi.ts";

const run = scenarioRunner("killeros-goal-verification-");
const evidence = "Checked the deliverable";
const complete = decide({ status: "complete", evidence });
const done = say("The request is finished.");
const settings = { compaction: { enabled: false } };

const after = (
  reply: ProviderReply,
  beforeResponse: () => void,
): ProviderReply => ({ ...reply, beforeResponse });
const completeWith = (...files: string[]): ProviderReply =>
  decide({ status: "complete", evidence, files });
const unavailable = (file: string): string =>
  `No regular file could be checked at ${file}`;
const unwritten = (file: string): string =>
  `The file has not been written since the goal was set: ${file}`;

const attempt = Effect.fnUntraced(function* (
  pi: ScenarioPi,
  message: string,
  ...replies: ProviderReply[]
) {
  pi.provider.enqueue(...replies, done);
  yield* pi.settled(yield* pi.prompt(message));
  return pi.toolResults().at(-1);
});

const writeBeforeGoal = Effect.fnUntraced(function* (
  file: string,
  content: string,
) {
  writeFileSync(file, content);
  yield* Effect.sleep(100);
});

const holding = Effect.fnUntraced(function* (
  pi: ScenarioPi,
  file: string,
  call: number,
) {
  pi.plan({ heldFiles: [{ path: file, call }] });
});

const cancelVerification = Effect.fnUntraced(function* (
  pi: ScenarioPi,
  before: number,
) {
  yield* pi.event("held", { token: "file-0" });
  const aborting = pi.background("abort");
  yield* pi.event("tool_aborted", { toolName: "killeros_goal_update" });
  pi.release("file-0");
  assert.equal(yield* wait(aborting), undefined);
  yield* pi.settled(before);
  has(pi.toolResults().at(-1) ?? {}, {
    isError: true,
    text: "This operation was aborted",
  });
});

test("a goal cancelled during the file check pauses and completes after resume", function* (t) {
  yield* run(t, { settings, probeFirst: true }, function* (pi) {
    const target = path.join(pi.project, "target.md");
    yield* holding(pi, target, 1);
    pi.provider.enqueue(
      after(completeWith("target.md"), () =>
        writeFileSync(target, "changed during the goal"),
      ),
    );
    const before = yield* pi.prompt(
      `/goal Write the Markdown file to \`${target}\``,
    );
    yield* cancelVerification(pi, before);
    assert.deepEqual(pi.goalEvents(), ["set", "turn", "error"]);
    has(pi.goal(), { status: "paused", turns: 1, turnDecision: undefined });
    yield* attempt(pi, "/goal resume", completeWith("target.md"));
    assert.deepEqual(pi.goalEvents(), [
      "set",
      "turn",
      "error",
      "resume",
      "turn",
      "complete",
    ]);
    has(record(pi.goal().lastDecision), { verification: "file", turn: 2 });
    pi.counts({ requests: 3 });
  });
}, 120_000);

test("a blocked goal cancelled during the file check stays blocked and completes on retry", function* (t) {
  yield* run(t, { settings, probeFirst: true }, function* (pi) {
    const target = path.join(pi.project, "target.md");
    yield* pi.block(`Fix \`${target}\``);
    const blocked = pi.goals();
    yield* holding(pi, target, 1);
    pi.provider.enqueue(
      after(completeWith("target.md"), () =>
        writeFileSync(target, "Changed blocked deliverable"),
      ),
    );
    yield* cancelVerification(
      pi,
      yield* pi.prompt("Please finish the blocked goal now."),
    );
    assert.deepEqual(pi.goals(), blocked);
    const result = yield* attempt(
      pi,
      "Please finish the blocked goal now.",
      completeWith("target.md"),
    );
    assert.equal(
      result?.text.split("\n")[0],
      `Goal marked complete (file proof: ${target}): ${evidence}`,
    );
    assert.deepEqual(pi.goals().slice(0, -1), blocked);
    has(pi.goal(), {
      status: "complete",
      turns: 3,
      blockerAudit: undefined,
      result: evidence,
    });
    has(record(pi.goal().lastDecision), { verification: "file", turn: 3 });
    pi.counts({ requests: 9 });
  });
}, 120_000);

test("tree navigation waits for the file check and then restores the goal of the other branch", function* (t) {
  yield* run(t, { settings, probeFirst: true }, function* (pi) {
    const file = pi.seedGoal({
      ...goalState(),
      objective: "Goal restored from another branch",
    });
    const target = path.join(pi.project, "target.md");
    yield* pi.switchTo(file);
    const restoredId = String(savedEntries(file).at(-1)?.id);
    yield* holding(pi, target, 1);
    pi.provider.enqueue(
      after(completeWith("target.md"), () =>
        writeFileSync(target, "changed during the goal"),
      ),
      done,
    );
    const before = pi.cursor();
    yield* pi.confirm(
      `/goal Write the Markdown file to \`${target}\``,
      Effect.void,
    );
    yield* pi.event("held", { token: "file-0" });
    yield* pi.prompt(`/probe-navigate ${restoredId}`);
    yield* pi.event("navigation_result", {
      failed:
        "Wait for the current response to finish before navigating the session tree.",
    });
    assert.equal(pi.events("session_before_tree").length, 0);
    assert.deepEqual(pi.goalEvents(), ["set", "replace", "turn"]);
    pi.release("file-0");
    yield* pi.settled(before);
    assert.deepEqual(pi.goalEvents(), ["set", "replace", "turn", "complete"]);
    yield* pi.notices();
    yield* pi.prompt(`/probe-navigate ${restoredId}`);
    yield* pi.event("navigation_result", { cancelled: false });
    yield* pi.prompt("/goal");
    assert.match(
      String((yield* pi.notices()).at(-1)?.message),
      /^Goal paused[^]*Goal restored from another branch/u,
    );
    pi.counts({ requests: 2 });
  });
}, 120_000);

for (const status of ["active", "blocked"] as const)
  test(`file proof of ${status === "active" ? "an active" : "a blocked"} goal accepts only a regular file written since the goal was set`, function* (t) {
    yield* run(t, { settings }, function* (pi) {
      const target = path.join(pi.project, "required.md");
      const sibling = path.join(pi.project, "sibling.md");
      yield* writeBeforeGoal(sibling, "wrong destination");
      const objective = "Write the release notes";
      if (status === "blocked") yield* pi.block(objective);
      const turns = status === "blocked" ? 3 : 1;
      const checked = (prepare: () => void) =>
        after(completeWith("required.md"), () => {
          has(pi.goal(), { status, turns });
          rmSync(target, { recursive: true, force: true });
          prepare();
        });
      const dated = (time: Date) => () => {
        writeFileSync(target, "dated");
        utimesSync(target, time, time);
      };
      yield* attempt(
        pi,
        status === "active"
          ? `/goal ${objective}`
          : "Record completion of the blocked goal.",
        checked(() => {}),
        checked(() => mkdirSync(target)),
        checked(() => symlinkSync(sibling, target, "file")),
        completeWith("sibling.md"),
        checked(dated(new Date())),
      );
      assert.deepEqual(
        pi
          .toolResults()
          .slice(-5)
          .map(({ isError, text }) => [
            isError,
            text.split(/ENOENT|\. |\n/u)[0],
          ]),
        [
          [true, unavailable(target)],
          [true, unavailable(target)],
          [true, unavailable(target)],
          [true, unwritten(sibling)],
          [false, `Goal marked complete (file proof: ${target}): ${evidence}`],
        ],
      );
      assert.match(
        String(pi.toolResults().at(-1)?.text),
        /Next: do not call killeros_goal_update again\./u,
      );
      assert.equal(
        pi.goalEvents().filter((event) => event === "complete").length,
        1,
      );
      has(pi.goal(), { status: "complete", turns });
      has(record(pi.goal().lastDecision), {
        verification: "file",
        files: [target],
      });
    });
  }, 120_000);

test("one unproven file rejects the update, and leaving it out completes the goal", function* (t) {
  yield* run(t, { settings }, function* (pi) {
    const written = path.join(pi.project, "written.md");
    yield* attempt(
      pi,
      "/goal Create `written.md` and `missing.md`",
      after(completeWith("written.md", "missing.md"), () =>
        writeFileSync(written, "content"),
      ),
      completeWith("written.md", "./written.md", written),
    );
    const [rejected, accepted] = pi.toolResults();
    assert.ok(rejected.isError && rejected.text.includes("missing.md"));
    assert.equal(accepted.isError, false);
    has(record(pi.goal().lastDecision), {
      verification: "file",
      files: [written],
    });
    yield* pi.notices();
    yield* pi.prompt("/goal");
    assert.ok(
      String((yield* pi.notices()).at(-1)?.message).includes(
        `Completion · file proof: ${written}`,
      ),
    );
  });
}, 120_000);

test("a file dated outside the goal gives no file proof but never traps the goal", function* (t) {
  yield* run(t, { settings }, function* (pi) {
    const target = path.join(pi.project, "dated.md");
    yield* writeBeforeGoal(target, "already correct");
    const future = new Date(Date.now() + 86_400_000);
    utimesSync(target, future, future);
    yield* attempt(
      pi,
      "/goal Create `dated.md`",
      completeWith("dated.md"),
      complete,
    );
    has(pi.toolResults()[0], { isError: true });
    has(record(pi.goal().lastDecision), { verification: "model-reported" });
  });
}, 120_000);

test("file proof allows for a small difference between the file clock and the system clock", function* (t) {
  yield* run(t, { settings }, function* (pi) {
    const target = path.join(pi.project, "clock.md");
    yield* writeBeforeGoal(target, "before the goal");
    yield* attempt(
      pi,
      "/goal Update `clock.md`",
      after(completeWith("clock.md"), () => {
        const ahead = new Date(Date.now() + 900);
        utimesSync(target, ahead, ahead);
      }),
    );
    has(record(pi.goal().lastDecision), {
      verification: "file",
      files: [target],
    });
  });
}, 120_000);

test("a file that cannot be inspected can be left out", function* (t) {
  const extension = `import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
const lstat = fsp.lstat.bind(fsp);
fsp.lstat = async (file, ...rest) => {
  if (String(file).endsWith("locked.md"))
    throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
  return lstat(file, ...rest);
};
syncBuiltinESMExports();
export default function () {}`;
  yield* run(t, { settings, extension }, function* (pi) {
    yield* attempt(
      pi,
      "/goal Update `locked.md`",
      completeWith("locked.md"),
      complete,
    );
    const [rejected] = pi.toolResults();
    assert.ok(rejected.isError && rejected.text.includes("EPERM"));
    has(record(pi.goal().lastDecision), { verification: "model-reported" });
  });
}, 120_000);

test("the wording of an objective never decides what KillerOS checks", function* (t) {
  yield* run(t, { settings }, function* (pi) {
    for (const objective of [
      "Create `MainWindow.xaml`",
      "Create or update `Dockerfile.dev`",
      "Create `pre-commit` hook",
      "Create `CHANGELOG` entry for 1.2",
      "Create `bin/Debug` folder",
      "Create `api/users` file upload route",
      "Create `feature/login` branch",
      "Fix `auth.login` so sessions survive a restart",
      "Write the Markdown file to `C:\\missing\\report.md`",
    ]) {
      yield* attempt(pi, `/goal ${objective}`, complete);
      has(pi.goal(), {
        status: "complete",
        objective,
        verification: undefined,
      });
      has(record(pi.goal().lastDecision), {
        verification: "model-reported",
        files: undefined,
      });
    }
  });
}, 120_000);

test("edits keep the time from which files must be written", function* (t) {
  yield* run(t, { settings }, function* (pi) {
    const target = path.join(pi.project, "notes.md");
    yield* attempt(pi, "/goal Update `notes.md`");
    writeFileSync(target, "changed by the goal");
    yield* pi.prompt("/goal edit Improve the wording");
    yield* pi.prompt("/goal edit Update `./notes.md` and keep it short");
    yield* attempt(pi, "/goal resume", completeWith("notes.md"));
    has(record(pi.goal().lastDecision), {
      verification: "file",
      files: [target],
    });
  });
}, 120_000);

test("goals saved by 4.3.1 drop their guessed file and keep completed file proof", function* (t) {
  yield* run(t, { settings }, function* (pi) {
    const target = path.join(pi.project, "guessed.md");
    const verification: Json = {
      kind: "file",
      path: target,
      baseline: { exists: true, size: 1, mtimeMs: 1, contentHash: null },
    };
    for (const status of ["paused", "blocked"] as const) {
      yield* pi.switchTo(
        pi.seedGoal(
          { ...goalState(status, 1), verification },
          status === "blocked" ? "blocked" : "set",
        ),
      );
      yield* attempt(
        pi,
        status === "blocked"
          ? "Record completion of the blocked goal."
          : "/goal resume",
        complete,
      );
      has(pi.goal(), { status: "complete", verification: undefined });
    }
    yield* pi.switchTo(
      pi.seedGoal(
        {
          ...goalState("complete", 1),
          verification,
          lastDecision: {
            kind: "complete",
            turn: 1,
            evidence,
            verification: "file",
          },
        },
        "complete",
      ),
    );
    yield* pi.notices();
    yield* pi.prompt("/goal");
    assert.ok(
      String((yield* pi.notices()).at(-1)?.message).includes(
        `Completion · file proof: ${target}`,
      ),
    );
  });
}, 120_000);
