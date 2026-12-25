import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "./support/EffectTest.ts";
import { removeDirectoryEventually } from "./support/FileCleanup.ts";
import { has } from "./support/JsonRecord.ts";
import { repositoryRoot } from "./support/PiLaunch.ts";

const script = fileURLToPath(
  new URL("../scripts/release-notes.ts", import.meta.url),
);
const sample = "## [2.0.2] - 2026-08-08\n\n### Changed\n\n- A sample note.";
const changelog = `# Changelog\n\n## [Unreleased]\n\nPending.\n\n${sample}\n\n## [2.0.1] - 2026-08-07\n\n- An earlier note.\n`;

const releaseNotes = (...args: string[]) =>
  spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8",
    timeout: 15_000,
  });

test("release-notes CLI extracts BOM-safe sections and prints current notes", (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), "killeros-release-notes-"));
  t.after(() => removeDirectoryEventually(directory));
  const file = path.join(directory, "CHANGELOG.md");
  for (const [text, version, found] of [
    [changelog, "2.0.2", true],
    [changelog, "9.9.9", false],
    [changelog, "Unreleased", false],
    [`\uFEFF${sample}\n`, "2.0.2", true],
    ["\uFEFF\n\nno headers here\n", "1.0.0", false],
  ] as const) {
    writeFileSync(file, text);
    has(
      releaseNotes(file, version),
      found
        ? { status: 0, stdout: `${sample}\n`, stderr: "" }
        : {
            status: 1,
            stdout: "",
            stderr: `CHANGELOG.md has no section for version ${version}\n`,
          },
    );
  }

  const repositoryChangelog = path.join(repositoryRoot, "CHANGELOG.md");
  const [, section = "", version = ""] =
    /\n(## \[(\d+\.\d+\.\d+)\][^]*?)(?=\n## \[)/u.exec(
      readFileSync(repositoryChangelog, "utf8"),
    ) ?? [];
  has(releaseNotes(repositoryChangelog, version), {
    status: 0,
    stdout: `${section.trim()}\n`,
    stderr: "",
  });
});

test("release-notes CLI fails cleanly for unreadable files and bad usage", () => {
  const missing = releaseNotes("missing.md", "2.0.2");
  has(missing, { status: 1, stdout: "" });
  assert.match(missing.stderr, /^cannot read changelog missing\.md: .*ENOENT/u);
  has(releaseNotes("missing.md"), {
    status: 2,
    stdout: "",
    stderr: "usage: node scripts/release-notes.ts <changelog.md> <version>\n",
  });
});
