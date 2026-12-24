import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));

function esbuildVersion(): string {
  const version = /"esbuild": "(\d+\.\d+\.\d+)"/u.exec(
    readFileSync(path.join(root, "package.json"), "utf8"),
  )?.[1];
  if (version === undefined) throw new Error("esbuild has no pinned version");
  return version;
}

function remove(directory: string): void {
  try {
    rmSync(directory, { recursive: true, force: true, maxRetries: 10 });
  } catch (error) {
    console.warn(`KillerOS could not remove ${directory}: ${String(error)}`);
  }
}

function buildInstalledCheckout(): void {
  const scripts = path.join(root, "scripts");
  const buildTools = path.join(scripts, "node_modules");
  const bundleDirectory = path.join(root, "dist");
  remove(bundleDirectory);
  try {
    execFileSync(
      `npm install --prefix . --no-save --no-package-lock --ignore-scripts --no-audit --no-fund esbuild@${esbuildVersion()}`,
      { cwd: scripts, shell: true, stdio: "ignore", timeout: 120_000 },
    );
    execFileSync(process.execPath, [path.join(scripts, "build.ts")], {
      stdio: "ignore",
      timeout: 60_000,
    });
  } catch (error) {
    remove(bundleDirectory);
    console.warn(
      `KillerOS will load from source, which starts slower: ${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    remove(buildTools);
  }
}

if (!existsSync(path.join(root, "node_modules/esbuild")))
  buildInstalledCheckout();
