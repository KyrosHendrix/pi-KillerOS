import assert from "node:assert/strict";
import { errorMessage, hasErrorCode, reportError } from "../src/errors.ts";
import { test } from "./support/EffectTest.ts";

test("hasErrorCode matches only objects with the exact code", () => {
  assert.equal(hasErrorCode({ code: "ENOENT" }, "ENOENT"), true);
  assert.equal(hasErrorCode({ code: "EPERM" }, "ENOENT"), false);
  assert.equal(hasErrorCode({}, "ENOENT"), false);
  assert.equal(hasErrorCode(null, "ENOENT"), false);
  assert.equal(hasErrorCode("ENOENT", "ENOENT"), false);
});

test("errorMessage sanitizes errors and survives unstringifiable values", () => {
  assert.equal(
    errorMessage(new Error("\x1b[31mbad\x1b[0m\tinput")),
    "bad input",
  );
  assert.equal(errorMessage("plain failure"), "plain failure");
  assert.equal(errorMessage(42), "42");
  assert.equal(errorMessage(null), "null");
  assert.equal(errorMessage(undefined), "undefined");
  assert.equal(errorMessage(Symbol("tag")), "Symbol(tag)");

  const nullProto = Object.create(null) as Record<string, unknown>;
  nullProto.code = "EFAIL";
  assert.equal(errorMessage(nullProto), "Unknown error");

  const throwingToString = {
    toString() {
      throw new Error("boom");
    },
  };
  assert.equal(errorMessage(throwingToString), "Unknown error");

  const brokenError = new Error("ignored");
  Object.defineProperty(brokenError, "message", {
    get() {
      throw new Error("getter boom");
    },
  });
  assert.equal(errorMessage(brokenError), "Unknown error");
});

test("reportError notifies area and sanitized error message", () => {
  const notices: Array<[string, string | undefined]> = [];
  const ctx = {
    ui: {
      notify(message: string, level?: string) {
        notices.push([message, level]);
      },
    },
  } as Parameters<typeof reportError>[0];
  reportError(ctx, "Save failed", new Error("\x1b[31mdisk full\x1b[0m"));
  assert.deepEqual(notices, [["Save failed: disk full", "error"]]);
});
