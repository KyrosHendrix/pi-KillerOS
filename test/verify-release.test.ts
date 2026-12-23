import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { removeDirectoryEventually } from "./support/FileCleanup.ts";
import { has, record, stringField } from "./support/JsonRecord.ts";
import { nodeDirectory, nodeExecutable } from "./support/NodeRuntime.ts";
import { resolveNpmCli } from "./support/PackedPackage.ts";
import { isolatedEnvironment, repositoryRoot } from "./support/PiLaunch.ts";

const version = "2.1.31";
const authorized = { GITHUB_ACTIONS: "true", KILLEROS_RELEASE: "true" };
const manifest = record(
  JSON.parse(readFileSync(path.join(repositoryRoot, "package.json"), "utf8")),
);
const lockDependency = (specifier: string): string =>
  `    devDependencies:\n      effect:\n        specifier: ${specifier}\n        version: ${specifier}\n`;

function releaseFixture(
  t: TestContext,
  files: { lock?: string; changelog?: string; readme?: string } = {},
): string {
  const directory = mkdtempSync(path.join(tmpdir(), "killeros-release-"));
  t.after(() => removeDirectoryEventually(directory));
  mkdirSync(path.join(directory, "scripts"));
  for (const script of ["verify-release.ts", "release-notes.ts"])
    copyFileSync(
      path.join(repositoryRoot, "scripts", script),
      path.join(directory, "scripts", script),
    );
  const { prepublishOnly } = record(manifest.scripts);
  for (const [name, text] of Object.entries({
    "package.json": JSON.stringify({
      name: "killeros",
      version,
      type: "module",
      scripts: { prepublishOnly },
      devDependencies: { effect: "4.2.0" },
    }),
    "pnpm-lock.yaml": `lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n${files.lock ?? lockDependency("4.2.0")}\npackages:\n\n  effect@4.2.0:\n    resolution: {integrity: sha512-fixture}\n`,
    "CHANGELOG.md":
      files.changelog ?? `## [Unreleased]\n\n## [${version}] - 2026-09-22\n`,
    "README.md":
      files.readme ??
      `Pin a release by appending its tag, for example \`@v${version}\`.\n`,
  }))
    writeFileSync(path.join(directory, name), text);
  return directory;
}

const run = (
  directory: string,
  args: readonly string[],
  env: Readonly<Record<string, string>>,
) =>
  spawnSync(nodeExecutable(), args, {
    cwd: directory,
    env: isolatedEnvironment(path.join(directory, "home"), directory, env),
    encoding: "utf8",
    timeout: 60_000,
  });
const verify = (directory: string, env = authorized) =>
  run(
    directory,
    ["--experimental-strip-types", "scripts/verify-release.ts"],
    env,
  );

test(
  "release validator accepts complete and README-pinned metadata",
  { timeout: 120_000 },
  (t) => {
    const repositoryReadme = readFileSync(
      path.join(repositoryRoot, "README.md"),
      "utf8",
    ).replaceAll(stringField(manifest, "version"), version);
    assert.match(repositoryReadme, /`npm:killeros@2\.1\.31`/u);
    assert.match(
      repositoryReadme,
      /`git:github\.com\/KyrosHendrix\/pi-KillerOS@v2\.1\.31`/u,
    );
    for (const readme of [
      undefined,
      repositoryReadme,
      "Pin with\n`npm:killeros@2.1.31` or\n`git:github.com/KyrosHendrix/pi-KillerOS@v2.1.31`.\n",
    ])
      has(verify(releaseFixture(t, { readme })), { status: 0, stderr: "" });
  },
);

test(
  "release validator rejects direct publication and identity drift",
  { timeout: 120_000 },
  (t) => {
    const lockError = "package.json and pnpm-lock.yaml do not match";
    const readmeError = `README.md does not reference @v${version} in the pinned release example`;
    for (const [files, error] of [
      [{ lock: lockDependency("4.1.0") }, lockError],
      [{ lock: "" }, lockError],
      [
        { changelog: "## [Unreleased]\n" },
        `CHANGELOG.md has no section for version ${version}`,
      ],
      ...[
        "Use `npm:killeros@2.1.30` or append `@v2.1.31` to the Git source.",
        "Use `npm:killeros@2.1.31` or append `@v2.1.30` to the Git source.",
        "Use `npm:killeros@2.1.31` or `git:github.com/KyrosHendrix/pi-KillerOS@v2.1.31+old`.",
        "Use `npm:killeros@2.1.31+old` or `@v2.1.31`.",
        "Use\n`npm:killeros@2.1.31` or\n`git:github.com/KyrosHendrix/pi-KillerOS@v2.1.30`.",
        "Use\n`npm:killeros@2.1.30` or\n`git:github.com/KyrosHendrix/pi-KillerOS@v2.1.31`.",
        "Install with `pi install npm:killeros`.",
        "Current version @v2.1.31.\nPin a release by appending its tag, for example `@v2.1.30`.",
      ].map((readme) => [{ readme }, readmeError] as const),
    ] as const)
      has(verify(releaseFixture(t, files)), {
        status: 1,
        stdout: "",
        stderr: `${error}\n`,
      });
  },
);

function npm(
  directory: string,
  args: readonly string[],
  env: Readonly<Record<string, string>> = {},
) {
  const invocations = path.join(directory, "invocations.txt");
  const preload = path.join(directory, "count.mjs");
  writeFileSync(
    preload,
    `import { appendFileSync } from "node:fs";
if (process.argv[1]?.endsWith("verify-release.ts")) appendFileSync(${JSON.stringify(invocations)}, "validator\\n");`,
  );
  const result = run(
    directory,
    [
      resolveNpmCli(),
      ...["--registry", "http://127.0.0.1:1/", "--fetch-retries=0"],
      ...["--loglevel=error", "--no-update-notifier"],
      ...args,
    ],
    {
      PATH: `${nodeDirectory()}${path.delimiter}${process.env.PATH ?? process.env.Path ?? ""}`,
      NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
      ...env,
    },
  );
  return {
    status: result.status,
    stderr: result.stderr,
    validators: existsSync(invocations)
      ? readFileSync(invocations, "utf8").trim().split("\n").length
      : 0,
  };
}
const publish = ["publish", ".", "--dry-run"];
const enabled = [...publish, "--ignore-scripts=false"];

test(
  "publication lifecycle: pinned npm probe reports the release npm and Node",
  { timeout: 60_000 },
  (t) => {
    const release = readFileSync(
      path.join(repositoryRoot, ".github/workflows/release.yml"),
      "utf8",
    );
    const pinned = /npm install --global npm@(\d+\.\d+\.\d+)/u.exec(
      release,
    )?.[1];
    assert.ok(pinned);
    const probe = run(releaseFixture(t), [resolveNpmCli(), "--version"], {});
    assert.equal(probe.status, 0, probe.stderr);
    if (process.env.KILLEROS_TEST_NPM_CLI)
      assert.equal(probe.stdout.trim(), pinned);
  },
);

for (const [label, env] of [
  ["unauthorized publish", {}],
  ["publish without the release flag", { GITHUB_ACTIONS: "true" }],
] as const)
  test(
    `publication lifecycle: ${label} invokes the validator once and is blocked`,
    { timeout: 120_000 },
    (t) => {
      const result = npm(releaseFixture(t), enabled, env);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /Only the verified/u);
      assert.equal(result.validators, 1);
    },
  );

for (const [label, env] of [
  ["authorized publish", {}],
  [
    "authorized publish with inherited ignore-scripts",
    { npm_config_ignore_scripts: "true" },
  ],
] as const)
  test(
    `publication lifecycle: ${label} invokes the validator once and succeeds`,
    { timeout: 120_000 },
    (t) => {
      has(npm(releaseFixture(t), enabled, { ...authorized, ...env }), {
        status: 0,
        validators: 1,
      });
    },
  );

test(
  "publication lifecycle: omitted script enablement bypasses the validator",
  { timeout: 120_000 },
  (t) => {
    has(
      npm(releaseFixture(t), publish, { npm_config_ignore_scripts: "true" }),
      {
        status: 0,
        validators: 0,
      },
    );
  },
);

test(
  "publication lifecycle: pack and tarball publish bypass prepublishOnly",
  { timeout: 120_000 },
  (t) => {
    const directory = releaseFixture(t);
    const bypassed = { status: 0, validators: 0 };
    has(npm(directory, ["pack", "--ignore-scripts"]), bypassed);
    const archive = path.join(directory, `killeros-${version}.tgz`);
    has(
      npm(directory, [
        "publish",
        archive,
        "--dry-run",
        "--ignore-scripts=false",
      ]),
      bypassed,
    );
  },
);
