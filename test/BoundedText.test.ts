import assert from "node:assert/strict";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { BoundedText } from "../src/bounded-text.ts";
import { test } from "./support/EffectTest.ts";

const numbered = Array.from({ length: 20 }, (_, index) => `line ${index + 1}`);
const sources = [
  "long ".repeat(100),
  "中",
  "中日文".repeat(30),
  "😀👩‍💻".repeat(20),
  "e\u0301".repeat(100),
  "中\n😀\ne\u0301\n".repeat(10),
  numbered.join("\n"),
];
const rows = (text: string, width: number, maxRows?: number): string[] =>
  new BoundedText(text, maxRows)
    .render(width)
    .map((row) => stripTerminalSequences(row).trimEnd());

test("Collapsed and expanded Unicode transcript text fits boundary terminal widths", () => {
  for (const source of sources)
    for (const width of [0, 1, 2, 3, 20, 38, 78])
      for (const maxRows of [undefined, 1, 2]) {
        const rendered = new BoundedText(source, maxRows).render(width);
        assert.ok(rendered.every((row) => visibleWidth(row) <= width));
        assert.ok(rendered.length <= (maxRows ?? Infinity));
      }
});

test("Expanded text keeps every character and collapsed text ends with an ellipsis", () => {
  const compact = (text: string): string => text.replace(/\s/gu, "");
  for (const source of sources)
    assert.equal(compact(rows(source, 78).join("")), compact(source));
  assert.deepEqual(rows(numbered.join("\n"), 20), numbered);
  assert.match(rows(numbered.join("\n"), 20, 1).join("\n"), /^line 1 +…$/u);
  assert.match(
    rows(numbered.join("\n"), 20, 2).join("\n"),
    /^line 1\nline 2 +…$/u,
  );
  assert.deepEqual(rows("中", 20, 1), ["中"]);
});
