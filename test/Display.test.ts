import assert from "node:assert/strict";
import {
  formatCwd,
  formatTime,
  formatTokens,
  modelDisplayName,
} from "../src/display.ts";
import { test } from "./support/EffectTest.ts";

test("Time formatting preserves seconds across unit boundaries", () => {
  for (const [milliseconds, expected] of [
    [-1, "0s"],
    [0, "0s"],
    [999, "0s"],
    [1_000, "1s"],
    [59_999, "59s"],
    [60_000, "1m 00s"],
    [65_000, "1m 05s"],
    [3_599_999, "59m 59s"],
    [3_600_000, "1h 00m 00s"],
    [3_725_000, "1h 02m 05s"],
    [90_061_000, "25h 01m 01s"],
    [NaN, "0s"],
    [Infinity, "0s"],
  ] as const)
    assert.equal(formatTime(milliseconds), expected);
});

test("Token counts clamp invalid values and round at unit boundaries", () => {
  for (const [tokens, expected] of [
    [-Number.MAX_VALUE, "0"],
    [NaN, "0"],
    [Infinity, "0"],
    [-Infinity, "0"],
    [999, "999"],
    [999.6, "1k"],
    [1_250, "1.3k"],
    [99_949, "99.9k"],
    [123_456, "123k"],
    [999_999, "1M"],
    [1_250_000, "1.3M"],
    [12_345_678, "12M"],
  ] as const)
    assert.equal(formatTokens(tokens), expected);
});

test("Directories below the user folder start with a tilde in any case and separator", (t) => {
  const { HOME, USERPROFILE } = process.env;
  t.after(() => {
    for (const [key, value] of Object.entries({ HOME, USERPROFILE }))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  });
  delete process.env.HOME;
  process.env.USERPROFILE = "C:\\Users\\KILLER\\";
  for (const [directory, expected] of [
    ["c:\\users\\killer", "~"],
    ["c:\\users\\killer\\", "~"],
    ["c:\\users\\killer\\project", "~\\project"],
    ["C:/Users/killer/project", "C:/Users/killer/project"],
    ["C:\\Users\\killer/project", "~/project"],
    ["C:\\Users\\killer2\\project", "C:\\Users\\killer2\\project"],
    ["D:\\work\x1b[2J\nspoof", "D:\\workspoof"],
  ] as const)
    assert.equal(formatCwd(directory), expected);
});

test("Model names use the safe lowercase id before the name", () => {
  assert.equal(
    modelDisplayName({ id: " GPT\x1b[2J-5\n", name: "Name" }),
    "gpt-5",
  );
  assert.equal(modelDisplayName({ id: "\n", name: "My Model" }), "my model");
  assert.equal(modelDisplayName({}), "");
});
