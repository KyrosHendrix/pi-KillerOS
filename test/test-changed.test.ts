import { has } from "./support/JsonRecord.ts";
import { test } from "./support/EffectTest.ts";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import { fileURLToPath } from "node:url";
import {
  ciPlan,
  diffFiles,
  fullSuiteFiles,
  hostFiles,
  hostTests,
  isFullSuiteChange,
  moduleTests,
  parseNameStatus,
  selectLifecycles,
  createTestSelector,
} from "../scripts/test-changed.ts";
import {
  assignShards,
  estimateShardWallSeconds,
  selectedUnits,
} from "../scripts/test-suite.ts";
import * as Effect from "effect/Effect";

const root = fileURLToPath(new URL("../", import.meta.url));
const modules = readdirSync(new URL("../src/", import.meta.url))
  .filter((file) => file.endsWith(".ts"))
  .sort();
const testFiles = readdirSync(new URL("./", import.meta.url))
  .filter((file) => /\.test\.[cm]?ts$/u.test(file))
  .map((file) => `test/${file}`)
  .sort();
const cli = ["scripts/test-changed.ts"];
const selectTests = createTestSelector();

test("changed-test selection maps every KillerOS module to existing tests", function* () {
  assert.deepEqual(Object.keys(moduleTests).sort(), modules);
  for (const file of [...Object.values(moduleTests).flat(), ...hostTests])
    assert.ok(
      existsSync(new URL(`../${file}`, import.meta.url)),
      `${file} must exist`,
    );
  for (const module of modules) {
    const selected = selectTests([`src/${module}`]).filter(
      (file) => file !== "test/RepositoryContracts.test.ts",
    );
    assert.ok(
      selected.length > 0,
      `src/${module} must select at least one runtime test`,
    );
  }
});

test("every test file is selected by a change to the code it covers", function* () {
  const sources = [
    ...modules.map((module) => `src/${module}`),
    ...hostFiles,
    "scripts/verify-release.ts",
    "scripts/release-notes.ts",
    "scripts/test-changed.ts",
    "scripts/test-suite.ts",
    "themes/killeros.json",
  ];
  const reachable = new Set(sources.flatMap((source) => selectTests([source])));
  assert.deepEqual(
    testFiles.filter((file) => !reachable.has(file)),
    [],
  );
});

test("changed-test selection follows importers, support files, host files, and path references", function* () {
  const shared = selectTests(["src/safe-terminal-text.ts"]);
  for (const file of ["test/Footer.e2e.test.ts", "test/Handoff.e2e.test.ts"])
    assert.ok(shared.includes(file), file);
  const bounded = selectTests(["src/bounded-text.ts"]);
  for (const file of ["test/BoundedText.test.ts", "test/Goals.e2e.test.ts"])
    assert.ok(bounded.includes(file), file);
  assert.ok(!bounded.includes("test/Footer.e2e.test.ts"));
  assert.deepEqual(selectTests(["src/codex-fast.ts"]), [
    "test/RepositoryContracts.test.ts",
    "test/runtime-fast.e2e.test.ts",
  ]);

  const cache = selectTests(["test/support/LaunchCaches.ts"]);
  for (const file of ["test/Footer.e2e.test.ts", "test/Goals.e2e.test.ts"])
    assert.ok(cache.includes(file), file);

  assert.ok(
    selectTests(["package.json"]).includes("test/PiExtensionContract.test.ts"),
  );
  assert.ok(
    selectTests(["scripts/verify-release.ts"]).includes(
      "test/verify-release.test.ts",
    ),
  );
  assert.deepEqual(
    selectTests([[".github", "workflows", "ci.yml"].join("/")]),
    ["test/RepositoryContracts.test.ts"],
  );
  assert.ok(
    selectTests(["README.md"]).includes("test/runtime-package.e2e.test.ts"),
  );
  assert.deepEqual(selectTests(["test/Theme.test.ts"]), [
    "test/RepositoryContracts.test.ts",
    "test/Theme.test.ts",
  ]);
});

test("test:changed dry run prints the selection without running it", function* () {
  const output = execFileSync(
    process.execPath,
    [...cli, "--dry-run", "src/codex-fast.ts"],
    { cwd: root, encoding: "utf8" },
  );
  assert.match(output, /1 changed path\(s\) select 2 test file\(s\):/u);
  assert.match(output, /test\/runtime-fast\.e2e\.test\.ts/u);
  assert.doesNotMatch(output, /^ℹ tests/mu);
});

test("KillerOS changes reach direct test importers and tests that use support files", function* () {
  assert.ok(
    selectTests(["src/goal-model.ts"]).includes(
      "test/runtime-fast.e2e.test.ts",
    ),
  );
  assert.ok(
    selectTests(["test/support/PackedPackage.ts"]).includes(
      "test/runtime-package.e2e.test.ts",
    ),
  );
});

test("committed-tree diffs keep both sides of renames and copies and preserve deletions", function* (t) {
  const directory = mkdtempSync(path.join(os.tmpdir(), "killeros-test-diff-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "core.autocrlf=false", ...args], {
      cwd: directory,
      encoding: "utf8",
    }).trim();
  git("init", "-q");
  writeFileSync(path.join(directory, "old name.ts"), "old path contents\n");
  writeFileSync(
    path.join(directory, "copy source.ts"),
    "copy source contents\n",
  );
  writeFileSync(path.join(directory, "deleted.ts"), "delete contents\n");
  git("add", "--all");
  const base = git("write-tree");
  renameSync(
    path.join(directory, "old name.ts"),
    path.join(directory, "new name.ts"),
  );
  writeFileSync(
    path.join(directory, "copy destination.ts"),
    "copy source contents\n",
  );
  rmSync(path.join(directory, "deleted.ts"));
  git("add", "--all");
  const head = git("write-tree");
  writeFileSync(
    path.join(directory, "untracked.ts"),
    "ignored by the tree diff\n",
  );
  assert.deepEqual(diffFiles(base, head, directory).sort(), [
    "copy destination.ts",
    "copy source.ts",
    "deleted.ts",
    "new name.ts",
    "old name.ts",
  ]);
  assert.deepEqual(
    parseNameStatus("R100\0old\tfile\0new\nfile\0D\0removed\0"),
    ["old\tfile", "new\nfile", "removed"],
  );
  assert.throws(() => parseNameStatus("R100\0old\0"), /Missing destination/u);
});

test("reachability uses old source paths and keeps only surviving test files", function* () {
  assert.deepEqual(
    selectTests(
      parseNameStatus(
        "R100\0test/removed.test.ts\0test/Theme.test.ts\0D\0src/codex-fast.ts\0",
      ),
    ),
    [
      "test/RepositoryContracts.test.ts",
      "test/Theme.test.ts",
      "test/runtime-fast.e2e.test.ts",
    ],
  );
  assert.deepEqual(
    selectLifecycles([
      "test/Goals.e2e.test.ts",
      "test/PiExtensionContract.test.ts",
    ]),
    ["installed CLI pilot", "terminal pilot", "Pi cancellation"],
  );
});

const planOptions = {
  full: false,
  maxShards: 12,
  targetSeconds: 25,
  concurrency: 2,
  lifecycleRepeats: 2,
};

test("CI uses concurrency to reduce shard wall time and the shards needed", function* () {
  const changed = ["src/codex-fast.ts"];
  const timings = {
    "test/RepositoryContracts.test.ts": {
      "Oxlint lint enforces repository rules and ignores": 10,
    },
    "test/runtime-fast.e2e.test.ts": {
      "real Pi /codex-fast controls process-local state, status, and footer": 10,
    },
  };
  const serial = { ...planOptions, concurrency: 1, targetSeconds: 15 };
  const parallel = { ...serial, concurrency: 2 };
  assert.equal(ciPlan(changed, serial, timings).shardCount, 2);
  assert.equal(ciPlan(changed, parallel, timings).shardCount, 1);
  assert.equal(
    ciPlan(changed, { ...serial, maxShards: 1 }, timings)
      .estimatedMaxShardSeconds,
    23,
  );
  assert.equal(
    ciPlan(changed, parallel, timings).estimatedMaxShardSeconds,
    11.5,
  );
});

test("global CI inputs and the full override select the entire runnable suite", function* () {
  for (const file of [
    ...fullSuiteFiles,
    ".github\\actions\\tested-tree\\action.yml",
  ])
    assert.ok(isFullSuiteChange([file]), file);
  assert.ok(!isFullSuiteChange(["README.md", "test/Theme.test.ts"]));
  for (const file of [
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    ".oxlintrc.json",
    ".oxfmtrc.json",
  ]) {
    assert.ok(hostFiles.includes(file), file);
    assert.ok(fullSuiteFiles.has(file), file);
    assert.ok(
      selectTests([file]).includes("test/PiExtensionContract.test.ts"),
      file,
    );
  }
  const changed = ["src/codex-fast.ts", "pnpm-lock.yaml"];
  const plan = ciPlan(changed, { ...planOptions, targetSeconds: 1 });
  assert.equal(plan.fullSuite, true);
  assert.match(plan.reason, /pnpm-lock\.yaml/u);
  has(plan, { files: testFiles, shardCount: planOptions.maxShards });
  assert.deepEqual(
    ciPlan([], { ...planOptions, full: true }).files,
    plan.files,
  );
});

test("CI packs reachable tests by recorded time and caps its shard matrix", function* () {
  const changed = ["src/codex-fast.ts"];
  const small = ciPlan(changed, planOptions);
  has(small, { shards: [1], lifecycles: [], changedCount: 1 });
  const contracts = "test/RepositoryContracts.test.ts";
  const contract = "Oxlint lint enforces repository rules and ignores";
  const timings = {
    [contracts]: { [contract]: 25 },
    "test/runtime-fast.e2e.test.ts": {
      "real Pi /codex-fast controls process-local state, status, and footer": 20,
      "real Pi /codex-fast transforms only eligible payloads and survives reload": 25,
    },
  };
  const large = ciPlan(changed, planOptions, timings);
  has(large, { shards: [1, 2, 3], estimatedMaxShardSeconds: 26.5 });
  const capped = ciPlan(changed, { ...planOptions, maxShards: 2 }, timings);
  has(capped, { shards: [1, 2], estimatedMaxShardSeconds: 26.5 });
  const oversized = ciPlan(changed, planOptions, {
    ...timings,
    [contracts]: { [contract]: 200 },
  });
  has(oversized, { shards: [1, 2, 3], estimatedMaxShardSeconds: 201.5 });
  const withLifecycle = ciPlan(
    ["test/runtime-startup.e2e.test.ts"],
    planOptions,
  );
  assert.deepEqual(withLifecycle.lifecycles, ["Pi startup"]);
  const shards = assignShards(
    selectedUnits(
      withLifecycle.files,
      withLifecycle.lifecycles,
      withLifecycle.lifecycleRepeats,
      planOptions.targetSeconds,
    ),
    withLifecycle.shardCount,
  );
  assert.equal(
    withLifecycle.estimatedMaxShardSeconds,
    Math.max(
      ...shards.map(({ units }) =>
        estimateShardWallSeconds(units, planOptions.concurrency),
      ),
    ),
  );
});

test("a CI shard plans its own share and rejects an invalid selector", function* () {
  const run = (shard: string) =>
    spawnSync(
      process.execPath,
      [
        ...cli,
        "--ci-shard",
        shard,
        "--diff-base",
        "HEAD",
        "--diff-head",
        "HEAD",
      ],
      { cwd: root, encoding: "utf8" },
    );
  const empty = run("2/3");
  assert.equal(empty.status, 0, empty.stderr);
  assert.match(empty.stdout, /^Shard 2\/3: /u);
  assert.match(empty.stdout, /0 units/u);
  assert.notEqual(run("4/3").status, 0);
});

test("a CI shard dry run lists units without executing them", () =>
  Effect.runSync(
    Effect.sync(() => {
      const output = execFileSync(
        process.execPath,
        [...cli, "--ci-shard", "1/1", "--dry-run", "test/Theme.test.ts"],
        { cwd: root, encoding: "utf8" },
      );
      assert.match(output, /^  Theme ~\d+s\r?$/mu);
      assert.doesNotMatch(output, /top-level tests/u);
    }),
  ));

test("a CI shard dry run says so when the shard has no tests", function* () {
  const output = execFileSync(
    process.execPath,
    [
      ...cli,
      "--ci-shard",
      "2/3",
      "--dry-run",
      "--diff-base",
      "HEAD",
      "--diff-head",
      "HEAD",
    ],
    { cwd: root, encoding: "utf8" },
  );
  assert.match(output, /^  No tests in this shard\r?$/mu);
});

test("CI plan and shard execution are mutually exclusive", () =>
  Effect.runSync(
    Effect.sync(() => {
      const result = spawnSync(
        process.execPath,
        [...cli, "--ci-plan", "--ci-shard", "2/3", "README.md"],
        { cwd: root, encoding: "utf8" },
      );
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /Use either --ci-plan or --ci-shard/u);
      assert.equal(result.stdout, "");
    }),
  ));

test("CI plan CLI emits only JSON and accepts explicit diff endpoints and overrides", function* () {
  const run = (...args: string[]) =>
    execFileSync(process.execPath, [...cli, "--ci-plan", ...args], {
      cwd: root,
      encoding: "utf8",
    });
  assert.deepEqual(
    JSON.parse(run("--diff-base", "HEAD", "--diff-head", "HEAD")),
    ciPlan([], planOptions),
  );
  assert.deepEqual(
    JSON.parse(run("--full")),
    ciPlan([], { ...planOptions, full: true }),
  );
  assert.deepEqual(
    JSON.parse(
      run(
        "--max-shards",
        "1",
        "--concurrency",
        "3",
        "--lifecycle-repeats",
        "0",
        "--target-shard-seconds",
        "15",
        "test/runtime-startup.e2e.test.ts",
      ),
    ),
    ciPlan(["test/runtime-startup.e2e.test.ts"], {
      ...planOptions,
      maxShards: 1,
      concurrency: 3,
      lifecycleRepeats: 0,
      targetSeconds: 15,
    }),
  );
});
