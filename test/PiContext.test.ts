import assert from "node:assert/strict";
import * as Effect from "effect/Effect";
import {
  attemptEffect,
  entryUsage,
  isAutomationMode,
  lastAssistantMessage,
  readContextUsage,
} from "../src/pi-context.ts";
import { test } from "./support/EffectTest.ts";

const sampleUsage = {
  input: 10,
  output: 5,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 15,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 },
};

test("isAutomationMode enables only tui and rpc modes", () => {
  assert.equal(isAutomationMode({ mode: "tui" }), true);
  assert.equal(isAutomationMode({ mode: "rpc" }), true);
  assert.equal(isAutomationMode({ mode: "print" }), false);
  assert.equal(isAutomationMode({ mode: "json" }), false);
});

test("attemptEffect and readContextUsage return fallbacks when callbacks throw", () => {
  assert.equal(Effect.runSync(attemptEffect(() => "ok", "fallback")), "ok");
  assert.equal(
    Effect.runSync(
      attemptEffect(() => {
        throw new Error("boom");
      }, "fallback"),
    ),
    "fallback",
  );
  assert.deepEqual(
    readContextUsage({
      getContextUsage: () => ({
        tokens: 100,
        contextWindow: 1_000,
        percent: 10,
      }),
    }),
    { tokens: 100, contextWindow: 1_000, percent: 10 },
  );
  assert.equal(
    readContextUsage({
      getContextUsage: () => {
        throw new Error("unavailable");
      },
    }),
    undefined,
  );
});

test("entryUsage extracts usage only from supported session entry types", () => {
  const entry = (value: unknown) => value as Parameters<typeof entryUsage>[0];
  assert.deepEqual(
    entryUsage(
      entry({
        type: "message",
        message: { role: "assistant", usage: sampleUsage },
      }),
    ),
    sampleUsage,
  );
  assert.deepEqual(
    entryUsage(
      entry({
        type: "message",
        message: { role: "toolResult", usage: sampleUsage },
      }),
    ),
    sampleUsage,
  );
  assert.equal(
    entryUsage(
      entry({ type: "message", message: { role: "user", usage: sampleUsage } }),
    ),
    undefined,
  );
  assert.deepEqual(
    entryUsage(entry({ type: "compaction", usage: sampleUsage })),
    sampleUsage,
  );
  assert.deepEqual(
    entryUsage(entry({ type: "branch_summary", usage: sampleUsage })),
    sampleUsage,
  );
  assert.deepEqual(
    entryUsage(entry({ type: "usage", usage: sampleUsage })),
    sampleUsage,
  );
  assert.equal(entryUsage(entry({ type: "custom" })), undefined);
});

test("lastAssistantMessage scans backward and skips non-assistant messages", () => {
  assert.equal(lastAssistantMessage([]), undefined);
  assert.equal(
    lastAssistantMessage([{ role: "user" }, { role: "toolResult" }]),
    undefined,
  );
  const first = { role: "assistant" as const, id: 1 };
  const second = { role: "assistant" as const, id: 2 };
  assert.equal(
    lastAssistantMessage([
      first,
      { role: "toolResult" },
      second,
      { role: "user" },
    ]),
    second,
  );
});
