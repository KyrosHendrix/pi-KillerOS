import assert from "node:assert/strict";
import { parseCheckLabel, recognizedCheck } from "../src/checks.ts";
import { test } from "./support/EffectTest.ts";

test("common test, lint, type-check, and build commands are check attempts", () => {
  for (const command of [
    "npm test",
    "npm run typecheck",
    "pnpm lint",
    "pnpm check",
    "pnpm typecheck",
    "pnpm build",
    "yarn lint",
    "yarn typecheck",
    "yarn build",
    "tsc --noEmit",
    "npx tsc --noEmit",
    "pnpm exec tsc --noEmit",
    "go test ./...",
    "go vet ./...",
    "go build ./...",
    "cargo build",
    "dotnet build",
    "uv run pytest",
    "ruff check",
    "ruff check .",
    ".\\gradlew build",
  ]) {
    assert.deepEqual(recognizedCheck(` ${command} `, false), {
      label: command,
      outcome: "passed",
    });
    assert.equal(recognizedCheck(command, true)?.outcome, "failed", command);
    assert.equal(parseCheckLabel(command), command);
  }
});

test("commands whose result can differ from the check stay out of receipts", () => {
  for (const command of [
    "pnpm lint --fix",
    "pnpm lint || true",
    "pnpm build | Select-Object -Last 5",
    "go test ./... ; echo done",
    "tsc",
    "tsc --noEmit --watch",
    "yarn check",
    "bun build",
    "ruff check --fix .",
    "pnpm install",
  ])
    assert.equal(recognizedCheck(command, false), undefined, command);
});

test("focused node --test commands are recognized only for safe relative test files", () => {
  for (const command of [
    "node --test test/Display.test.ts",
    "node --test test\\Display.test.ts",
    "node --test --experimental-strip-types test/Checks.test.ts",
    "node --test packages/core/alpha.test.js",
    "node --test a.test.cjs",
    "node --test a.test.mjs",
    "node --test a.test.cts",
    "node --test a.test.mts",
  ]) {
    assert.deepEqual(recognizedCheck(` ${command} `, false), {
      label: "node --test (focused)",
      outcome: "passed",
    });
    assert.deepEqual(recognizedCheck(command, true), {
      label: "node --test (focused)",
      outcome: "failed",
    });
  }
  assert.equal(
    parseCheckLabel("node --test (focused)"),
    "node --test (focused)",
  );
  assert.equal(parseCheckLabel("unknown check"), undefined);
  assert.equal(parseCheckLabel(undefined), undefined);

  for (const rejected of [
    undefined,
    null,
    42,
    { command: "pnpm test" },
    "node --test --watch test/Display.test.ts",
    "node --test -r ./hook.js test/Display.test.ts",
    "node --test ~/Display.test.ts",
    "node --test C:\\repo\\test\\Display.test.ts",
    "node --test file:///repo/test/Display.test.ts",
    "node --test ../test/Display.test.ts",
    "node --test ./test/Display.test.ts",
    "node --test test//Display.test.ts",
    "node --test test/Display.test.ts;echo",
    "node --test test/Display.test.ts\n",
    "node --test test/Display.test.ts test/Checks.test.ts",
    "node --test test/Display.ts",
    "node --test test/Display.test.json",
  ])
    assert.equal(
      recognizedCheck(rejected, false),
      undefined,
      JSON.stringify(rejected),
    );
});
