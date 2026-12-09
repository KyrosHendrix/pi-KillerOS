import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

const directive = /(?:ox|es)lint-disable/iu;
const linted = /\.[cm]?[jt]sx?$/u;

const listed = spawnSync(
  "git",
  ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
  { encoding: "utf8" },
);
if (listed.error || listed.status !== 0) {
  console.error(
    `check-disable-directives: git ls-files failed: ${listed.error?.message ?? listed.stderr.trim()}`,
  );
  process.exit(1);
}

const hits: string[] = [];
for (const path of listed.stdout.split("\0")) {
  if (!linted.test(path) || !existsSync(path)) continue;
  const lines = readFileSync(path, "utf8").split("\n");
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? "";
    if (directive.test(line)) {
      hits.push(`${path}:${index + 1}: ${line.trim().slice(0, 120)}`);
    }
  }
}

if (hits.length > 0) {
  console.error(
    ["Disable directives are banned in this repository:", ...hits].join("\n"),
  );
  process.exit(1);
}
