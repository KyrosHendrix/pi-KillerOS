import { readFileSync } from "node:fs";

export function extractReleaseSection(
  text: string,
  version: string,
): string | null {
  if (version === "Unreleased") return null;
  if (text.startsWith("\uFEFF")) text = text.slice(1);
  const lines = text.split("\n");
  const start = lines.findIndex(
    (line) => /^## \[([^\]]+)\]/.exec(line)?.[1] === version,
  );
  if (start === -1) return null;
  const end = lines.findIndex(
    (line, index) => index > start && /^## \[[^\]]+\]/.test(line),
  );
  return lines
    .slice(start, end === -1 ? undefined : end)
    .join("\n")
    .trim();
}

if (import.meta.main) {
  const [changelogPath, version] = process.argv.slice(2);
  if (changelogPath === undefined || version === undefined) {
    console.error(
      "usage: node scripts/release-notes.ts <changelog.md> <version>",
    );
    process.exit(2);
  }
  let changelogText: string;
  try {
    changelogText = readFileSync(changelogPath, "utf8");
  } catch (error) {
    console.error(`cannot read changelog ${changelogPath}: ${String(error)}`);
    process.exit(1);
  }
  const section = extractReleaseSection(changelogText, version);
  if (section === null) {
    console.error(`CHANGELOG.md has no section for version ${version}`);
    process.exit(1);
  }
  console.log(section);
}
