import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { Session } from "node:inspector";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { tmpdir } from "node:os";
import Killeros from "../Killeros.ts";
import * as Effect from "effect/Effect";

function isUnknownRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const ci = readFileSync(
  new URL("../.github/workflows/ci.yml", import.meta.url),
  "utf8",
);
const release = readFileSync(
  new URL("../.github/workflows/release.yml", import.meta.url),
  "utf8",
);
const setupRuntime = readFileSync(
  new URL("../.github/actions/setup-runtime/action.yml", import.meta.url),
  "utf8",
);
const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));

test("peer ranges require the pinned Pi minimums and reject older and next-major versions", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "--eval",
          `
    import assert from "node:assert/strict";
    import { readFileSync } from "node:fs";
    import semver from "semver";
    const { peerDependencies, devDependencies } = JSON.parse(readFileSync("package.json", "utf8"));
    for (const name of ["pi-ai", "pi-coding-agent", "pi-tui"]) {
      const key = "@earendil-works/" + name;
      const minimum = devDependencies[key];
      assert.equal(semver.valid(minimum), minimum, key + " must have an exact development pin");
      assert.equal(semver.prerelease(minimum), null, key + " must use a stable release");
      const { major, minor, patch } = semver.parse(minimum);
      const ceiling = major + 1;
      const previous = patch > 0 ? major + "." + minor + "." + (patch - 1)
        : minor > 0 ? major + "." + (minor - 1) + ".999999" : (major - 1) + ".999999.999999";
      const range = peerDependencies[key];
      for (const [version, supported] of [[previous, false], [minimum + "-rc.1", false], [minimum, true], [major + ".999999.999999", true], [ceiling + ".0.0", false]]) {
        assert.equal(semver.satisfies(version, range), supported, key + "@" + version);
      }
    }
    assert.equal(semver.satisfies(devDependencies.typebox, peerDependencies.typebox), true);
    assert.equal(semver.satisfies("2.0.0", peerDependencies.typebox), false);
  `,
        ],
        { cwd: repositoryRoot, stdio: "pipe" },
      );
    }),
  ));

test("locked brace expansion bounds deeply nested patterns", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      execFileSync(
        process.execPath,
        [
          "--max-old-space-size=64",
          "--input-type=module",
          "--eval",
          `
    import assert from "node:assert/strict";
    import { expand } from "brace-expansion";
    const shallow = expand("{a,b}");
    assert.deepEqual(shallow, ["a", "b"]);

    const deepPattern = "{".repeat(10_000) + "a,b" + "}".repeat(10_000);
    const deep = expand(deepPattern);
    assert.ok(deep.length <= 2);
    assert.ok(deep.reduce((length, value) => length + value.length, 0) <= deepPattern.length);
  `,
        ],
        {
          cwd: repositoryRoot,
          env: {
            PATH: path.dirname(process.execPath),
            SystemRoot: process.env.SystemRoot,
          },
          maxBuffer: 1_024,
          timeout: 5_000,
          stdio: "pipe",
        },
      );
    }),
  ));

test("Oxlint lint enforces repository rules and ignores", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fixture = mkdtempSync(path.join(tmpdir(), "killeros-lint-"));
      const fixtureModules = path.join(fixture, "node_modules");
      const body = Effect.gen(function* () {
        mkdirSync(path.join(fixture, "scripts"));
        for (const file of [
          ".oxlintrc.json",
          "tsconfig.json",
          "scripts/no-comments.ts",
        ]) {
          copyFileSync(
            path.join(repositoryRoot, file),
            path.join(fixture, file),
          );
        }
        symlinkSync(
          path.join(repositoryRoot, "node_modules"),
          fixtureModules,
          "junction",
        );
        writeFileSync(path.join(fixture, ".gitignore"), "node_modules/\n");
        execFileSync("git", ["init", "-q"], { cwd: fixture, stdio: "pipe" });
        const allowed = "/** Example public contract. */";
        writeFileSync(
          path.join(fixture, "scripts/no-comments.allowlist.json"),
          JSON.stringify({
            "Killeros.ts": [allowed],
            "src/banned.ts": [allowed],
          }),
        );
        writeFileSync(
          path.join(fixture, "clean.ts"),
          'declare module "node:test" { export default function test(name: string, run: () => void): Promise<void>; }\n',
        );
        for (const file of [
          ".pi/verification/probe.ts",
          "docs/probe.ts",
          "Killeros.ts",
          "src/probe.ts",
          "scripts/probe.ts",
          "test/probe.ts",
        ]) {
          mkdirSync(path.dirname(path.join(fixture, file)), {
            recursive: true,
          });
          writeFileSync(
            path.join(fixture, file),
            [
              "// Probe that must be ignored in private directories.",
              'import { spawnSync } from "node:child_process";',
              'var command = "git".toLocaleLowerCase();',
              "export const result = command.toLocaleUpperCase();",
              "export { spawnSync };",
              "Promise.resolve(1);",
              "export const promise = new Promise(async (resolve) => { resolve(1); });",
              "export const cast = (value: unknown) => value as string;",
              "export const nonNull = (value: string | undefined) => value!;",
              'export function closed(value: "start" | "stop") {',
              '  switch (value) { case "start": return 1; default: return 0; }',
              "}",
              "export function open(value: string) {",
              '  switch (value) { case "start": return 1; }',
              "}",
            ].join("\n"),
          );
        }
        const oxlintBin = path.join(
          repositoryRoot,
          "node_modules/oxlint/bin/oxlint",
        );
        const lintBatch = (files: string[]) => {
          const result = spawnSync(
            process.execPath,
            [
              oxlintBin,
              "--format=default",
              "--type-aware",
              "--max-warnings=0",
              ...files,
            ],
            {
              cwd: fixture,
              encoding: "utf8",
              env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" },
              timeout: 30_000,
            },
          );
          assert.ifError(result.error);
          return {
            status: result.status,
            output: result.stdout + result.stderr,
          };
        };
        const lint = (file: string) => lintBatch(["clean.ts", file]);
        const diagnosticsByFile = (
          output: string,
          knownFiles: readonly string[],
        ): Map<string, string> => {
          const grouped = new Map<string, string>();
          const known = new Set(knownFiles);
          const clean = output.replace(/\u001B\[[0-9;]*m/gu, "");
          for (const block of clean.split(/\n\n(?=  [xÃ—] )/u)) {
            if (block.trim() === "") continue;
            const location = /(?:,-|â•­â”€)\[([^:\]]+):\d+:\d+\]/u.exec(
              block,
            )?.[1];
            if (location === undefined || !known.has(location)) {
              assert.fail(
                `Unknown oxlint diagnostic location: ${location ?? "missing"}\n${clean}`,
              );
            }
            grouped.set(location, `${grouped.get(location) ?? ""}\n${block}`);
          }
          return grouped;
        };
        const guard = () => {
          const result = spawnSync(
            process.execPath,
            [path.join(repositoryRoot, "scripts/check-disable-directives.ts")],
            { cwd: fixture, encoding: "utf8", timeout: 30_000 },
          );
          assert.ifError(result.error);
          return {
            status: result.status,
            output: result.stdout + result.stderr,
          };
        };
        const batchFiles = [
          "clean.ts",
          ".pi/verification/probe.ts",
          "docs/probe.ts",
          "Killeros.ts",
          "src/probe.ts",
          "scripts/probe.ts",
          "test/probe.ts",
        ];
        const batch = lintBatch(batchFiles);
        assert.equal(batch.status, 1, batch.output);
        const batchByFile = diagnosticsByFile(batch.output, batchFiles);
        for (const file of [
          "clean.ts",
          ".pi/verification/probe.ts",
          "docs/probe.ts",
        ]) {
          assert.equal(batchByFile.get(file) ?? "", "", batch.output);
        }
        for (const file of [
          "Killeros.ts",
          "src/probe.ts",
          "scripts/probe.ts",
          "test/probe.ts",
        ]) {
          const output = batchByFile.get(file) ?? "";
          assert.match(output, /no-var/u, batch.output);
          assert.match(output, /killeros\(no-comments\)/u, batch.output);
          assert.match(output, /no-async-promise-executor/u, batch.output);
          assert.match(output, /no-floating-promises/u, batch.output);
          assert.equal(
            [...output.matchAll(/typescript\(switch-exhaustiveness-check\)/gu)]
              .length,
            2,
            batch.output,
          );
          if (file === "Killeros.ts" || file.startsWith("src/")) {
            assert.match(
              output,
              /no-restricted-imports[\s\S]*?spawnSync[\s\S]*?Start child processes asynchronously; a synchronous call freezes Pi's terminal\./u,
              batch.output,
            );
            assert.deepEqual(
              [
                ...output.matchAll(
                  /no-restricted-properties[\s\S]*?'(toLocale\w+)'/gu,
                ),
              ].map(([, property]) => property),
              ["toLocaleLowerCase", "toLocaleUpperCase"],
            );
            assert.equal(
              output.split(
                "Use toLowerCase or toUpperCase; locale-aware casing changes identifiers in some locales.",
              ).length,
              3,
              batch.output,
            );
          } else {
            assert.doesNotMatch(
              output,
              /no-restricted-(?:imports|properties)/u,
              batch.output,
            );
          }
          if (file.startsWith("test/")) {
            assert.doesNotMatch(
              output,
              /no-unsafe-type-assertion/u,
              batch.output,
            );
            assert.doesNotMatch(output, /no-non-null-assertion/u, batch.output);
          } else {
            assert.match(output, /no-unsafe-type-assertion/u, batch.output);
            assert.match(output, /no-non-null-assertion/u, batch.output);
          }
        }

        const testRegistration =
          'import test from "node:test";\ntest("registered", () => {});\n';
        writeFileSync(path.join(fixture, "test/probe.ts"), testRegistration);
        writeFileSync(path.join(fixture, "scripts/probe.ts"), testRegistration);
        const registrationFiles = [
          "clean.ts",
          "test/probe.ts",
          "scripts/probe.ts",
        ];
        const registrationBatch = lintBatch(registrationFiles);
        assert.equal(registrationBatch.status, 1, registrationBatch.output);
        const registrationByFile = diagnosticsByFile(
          registrationBatch.output,
          registrationFiles,
        );
        assert.equal(
          registrationByFile.get("test/probe.ts") ?? "",
          "",
          registrationBatch.output,
        );
        const scriptOutput = registrationByFile.get("scripts/probe.ts") ?? "";
        assert.match(
          scriptOutput,
          /no-floating-promises/u,
          registrationBatch.output,
        );

        const accepted = [
          allowed,
          'export const url = "https://example.test/path";',
          "export const delimiter = /[/*]/u;",
          "export const fixtureText = `// This is fixture data.`;",
          "",
        ].join("\r\n");
        const entryFixture = path.join(fixture, "Killeros.ts");
        writeFileSync(entryFixture, accepted);
        const valid = lint("Killeros.ts");
        assert.equal(valid.status, 0, valid.output);

        const cleanGuard = guard();
        assert.equal(cleanGuard.status, 0, cleanGuard.output);

        const oxlintDisable = ["oxlint", "disable"].join("-");
        const eslintDisable = ["eslint", "disable"].join("-");

        writeFileSync(
          entryFixture,
          accepted +
            [
              `// ${eslintDisable}-next-line killeros/no-comments`,
              "// banned after an eslint directive",
              "",
            ].join("\n"),
        );
        const eslintDirective = lint("Killeros.ts");
        assert.equal(eslintDirective.status, 1, eslintDirective.output);
        assert.equal(
          [...eslintDirective.output.matchAll(/killeros\(no-comments\)/gu)]
            .length,
          2,
          eslintDirective.output,
        );
        assert.match(eslintDirective.output, /Disable directives are banned/u);
        assert.match(eslintDirective.output, /Remove this source comment/u);

        writeFileSync(
          entryFixture,
          accepted +
            [
              `// ${oxlintDisable}-next-line killeros/no-comments`,
              "// banned after an oxlint directive",
              "",
            ].join("\n"),
        );
        const oxlintDirective = lint("Killeros.ts");
        assert.equal(oxlintDirective.status, 1, oxlintDirective.output);
        assert.equal(
          [...oxlintDirective.output.matchAll(/killeros\(no-comments\)/gu)]
            .length,
          1,
          oxlintDirective.output,
        );
        assert.match(oxlintDirective.output, /Disable directives are banned/u);

        writeFileSync(
          entryFixture,
          accepted +
            [`/* ${oxlintDisable} */`, "export const shielded = 1;", ""].join(
              "\n",
            ),
        );
        const blocked = guard();
        assert.equal(blocked.status, 1, blocked.output);
        assert.match(blocked.output, /Disable directives are banned/u);
        assert.match(blocked.output, /Killeros\.ts:/u);

        writeFileSync(
          entryFixture,
          accepted +
            [
              "/*",
              ` ${oxlintDisable}`,
              " */",
              "export const hidden = 1;",
              "",
            ].join("\n"),
        );
        const multiline = guard();
        assert.equal(multiline.status, 1, multiline.output);
        assert.match(multiline.output, /Killeros\.ts:\d+:/u);

        writeFileSync(entryFixture, "export const cleaned = 1;\n");
        const stale = lint("Killeros.ts");
        assert.equal(stale.status, 1, stale.output);
        assert.match(
          stale.output,
          /killeros\(no-comments\).*unused comment exception/u,
        );

        writeFileSync(path.join(fixture, "scripts/probe.ts"), accepted);
        const moved = lint("scripts/probe.ts");
        assert.equal(moved.status, 1, moved.output);
        assert.match(moved.output, /killeros\(no-comments\)/u);

        writeFileSync(path.join(fixture, "src/banned.ts"), accepted);
        const banned = lint("src/banned.ts");
        assert.equal(banned.status, 1, banned.output);
        assert.match(banned.output, /Comments are banned in src\/banned\.ts/u);
        assert.match(banned.output, /Remove this source comment/u);
      });
      yield* body.pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (existsSync(fixtureModules)) unlinkSync(fixtureModules);
            rmSync(fixture, { recursive: true, force: true });
          }),
        ),
      );
    }),
  ));

const codeql = readFileSync(
  new URL("../.github/workflows/codeql.yml", import.meta.url),
  "utf8",
);
const testedTree = readFileSync(
  new URL("../.github/actions/tested-tree/action.yml", import.meta.url),
  "utf8",
);
function ciJob(name: string) {
  const jobs = ci.slice(ci.search(/^jobs:\s*$/mu));
  const source = new RegExp(
    `^  ${name}:\\r?\\n(?:(?: {4,}.*)?\\r?\\n)*`,
    "mu",
  ).exec(jobs)?.[0];
  assert.ok(source, `CI must define ${name}`);
  return source;
}

test("the required Quality check fails unless every CI job reports its expected result", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const jobs = [
        ...ci.slice(ci.search(/^jobs:\s*$/mu)).matchAll(/^  ([\w-]+):\r?$/gmu),
      ]
        .map((match) => match[1])
        .filter((job) => job !== "quality");
      const gate = ciJob("quality");
      assert.match(gate, /^    if: always\(\)\r?$/mu);
      const needs = /^    needs: \[([^\]]+)\]/mu.exec(gate)?.[1].split(", ");
      assert.deepEqual(needs, jobs);
      for (const job of jobs) {
        const result = `${job.replaceAll("-", "_").toUpperCase()}_RESULT`;
        assert.ok(gate.includes(`${result}: ${"$"}{{ needs.${job}.result }}`));
        assert.ok(gate.includes(`test "$${result}" = `), job);
      }
      assert.match(gate, /test "\$PLAN_RESULT" = success/u);
      assert.match(gate, /false\)\s+expected=success/u);
      for (const result of [
        "STATIC_CHECKS_RESULT",
        "PUBLICATION_LIFECYCLE_RESULT",
        "QUALITY_TESTS_RESULT",
      ])
        assert.ok(gate.includes(`test "$${result}" = success`), result);
      for (const job of ["static-checks", "pi-latest-check"]) {
        const source = ciJob(job);
        const pids = [...source.matchAll(/^\s+(\w+_pid)=\$!/gmu)];
        assert.ok(pids.length > 0, job);
        for (const [, pid] of pids)
          assert.ok(source.includes(`wait "$${pid}" || status=1`), pid);
        assert.match(source, /^\s+exit "\$status"\r?$/mu);
      }
    }),
  ));

test("CI, CodeQL, and releases pin remote actions and Node.js", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const nodeVersion = readFileSync(
        new URL("../.node-version", import.meta.url),
        "utf8",
      ).trim();
      const manifest: unknown = JSON.parse(
        readFileSync(new URL("../package.json", import.meta.url), "utf8"),
      );
      assert.ok(isUnknownRecord(manifest) && isUnknownRecord(manifest.engines));
      assert.equal(manifest.engines.node, `>=${nodeVersion} <27`);
      for (const workflow of [ci, codeql, release]) {
        const actions = [...workflow.matchAll(/^\s+uses: (\S+)/gmu)].map(
          (match) => match[1],
        );
        assert.ok(actions.length > 0);
        for (const action of actions) {
          if (!action.startsWith("./"))
            assert.match(action, /^[\w./-]+@[a-f0-9]{40}$/u);
        }
        const versions = [
          ...workflow.matchAll(/^          node-version: (.+)$/gmu),
        ].map((match) => match[1]);
        assert.equal(
          versions.length,
          actions.filter((action) => action.startsWith("actions/setup-node@"))
            .length,
        );
        for (const version of versions)
          assert.equal(version, `'${nodeVersion}'`);
        for (const checkout of workflow.matchAll(
          /uses: actions\/checkout@[^\n]+\n\s+with:\n(?: {10}[^\n]+\n)*/gu,
        )) {
          if (workflow !== release)
            assert.match(checkout[0], /persist-credentials: false/u);
        }
      }
      const setupNodeVersion = /^        NODE_VERSION='([^']+)'$/mu.exec(
        setupRuntime,
      )?.[1];
      assert.equal(setupNodeVersion, nodeVersion);
      const archiveDigests = [
        ...setupRuntime.matchAll(
          /^\s+(NODE_WIN_SHA256|NODE_LINUX_SHA256|PNPM_WIN_SHA256|PNPM_LINUX_SHA256|PUBLISHING_NPM_SHA256)='([^']+)'$/gmu,
        ),
      ];
      assert.deepEqual(
        archiveDigests.map((match) => match[1]),
        [
          "NODE_WIN_SHA256",
          "NODE_LINUX_SHA256",
          "PNPM_WIN_SHA256",
          "PNPM_LINUX_SHA256",
          "PUBLISHING_NPM_SHA256",
        ],
      );
      for (const [, , digest] of archiveDigests)
        assert.match(digest ?? "", /^[a-f0-9]{64}$/u);
      assert.match(setupRuntime, /set -euo pipefail/u);
      assert.match(
        setupRuntime,
        /printf '%s  %s\\n' "\$node_sha256" "\$node_archive" \| sha256sum -c -/u,
      );
      assert.match(
        setupRuntime,
        /printf '%s  %s\\n' "\$pnpm_sha256" "\$pnpm_archive" \| sha256sum -c -/u,
      );
      assert.match(
        setupRuntime,
        /printf '%s  %s\\n' "\$PUBLISHING_NPM_SHA256" "\$publishing_npm_archive" \| sha256sum -c -/u,
      );
      assert.match(
        codeql,
        /github\.event\.pull_request\.head\.repo\.full_name == github\.repository/u,
      );
    }),
  ));

test("main reuses only successful same-repository PR runs with a matching full coverage artifact", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const plan = ciJob("plan");
      assert.match(
        plan,
        /github\.event_name == 'push' && github\.ref == 'refs\/heads\/main'\s+continue-on-error: true\s+uses: \.\/\.github\/actions\/tested-tree/u,
      );
      assert.match(
        plan,
        /pi-packages: \$\{\{ steps\.pi\.outputs\.packages \}\}/u,
      );
      assert.match(
        plan,
        /steps\.tested\.outcome == 'success' && steps\.tested\.outputs\.skip == 'true'/u,
      );
      const shards = ciJob("quality-tests");
      assert.match(shards, /if: github\.event_name != 'push'/u);
      const push = ciJob("push-tests");
      assert.match(
        push,
        /needs: plan\s+if: github\.event_name == 'push' && needs\.plan\.outputs\.skip == 'false'/u,
      );
      assert.match(
        push,
        /strategy: \*locked-strategy\s+steps: \*locked-steps/u,
      );
      const scope =
        /scope=\(--full\)\s+if \[\[ "\$GITHUB_EVENT_NAME" == pull_request \]\]; then\s+scope=\(--diff-base HEAD\^1 --diff-head HEAD\)\s+fi/u;
      assert.match(plan, scope);
      assert.match(shards, scope, "Shards must test what the plan records");
      const gate = ciJob("quality");
      assert.equal((ci.match(/name: tested-full-tree-v2-/gu) ?? []).length, 1);
      assert.match(
        gate,
        /id: proof\s+if: >-\s+success\(\) &&\s+github\.event_name == 'pull_request' &&\s+github\.base_ref == 'main' &&\s+github\.event\.pull_request\.head\.repo\.full_name == github\.repository &&\s+needs\.plan\.outputs\.full-suite == 'true'/u,
      );
      assert.match(
        gate,
        /if: steps\.proof\.outcome == 'success'\s+uses: actions\/upload-artifact@[a-f0-9]{40}/u,
      );
      assert.match(
        gate,
        /\{version: 2, tree: \$tree, fullSuite: true, piPackages: \$piPackages\}/u,
      );
      assert.match(
        gate,
        /name: tested-full-tree-v2-\$\{\{ github\.event\.pull_request\.number \}\}-\$\{\{ github\.run_attempt \}\}-\$\{\{ needs\.plan\.outputs\.tree \}\}/u,
      );
      assert.match(
        testedTree,
        /merge_commit_sha[^\n]+head\.repo\.full_name[^\n]+head\.sha/u,
      );
      assert.match(
        testedTree,
        /event=pull_request&status=success[^\n]+head_repository\.full_name/u,
      );
      assert.match(
        testedTree,
        /name="tested-full-tree-v2-\$pr-\$attempt-\$tree"/u,
      );
      assert.match(testedTree, /gh run download "\$run"[^\n]+--name "\$name"/u);
      assert.match(
        testedTree,
        /\.version == 2 and\s+\.fullSuite == true and \.tree == \$tree and\s+\.piPackages == \$piPackages/u,
      );
    }),
  ));

test("Windows CI jobs use a fail-closed shallow fetch without persisting credentials", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const job of ["plan", "static-checks", "pi-latest-check"]) {
        const source = ciJob(job);
        assert.match(source, /persist-credentials: false/u, job);
      }
      for (const job of [
        "publication-lifecycle",
        "quality-tests",
        "pi-latest-tests",
      ]) {
        const source = ciJob(job);
        assert.match(
          source,
          /runner_temp=\$\(cygpath -u "\$RUNNER_TEMP"\)/u,
          job,
        );
        assert.match(source, /cred_cfg="\$runner_temp\/[^"]+"/u, job);
        assert.match(source, /trap 'rm -f "\$cred_cfg"' EXIT/u, job);
        assert.match(source, /extraheader = AUTHORIZATION: basic/u, job);
        assert.match(source, /set -euo pipefail/u, job);
        assert.match(
          source,
          /if \[\[ "\$GITHUB_EVENT_NAME" == pull_request \]\]; then\s+fetch_ref="refs\/pull\/\$PR_NUMBER\/merge"\s+else\s+fetch_ref="\$GITHUB_SHA"\s+fi/u,
          job,
        );
        const checkoutStart = source.indexOf("- name: Check out source");
        assert.notEqual(checkoutStart, -1, job);
        const nextStep = source.indexOf("\n      - name:", checkoutStart);
        const checkoutBlock = source.slice(
          checkoutStart,
          nextStep === -1 ? undefined : nextStep,
        );
        const restOfJob = nextStep === -1 ? "" : source.slice(nextStep);
        assert.match(
          checkoutBlock,
          /env:\s+GH_TOKEN: \$\{\{ github\.token \}\}/u,
          job,
        );
        assert.doesNotMatch(source.slice(0, checkoutStart), /GH_TOKEN/u, job);
        assert.doesNotMatch(restOfJob, /GH_TOKEN/u, job);
        assert.match(
          source,
          /git -c "include\.path=\$\(cygpath -w "\$cred_cfg"\)" fetch -q --no-tags --depth=[12] origin "\$fetch_ref"/u,
          job,
        );
        assert.match(source, /git checkout -q --force FETCH_HEAD/u, job);
        assert.match(source, /actual_sha=\$\(git rev-parse HEAD\)/u, job);
        assert.match(source, /test "\$actual_sha" = "\$GITHUB_SHA"/u, job);
        assert.doesNotMatch(
          source,
          /git remote add origin "https:\/\/[^"]*(\$GH_TOKEN|GH_TOKEN)/u,
          job,
        );
        assert.doesNotMatch(source, /https:\/\/[^\s"']*\$GH_TOKEN/u, job);
        assert.doesNotMatch(source, /\.git\/config/u, job);
        assert.doesNotMatch(
          source,
          /git config[^\n]*(extraheader|http\.)/u,
          job,
        );
        assert.doesNotMatch(source, /cred_cfg=.*GITHUB_WORKSPACE/u, job);
      }
    }),
  ));

test("quality checks validate current metadata and test the release-pinned npm lifecycle", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const staticChecks = ciJob("static-checks");
      const qualityJob = ciJob("publication-lifecycle");
      assert.match(
        staticChecks,
        /KILLEROS_RELEASE=true node scripts\/verify-release\.ts &/u,
      );
      assert.equal((staticChecks.match(/KILLEROS_RELEASE/gu) ?? []).length, 1);
      assert.doesNotMatch(ci.split("jobs:")[0], /KILLEROS_RELEASE/u);
      assert.doesNotMatch(staticChecks.split("steps:")[0], /KILLEROS_RELEASE/u);
      const publishingNpm = /npm install --global npm@(\d+\.\d+\.\d+)/u.exec(
        release,
      )?.[1];
      assert.ok(publishingNpm);
      assert.match(release, /npm prefix --global >> "\$GITHUB_PATH"/u);
      assert.match(qualityJob, /publishing-npm: 'true'/u);
      assert.match(
        qualityJob,
        /KILLEROS_TEST_NPM_CLI: \$\{\{ runner\.temp \}\}\/killeros-publishing-npm\/node_modules\/npm\/bin\/npm-cli\.js/u,
      );
      assert.match(
        qualityJob,
        /node scripts\/test-suite\.ts --files=test\/verify-release\.test\.ts\b/u,
      );
      assert.ok(
        setupRuntime.includes(`PUBLISHING_NPM_VERSION='${publishingNpm}'`),
      );
    }),
  ));

function assertPublicationBoundary(workflow: string): void {
  const publishStep =
    /      - name: Publish package to npm\r?\n[\s\S]*?(?=\r?\n      - name:)/u.exec(
      workflow,
    )?.[0];
  assert.ok(publishStep);
  assert.match(
    publishStep,
    /if: steps\.metadata\.outputs\.publish_npm == 'true'/u,
  );
  assert.match(publishStep, /env:\s+KILLEROS_RELEASE: 'true'/u);
  assert.match(publishStep, /run: npm publish \. --ignore-scripts=false\s*$/u);
  assert.doesNotMatch(publishStep, /scripts\/verify-release\.ts/u);
}

test("GitHub releases require green current main and consistent package provenance", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      assert.match(release, /workflow_run:/u);
      assert.match(
        release,
        /workflows: \[CI, CodeQL\]\s+types: \[completed\]\s+branches: \[main\]/u,
      );
      assert.match(
        release,
        /^    if: github\.event\.workflow_run\.event == 'push' && github\.event\.workflow_run\.conclusion == 'success'$/mu,
      );
      assert.match(release, /github\.event\.workflow_run\.head_sha/u);
      assert.match(release, /git fetch --no-tags origin main/u);
      assert.match(release, /CURRENT_MAIN=.*origin\/main/u);
      assert.match(release, /Verified commit .* is stale/u);
      const gate =
        /for workflow in ci\.yml codeql\.yml; do[\s\S]+?echo "publish=true"/u.exec(
          release,
        )?.[0];
      assert.ok(gate);
      assert.match(release, /actions: read/u);
      assert.match(release, /GH_TOKEN: \$\{\{ github\.token \}\}/u);
      assert.match(
        gate,
        /gh api --method GET "repos\/\$GITHUB_REPOSITORY\/actions\/workflows\/\$workflow\/runs"[^\n]+\n\s+-f branch=main -f event=push -f head_sha="\$SHA"/u,
      );
      assert.match(gate, /"\$run_sha" != "\$SHA" \|\| "\$run_branch" != main/u);
      assert.match(
        gate,
        /"\$status" != completed[\s\S]+?pending=true[\s\S]+?"\$conclusion" != success[\s\S]+?exit 1/u,
      );
      assert.match(
        gate,
        /if \[\[ "\$pending" == true \]\]; then\s+echo "publish=false" >> "\$GITHUB_OUTPUT"\s+exit 0/u,
      );
      assert.match(release, /PREVIOUS_VERSION.*VERSION/su);
      assert.match(release, /Unsupported release version/u);
      assert.match(release, /scripts\/release-notes\.ts CHANGELOG\.md/u);
      assert.match(release, /> "\$RUNNER_TEMP\/killeros-release-notes\.md"/u);
      assert.match(
        release,
        /--notes-file "\$RUNNER_TEMP\/killeros-release-notes\.md"/u,
      );
      assert.match(release, /Existing tag.*verified commit/u);
      assert.match(release, /git ls-remote[^\n]+\|\| TAG_LOOKUP_STATUS=\$\?/u);
      assert.match(
        release,
        /TAG_LOOKUP_STATUS != 2[\s\S]+exit "\$TAG_LOOKUP_STATUS"/u,
      );
      assert.doesNotMatch(release, /push:\s*\n\s*tags:/u);
      assert.match(release, /npm view "killeros@\$\{VERSION\}" version/u);
      assert.match(release, /npm view "killeros@\$\{VERSION\}" gitHead/u);
      assert.match(release, /npm package.*verified commit/u);
      assertPublicationBoundary(release);
      assert.ok(
        release.indexOf("Existing tag") <
          release.indexOf("- name: Publish package to npm"),
      );
      assert.ok(
        release.indexOf("- name: Publish package to npm") <
          release.indexOf("- name: Wait until npm serves the package") &&
          release.indexOf("- name: Wait until npm serves the package") <
            release.indexOf("- name: Create release"),
        "The GitHub release must wait until npm serves the package",
      );
    }),
  ));

test("agent_settled handlers run receipt, goal settlement, activity, then sound", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const handlers: unknown[] = [];
      const host: unknown = new Proxy(() => undefined, {
        get: (_target, key) =>
          key === "on"
            ? (event: string, handler: unknown) => {
                if (event === "agent_settled") handlers.push(handler);
              }
            : host,
        apply: () => host,
      });
      Killeros(host as ExtensionAPI);

      const session = new Session();
      const scripts = new Map<string, string>();
      session.on("Debugger.scriptParsed", ({ params }) =>
        scripts.set(params.scriptId, params.url),
      );
      session.connect();
      const probe = Symbol.for("killeros.settled-handler");
      const body = Effect.gen(function* () {
        session.post("Debugger.enable");

        const definingModule = (objectId: string): string | undefined => {
          let module: string | undefined;
          session.post(
            "Runtime.getProperties",
            { objectId },
            (error, properties) => {
              assert.ifError(error);
              const internal = (name: string) =>
                properties.internalProperties?.find(
                  (property) => property.name === name,
                )?.value;
              const location: unknown = internal("[[FunctionLocation]]")?.value;
              const target = internal("[[TargetFunction]]")?.objectId;
              if (
                isUnknownRecord(location) &&
                typeof location.scriptId === "string"
              ) {
                const url = scripts.get(location.scriptId);
                if (url) module = path.basename(fileURLToPath(url), ".ts");
              } else if (target) module = definingModule(target);
            },
          );
          return module;
        };
        const defining = handlers.map((handler) => {
          Reflect.set(globalThis, probe, handler);
          let module: string | undefined;
          session.post(
            "Runtime.evaluate",
            {
              expression: `globalThis[Symbol.for("killeros.settled-handler")]`,
            },
            (error, value) => {
              assert.ifError(error);
              module = definingModule(value.result.objectId ?? "");
            },
          );
          assert.ok(module, "The inspector must locate every handler");
          return module;
        });
        const order = [
          "worked-for",
          "goal-settlement",
          "activity",
          "notifications",
        ];
        assert.deepEqual(
          defining.filter((module) => order.includes(module)),
          order,
          "Goal settlement must precede request activity and the completion sound",
        );
      });
      yield* body.pipe(
        Effect.ensuring(
          Effect.sync(() => {
            Reflect.deleteProperty(globalThis, probe);
            session.disconnect();
          }),
        ),
      );
    }),
  ));
