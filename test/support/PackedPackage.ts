import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  constants,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Predicate } from "effect";
import { nodeDirectory, nodeExecutable } from "./NodeRuntime.ts";

const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));
let template: ReturnType<typeof buildTemplate> | undefined;

function resolveNpmCli(): string {
  const npmCli = [
    process.env.KILLEROS_TEST_NPM_CLI,
    process.env.npm_execpath,
    ...[
      nodeDirectory(),
      ...(process.env.PATH ?? process.env.Path ?? "").split(path.delimiter),
    ].map((directory) =>
      path.join(directory, "node_modules/npm/bin/npm-cli.js"),
    ),
  ].find(
    (candidate) =>
      candidate &&
      path.basename(candidate) === "npm-cli.js" &&
      existsSync(candidate),
  );
  assert.ok(npmCli, "Cannot locate npm-cli.js without a shell");
  return path.resolve(npmCli);
}

function collectKillerosFiles(directory: string, prefix = ""): string[] {
  const files: string[] = [];
  const entries = readdirSync(directory, { withFileTypes: true }).sort(
    (left, right) =>
      left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
  );
  for (const entry of entries) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      files.push(
        ...collectKillerosFiles(path.join(directory, entry.name), relative),
      );
    } else if (entry.isFile()) {
      files.push(relative);
    }
  }
  return files;
}

function computeCacheKey(npmCli: string): string | undefined {
  try {
    const hash = createHash("sha256");
    const separator = new Uint8Array([0]);
    const add = (label: string, file: string) => {
      hash.update(label);
      hash.update(separator);
      hash.update(readFileSync(file));
      hash.update(separator);
    };
    add("package.json", path.join(repositoryRoot, "package.json"));
    add("Killeros.ts", path.join(repositoryRoot, "Killeros.ts"));
    for (const relative of collectKillerosFiles(
      path.join(repositoryRoot, "killeros"),
    ).sort()) {
      add(
        `killeros/${relative}`,
        path.join(repositoryRoot, "killeros", ...relative.split("/")),
      );
    }
    add(
      "themes/killeros.json",
      path.join(repositoryRoot, "themes/killeros.json"),
    );
    add("README.md", path.join(repositoryRoot, "README.md"));
    add("CHANGELOG.md", path.join(repositoryRoot, "CHANGELOG.md"));
    add(
      "npm-package.json",
      path.join(path.dirname(path.dirname(npmCli)), "package.json"),
    );
    const rootManifest: unknown = JSON.parse(
      readFileSync(path.join(repositoryRoot, "package.json"), "utf8"),
    );
    const dependencies =
      Predicate.isObject(rootManifest) &&
      Predicate.isObject(rootManifest.dependencies)
        ? Object.keys(rootManifest.dependencies).sort()
        : [];
    for (const dependency of dependencies) {
      add(
        `node_modules/${dependency}/package.json`,
        path.join(repositoryRoot, "node_modules", dependency, "package.json"),
      );
    }
    add("pnpm-lock.yaml", path.join(repositoryRoot, "pnpm-lock.yaml"));
    return hash.digest("hex");
  } catch {
    return undefined;
  }
}

function templateFromDirectory(directory: string) {
  try {
    const metadataRaw: unknown = JSON.parse(
      readFileSync(path.join(directory, "metadata.json"), "utf8"),
    );
    assert.ok(Predicate.isObject(metadataRaw));
    const version: unknown = metadataRaw.version;
    const archiveName: unknown = metadataRaw.archiveName;
    const archiveHash: unknown = metadataRaw.archiveHash;
    const integrity: unknown = metadataRaw.integrity;
    assert.ok(typeof version === "string");
    assert.ok(typeof archiveName === "string");
    assert.ok(typeof archiveHash === "string");
    assert.ok(typeof integrity === "string");
    assert.equal(path.basename(archiveName), archiveName);
    assert.ok(archiveName.endsWith(".tgz"));
    const archive = path.join(directory, "pack", archiveName);
    const bytes = readFileSync(archive);
    assert.equal(
      `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
      integrity,
    );
    assert.equal(createHash("sha256").update(bytes).digest("hex"), archiveHash);
    const installedPackage = path.join(
      directory,
      "consumer",
      "node_modules",
      "killeros",
    );
    assert.ok(
      !existsSync(
        path.join(directory, "consumer", "node_modules", "@earendil-works"),
      ),
    );
    const manifest: unknown = JSON.parse(
      readFileSync(path.join(installedPackage, "package.json"), "utf8"),
    );
    const rootManifest: unknown = JSON.parse(
      readFileSync(path.join(repositoryRoot, "package.json"), "utf8"),
    );
    assert.ok(Predicate.isObject(manifest));
    assert.ok(Predicate.isObject(rootManifest));
    assert.equal(manifest.name, rootManifest.name);
    assert.equal(manifest.name, "killeros");
    assert.equal(manifest.version, rootManifest.version);
    assert.equal(manifest.version, version);
    assert.deepEqual(manifest.os, rootManifest.os);
    assert.deepEqual(manifest.os, ["win32"]);
    for (const file of [
      "Killeros.ts",
      "README.md",
      "CHANGELOG.md",
      "themes/killeros.json",
    ]) {
      assert.ok(
        existsSync(path.join(installedPackage, file)),
        `Packed package is missing ${file}`,
      );
    }
    const metadata = Object.freeze({
      version,
      archiveName,
      archiveHash,
      integrity,
    });
    return { archive, installedPackage, metadata };
  } catch {
    return undefined;
  }
}

function isPublishRace(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error.code === "EEXIST" ||
      error.code === "EPERM" ||
      error.code === "ENOTEMPTY")
  );
}

function buildTempTemplate() {
  const directory = mkdtempSync(path.join(os.tmpdir(), "killeros-packed-"));
  let built: ReturnType<typeof buildTemplate>;
  try {
    built = buildTemplate(directory);
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
  process.once("exit", () =>
    rmSync(directory, { recursive: true, force: true, maxRetries: 3 }),
  );
  return built;
}

function buildTemplate(directory: string) {
  const pack = path.join(directory, "pack");
  const consumer = path.join(directory, "consumer");
  const userConfig = path.join(directory, "user.npmrc");
  const globalConfig = path.join(directory, "global.npmrc");
  mkdirSync(pack);
  mkdirSync(consumer);
  writeFileSync(userConfig, "");
  writeFileSync(globalConfig, "");
  writeFileSync(
    path.join(consumer, "package.json"),
    JSON.stringify({ private: true, type: "module" }),
  );

  const npmCli = resolveNpmCli();
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !/^npm_config_|^node_options$/iu.test(key),
    ),
  );
  const npm = (args: string[], cwd: string) =>
    execFileSync(
      nodeExecutable(),
      [
        path.resolve(npmCli),
        "--userconfig",
        userConfig,
        "--globalconfig",
        globalConfig,
        "--cache",
        path.join(directory, "npm-cache"),
        "--loglevel",
        "error",
        "--no-update-notifier",
        "--ignore-scripts",
        ...args,
      ],
      { cwd, env, encoding: "utf8", timeout: 60_000, maxBuffer: 4_194_304 },
    );

  const packed: unknown = JSON.parse(
    npm(["pack", "--json", "--pack-destination", pack], repositoryRoot),
  );
  let entry: unknown;
  if (Array.isArray(packed)) {
    assert.equal(packed.length, 1, "npm pack must report exactly one archive");
    entry = packed[0];
  } else {
    assert.ok(Predicate.isObject(packed), "Invalid npm pack output");
    assert.deepEqual(
      Object.keys(packed),
      ["killeros"],
      "npm pack must report exactly one KillerOS archive",
    );
    entry = packed.killeros;
  }
  assert.ok(Predicate.isObject(entry), "Invalid npm pack archive metadata");
  assert.ok(
    typeof entry.filename === "string" &&
      typeof entry.integrity === "string" &&
      Array.isArray(entry.files) &&
      entry.files.length > 0,
    "npm pack must report the archive filename, integrity, and files",
  );
  const archives = readdirSync(pack).filter((file) => file.endsWith(".tgz"));
  assert.equal(
    archives.length,
    1,
    "npm pack must produce exactly one KillerOS archive",
  );
  const archiveName = archives[0];
  assert.equal(archiveName, entry.filename, "Archive name must match npm pack");
  const archive = path.join(pack, archiveName);
  const bytes = readFileSync(archive);
  const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  const archiveHash = createHash("sha256").update(bytes).digest("hex");
  assert.equal(
    integrity,
    entry.integrity,
    "Archive bytes must match npm pack integrity",
  );

  const rootManifest: unknown = JSON.parse(
    readFileSync(path.join(repositoryRoot, "package.json"), "utf8"),
  );
  const manifestDependencies =
    Predicate.isObject(rootManifest) &&
    Predicate.isObject(rootManifest.dependencies)
      ? rootManifest.dependencies
      : {};
  const dependencyFolders = Object.keys(manifestDependencies).map((name) =>
    path.join(repositoryRoot, "node_modules", name),
  );

  npm(
    [
      "install",
      "--offline",
      "--no-audit",
      "--no-fund",
      "--no-package-lock",
      "--no-save",
      "--legacy-peer-deps",
      ...dependencyFolders,
      archive,
    ],
    consumer,
  );
  assert.deepEqual(
    readFileSync(archive),
    bytes,
    "npm install must leave the packed archive intact",
  );
  assert.ok(
    !existsSync(path.join(consumer, "node_modules", "@earendil-works")),
    "The template must not install a second Pi",
  );
  const installedPackage = path.join(consumer, "node_modules", "killeros");
  const manifest: unknown = JSON.parse(
    readFileSync(path.join(installedPackage, "package.json"), "utf8"),
  );
  assert.ok(
    typeof manifest === "object" &&
      manifest !== null &&
      "name" in manifest &&
      manifest.name === "killeros" &&
      "version" in manifest &&
      typeof manifest.version === "string" &&
      "os" in manifest,
    "Invalid packed KillerOS manifest",
  );
  assert.ok(
    manifest.version === entry.version,
    "Installed KillerOS version must match npm pack",
  );
  assert.deepEqual(manifest.os, ["win32"]);
  for (const file of [
    "Killeros.ts",
    "README.md",
    "CHANGELOG.md",
    "themes/killeros.json",
  ]) {
    assert.ok(
      existsSync(path.join(installedPackage, file)),
      `Packed package is missing ${file}`,
    );
  }
  const metadata = Object.freeze({
    version: manifest.version,
    archiveName,
    archiveHash,
    integrity,
  });
  return { archive, installedPackage, metadata };
}

function packageTemplate() {
  if (template) return template;
  if (process.env.KILLEROS_PACKED_CACHE === "0") {
    template = buildTempTemplate();
    return template;
  }
  let key: string | undefined;
  try {
    key = computeCacheKey(resolveNpmCli());
  } catch {
    key = undefined;
  }
  if (!key) {
    template = buildTempTemplate();
    return template;
  }
  const cacheRoot = path.join(
    repositoryRoot,
    "node_modules/.cache/killeros-packed-pkg",
  );
  const finalDir = path.join(cacheRoot, key);
  if (existsSync(finalDir)) {
    const cached = templateFromDirectory(finalDir);
    if (cached) {
      template = cached;
      return template;
    }
    template = buildTempTemplate();
    return template;
  }
  mkdirSync(cacheRoot, { recursive: true });
  const staging = mkdtempSync(path.join(cacheRoot, `.staging-${key}-`));
  let built: ReturnType<typeof buildTemplate>;
  try {
    built = buildTemplate(staging);
    writeFileSync(
      path.join(staging, "metadata.json"),
      JSON.stringify(built.metadata),
    );
  } catch (error) {
    try {
      rmSync(staging, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      });
    } catch {}
    throw error;
  }
  try {
    renameSync(staging, finalDir);
  } catch (error) {
    try {
      rmSync(staging, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      });
    } catch {}
    if (!isPublishRace(error)) throw error;
    const cached = templateFromDirectory(finalDir);
    if (cached) {
      template = cached;
      return template;
    }
    template = buildTempTemplate();
    return template;
  }
  template = {
    archive: path.join(finalDir, "pack", built.metadata.archiveName),
    installedPackage: path.join(
      finalDir,
      "consumer",
      "node_modules",
      "killeros",
    ),
    metadata: built.metadata,
  };
  return template;
}

export function packedPackage(): Readonly<{
  version: string;
  archiveName: string;
  archiveHash: string;
  integrity: string;
}> {
  return packageTemplate().metadata;
}

export function materializePackedConsumer(directory: string): string {
  const { installedPackage } = packageTemplate();
  const consumer = path.resolve(directory);
  mkdirSync(consumer, { recursive: true });
  assert.deepEqual(
    readdirSync(consumer),
    [],
    "The packed consumer directory must be empty",
  );
  writeFileSync(
    path.join(consumer, "package.json"),
    JSON.stringify({ private: true, type: "module" }),
    { flag: "wx" },
  );
  const installed = path.join(consumer, "node_modules", "killeros");
  cpSync(installedPackage, installed, {
    recursive: true,
    force: false,
    errorOnExist: true,
  });
  return installed;
}

export function materializePackedArchive(directory: string): string {
  const { archive, metadata } = packageTemplate();
  const destination = path.resolve(directory, metadata.archiveName);
  mkdirSync(directory, { recursive: true });
  copyFileSync(archive, destination, constants.COPYFILE_EXCL);
  return destination;
}
