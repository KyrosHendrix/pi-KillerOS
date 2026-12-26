import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import * as Effect from "effect/Effect";
import { test, wait } from "./support/EffectTest.ts";
import { has, record, type Json } from "./support/JsonRecord.ts";
import {
  cliPath,
  isolatedArguments,
  isolatedEnvironment,
  repositoryRoot,
} from "./support/PiLaunch.ts";
import { PiRpcProcess } from "./support/PiRpcProcess.ts";
import {
  fixtureProvider,
  scenarioRunner,
  type ScenarioPi,
} from "./support/ScenarioPi.ts";

type Gate = "link" | "read" | "recover" | "observe" | "rename-busy";
const run = scenarioRunner("killeros-settings-");
const saved = { futureSetting: { retained: true }, completionSound: false };
const autoCompaction = { enabled: true, percentRemaining: 40 };
const killeros = { ...saved, autoCompaction };

const gateSource = (
  gate: Gate,
  agent: string,
  folder: string,
) => String.raw`import fs from "node:fs";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";
const settings = ${JSON.stringify(path.join(agent, "killeros.json"))};
const lock = settings + ".lock";
const folder = ${JSON.stringify(folder)};
const { existsSync, linkSync, readFileSync, renameSync, writeFileSync } = fs;
const kill = process.kill.bind(process);
const same = (left, right) => path.resolve(String(left)).toLowerCase() === path.resolve(right).toLowerCase();
const publish = (name, value) => {
  writeFileSync(path.join(folder, name + ".tmp"), JSON.stringify({ pid: process.pid, ...value }));
  renameSync(path.join(folder, name + ".tmp"), path.join(folder, name));
};
let held = false;
const hold = (value) => {
  held = true;
  publish("held", value);
  while (!existsSync(path.join(folder, "release"))) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
};
const owner = () => existsSync(lock) ? JSON.parse(readFileSync(lock, "utf8")).pid : undefined;
const gates = {
  link: () => {
    fs.linkSync = (from, to) => { if (!held && same(to, lock)) hold(); return linkSync(from, to); };
  },
  read: () => {
    fs.readFileSync = (file, ...rest) => {
      if (!held && typeof file === "string" && same(file, settings) && owner() === process.pid) hold();
      return readFileSync(file, ...rest);
    };
  },
  recover: () => {
    fs.renameSync = (from, to) => { if (!held && same(from, lock)) hold(); return renameSync(from, to); };
  },
  observe: () => {
    process.kill = (pid, signal) => {
      try {
        const result = kill(pid, signal);
        if (held && signal === 0) publish("probed", { target: pid });
        return result;
      } catch (error) {
        if (!held && signal === 0 && error.code === "ESRCH") hold({ target: pid });
        throw error;
      }
    };
  },
  "rename-busy": () => {
    let failures = 0;
    fs.renameSync = (from, to) => {
      if (typeof to === "string" && same(to, settings) && failures < 2) {
        failures += 1;
        if (failures === 2) publish("retried", { count: failures });
        throw Object.assign(new Error("busy"), { code: "EPERM" });
      }
      return renameSync(from, to);
    };
  },
};
gates[${JSON.stringify(gate)}]();
syncBuiltinESMExports();
export default function () {}`;

const lockFile = (pi: ScenarioPi) => path.join(pi.agent, "killeros.json.lock");
const lockOwner = (pi: ScenarioPi) =>
  record(JSON.parse(readFileSync(lockFile(pi), "utf8"))).pid;
const settings = (pi: ScenarioPi) =>
  record(
    JSON.parse(readFileSync(path.join(pi.agent, "killeros.json"), "utf8")),
  );
const sidecars = (pi: ScenarioPi) =>
  readdirSync(pi.agent).filter((name) => /^killeros\.json./u.test(name));
const lockSidecars = (pi: ScenarioPi) =>
  sidecars(pi).filter((name) => !name.endsWith(".held"));

const neverAssignedPid = 2_147_483_647;

class Writer {
  readonly rpc: PiRpcProcess;
  private readonly pi: ScenarioPi;
  private readonly folder: string;

  constructor(pi: ScenarioPi, name: string, gate?: Gate) {
    this.pi = pi;
    this.folder = path.join(pi.directory, name);
    mkdirSync(this.folder);
    const extension = path.join(this.folder, "gate.mjs");
    if (gate) writeFileSync(extension, gateSource(gate, pi.agent, this.folder));
    this.rpc = new PiRpcProcess({
      cliPath,
      cwd: pi.project,
      env: isolatedEnvironment(this.folder, pi.agent),
      args: isolatedArguments({
        mode: "rpc",
        model: `${fixtureProvider}/local`,
        session: "",
        extensions: gate ? [extension, repositoryRoot] : [repositoryRoot],
      }),
    });
  }

  release(): void {
    writeFileSync(path.join(this.folder, "release"), "");
  }

  report(name: "held" | "probed" | "retried"): Effect.Effect<Json> {
    const file = path.join(this.folder, name);
    return Effect.gen({ self: this }, function* () {
      const deadline = Date.now() + 60_000;
      while (!existsSync(file)) {
        assert.ok(Date.now() < deadline, `Missing ${file}`);
        yield* Effect.sleep(10);
      }
      const report = record(JSON.parse(readFileSync(file, "utf8")));
      assert.equal(report.pid, this.rpc.pid);
      return report;
    });
  }

  ready(): Effect.Effect<unknown> {
    return wait(
      this.rpc.command(
        "get_state",
        {},
        { signal: this.pi.signal, timeoutMs: 60_000 },
      ),
    );
  }

  async save(argument: string): Promise<string> {
    const waiting = { signal: this.pi.signal, timeoutMs: 60_000 };
    const after = this.rpc.currentSequence;
    const notice = this.rpc.waitFor((event) => event.method === "notify", {
      after,
      ...waiting,
    });
    const [{ message, notifyType = "info" }] = await Promise.all([
      notice,
      this.rpc.command(
        "prompt",
        { message: `/auto-compact ${argument}` },
        waiting,
      ),
    ]);
    assert.equal(notifyType, "info", String(message));
    return String(message);
  }

  kill(): Effect.Effect<void> {
    return Effect.promise(async () => {
      process.kill(this.rpc.pid, "SIGKILL");
      has(await this.rpc.close(), { forced: false });
    });
  }
}

const withWriters = (
  pi: ScenarioPi,
  gates: readonly (Gate | undefined)[],
  action: (
    ...writers: Writer[]
  ) => Generator<Effect.Effect<unknown>, void, never>,
) =>
  Effect.acquireUseRelease(
    Effect.sync(() =>
      gates.map((gate, index) => new Writer(pi, `writer-${index}`, gate)),
    ),
    (writers) =>
      Effect.gen(function* () {
        yield* Effect.all(
          writers.map((writer) => writer.ready()),
          { concurrency: "unbounded" },
        );
        yield* Effect.gen(() => action(...writers));
        assert.deepEqual(pi.provider.requests, []);
      }),
    (writers) =>
      Effect.promise(async () => {
        for (const writer of writers) writer.release();
        const closed = await Promise.all(writers.map(({ rpc }) => rpc.close()));
        for (const { forced } of closed) assert.equal(forced, false);
      }),
  );

const withThreshold = (enabled: boolean) => ({
  ...saved,
  autoCompaction: { enabled, percentRemaining: 70 },
});

test("Settings that start with a byte order mark can be read and saved", function* (t) {
  yield* run(t, { killeros }, function* (pi) {
    const file = path.join(pi.agent, "killeros.json");
    writeFileSync(file, `\uFEFF${JSON.stringify(killeros)}`);
    yield* withWriters(pi, [undefined], function* (writer) {
      assert.equal(
        yield* wait(writer.save("70")),
        "Automatic compaction threshold: 70% remaining (on)",
      );
      assert.deepEqual(settings(pi), withThreshold(true));
    });
  });
});

test("An exited settings writer does not leave the settings lock stuck", function* (t) {
  yield* run(t, { killeros }, function* (pi) {
    yield* withWriters(pi, ["read", undefined], function* (writer, survivor) {
      const abandoned = assert.rejects(writer.save("off"));
      yield* writer.report("held");
      assert.equal(lockOwner(pi), writer.rpc.pid);
      assert.deepEqual(lockSidecars(pi), ["killeros.json.lock"]);
      assert.deepEqual(settings(pi), killeros);
      yield* writer.kill();
      yield* wait(abandoned);
      assert.equal(
        yield* wait(survivor.save("70")),
        "Automatic compaction threshold: 70% remaining (on)",
      );
      assert.deepEqual(settings(pi), withThreshold(true));
      assert.deepEqual(sidecars(pi), []);
    });
  });
});

test("A settings lock left by a crash does not block saving when another process gets its PID", function* (t) {
  yield* run(t, { killeros }, function* (pi) {
    yield* withWriters(pi, ["read", undefined], function* (writer, survivor) {
      const abandoned = assert.rejects(writer.save("off"));
      yield* writer.report("held");
      yield* writer.kill();
      yield* wait(abandoned);
      const lock = record(JSON.parse(readFileSync(lockFile(pi), "utf8")));
      const heldFile = `${lockFile(pi)}.${writer.rpc.pid}.${String(lock.heldId)}.held`;
      renameSync(
        heldFile,
        heldFile.replace(`.${writer.rpc.pid}.`, `.${process.pid}.`),
      );
      writeFileSync(
        lockFile(pi),
        JSON.stringify({ ...lock, pid: process.pid }),
      );
      yield* wait(survivor.save("70"));
      assert.deepEqual(settings(pi), withThreshold(true));
      assert.deepEqual(sidecars(pi), []);
    });
  });
});

const leftoverLocks = [
  {
    name: "An old settings lock from an earlier version does not block saving when another process has its PID",
    content: JSON.stringify({ pid: process.pid }),
    age: 3_600_000,
  },
  {
    name: "A settings lock dated in the future does not block saving",
    content: JSON.stringify({ pid: process.pid }),
    age: -3_600_000,
  },
  {
    name: "An old settings lock with unreadable content does not block saving",
    content: "\0".repeat(16),
    age: 3_600_000,
  },
];

for (const { name, content, age } of leftoverLocks)
  test(name, function* (t) {
    yield* run(t, { killeros }, function* (pi) {
      writeFileSync(lockFile(pi), content);
      const writtenAt = new Date(Date.now() - age);
      utimesSync(lockFile(pi), writtenAt, writtenAt);
      yield* withWriters(pi, [undefined], function* (writer) {
        yield* wait(writer.save("70"));
        assert.deepEqual(settings(pi), withThreshold(true));
        assert.deepEqual(sidecars(pi), []);
      });
    });
  });

test("The next save removes files left by a settings writer that exited before getting the lock", function* (t) {
  yield* run(t, { killeros }, function* (pi) {
    yield* withWriters(pi, ["link", undefined], function* (writer, survivor) {
      const abandoned = assert.rejects(writer.save("off"));
      yield* writer.report("held");
      yield* writer.kill();
      yield* wait(abandoned);
      assert.equal(sidecars(pi).length, 2);
      yield* wait(survivor.save("70"));
      assert.deepEqual(sidecars(pi), []);
    });
  });
});

test("Settings writers recover after another process exits while recovering a dead lock", function* (t) {
  yield* run(t, { killeros }, function* (pi) {
    writeFileSync(lockFile(pi), JSON.stringify({ pid: neverAssignedPid }));
    mkdirSync(`${lockFile(pi)}.recovery`);
    yield* withWriters(
      pi,
      ["recover", undefined, undefined],
      function* (crashing, first, second) {
        const abandoned = assert.rejects(crashing.save("99"));
        yield* crashing.report("held");
        yield* crashing.kill();
        yield* wait(abandoned);
        yield* wait(Promise.all([first.save("off"), second.save("70")]));
        assert.deepEqual(settings(pi), withThreshold(false));
        assert.deepEqual(sidecars(pi), []);
      },
    );
  });
});

test("Concurrent settings writers preserve every successful write", function* (t) {
  yield* run(t, { mode: "tui", killeros }, function* (pi) {
    const gates = Array.from({ length: 6 }, () => "link" as const);
    yield* withWriters(pi, gates, function* (...writers) {
      const command = (index: number) => (index % 2 === 0 ? "off" : "70");
      yield* pi.prompt("/notification");
      yield* pi.screen("Completion sound", "Off ← current");
      const first = writers.map((writer, index) => writer.save(command(index)));
      yield* Effect.all(writers.map((writer) => writer.report("held")));
      for (const writer of writers) writer.release();
      pi.terminal.write("\r");
      yield* pi.screen("Completion sound: On");
      yield* wait(Promise.all(first));
      const expected = {
        ...saved,
        completionSound: true,
        autoCompaction: { enabled: false, percentRemaining: 70 },
      };
      assert.deepEqual(settings(pi), expected);
      assert.deepEqual(sidecars(pi), []);
      yield* wait(
        Promise.all(
          writers.map((writer, index) => writer.save(command(index + 1))),
        ),
      );
      assert.deepEqual(settings(pi), expected);
      assert.deepEqual(sidecars(pi), []);
    });
  });
}, 180_000);

test("Stale observers cannot remove a new settings lock", function* (t) {
  yield* run(t, { killeros }, function* (pi) {
    writeFileSync(lockFile(pi), JSON.stringify({ pid: neverAssignedPid }));
    yield* withWriters(
      pi,
      ["observe", "read"],
      function* (observer, replacement) {
        const locked = () => {
          assert.equal(lockOwner(pi), replacement.rpc.pid);
          const [lock, waiting, ...others] = lockSidecars(pi);
          assert.equal(lock, "killeros.json.lock");
          assert.ok(waiting?.startsWith(`${lock}.${observer.rpc.pid}.`));
          assert.deepEqual(others, []);
        };
        const observed = observer.save("off");
        has(yield* observer.report("held"), { target: neverAssignedPid });
        assert.equal(lockOwner(pi), neverAssignedPid);
        const replaced = replacement.save("70");
        yield* replacement.report("held");
        locked();
        observer.release();
        has(yield* observer.report("probed"), { target: replacement.rpc.pid });
        locked();
        replacement.release();
        assert.deepEqual(yield* wait(Promise.all([observed, replaced])), [
          "Automatic compaction: off (threshold 70%)",
          "Automatic compaction threshold: 70% remaining (on)",
        ]);
        assert.deepEqual(settings(pi), withThreshold(false));
        assert.deepEqual(sidecars(pi), []);
      },
    );
  });
});

test("Settings save retries transient Windows rename busy errors", function* (t) {
  yield* run(t, { killeros }, function* (pi) {
    yield* withWriters(pi, ["rename-busy"], function* (writer) {
      const saving = writer.save("70");
      has(yield* writer.report("retried"), { count: 2 });
      assert.equal(
        yield* wait(saving),
        "Automatic compaction threshold: 70% remaining (on)",
      );
      assert.deepEqual(settings(pi), {
        ...saved,
        autoCompaction: { enabled: true, percentRemaining: 70 },
      });
      assert.deepEqual(sidecars(pi), []);
    });
  });
});
