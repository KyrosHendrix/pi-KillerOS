import assert from "node:assert/strict";
import { safeTerminalText } from "../src/safe-terminal-text.ts";
import { test } from "./support/EffectTest.ts";

test("tabs become spaces while terminal controls disappear", function* () {
  for (const [value, expected] of [
    ["Build\tthe fix", "Build the fix"],
    ["one\r\n\ttwo", "one\n two"],
    ["\u001b[31mred\u001b[0m\ttext", "red text"],
    ["a\u0000b\u0007c\u009Bd\u202Ee", "abcde"],
    ["plain text", "plain text"],
  ] as const)
    assert.equal(safeTerminalText(value), expected);
});
