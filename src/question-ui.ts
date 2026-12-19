import type { ThemeColor } from "@earendil-works/pi-coding-agent";
import {
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";

export interface DisplayOption {
  label: string;
  answer: string;
  description?: string;
  preview?: string;
  originalIndex: number;
}

export type QuestionSelection =
  | { kind: "selected"; answer: string; originalIndex: number }
  | { kind: "custom"; answer: string }
  | {
      kind: "multiple";
      answers: string[];
      selectedIndices: number[];
      customAnswer?: string;
    }
  | { kind: "cancelled" }
  | { kind: "aborted" };

export const CUSTOM_INPUT_HISTORY_LIMIT = 100;
export const CUSTOM_INPUT_HISTORY_BYTES = 64 * 1024;
export const FILTER_QUERY_MAX_CHARACTERS = 4_000;
export const FILTER_QUERY_MAX_BYTES = 16_000;

export function createCustomInputHistory() {
  const entries: string[] = [];
  const view: readonly string[] = entries;
  let bytes = 0;
  return {
    entries: view,
    remember: (value: string): boolean => {
      const size = Buffer.byteLength(value, "utf8");
      if (size > CUSTOM_INPUT_HISTORY_BYTES) return false;
      const existingIndex = entries.indexOf(value);
      if (existingIndex >= 0) {
        entries.splice(existingIndex, 1);
        bytes -= size;
      }
      while (
        entries.length >= CUSTOM_INPUT_HISTORY_LIMIT ||
        bytes + size > CUSTOM_INPUT_HISTORY_BYTES
      ) {
        const removed = entries.shift();
        if (removed !== undefined) bytes -= Buffer.byteLength(removed, "utf8");
      }
      entries.push(value);
      bytes += size;
      return true;
    },
    clear: (): void => {
      entries.length = 0;
      bytes = 0;
    },
  };
}

export function oneLine(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}

function compactMultipleAnswers(
  answers: readonly string[],
  width: number,
): string {
  const prefix = "✓ ";
  if (answers.length === 0)
    return truncateToWidth(prefix + "No answers", width, "…");
  const visible: string[] = [];
  for (const [index, answer] of answers.entries()) {
    const remaining = answers.length - index - 1;
    const candidate = [...visible, oneLine(answer)].join(", ");
    const suffix = remaining > 0 ? `, +${remaining} more` : "";
    if (visibleWidth(prefix + candidate + suffix) > width) break;
    visible.push(oneLine(answer));
  }
  if (visible.length === answers.length) return prefix + visible.join(", ");
  const hidden = answers.length - visible.length;
  if (visible.length === 0)
    return truncateToWidth(`${prefix}+${hidden} more`, width, "…");
  return truncateToWidth(
    `${prefix}${visible.join(", ")}, +${hidden} more`,
    width,
    "…",
  );
}

export class MultipleResultText {
  private readonly answers: readonly string[];
  private readonly expanded: boolean;
  private readonly customAnswer: string | undefined;
  private readonly color: (name: ThemeColor, text: string) => string;

  constructor(
    answers: readonly string[],
    expanded: boolean,
    customAnswer: string | undefined,
    color: (name: ThemeColor, text: string) => string,
  ) {
    this.answers = answers;
    this.expanded = expanded;
    this.customAnswer = customAnswer;
    this.color = color;
  }

  render(width: number): string[] {
    if (width <= 0) return [];
    if (!this.expanded)
      return [
        this.color("accent", compactMultipleAnswers(this.answers, width)),
      ];
    return this.answers.flatMap((answer) =>
      wrapTextWithAnsi(
        `${this.color("success", "✓ ")}${answer === this.customAnswer ? this.color("muted", "(wrote) ") : ""}${this.color("accent", answer)}`,
        width,
      ),
    );
  }

  invalidate(): void {}
}
