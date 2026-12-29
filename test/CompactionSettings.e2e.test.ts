import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import * as Effect from "effect/Effect";
import { test } from "./support/EffectTest.ts";
import { scenarioRunner, type ScenarioPi } from "./support/ScenarioPi.ts";

const run = scenarioRunner("killeros-compaction-settings-");
const usage = "Usage: /auto-compact [status|on|off|default|<percent 0-100>]";
const defaultThreshold =
  "25% remaining or 400K tokens used, whichever comes first";
const retained = {
  completionSound: true,
  handoffMaxTokens: 4096,
  futureSetting: { retained: "exactly" },
};
const settingsFile = (pi: ScenarioPi) => path.join(pi.agent, "killeros.json");
const settings = (pi: ScenarioPi) => readFileSync(settingsFile(pi), "utf8");
const seed = (pi: ScenarioPi, autoCompaction: unknown): void =>
  writeFileSync(
    settingsFile(pi),
    JSON.stringify({ ...retained, autoCompaction }),
  );
const command = Effect.fnUntraced(function* (pi: ScenarioPi, argument: string) {
  yield* pi.prompt(`/auto-compact ${argument}`);
  const [notice, ...others] = yield* pi.notices();
  assert.deepEqual(others, []);
  return notice;
});
const info = (message: string) => ({ message, type: "info" });

test("RPC /auto-compact reports the saved setting and repairs invalid values", function* (t) {
  yield* run(t, {}, function* (pi) {
    for (const [saved, status] of [
      [{ enabled: true, percentRemaining: 12.5 }, "on at 12.5% remaining"],
      [{ enabled: false, percentRemaining: 15 }, "off (threshold 15%)"],
      [undefined, `on at ${defaultThreshold}`],
      [{ enabled: "yes", percentRemaining: 200 }, `on at ${defaultThreshold}`],
    ] as const) {
      seed(pi, saved);
      const before = settings(pi);
      for (const argument of ["", " status "])
        assert.deepEqual(
          yield* command(pi, argument),
          info(`Automatic compaction: ${status}`),
        );
      assert.equal(settings(pi), before);
    }
    assert.deepEqual(
      yield* command(pi, "off"),
      info(`Automatic compaction: off (threshold ${defaultThreshold})`),
    );
    assert.deepEqual(JSON.parse(settings(pi)), {
      ...retained,
      autoCompaction: { enabled: false },
    });
    seed(pi, { enabled: "yes", percentRemaining: 900 });
    yield* command(pi, "20");
    assert.deepEqual(JSON.parse(settings(pi)), {
      ...retained,
      autoCompaction: { enabled: true, percentRemaining: 20 },
    });
    pi.counts({ requests: 0 });
  });
});

test("RPC /auto-compact warns that it cannot run while Pi's own compaction is off", function* (t) {
  const off = { compaction: { enabled: false } };
  yield* run(t, { settings: off }, function* (pi) {
    seed(pi, { enabled: true, percentRemaining: 40 });
    const blocked =
      "It won't run while Pi's own automatic compaction is off. Turn on Auto-compact in Pi's /settings, or compaction.enabled in this project's .pi/settings.json if it is set there.";
    for (const [argument, notice] of [
      ["status", ": on at 40% remaining"],
      ["on", ": on at 40% remaining"],
      ["30", " threshold: 30% remaining (on)"],
    ] as const)
      assert.deepEqual(yield* command(pi, argument), {
        message: `Automatic compaction${notice}. ${blocked}`,
        type: "warning",
      });
    assert.deepEqual(
      yield* command(pi, "off"),
      info("Automatic compaction: off (threshold 30%)"),
    );
    yield* command(pi, "on");
    yield* pi.command("set_auto_compaction", { enabled: true });
    assert.deepEqual(
      yield* command(pi, "status"),
      info("Automatic compaction: on at 30% remaining"),
    );
  });
});

test("RPC /auto-compact updates keep unknown settings and reject invalid arguments", function* (t) {
  yield* run(t, {}, function* (pi) {
    const future = { other: 42, nested: { kept: true } };
    seed(pi, { ...future, enabled: true, percentRemaining: 12.5 });
    for (const [argument, enabled, percentRemaining, notice] of [
      [" off ", false, 12.5, ": off (threshold 12.5%)"],
      ["20", false, 20, " threshold: 20% remaining (off)"],
      ["on", true, 20, ": on at 20% remaining"],
      ["00", true, 0, " threshold: 0% remaining (on)"],
      ["100", true, 100, " threshold: 100% remaining (on)"],
    ] as const) {
      assert.deepEqual(
        yield* command(pi, argument),
        info(`Automatic compaction${notice}`),
      );
      assert.deepEqual(JSON.parse(settings(pi)), {
        ...retained,
        autoCompaction: { ...future, enabled, percentRemaining },
      });
    }
    for (const [argument, enabled, notice] of [
      ["default", true, ` threshold: ${defaultThreshold} (on)`],
      ["off", false, `: off (threshold ${defaultThreshold})`],
      ["default", false, ` threshold: ${defaultThreshold} (off)`],
    ] as const) {
      assert.deepEqual(
        yield* command(pi, argument),
        info(`Automatic compaction${notice}`),
      );
      assert.deepEqual(JSON.parse(settings(pi)), {
        ...retained,
        autoCompaction: { ...future, enabled },
      });
    }
    const before = settings(pi);
    for (const argument of [
      "-1",
      "101",
      "1.5",
      "1e1",
      "+10",
      "10%",
      "10 now",
      "ON",
      "unknown",
    ])
      assert.deepEqual(yield* command(pi, argument), {
        message: usage,
        type: "error",
      });
    assert.equal(settings(pi), before);
  });
});

test("RPC /auto-compact reports read and save failures without changing the file", function* (t) {
  const extension = String.raw`import fs from "node:fs";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";
const agent = process.env.PI_CODING_AGENT_DIR;
const { readFileSync, renameSync, existsSync } = fs;
const fails = (operation, file) => existsSync(path.join(agent, operation + "-fault")) && path.basename(String(file)) === "killeros.json";
fs.readFileSync = (file, ...rest) => { if (fails("read", file)) throw new Error("bad\x1b[31m file"); return readFileSync(file, ...rest); };
fs.renameSync = (from, to) => { if (fails("save", to)) throw new Error("disk full"); return renameSync(from, to); };
syncBuiltinESMExports();
export default function () {}`;
  yield* run(t, { extension }, function* (pi) {
    writeFileSync(settingsFile(pi), "{malformed");
    for (const [argument, action] of [
      ["status", "read"],
      ["off", "saved"],
    ] as const) {
      const { message, type } = yield* command(pi, argument);
      assert.equal(type, "error");
      assert.ok(
        message.startsWith(
          `Automatic compaction setting could not be ${action}: `,
        ),
      );
    }
    assert.equal(settings(pi), "{malformed");
    seed(pi, { enabled: true, percentRemaining: 15 });
    const before = settings(pi);
    for (const [fault, argument, message] of [
      ["read", "status", "could not be read: bad file"],
      ["save", "off", "could not be saved: disk full"],
    ] as const) {
      const marker = path.join(pi.agent, `${fault}-fault`);
      writeFileSync(marker, "");
      assert.deepEqual(yield* command(pi, argument), {
        message: `Automatic compaction setting ${message}`,
        type: "error",
      });
      rmSync(marker);
      assert.equal(settings(pi), before);
    }
  });
});

test("TUI /auto-compact creates the missing setting beside the completion sound", function* (t) {
  yield* run(t, { mode: "tui" }, function* (pi) {
    rmSync(settingsFile(pi));
    yield* pi.prompt("/notification");
    yield* pi.screen("Completion sound", "Off ← current");
    pi.terminal.write("\r");
    yield* pi.screen("Completion sound: On");
    assert.deepEqual(JSON.parse(settings(pi)), { completionSound: true });
    for (const [argument, notice, enabled] of [
      ["22", " threshold: 22% remaining (on)", true],
      ["off", ": off (threshold 22%)", false],
    ] as const) {
      yield* pi.prompt(`/auto-compact ${argument}`);
      yield* pi.screen(`Automatic compaction${notice}`);
      assert.deepEqual(JSON.parse(settings(pi)), {
        completionSound: true,
        autoCompaction: { enabled, percentRemaining: 22 },
      });
    }
    seed(pi, { enabled: true, percentRemaining: 16 });
    yield* pi.prompt("/auto-compact");
    yield* pi.screen("Automatic compaction: on at 16% remaining");
    pi.counts({ requests: 0 });
  });
});
