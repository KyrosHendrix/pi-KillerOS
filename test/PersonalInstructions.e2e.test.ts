import assert from "node:assert/strict";
import {
  linkSync,
  mkdirSync,
  renameSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import * as Effect from "effect/Effect";
import { test } from "./support/EffectTest.ts";
import { records, stringField } from "./support/JsonRecord.ts";
import { say, type ProviderRequest } from "./support/LocalProvider.ts";
import { scenarioRunner, type ScenarioPi } from "./support/ScenarioPi.ts";

const run = scenarioRunner("killeros-personal-instructions-");
const options = {
  killeros: { autoCompaction: { enabled: false, percentRemaining: 15 } },
};
const personalMarker = "Prefer concise tradeoff explanations.";

function systemPrompt(request: ProviderRequest): string {
  const systems = records(request.body.messages).filter(
    ({ role }) => role === "system",
  );
  assert.equal(systems.length, 1);
  return stringField(systems[0], "content");
}

const promptFor = Effect.fnUntraced(function* (
  pi: ScenarioPi,
  message: string = "Report the shared context.",
) {
  pi.provider.enqueue(say("Acknowledged."));
  yield* pi.settled(yield* pi.prompt(message));
  return systemPrompt(pi.provider.requests[pi.provider.requestCount - 1]);
});

const withInstructions = (shared: string, content: string): string =>
  `${shared}\n\n<personal_instructions>\n${content}\n</personal_instructions>`;

const filesOf = (pi: ScenarioPi) => ({
  local: path.join(pi.project, "AGENTS.local.md"),
  personal: path.join(pi.agent, "personal.md"),
});

test("Personal instruction imports remain inside Pi's agent directory and reject linked files", function* (t) {
  yield* run(t, options, function* (pi) {
    const { local, personal } = filesOf(pi);
    const inAgent = (name: string) => path.join(pi.agent, name);
    const shared = yield* promptFor(pi);
    assert.ok(shared.length > 0);
    assert.doesNotMatch(shared, /personal_instructions/u);

    const text = `${personalMarker}\n`;
    writeFileSync(personal, text);
    for (const valid of [personal, "~/agent/personal.md"]) {
      writeFileSync(local, `@${valid}\n`);
      assert.equal(yield* promptFor(pi), withInstructions(shared, text));
    }
    pi.provider.enqueue(say("Acknowledged."));
    yield* pi.oneShot("print", "Report the shared context.", false);
    const untrusted = pi.provider.requests[pi.provider.requestCount - 1];
    assert.ok(!JSON.stringify(untrusted.body).includes(personalMarker));

    const outside = path.join(pi.project, "outside.md");
    writeFileSync(outside, text);
    writeFileSync(inAgent("oversized.md"), "x".repeat(32 * 1024 + 1));
    writeFileSync(inAgent("linked.md"), text);
    linkSync(inAgent("linked.md"), inAgent("hard-link.md"));
    mkdirSync(inAgent("folder"));
    writeFileSync(inAgent("folder/target.md"), text);
    symlinkSync(inAgent("folder"), inAgent("junction"), "junction");
    symlinkSync(inAgent("folder/target.md"), inAgent("symlink.md"), "file");
    for (const file of [
      outside,
      inAgent("oversized.md"),
      inAgent("hard-link.md"),
      inAgent("junction/target.md"),
      inAgent("symlink.md"),
      inAgent("missing.md"),
    ]) {
      writeFileSync(local, `@${file}\n`);
      assert.equal(yield* promptFor(pi), shared, file);
    }

    writeFileSync(local, `@${inAgent("folder/target.md")}\n`);
    assert.equal(yield* promptFor(pi), withInstructions(shared, text));
    unlinkSync(local);
    yield* pi.notices();
    assert.equal(yield* promptFor(pi), shared);
    assert.deepEqual(yield* pi.notices(), []);
    linkSync(outside, local);
    assert.equal(yield* promptFor(pi), shared);
    unlinkSync(local);
    mkdirSync(local);
    assert.equal(yield* promptFor(pi), shared);
    assert.deepEqual(yield* pi.notices(), [
      {
        message:
          "Personal instructions were not loaded from AGENTS.local.md. Make it a regular file that you can read, not a link or a folder.",
        type: "warning",
      },
    ]);
  });
}, 120_000);

test("Personal instruction imports reject credential files and credential text", function* (t) {
  yield* run(t, options, function* (pi) {
    const { local, personal } = filesOf(pi);
    const shared = yield* promptFor(pi);
    const settings = path.join(pi.agent, "import-fixture.json");
    writeFileSync(settings, `{"note":"${personalMarker}"}\n`);
    writeFileSync(local, `@${settings}\n`);
    assert.equal(yield* promptFor(pi), shared);

    writeFileSync(local, `@${personal}\n`);
    yield* pi.notices();
    for (const content of [
      `${personalMarker}\npassword: ${"hunter2"}\n`,
      `\uFEFFpassword: ${"hunter2"}\n`,
      Buffer.from(`\uFEFFpassword: ${"hunter2"}\n`, "utf16le"),
      Buffer.from("\uFEFF你好", "utf16le"),
      Buffer.from(`${personalMarker} caf\xe9\n`, "latin1"),
    ]) {
      writeFileSync(personal, content);
      assert.equal(yield* promptFor(pi), shared);
    }
    assert.deepEqual(yield* pi.notices(), [
      {
        message: `Personal instructions were not loaded from ${personal}. Import an unlinked UTF-8 .md file of up to 32 KiB inside Pi's agent directory, without text that looks like a credential.`,
        type: "warning",
      },
    ]);
    writeFileSync(local, `@\u202E${"a".repeat(300)}.md\n`);
    assert.equal(yield* promptFor(pi), shared);
    assert.match(
      String((yield* pi.notices())[0]?.message),
      /^Personal instructions were not loaded from a{199}…\. /u,
    );
    writeFileSync(local, `@${personal}\n`);
    writeFileSync(personal, `\uFEFF${personalMarker}\n`);
    assert.equal(
      yield* promptFor(pi),
      withInstructions(shared, `${personalMarker}\n`),
    );
  });
});

test("Personal instructions saved as UTF-16 warn once instead of reaching the model", function* (t) {
  yield* run(t, options, function* (pi) {
    const { local } = filesOf(pi);
    const shared = yield* promptFor(pi);
    yield* pi.notices();
    writeFileSync(local, Buffer.from(`\uFEFF${personalMarker}\r\n`, "utf16le"));
    assert.equal(yield* promptFor(pi), shared);
    assert.equal(yield* promptFor(pi), shared);
    assert.deepEqual(yield* pi.notices(), [
      {
        message:
          "Personal instructions were not loaded from AGENTS.local.md. Save it as UTF-8 text.",
        type: "warning",
      },
    ]);
    for (const content of [
      Buffer.from("\uFEFF你好", "utf16le"),
      Buffer.from(`${personalMarker} caf\xe9\n`, "latin1"),
      Buffer.from(`${personalMarker} caf\xe9`, "latin1"),
    ]) {
      writeFileSync(local, content);
      assert.equal(yield* promptFor(pi), shared);
    }
    writeFileSync(local, `${personalMarker}\n`);
    assert.equal(
      yield* promptFor(pi),
      withInstructions(shared, `${personalMarker}\n`),
    );
    assert.deepEqual(yield* pi.notices(), []);
  });
});

test("Personal instructions over 32 KiB warn once and keep valid UTF-8", function* (t) {
  yield* run(t, options, function* (pi) {
    const shared = yield* promptFor(pi);
    const kept = "a".repeat(32 * 1024 - 1);
    writeFileSync(filesOf(pi).local, `${kept}é`);
    yield* pi.notices();
    for (const message of ["first", "second"])
      assert.equal(
        yield* promptFor(pi, message),
        withInstructions(
          shared,
          `${kept}\n\n[Personal instructions truncated by KillerOS]`,
        ),
      );
    assert.deepEqual(yield* pi.notices(), [
      {
        message:
          "AGENTS.local.md is larger than 32 KiB. The model gets only the first 32 KiB. Shorten the file.",
        type: "warning",
      },
    ]);
  });
});

test("Personal instructions saved as UTF-8 with BOM strip the BOM", function* (t) {
  yield* run(t, options, function* (pi) {
    const shared = yield* promptFor(pi);
    writeFileSync(filesOf(pi).local, `\uFEFF${personalMarker}\n`);
    assert.equal(
      yield* promptFor(pi),
      withInstructions(shared, `${personalMarker}\n`),
    );
  });
});

const waitUntilOld = Effect.fnUntraced(function* (...files: string[]) {
  for (const file of files)
    while (Date.now() - statSync(file).ctimeMs < 2_200) yield* Effect.sleep(50);
});

for (const change of ["edits", "hard links", "deletion and replacement"])
  test(`Personal instructions follow ${change} after they were reused`, function* (t) {
    yield* run(t, options, function* (pi) {
      const { local, personal } = filesOf(pi);
      const shared = yield* promptFor(pi);
      const modified = new Date("2026-01-01T00:00:00Z");
      const expectBlock = Effect.fnUntraced(function* (
        label: string,
        expected: string | undefined,
      ) {
        assert.equal(
          yield* promptFor(pi, label),
          expected === undefined ? shared : withInstructions(shared, expected),
          label,
        );
      });
      writeFileSync(personal, "Answer in prose A.\n");
      writeFileSync(local, `@${personal}\n`);
      utimesSync(personal, modified, modified);
      yield* waitUntilOld(personal, local);
      yield* expectBlock("first read", "Answer in prose A.\n");
      yield* expectBlock("reused read", "Answer in prose A.\n");
      if (change === "edits") {
        writeFileSync(personal, "Answer in prose B.\n");
        utimesSync(personal, modified, modified);
        yield* waitUntilOld(personal);
        yield* expectBlock(
          "same-size edit with its old modified time",
          "Answer in prose B.\n",
        );
        writeFileSync(personal, "Answer in prose C.\n");
        yield* expectBlock("edit right after a read", "Answer in prose C.\n");
      } else if (change === "hard links") {
        const link = path.join(pi.agent, "second-name.md");
        linkSync(personal, link);
        yield* expectBlock("added hard link", undefined);
        unlinkSync(link);
        yield* expectBlock("removed hard link", "Answer in prose A.\n");
      } else {
        unlinkSync(personal);
        yield* expectBlock("deleted import", undefined);
        writeFileSync(local, "Use the local file.\n");
        yield* waitUntilOld(local);
        yield* expectBlock("local text", "Use the local file.\n");
        const replacement = path.join(pi.project, "replacement.md");
        writeFileSync(replacement, "Use another file.\n");
        renameSync(replacement, local);
        yield* expectBlock("replaced file", "Use another file.\n");
      }
    });
  }, 120_000);
