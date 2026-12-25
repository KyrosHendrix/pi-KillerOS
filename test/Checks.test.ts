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
