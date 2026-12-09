import { readFileSync } from "node:fs";
import { extractReleaseSection } from "./release-notes.ts";

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

function versionOf(value: unknown, path: string): string {
  if (
    typeof value !== "object" ||
    value === null ||
    !("version" in value) ||
    typeof value.version !== "string"
  ) {
    throw new Error(`${path} has no string version`);
  }
  return value.version;
}

function stringRecordOf(value: unknown): Map<string, string> {
  const entries = new Map<string, string>();
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return entries;
  }
  for (const [name, range] of Object.entries(value)) {
    if (typeof range === "string") entries.set(name, range);
  }
  return entries;
}

function manifestDependencies(manifest: unknown): Map<string, string> {
  const dependencies = stringRecordOf(
    typeof manifest === "object" &&
      manifest !== null &&
      "dependencies" in manifest
      ? manifest.dependencies
      : undefined,
  );
  const devDependencies = stringRecordOf(
    typeof manifest === "object" &&
      manifest !== null &&
      "devDependencies" in manifest
      ? manifest.devDependencies
      : undefined,
  );
  return new Map([...dependencies, ...devDependencies]);
}

function unquote(value: string): string {
  return value.length >= 2 &&
    ((value.startsWith("'") && value.endsWith("'")) ||
      (value.startsWith('"') && value.endsWith('"')))
    ? value.slice(1, -1)
    : value;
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
      importer = unquote(importerMatch[1] ?? "");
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
      !["dependencies", "devDependencies"].includes(section)
    ) {
      continue;
    }
    const nameMatch = /^ {6}(\S[^:]*):$/u.exec(line);
    if (nameMatch) {
      pendingName = unquote(nameMatch[1] ?? "");
      continue;
    }
    const specifierMatch = /^ {8}specifier:\s*(.+?)\s*$/u.exec(line);
    if (specifierMatch && pendingName !== null) {
      specifiers.set(pendingName, unquote(specifierMatch[1] ?? ""));
      pendingName = null;
    }
  }
  return specifiers;
}

try {
  if (
    process.env.GITHUB_ACTIONS !== "true" ||
    process.env.KILLEROS_RELEASE !== "true"
  ) {
    throw new Error(
      "Only the verified GitHub release workflow may publish killeros",
    );
  }

  const manifest = readJson("package.json");
  const version = versionOf(manifest, "package.json");
  const lockSpecifiers = lockfileSpecifiers(
    readFileSync("pnpm-lock.yaml", "utf8"),
  );
  const dependencies = manifestDependencies(manifest);
  const lockMatches =
    lockSpecifiers.size === dependencies.size &&
    [...dependencies].every(
      ([name, range]) => lockSpecifiers.get(name) === range,
    );
  if (!lockMatches) {
    throw new Error("package.json and pnpm-lock.yaml do not match");
  }

  if (
    extractReleaseSection(readFileSync("CHANGELOG.md", "utf8"), version) ===
    null
  ) {
    throw new Error(`CHANGELOG.md has no section for version ${version}`);
  }
  const readme = readFileSync("README.md", "utf8");
  const pinnedVersions = [
    ...readme.matchAll(
      /@v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)/gu,
    ),
  ].map((match) => match[1]);
  if (
    pinnedVersions.length === 0 ||
    pinnedVersions.some((pinned) => pinned !== version)
  ) {
    throw new Error(
      `README.md does not reference @v${version} in the pinned release example`,
    );
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
