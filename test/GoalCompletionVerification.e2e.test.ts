import assert from "node:assert/strict";
import {
  closeSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import * as Effect from "effect/Effect";
import { test, wait } from "./support/EffectTest.ts";
import { fileBaseline, goalState } from "./support/GoalFixtures.ts";
import { has, record, type Json } from "./support/JsonRecord.ts";
import { decide, say, type ProviderReply } from "./support/LocalProvider.ts";
import {
  savedEntries,
  scenarioRunner,
  type ScenarioPi,
} from "./support/ScenarioPi.ts";

const run = scenarioRunner("killeros-goal-verification-");
const evidence = "Verified the deliverable";
const complete = decide({ status: "complete", evidence });
const done = say("The request is finished.");
const settings = { compaction: { enabled: false } };
const largeSize = 64 * 1024 * 1024 + 1;

const after = (
  reply: ProviderReply,
  beforeResponse: () => void,
): ProviderReply => ({ ...reply, beforeResponse });
const notRegular = (file: string): string =>
  `Goal deliverable is not a regular file at the required path: ${file}`;
const unchanged = (file: string): string =>
  `Goal deliverable has not changed since the goal started: ${file}`;

const attempt = Effect.fnUntraced(function* (
  pi: ScenarioPi,
  message: string,
  ...replies: ProviderReply[]
) {
  pi.provider.enqueue(...replies, done);
  yield* pi.settled(yield* pi.prompt(message));
  return pi.toolResults().at(-1);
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

test("baseline capture rejects a file swapped between inspection and open", function* (t) {
  yield* run(t, { settings, probeFirst: true }, function* (pi) {
    const requested = path.join(pi.project, "requested.md");
    const replacement = path.join(pi.project, "replacement.md");
    const timestamp = new Date("2026-01-01T00:00:00.000Z");
    for (const file of [requested, replacement]) {
      writeFileSync(file, "original");
      utimesSync(file, timestamp, timestamp);
    }
    yield* holding(pi, requested, 1);
    const starting = pi.background("prompt", {
      message: `/goal Create the file at \`${requested}\``,
    });
    yield* pi.event("held", { token: "file-0" });
    renameSync(requested, path.join(pi.project, "original.md"));
    renameSync(replacement, requested);
    pi.release("file-0");
    assert.equal(yield* wait(starting), undefined);
    assert.deepEqual(yield* pi.notices(), [
      {
        message:
          "Goal could not be started: Goal deliverable changed while it was being inspected",
        type: "error",
      },
    ]);
    assert.deepEqual(pi.goals(), []);
    yield* pi.idle();
    pi.counts({ requests: 0 });
  });
}, 120_000);

test("a goal whose file cannot be read is not started", function* (t) {
  const extension = `import { existsSync } from "node:fs";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
const open = fsp.open.bind(fsp);
fsp.open = async (file, ...rest) => {
  if (String(file).endsWith("locked.md") && existsSync(file + ".lock"))
    throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
  return open(file, ...rest);
};
syncBuiltinESMExports();
export default function () {}`;
  yield* run(t, { settings, extension }, function* (pi) {
    const target = path.join(pi.project, "locked.md");
    writeFileSync(target, "original");
    writeFileSync(`${target}.lock`, "");
    yield* pi.prompt("/goal Update `locked.md`");
    assert.deepEqual(yield* pi.notices(), [
      {
        message: `Goal could not be started: The goal's file could not be read: ${target}. Close any program that is using it or check its permissions, then try again. EBUSY: resource busy or locked`,
        type: "error",
      },
    ]);
    assert.deepEqual(pi.goals(), []);
    pi.counts({ requests: 0 });
    rmSync(`${target}.lock`);
    yield* attempt(
      pi,
      "/goal Update `locked.md`",
      after(complete, () => writeFileSync(target, "changed")),
    );
    assert.equal(pi.goal().status, "complete");
    assert.equal(record(pi.goal().lastDecision).verification, "file");
  });
}, 120_000);

test("quoted text that is not an existing file does not become a deliverable", function* (t) {
  yield* run(t, { settings }, function* (pi) {
    mkdirSync(path.join(pi.project, "src/auth"), { recursive: true });
    for (const objective of [
      "Fix `auth.login` so sessions survive a restart",
      "Migrate `react/router` to v7",
      "Refactor `src/auth`",
      "Create `src/auth`",
      "Create `feature/login` branch",
      "Create `release/1.0` branch",
      "Create `v1.2.3` tag",
      "Create `auth.login`",
      "Create `User.validate()` helper",
    ]) {
      yield* attempt(pi, `/goal ${objective}`, complete);
      const goal = pi.goal();
      has(goal, { status: "complete", objective });
      assert.equal(goal.verification, undefined);
      assert.equal(record(goal.lastDecision).verification, "model-reported");
    }
  });
}, 120_000);

test("a goal cancelled during file verification pauses and completes after resume", function* (t) {
  yield* run(t, { settings, probeFirst: true }, function* (pi) {
    const target = path.join(pi.project, "target.md");
    writeFileSync(target, "stale deliverable");
    yield* holding(pi, target, 2);
    pi.provider.enqueue(
      after(complete, () => writeFileSync(target, "changed during the goal")),
    );
    const before = yield* pi.prompt(
      `/goal Write the Markdown file to \`${target}\``,
    );
    yield* cancelVerification(pi, before);
    assert.deepEqual(pi.goalEvents(), ["set", "turn", "error"]);
    has(pi.goal(), { status: "paused", turns: 1, turnDecision: undefined });
    yield* attempt(pi, "/goal resume", complete);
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

test("a blocked goal cancelled during file verification stays blocked and completes on retry", function* (t) {
  yield* run(t, { settings, probeFirst: true }, function* (pi) {
    const target = path.join(pi.project, "target.md");
    writeFileSync(target, "Original blocked deliverable");
    yield* pi.block(`Fix \`${target}\``);
    const blocked = pi.goals();
    yield* holding(pi, target, 2);
    pi.provider.enqueue(
      after(complete, () =>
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
      complete,
    );
    assert.equal(
      result?.text.split("\n")[0],
      `Goal verified complete at ${target}: ${evidence}`,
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

test("tree navigation waits for file verification and then restores the goal of the other branch", function* (t) {
  yield* run(t, { settings, probeFirst: true }, function* (pi) {
    const file = pi.seedGoal({
      ...goalState(),
      objective: "Goal restored from another branch",
    });
    const target = path.join(pi.project, "target.md");
    writeFileSync(target, "stale deliverable");
    yield* pi.switchTo(file);
    const restoredId = String(savedEntries(file).at(-1)?.id);
    yield* holding(pi, target, 2);
    pi.provider.enqueue(
      after(complete, () => writeFileSync(target, "changed during the goal")),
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
  test(`file completion of ${status === "active" ? "an active" : "a blocked"} goal rejects everything but a changed regular file`, function* (t) {
    yield* run(t, { settings }, function* (pi) {
      const target = path.join(pi.project, "required.md");
      const sibling = path.join(pi.project, "sibling.md");
      writeFileSync(target, "stale deliverable");
      writeFileSync(sibling, "wrong destination");
      const objective = `Write the Markdown file to \`${target}\``;
      if (status === "blocked") yield* pi.block(objective);
      const turns = status === "blocked" ? 3 : 1;
      const verification = {
        kind: "file",
        path: target,
        baseline: fileBaseline(target),
      };
      const checked = (prepare: () => void) =>
        after(complete, () => {
          has(pi.goal(), { status, turns, verification });
          rmSync(target, { recursive: true, force: true });
          prepare();
        });
      yield* attempt(
        pi,
        status === "active"
          ? `/goal ${objective}`
          : "Record completion of the blocked goal.",
        complete,
        checked(() => {}),
        checked(() => mkdirSync(target)),
        checked(() => symlinkSync(sibling, target, "file")),
        checked(() => writeFileSync(target, "correct destination")),
      );
      assert.deepEqual(
        pi
          .toolResults()
          .slice(-5)
          .map(({ isError, text }) => [isError, text.split("\n")[0]]),
        [
          [true, unchanged(target)],
          [true, notRegular(target)],
          [true, notRegular(target)],
          [true, notRegular(target)],
          [false, `Goal verified complete at ${target}: ${evidence}`],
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
      has(pi.goal(), { status: "complete", turns, verification });
      assert.equal(record(pi.goal().lastDecision).verification, "file");
    });
  }, 120_000);

test("a missing deliverable pauses the goal until the file exists", function* (t) {
  yield* run(t, { settings }, function* (pi) {
    const target = path.join(pi.project, "missing.md");
    const rejected = yield* attempt(
      pi,
      `/goal Create the file at \`${target}\``,
      complete,
    );
    has(rejected ?? {}, { isError: true, text: notRegular(target) });
    has(pi.goal(), {
      status: "paused",
      turns: 1,
      verification: { kind: "file", path: target, baseline: { exists: false } },
    });
    has((yield* pi.notices()).at(-1) ?? {}, {
      message:
        "Goal paused: the turn ended without a goal update.\nRun /goal resume to continue.",
      type: "warning",
    });
    writeFileSync(target, "created deliverable");
    yield* attempt(pi, "/goal resume", complete);
    assert.equal(pi.goal().status, "complete");
  });
}, 120_000);

test("a goal that may create its file cannot complete without it", function* (t) {
  yield* run(t, { settings }, function* (pi) {
    for (const [file, objective] of [
      ["CHANGES.md", "Create, or update `CHANGES.md`"],
      ["CHANGES.md", "Create/update `CHANGES.md`"],
      ["CHANGES.md", "Update `CHANGES.md`, creating it if it is missing"],
      ["CHANGES.md", "Update `CHANGES.md` (create if missing)"],
      ["CHANGES.md", "Create it if missing, then update `CHANGES.md`"],
      ["LICENSE", "Create `./LICENSE`"],
      [".husky/pre-commit", "Create `.husky/pre-commit`"],
      ["LICENSE", "Create `LICENSE`"],
      ["bin/tool", "Create `bin/tool`"],
      ["tools/build", "Create `tools/build` script"],
      ["report.md", "Fix `auth.login` and create `report.md`"],
      ["report.md", "Create `report.md` about `auth.login`"],
    ] as const) {
      const target = path.join(pi.project, file);
      const rejected = yield* attempt(pi, `/goal ${objective}`, complete);
      has(rejected ?? {}, { isError: true, text: notRegular(target) });
      assert.equal(pi.goal().status, "paused");
      yield* pi.prompt("/goal clear");
    }
  });
}, 120_000);

test("editing a goal keeps the first baseline of the same file", function* (t) {
  yield* run(t, { settings }, function* (pi) {
    const target = path.join(pi.project, "notes.md");
    writeFileSync(target, "before the goal");
    const baseline = fileBaseline(target);
    yield* attempt(pi, "/goal Update `notes.md`");
    writeFileSync(target, "changed by the goal");
    yield* pi.prompt("/goal edit Update `./notes.md` and keep it short");
    has(pi.goal(), {
      objective: "Update `./notes.md` and keep it short",
      verification: { kind: "file", path: target, baseline },
    });
    yield* attempt(pi, "/goal resume", complete);
    assert.equal(pi.goal().status, "complete");
  });
}, 120_000);

test("a restored goal compares file content with its first baseline", function* (t) {
  yield* run(t, { settings }, function* (pi) {
    const target = path.join(pi.project, "changed.md");
    writeFileSync(target, "stale");
    utimesSync(target, 1_767_225_600.123456, 1_767_225_600.123456);
    const baseline = fileBaseline(target);
    yield* attempt(pi, `/goal Write the Markdown file to \`${target}\``);
    has(pi.goal(), { verification: { kind: "file", path: target, baseline } });

    const { sessionFile } = pi;
    yield* pi.switchTo(pi.addSession("another task").file);
    yield* pi.switchTo(sessionFile);
    has((yield* attempt(pi, "/goal resume", complete)) ?? {}, {
      isError: true,
      text: unchanged(target),
    });
    utimesSync(target, 1_767_312_000, 1_767_312_000);
    has((yield* attempt(pi, "/goal resume", complete)) ?? {}, {
      isError: true,
      text: unchanged(target),
    });
    writeFileSync(target, "fresh");
    utimesSync(target, 1_767_225_600.123456, 1_767_225_600.123456);
    yield* attempt(pi, "/goal resume", complete);
    has(pi.goal(), {
      status: "complete",
      verification: { kind: "file", path: target, baseline },
    });
  });
}, 120_000);

test("a file too large to hash completes only after its metadata changes", function* (t) {
  yield* run(t, { settings }, function* (pi) {
    const target = path.join(pi.project, "large.bin");
    writeFileSync(target, "x");
    truncateSync(target, largeSize);
    const rejected = yield* attempt(
      pi,
      `/goal Write the Markdown file to \`${target}\``,
      complete,
    );
    assert.equal(rejected?.isError, true);
    has(record(record(pi.goal().verification).baseline), {
      exists: true,
      size: largeSize,
      contentHash: undefined,
    });
    const handle = openSync(target, "r+");
    writeSync(handle, "changed first byte");
    closeSync(handle);
    yield* attempt(pi, "/goal resume", complete);
    assert.equal(pi.goal().status, "complete");
    assert.equal(record(pi.goal().lastDecision).verification, "file");
  });
}, 120_000);

test("a saved baseline without content cannot prove completion", function* (t) {
  yield* run(t, { settings }, function* (pi) {
    for (const status of ["paused", "blocked"] as const) {
      const target = path.join(pi.project, `${status}.md`);
      writeFileSync(target, "Original deliverable");
      const verification: Json = {
        kind: "file",
        path: target,
        baseline: { ...fileBaseline(target), contentHash: null },
      };
      yield* pi.switchTo(
        pi.seedGoal(
          { ...goalState(status, 1), verification },
          status === "blocked" ? "blocked" : "set",
        ),
      );
      const message =
        status === "blocked"
          ? "Record completion of the blocked goal."
          : "/goal resume";
      has((yield* attempt(pi, message, complete)) ?? {}, {
        isError: true,
        text: `Goal deliverable content cannot be verified: ${target}`,
      });
      has(pi.goal(), { status, verification });
    }
    pi.counts({ requests: 4 });
  });
}, 120_000);
