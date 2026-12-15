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
import { DEFAULT_AUTO_COMPACTION_PERCENT_REMAINING } from "../src/auto-compaction.ts";
import { lifecycles } from "../scripts/test-suite.ts";
import Killeros from "../Killeros.ts";
import { Effect } from "effect";

type PackageJson = {
  version: string;
  packageManager: string;
  os: string[];
  engines: Record<string, string>;
  scripts: Record<string, string>;
  dependencies: Record<string, string>;
  peerDependencies: Record<string, string>;
  devDependencies: Record<string, string>;
};

type TypeScriptConfig = {
  compilerOptions: { strict: true };
  include: string[];
};

function isUnknownRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return (
    isUnknownRecord(value) &&
    Object.values(value).every((entry) => typeof entry === "string")
  );
}

function isPackageJson(value: unknown): value is PackageJson {
  return (
    isUnknownRecord(value) &&
    typeof value.version === "string" &&
    typeof value.packageManager === "string" &&
    Array.isArray(value.os) &&
    value.os.every((os) => typeof os === "string") &&
    isStringRecord(value.engines) &&
    isStringRecord(value.scripts) &&
    isStringRecord(value.dependencies) &&
    isStringRecord(value.peerDependencies) &&
    isStringRecord(value.devDependencies)
  );
}

function lockfileSpecifiers(lockText: string): Map<string, string> {
  const specifiers = new Map<string, string>();
  let inImporters = false;
  let importer = "";
  let section = "";
  let pendingName: string | null = null;
  for (const rawLine of lockText.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (!inImporters) {
      if (line === "importers:") inImporters = true;
      continue;
    }
    if (line === "---") {
      inImporters = false;
      importer = "";
      section = "";
      pendingName = null;
      continue;
    }
    if (/^(packages|snapshots):/u.test(line)) {
      inImporters = false;
      continue;
    }
    const importerMatch = /^ {2}(\S[^:]*):$/u.exec(line);
    if (importerMatch) {
      importer = (importerMatch[1] ?? "").replaceAll("'", "");
      section = "";
      pendingName = null;
      continue;
    }
    const sectionMatch = /^ {4}([\w-]+):/u.exec(line);
    if (sectionMatch) {
      section = sectionMatch[1] ?? "";
      pendingName = null;
      continue;
    }
    if (
      importer !== "." ||
      !["dependencies", "devDependencies", "optionalDependencies"].includes(
        section,
      )
    ) {
      continue;
    }
    const nameMatch = /^ {6}(\S[^:]*):$/u.exec(line);
    if (nameMatch) {
      pendingName = (nameMatch[1] ?? "").replaceAll("'", "");
      continue;
    }
    const specifierMatch = /^ {8}specifier:\s*(.+?)\s*$/u.exec(line);
    if (specifierMatch && pendingName !== null) {
      specifiers.set(
        pendingName,
        (specifierMatch[1] ?? "").replaceAll("'", ""),
      );
      pendingName = null;
    }
  }
  return specifiers;
}

function isTypeScriptConfig(value: unknown): value is TypeScriptConfig {
  return (
    isUnknownRecord(value) &&
    isUnknownRecord(value.compilerOptions) &&
    value.compilerOptions.strict === true &&
    Array.isArray(value.include) &&
    value.include.every((entry) => typeof entry === "string")
  );
}

const packageValue: unknown = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
);
const tsconfigValue: unknown = JSON.parse(
  readFileSync(new URL("../tsconfig.json", import.meta.url), "utf8"),
);
assert.ok(isPackageJson(packageValue));
assert.ok(isTypeScriptConfig(tsconfigValue));
const packageJson = packageValue;
const tsconfig = tsconfigValue;
const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
const changelog = readFileSync(
  new URL("../CHANGELOG.md", import.meta.url),
  "utf8",
);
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
      assert.deepEqual(Object.keys(packageJson.peerDependencies).sort(), [
        "@earendil-works/pi-ai",
        "@earendil-works/pi-coding-agent",
        "@earendil-works/pi-tui",
        "typebox",
      ]);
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
      assert.equal(range, ">=" + minimum + " <" + ceiling, key);
      for (const [version, supported] of [[previous, false], [minimum + "-rc.1", false], [minimum, true], [major + ".999999.999999", true], [ceiling + ".0.0", false]]) {
        assert.equal(semver.satisfies(version, range), supported, key + "@" + version);
      }
    }
    const typeboxMinimum = semver.minVersion(peerDependencies.typebox);
    assert.ok(typeboxMinimum);
    assert.equal(semver.satisfies(devDependencies.typebox, peerDependencies.typebox), true);
    assert.equal(semver.satisfies("2.0.0", peerDependencies.typebox), false);
  `,
        ],
        { cwd: repositoryRoot, stdio: "pipe" },
      );
      const minimum =
        packageJson.devDependencies["@earendil-works/pi-coding-agent"];
      const ceiling = Number(minimum.split(".")[0]) + 1;
      assert.ok(readme.includes(`Pi ${minimum} or later below ${ceiling}.0.0`));
      assert.match(readme, /Users on older Node or Pi versions must upgrade/u);
    }),
  ));

test("unreleased notes state only the current Pi minimum", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const unreleased = changelog.split(/^## \[/mu)[1];
      assert.ok(unreleased?.startsWith("Unreleased]"));
      const minimums = [
        ...unreleased.matchAll(
          /minimum supported Pi version[^\n]*?to (\d+\.\d+\.\d+)/gu,
        ),
      ].map((match) => match[1]);
      assert.deepEqual(
        minimums,
        minimums.length === 0
          ? []
          : [packageJson.devDependencies["@earendil-works/pi-coding-agent"]],
      );
    }),
  ));

test("public TUI guidance preserves Pi defaults and documents regular-mode scrollback", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      assert.match(readme, /Pi defaults to fullscreen/u);
      assert.match(readme, /`--tui-mode regular`/u);
      assert.match(readme, /`"tuiMode": "regular"`/u);
      assert.match(readme, /terminal-owned scrollback/u);
      assert.match(
        readme,
        /KillerOS leaves Pi's `tuiMode` and `quietStartup` preferences unchanged/u,
      );
    }),
  ));

test("lockfile matches the exact Pi development pins", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      assert.equal(packageJson.packageManager, "pnpm@12.26.0");
      assert.equal(
        existsSync(new URL("../package-lock.json", import.meta.url)),
        false,
        "pnpm-lock.yaml replaces the npm lockfile",
      );
      const lockText = readFileSync(
        new URL("../pnpm-lock.yaml", import.meta.url),
        "utf8",
      );
      const specifiers = lockfileSpecifiers(lockText);
      for (const [name, range] of Object.entries(packageJson.devDependencies)) {
        assert.equal(specifiers.get(name), range, name);
      }
      for (const [name, range] of Object.entries(packageJson.dependencies)) {
        assert.equal(specifiers.get(name), range, name);
      }
      for (const name of ["pi-ai", "pi-coding-agent", "pi-tui"]) {
        assert.equal(
          specifiers.get(`@earendil-works/${name}`),
          packageJson.devDependencies[`@earendil-works/${name}`],
          name,
        );
      }
      for (const name of Object.keys(packageJson.peerDependencies)) {
        assert.equal(
          specifiers.get(name),
          packageJson.devDependencies[name],
          `${name} resolves at its development pin`,
        );
      }
    }),
  ));

test("locked brace expansion bounds deeply nested patterns", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const output = execFileSync(
        process.execPath,
        [
          "--max-old-space-size=64",
          "--input-type=module",
          "--eval",
          `
    import assert from "node:assert/strict";
    import { readFileSync } from "node:fs";
    import { expand } from "brace-expansion";
    import braceExpansion from "brace-expansion/package.json" with { type: "json" };

    const lock = readFileSync("pnpm-lock.yaml", "utf8");
    assert.equal(braceExpansion.version, "5.0.12");
    assert.ok(lock.includes("brace-expansion@5.0.12:"));

    const shallow = expand("{a,b}");
    assert.deepEqual(shallow, ["a", "b"]);

    const deepPattern = "{".repeat(10_000) + "a,b" + "}".repeat(10_000);
    const deep = expand(deepPattern);
    assert.ok(deep.length <= 2);
    assert.ok(deep.every((value) => value.length <= deepPattern.length));
    assert.ok(deep.reduce((length, value) => length + value.length, 0) <= deepPattern.length);
    process.stdout.write("ok");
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
      ).toString();
      assert.equal(output, "ok");
    }),
  ));

test("development tooling pins pnpm, TypeScript, oxlint, and oxfmt exactly", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const name of ["typescript", "oxlint", "oxlint-tsgolint", "oxfmt"]) {
        assert.match(
          packageJson.devDependencies[name] ?? "",
          /^\d+\.\d+\.\d+$/u,
          name,
        );
      }
      assert.equal(
        existsSync(new URL("../bunfig.toml", import.meta.url)),
        false,
        "bunfig.toml must not return",
      );
      assert.ok(existsSync(new URL("../pnpm-lock.yaml", import.meta.url)));
      assert.ok(existsSync(new URL("../pnpm-workspace.yaml", import.meta.url)));
      assert.ok(existsSync(new URL("../.oxlintrc.json", import.meta.url)));
      assert.ok(existsSync(new URL("../.oxfmtrc.json", import.meta.url)));
      const workspace = readFileSync(
        new URL("../pnpm-workspace.yaml", import.meta.url),
        "utf8",
      );
      assert.match(workspace, /brace-expansion: 5\.0\.12/u);
      assert.match(workspace, /publicHoistPattern:/u);
      assert.match(workspace, /- semver/u);
      const oxlintConfig: unknown = JSON.parse(
        readFileSync(new URL("../.oxlintrc.json", import.meta.url), "utf8"),
      );
      assert.ok(isUnknownRecord(oxlintConfig));
      assert.deepEqual(oxlintConfig.ignorePatterns, [".pi/**", "docs/**"]);
      assert.deepEqual(oxlintConfig.jsPlugins, ["./scripts/no-comments.ts"]);
      const oxfmtConfig: unknown = JSON.parse(
        readFileSync(new URL("../.oxfmtrc.json", import.meta.url), "utf8"),
      );
      assert.ok(isUnknownRecord(oxfmtConfig));
      assert.equal(oxfmtConfig.printWidth, 80);
      assert.equal(oxfmtConfig.sortPackageJson, false);
      assert.deepEqual(oxfmtConfig.ignorePatterns, [
        ".pi/**",
        "docs/**",
        "node_modules/**",
        ".github/workflows/*.yml",
      ]);
    }),
  ));

test("all shipped TypeScript entry points use strict checking", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      assert.equal(tsconfig.compilerOptions.strict, true);
      assert.deepEqual(tsconfig.include, [
        "Killeros.ts",
        "scripts/**/*.ts",
        "test/**/*.ts",
      ]);
    }),
  ));

test("public compaction documentation states the configurable default", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      assert.ok(
        readme
          .toLowerCase()
          .includes(
            `compaction triggers by default at ${DEFAULT_AUTO_COMPACTION_PERCENT_REMAINING}% tokens remaining`,
          ),
      );
      assert.match(readme, /"autoCompaction"/u);
      assert.match(readme, /"enabled": true/u);
      assert.ok(
        readme.includes(
          `"percentRemaining": ${DEFAULT_AUTO_COMPACTION_PERCENT_REMAINING}`,
        ),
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
          for (const block of clean.split(/\n\n(?=  [x×] )/u)) {
            if (block.trim() === "") continue;
            const location = /(?:,-|╭─)\[([^:\]]+):\d+:\d+\]/u.exec(block)?.[1];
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
          assert.notEqual(output, "", batch.output);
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
        assert.notEqual(scriptOutput, "", registrationBatch.output);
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

        const allowlist: unknown = JSON.parse(
          readFileSync(
            new URL("../scripts/no-comments.allowlist.json", import.meta.url),
            "utf8",
          ),
        );
        assert.ok(isUnknownRecord(allowlist));
        const allowlistFiles = Object.keys(allowlist);
        assert.deepEqual(allowlistFiles, [...allowlistFiles].sort());
        for (const [file, entries] of Object.entries(allowlist)) {
          assert.ok(
            !file.includes("\\") &&
              !file.startsWith(".pi/") &&
              !file.startsWith("docs/"),
            file,
          );
          assert.ok(existsSync(path.join(repositoryRoot, file)), file);
          assert.ok(Array.isArray(entries) && entries.length > 0, file);
          for (const entry of entries) {
            assert.ok(typeof entry === "string" && entry.length > 0, file);
          }
        }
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
const parallelJobs = [
  "static-checks",
  "publication-lifecycle",
  "quality-tests",
  "pi-latest-check",
  "pi-latest-tests",
];

function ciJob(name: string) {
  const jobs = ci.slice(ci.search(/^jobs:\s*$/mu));
  const source = new RegExp(
    `^  ${name}:\\r?\\n(?:(?: {4,}.*)?\\r?\\n)*`,
    "mu",
  ).exec(jobs)?.[0];
  assert.ok(source, `CI must define ${name}`);
  return source;
}

test("CI, CodeQL, and releases pin remote actions and Node.js", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const nodeVersion = readFileSync(
        new URL("../.node-version", import.meta.url),
        "utf8",
      ).trim();
      assert.equal(nodeVersion, "26.13.0");
      assert.equal(packageJson.engines.node, `>=${nodeVersion} <27`);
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
        assert.match(workflow, /defaults:\s+run:\s+shell: bash/u);
        for (const checkout of workflow.matchAll(
          /uses: actions\/checkout@[^\n]+\n\s+with:\n(?: {10}[^\n]+\n)*/gu,
        )) {
          if (workflow !== release)
            assert.match(checkout[0], /persist-credentials: false/u);
        }
      }
      const setupRuntimeActions = [
        ...setupRuntime.matchAll(/^\s+uses: (\S+)/gmu),
      ].map((match) => match[1]);
      assert.equal(setupRuntimeActions.length, 0);
      for (const action of setupRuntimeActions) {
        if (!action.startsWith("./"))
          assert.match(action, /^[\w./-]+@[a-f0-9]{40}$/u);
      }
      assert.doesNotMatch(setupRuntime, /actions\/cache/u);
      assert.doesNotMatch(setupRuntime, /store-cache/u);
      const setupNodeVersion = /^        NODE_VERSION='([^']+)'$/mu.exec(
        setupRuntime,
      )?.[1];
      assert.equal(setupNodeVersion, nodeVersion);
      assert.equal(setupNodeVersion, "26.13.0");
      const setupPnpmVersion = /^        PNPM_VERSION='([^']+)'$/mu.exec(
        setupRuntime,
      )?.[1];
      assert.equal(
        setupPnpmVersion,
        packageJson.packageManager.replace(/^pnpm@/u, ""),
      );
      assert.equal(setupPnpmVersion, "12.26.0");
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
      assert.equal((setupRuntime.match(/sha256sum -c/gu) ?? []).length, 3);
      assert.match(setupRuntime, /set -euo pipefail/u);
      for (const pid of [
        "node_download_pid",
        "pnpm_download_pid",
        "publishing_npm_download_pid",
        "node_extract_pid",
        "pnpm_extract_pid",
        "publishing_npm_extract_pid",
      ]) {
        assert.ok(setupRuntime.includes(`wait "$${pid}"`), pid);
      }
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
      const publishingNpmVersion =
        /^        PUBLISHING_NPM_VERSION='([^']+)'$/mu.exec(setupRuntime)?.[1];
      const releasePublishingNpm =
        /npm install --global npm@(\d+\.\d+\.\d+)/u.exec(release)?.[1];
      assert.ok(releasePublishingNpm);
      assert.equal(publishingNpmVersion, releasePublishingNpm);
      assert.equal(publishingNpmVersion, "11.5.1");
      assert.match(
        setupRuntime,
        /PUBLISHING_NPM_URL='https:\/\/registry\.npmjs\.org\/npm\/-\/npm-11\.5\.1\.tgz'/u,
      );
      assert.match(
        setupRuntime,
        /publishing-npm:\s+description: Provision release-pinned npm@11\.5\.1 into \$RUNNER_TEMP\/killeros-publishing-npm\/node_modules\/npm\.\s+required: false\s+default: "false"/u,
      );
      assert.match(
        setupRuntime,
        /INSTALL_PUBLISHING_NPM: \$\{\{ inputs\.publishing-npm \}\}/u,
      );
      const setupSteps = setupRuntime.split(/^    - name: /mu).slice(1);
      assert.ok(setupSteps.length > 0);
      let runSteps = 0;
      for (const step of setupSteps) {
        if (/^\s+run:/mu.test(step)) {
          runSteps += 1;
          assert.match(step, /^\s+shell: bash$/mu);
        }
      }
      assert.ok(runSteps > 0);
      assert.match(
        setupRuntime,
        /"\$actual_node_version" != "v\$NODE_VERSION"/u,
      );
      assert.match(
        setupRuntime,
        /"\$actual_pnpm_version" != "\$PNPM_VERSION"/u,
      );
      assert.match(
        setupRuntime,
        /"\$actual_publishing_npm_version" != "\$PUBLISHING_NPM_VERSION"/u,
      );
      assert.match(setupRuntime, /"\$node_exe" "\$pub_npm_cli" --version/u);
      assert.match(
        setupRuntime,
        /pub_npm_cli="\$pub_npm_target\/bin\/npm-cli\.js"/u,
      );
      assert.match(
        setupRuntime,
        /publishing_npm_dir="\$runner_temp\/killeros-publishing-npm"/u,
      );
      const triggers = (workflow: string) =>
        /^on:\r?\n[\s\S]+?(?=^\S)/mu.exec(workflow)?.[0];
      assert.ok(triggers(ci));
      assert.equal(
        triggers(codeql)?.replaceAll("\r\n", "\n"),
        triggers(ci)?.replaceAll("\r\n", "\n"),
      );
      assert.match(codeql, /security-events: write/u);
      assert.match(codeql, /^    name: CodeQL$/mu);
      assert.match(
        codeql,
        /github\.event\.pull_request\.head\.repo\.full_name == github\.repository/u,
      );
      const codeqlActions = [
        ...codeql.matchAll(
          /uses: github\/codeql-action\/(init|analyze)@([a-f0-9]{40})/gu,
        ),
      ];
      assert.deepEqual(
        codeqlActions.map((match) => match[1]),
        ["init", "analyze"],
      );
      assert.equal(codeqlActions[0][2], codeqlActions[1][2]);
      assert.doesNotMatch(ci, /github\/codeql-action/u);
    }),
  ));

test("CI runs pnpm quality jobs in parallel and aggregates their results", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const typecheck = "tsc --noEmit -p tsconfig.json";
      const lint =
        "oxlint --type-aware --max-warnings=0 . && node scripts/check-disable-directives.ts";
      const format = "oxfmt --check";
      assert.equal(
        packageJson.scripts.check,
        [typecheck, lint, format].join(" && "),
      );
      assert.equal(packageJson.scripts.typecheck, typecheck);
      assert.equal(packageJson.scripts.lint, lint);
      assert.equal(packageJson.scripts.fmt, "oxfmt");
      assert.equal(packageJson.scripts["fmt:check"], format);
      assert.equal(packageJson.scripts.test, "node scripts/test-suite.ts");
      assert.equal(
        packageJson.scripts["test:changed"],
        "node scripts/test-changed.ts",
      );
      assert.doesNotMatch(
        ci,
        /\bbun\b|bunfig|setup-bun|oven-sh|package-lock\.json|\bnpm ci\b/iu,
      );
      const jobs = ci.slice(ci.search(/^jobs:\s*$/mu));
      assert.deepEqual(
        [...jobs.matchAll(/^  ([\w-]+):$/gmu)].map((match) => match[1]),
        ["plan", ...parallelJobs, "quality"],
      );
      const gate = ciJob("quality");
      assert.match(gate, /^    name: Quality$/mu);
      assert.match(gate, /^    if: always\(\)$/mu);
      assert.ok(gate.includes(`needs: [plan, ${parallelJobs.join(", ")}]`));
      assert.ok(gate.includes('test "$PLAN_RESULT" = success'));
      for (const job of parallelJobs) {
        const source = ciJob(job);
        assert.match(source, /^    needs: plan$/mu);
        if (job !== "pi-latest-check")
          assert.match(source, /needs\.plan\.outputs\.skip == 'false'/u);
        const windows = [
          "publication-lifecycle",
          "quality-tests",
          "pi-latest-tests",
        ].includes(job);
        assert.ok(
          source.includes(`runs-on: ${windows ? "windows" : "ubuntu"}-latest`),
        );
        const result = `${job.replaceAll("-", "_").toUpperCase()}_RESULT`;
        assert.ok(gate.includes(`${result}: ${"$"}{{ needs.${job}.result }}`));
        assert.ok(gate.includes(`"$${result}"`));
        if (job === "pi-latest-tests")
          assert.match(
            source,
            /^    if: .*needs\.plan\.outputs\.pi-latest-full-suite == 'true'/mu,
          );
        if (job.startsWith("pi-latest")) {
          assert.ok(
            source.includes('pnpm add -D --ignore-scripts "${packages[@]}"'),
            job,
          );
          assert.doesNotMatch(source, /npm install[^\n]*no-save/u, job);
        }
      }
      for (const job of ["plan", "publication-lifecycle"]) {
        const source = ciJob(job);
        assert.match(
          source,
          /uses: \.\/\.github\/actions\/setup-runtime/u,
          job,
        );
        assert.match(source, /pnpm: 'false'/u, job);
        assert.doesNotMatch(source, /store-cache/u, job);
        assert.doesNotMatch(source, /pnpm install/u, job);
      }
      for (const job of [
        "static-checks",
        "quality-tests",
        "pi-latest-check",
        "pi-latest-tests",
      ]) {
        const source = ciJob(job);
        assert.match(
          source,
          /uses: \.\/\.github\/actions\/setup-runtime/u,
          job,
        );
        assert.doesNotMatch(source, /pnpm: 'false'/u, job);
        assert.doesNotMatch(source, /store-cache/u, job);
        assert.doesNotMatch(
          source,
          /pnpm\/action-setup|actions\/setup-node|cache: pnpm/u,
          job,
        );
        assert.match(
          source,
          /pnpm install --frozen-lockfile --ignore-scripts/u,
          job,
        );
        assert.doesNotMatch(source, /bun install|\bnpm ci\b/u, job);
      }
      for (const job of [
        "static-checks",
        "quality-tests",
        "pi-latest-check",
        "pi-latest-tests",
      ]) {
        assert.match(
          ciJob(job),
          /git diff --exit-code -- package\.json pnpm-lock\.yaml/u,
          job,
        );
      }
      assert.match(ciJob("pi-latest-check"), /Restore package files/u);
      assert.match(ciJob("pi-latest-tests"), /Restore package files/u);
      assert.match(
        ciJob("pi-latest-tests"),
        /node_modules\/" \+ name \+ "\/package\.json[\s\S]+Restore checked-in package metadata\s+run: git checkout -- package\.json pnpm-lock\.yaml\s+- name: Test shard/u,
        "Pi compatibility tests run the matched Pi against the checked-in metadata",
      );
      const staticChecks = ciJob("static-checks");
      for (const command of [
        "pnpm run typecheck",
        "pnpm run lint",
        "pnpm run fmt:check",
        "pnpm audit --audit-level=moderate",
        "node scripts/verify-release.ts",
      ]) {
        assert.ok(staticChecks.includes(command), command);
      }
      for (const pid of [
        "typecheck_pid",
        "lint_pid",
        "format_pid",
        "audit_pid",
        "release_pid",
      ]) {
        assert.ok(staticChecks.includes(`${pid}=$!`), pid);
        assert.ok(staticChecks.includes(`wait "$${pid}" || status=1`), pid);
      }
      assert.match(
        staticChecks,
        /wait "\$release_pid" \|\| status=1\s+exit "\$status"/u,
      );
      const latest = ciJob("pi-latest-check").replaceAll("\r\n", "\n");
      assert.match(latest, /^    name: Pi compatibility \(latest\)$/mu);
      assert.match(latest, /^    if: needs\.plan\.outputs\.skip != 'true'$/mu);
      assert.match(
        latest,
        /Verify resolved Pi packages match the lockfile\s+if: needs\.plan\.outputs\.pi-latest-full-suite == 'false'[\s\S]+pnpm-lock\.yaml/u,
      );
      for (const step of [
        "Set up Node.js and pnpm",
        "Install locked dependencies",
        "Install matched Pi packages",
        "Verify matched Pi packages",
        "Type check and lint against matched Pi",
      ]) {
        assert.ok(
          latest.includes(
            `- name: ${step}\n        if: needs.plan.outputs.pi-latest-full-suite == 'true'`,
          ),
          step,
        );
      }
      assert.match(gate, /true\)\s+expected=skipped/u);
      assert.match(gate, /false\)\s+expected=success/u);
      assert.match(gate, /test "\$STATIC_CHECKS_RESULT" = "\$expected"/u);
      assert.match(gate, /test "\$PI_LATEST_CHECK_RESULT" = "\$expected"/u);
      assert.match(gate, /test "\$PI_LATEST_TESTS_RESULT" = "\$latest"/u);
      assert.ok(latest.includes("pnpm run typecheck &"));
      assert.ok(latest.includes("pnpm run lint &"));
      assert.match(
        latest,
        /wait "\$check_pid" \|\| status=1\s+wait "\$lint_pid" \|\| status=1\s+exit "\$status"/u,
      );
      assert.doesNotMatch(staticChecks, /(?:^|\s)npm audit/u);
    }),
  ));

test("planned shards use reachable PR tests and repeat the full suite for matched newer Pi", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const plan = ciJob("plan");
      assert.match(plan, /fetch-depth: 2/u);
      assert.doesNotMatch(plan, /bun-version|setup-bun|oven-sh/u);
      assert.match(plan, /node scripts\/test-changed\.ts --ci-plan/u);
      const caps =
        /max_shards=(\d+)\s+if \[\[ "\$PI_LATEST_FULL_SUITE" == true \]\]; then\s+max_shards=(\d+)\s+fi/u.exec(
          plan,
        );
      assert.ok(caps);
      const lockedCap = Number(caps[1]);
      const compatibilityCap = Number(caps[2]);
      assert.equal(lockedCap, 16);
      assert.equal(compatibilityCap, 8);
      const nonMatrixJobs = parallelJobs.filter(
        (job) => !ciJob(job).includes("    strategy:"),
      ).length;
      assert.ok(nonMatrixJobs + lockedCap <= 20);
      assert.ok(nonMatrixJobs + compatibilityCap * 2 <= 20);
      assert.match(
        plan,
        /--ci-plan --diff-base HEAD\^1 --diff-head HEAD --max-shards "\$max_shards" --target-shard-seconds 14 --concurrency 4 --lifecycle-repeats 2/u,
      );
      assert.match(
        plan,
        /--ci-plan --full --max-shards "\$max_shards" --target-shard-seconds 14 --concurrency 4 --lifecycle-repeats 2[^\n]+write_plan ""/u,
      );
      assert.match(
        plan,
        /--ci-plan --full --max-shards "\$max_shards" --target-shard-seconds 14 --concurrency 4 --lifecycle-repeats 2[^\n]+write_plan pi-latest-/u,
      );
      const target = /^          PI_TARGET: '([^']+)'$/mu.exec(plan)?.[1];
      assert.equal(
        target,
        packageJson.peerDependencies["@earendil-works/pi-coding-agent"],
      );
      assert.equal((ci.match(/npm view /gu) ?? []).length, 1);
      assert.match(
        plan,
        /npm view "@earendil-works\/pi-coding-agent@\$PI_TARGET" version dependencies --json/u,
      );
      for (const name of Object.keys(packageJson.peerDependencies))
        assert.ok(plan.includes(`"${name}":`));
      assert.match(plan, /version !== locked\[name\]/u);
      assert.match(plan, /readFileSync\("pnpm-lock\.yaml"/u);
      for (const [job, prefix] of [
        ["quality-tests", ""],
        ["pi-latest-tests", "pi-latest-"],
      ]) {
        const source = ciJob(job);
        for (const output of [
          "files",
          "lifecycles",
          "shard-count",
          "shards",
          "concurrency",
          "lifecycle-repeats",
        ]) {
          assert.ok(source.includes(`needs.plan.outputs.${prefix}${output}`));
        }
        assert.ok(
          source.includes(`fromJSON(needs.plan.outputs.${prefix}shards)`),
        );
        assert.match(source, /node scripts\/test-suite\.ts --shard /u);
        assert.match(
          source,
          /--files="\$TEST_FILES" --lifecycles="\$TEST_LIFECYCLES"/u,
        );
        assert.match(source, /--target-shard-seconds 14/u);
        assert.match(
          source,
          /if: failure\(\)\s+uses: actions\/upload-artifact@[a-f0-9]{40}/u,
        );
        assert.match(
          source,
          /path: node_modules\/\.killeros-\*\/failure\.txt\s+include-hidden-files: true/u,
        );
      }
      const cancellation = lifecycles.find(
        (lifecycle) => lifecycle.name === "Pi cancellation",
      );
      assert.ok(cancellation);
      for (const [file, title] of [
        [
          "Goals.e2e.test.ts",
          "continuation dispatch respects idle, pending, and cancellation gates",
        ],
        [
          "runtime-native-provider.e2e.test.ts",
          "active faux provider retries preserve goal ownership until settlement",
        ],
        [
          "CompactionTrigger.e2e.test.ts",
          "Cancelled ordinary and goal compaction cannot recover after an aborted settlement",
        ],
      ]) {
        assert.ok(cancellation.pattern.split("|").includes(title));
        assert.ok(cancellation.files.some((path) => path === `test/${file}`));
        assert.ok(
          [
            ...readFileSync(
              new URL(`./${file}`, import.meta.url),
              "utf8",
            ).matchAll(/\btest\(\s*"([^"]+)"/gu),
          ].some(([, name]) => name === title),
        );
      }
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
        /\.version == 2 and\s+\.fullSuite == true and \.tree == \$tree and \.piPackages == \$piPackages/u,
      );
      assert.doesNotMatch(testedTree, /name="tested-tree-/u);
    }),
  ));

test("Windows CI jobs use a fail-closed shallow fetch without persisting credentials", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const job of ["plan", "static-checks", "pi-latest-check"]) {
        const source = ciJob(job);
        assert.match(source, /uses: actions\/checkout@[a-f0-9]{40}/u, job);
        assert.match(source, /persist-credentials: false/u, job);
        assert.doesNotMatch(source, /git remote add/u, job);
      }
      for (const job of [
        "publication-lifecycle",
        "quality-tests",
        "pi-latest-tests",
      ]) {
        const source = ciJob(job);
        assert.doesNotMatch(source, /uses: actions\/checkout/u, job);
        assert.match(source, /- name: Check out source/u, job);
        assert.ok(source.includes("GH_TOKEN: ${{ github.token }}"), job);
        assert.ok(
          source.includes("PR_NUMBER: ${{ github.event.pull_request.number }}"),
          job,
        );
        assert.match(
          source,
          /runner_temp=\$\(cygpath -u "\$RUNNER_TEMP"\)/u,
          job,
        );
        assert.match(source, /cred_cfg="\$runner_temp\/[^"]+"/u, job);
        assert.match(source, /trap 'rm -f "\$cred_cfg"' EXIT/u, job);
        assert.match(source, /extraheader = AUTHORIZATION: basic/u, job);
        assert.match(source, /git init -q/u, job);
        assert.ok(
          source.includes(
            'git remote add origin "https://github.com/$GITHUB_REPOSITORY.git"',
          ),
          job,
        );
        assert.match(source, /refs\/pull\/\$PR_NUMBER\/merge/u, job);
        assert.match(source, /fetch_ref="\$GITHUB_SHA"/u, job);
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
          /git -c "include\.path=\$\(cygpath -w "\$cred_cfg"\)" fetch -q --no-tags --depth=1 origin "\$fetch_ref"/u,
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
      assert.match(qualityJob, /pnpm: 'false'/u);
      assert.doesNotMatch(qualityJob, /store-cache/u);
      assert.doesNotMatch(qualityJob, /npm install/u);
      assert.doesNotMatch(qualityJob, /Provision publishing npm/u);
      assert.match(qualityJob, /mkdir -p node_modules/u);
      assert.match(
        qualityJob,
        /KILLEROS_TEST_NPM_CLI: \$\{\{ runner\.temp \}\}\/killeros-publishing-npm\/node_modules\/npm\/bin\/npm-cli\.js/u,
      );
      assert.match(
        qualityJob,
        /node scripts\/test-suite\.ts --files=test\/verify-release\.test\.ts --lifecycles= --target-shard-seconds 3 --concurrency 4/u,
      );
      assert.ok(
        setupRuntime.includes(`PUBLISHING_NPM_VERSION='${publishingNpm}'`),
      );
      const lifecycleTests = readFileSync(
        new URL("./verify-release.test.ts", import.meta.url),
        "utf8",
      );
      assert.match(
        lifecycleTests,
        /\btest\(\s*"publication lifecycle:/u,
        "The pinned-npm entry point must select a retained test",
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

test("publication boundary requires directory publication with lifecycle scripts explicitly enabled", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      assertPublicationBoundary(release);
      for (const command of [
        "npm publish",
        "npm publish .",
        "npm publish killeros.tgz --ignore-scripts=false",
        "npm publish . --ignore-scripts=true",
      ]) {
        const invalid = release.replace(
          "npm publish . --ignore-scripts=false",
          command,
        );
        assert.throws(() => assertPublicationBoundary(invalid), command);
      }
    }),
  ));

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
      assert.doesNotMatch(release, /package-lock\.json/u);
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
      assert.match(release, /publish_npm/u);
      assert.equal(
        packageJson.scripts.prepublishOnly,
        "node --experimental-strip-types scripts/verify-release.ts",
      );
      assert.match(release, /KILLEROS_RELEASE: 'true'/u);
      assertPublicationBoundary(release);
      assert.ok(
        release.indexOf("Existing tag") <
          release.indexOf("- name: Publish package to npm"),
      );
      assert.doesNotMatch(release, /sync-dev|refs\/heads\/dev|ref: dev/u);
      assert.ok(
        release.indexOf("- name: Publish package to npm") <
          release.indexOf("- name: Wait until npm serves the package") &&
          release.indexOf("- name: Wait until npm serves the package") <
            release.indexOf("- name: Create release"),
        "The GitHub release must wait until npm serves the package",
      );
      assert.match(
        readme,
        /CI and CodeQL must both pass for the same commit on `main` before publication/u,
      );
      assert.match(readme, /do not push version tags manually/iu);
    }),
  ));

test("public README documents current requirements and commands", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      assert.deepEqual(packageJson.os, ["win32"]);
      assert.match(readme, /KillerOS supports Windows only/u);
      const escapedVersion = packageJson.version.replace(
        /[.*+?^${}()|[\]\\]/gu,
        "\\$&",
      );
      assert.match(readme, new RegExp(`@v${escapedVersion}`, "u"));
      const nodeVersion = readFileSync(
        new URL("../.node-version", import.meta.url),
        "utf8",
      ).trim();
      assert.ok(
        readme.includes(`Node.js ${nodeVersion} or later within Node 26`),
      );
      assert.match(readme, /\/goal <objective>/u);
      assert.match(readme, /^\/goal edit/mu);
      assert.match(readme, /^\/goal pause/mu);
      assert.match(readme, /^\/goal resume/mu);
      assert.match(readme, /^\/goal clear/mu);
      for (const command of [
        "codex-fast",
        "notification",
        "handoff",
        "new",
        "exit",
      ] as const) {
        assert.match(readme, new RegExp(`^/${command}(?:\\s|$)`, "mu"));
      }
      assert.match(readme, /^\/handoff \[focus\]/mu);
      assert.match(readme, /off by default/iu);
      assert.match(readme, /Nerd Font/iu);
      assert.match(readme, /settled.*token usage/iu);
      assert.match(readme, /question.*single-select and multi-select/iu);
    }),
  ));

test("public guidance uses Pi's native sampling and project MCP settings", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      assert.match(readme, /samplingParamsByThinkingLevel/u);
      assert.match(readme, /\/thinking/u);
      assert.match(readme, /models\.md#configure-sampling-by-thinking-level/u);
      assert.match(readme, /\.pi\/mcp\.json/u);
      assert.match(readme, /mcp\.md#configure-servers/u);
      assert.match(readme, /trusted project/iu);
    }),
  ));

test("public guidance documents native wildcard filtering, image reads, and MCP selection", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      assert.match(
        readme,
        /Pi's native `--tools` and `--exclude-tools` support `\*` patterns/u,
      );
      assert.match(readme, /Quote patterns .*shell does not expand them/u);
      assert.match(
        readme,
        /allowlist must include `question`.*permit `killeros_goal_update`/u,
      );
      assert.match(readme, /Excluding the goal tool pauses goals/u);
      assert.match(readme, /cli\.md#tools/u);
      assert.match(
        readme,
        /Pi codemode.*`tools\.read\(\)`.*image block.*`image\(\)`/u,
      );
      assert.match(
        readme,
        /nonempty `--tools` list with no `mcp__` entry preserves MCP tool availability/u,
      );
      assert.match(
        readme,
        /`--tools codemode` does not disable MCP connections/u,
      );
      assert.match(readme, /Use `--no-mcp` to disable MCP connections/u);
      assert.match(readme, /mcp\.md#control-tool-exposure/u);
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
        assert.ok(!defining.includes("hooks"), "Project hooks are removed");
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
