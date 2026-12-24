import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test, wait } from "./support/EffectTest.ts";
import { removeDirectoryEventually } from "./support/FileCleanup.ts";
import { has } from "./support/JsonRecord.ts";
import {
  cliPath,
  isolatedArguments,
  isolatedEnvironment,
  repositoryRoot,
} from "./support/PiLaunch.ts";
import { PiRpcProcess } from "./support/PiRpcProcess.ts";

for (const platform of ["linux", "darwin"])
  test(`installed Pi rejects KillerOS activation on unsupported operating systems (${platform})`, function* (t) {
    const directory = mkdtempSync(
      path.join(repositoryRoot, "node_modules/.killeros-platform-"),
    );
    t.after(() => removeDirectoryEventually(directory));
    const project = path.join(directory, "project");
    const agent = path.join(directory, "agent");
    mkdirSync(project);
    mkdirSync(agent);
    const extension = path.join(directory, "platform-fixture.ts");
    writeFileSync(
      extension,
      `import Killeros from ${JSON.stringify(new URL("../src/index.ts", import.meta.url).href)};
export default function (pi) {
  const original = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { ...original, value: ${JSON.stringify(platform)} });
  try { Killeros(pi); } finally { Object.defineProperty(process, "platform", original); }
}`,
    );
    const pi = new PiRpcProcess({
      cliPath,
      cwd: project,
      args: isolatedArguments({
        mode: "rpc",
        session: "",
        extensions: [extension],
      }),
      env: isolatedEnvironment(directory, agent),
    });
    const { exit, forced } = yield* wait(pi.close(30_000));
    has({ ...exit, forced }, { code: 1, signal: null, forced: false });
    assert.equal(
      pi.diagnostics().split("KillerOS supports Windows only.").length - 1,
      1,
    );
  });
