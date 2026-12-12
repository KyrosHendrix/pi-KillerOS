import type {
  ExtensionContext,
  ThemeColor,
} from "@earendil-works/pi-coding-agent";
import {
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { Effect, Schema } from "effect";
import { safeTerminalText } from "./safe-terminal-text.ts";

export interface DisplayOption {
  label: string;
  answer: string;
  description?: string;
  preview?: string;
  originalIndex: number;
}

type QuestionSelection =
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

const CUSTOM_INPUT_MAX_CHARACTERS = 4_000;
const SELECTOR_CHROME_AND_PAGING_ROWS = 13;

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

function inputCharacterCount(value: string): number {
  return [...value].length;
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

type Choice<T> = { label: string; value: T };
type DialogSize = { width: number; rows: number };
type MainAction =
  | { kind: "option"; option: DisplayOption }
  | { kind: "custom" }
  | { kind: "submit" }
  | { kind: "actions" };
type MoreAction =
  | "filter"
  | "clear"
  | "history"
  | "remove"
  | "review"
  | "question";

export class QuestionUiError extends Schema.TaggedError<QuestionUiError>()(
  "QuestionUiError",
  {
    cause: Schema.Defect(),
  },
) {}

class QuestionAbortedError extends Schema.TaggedError<QuestionAbortedError>()(
  "QuestionAbortedError",
  {},
) {}

function dialogSize(): DialogSize {
  return {
    width: Math.max(1, (process.stdout.columns || 80) - 6),
    rows: process.stdout.rows || 24,
  };
}

export interface QuestionUiConfig {
  ctx: ExtensionContext;
  signal: AbortSignal;
  question: string;
  options: DisplayOption[];
  mode: "single" | "multiple";
  minSelections: number;
  maxSelections: number;
  customInputHistory: readonly string[];
  rememberCustomInput: (value: string) => boolean;
}

export const openQuestionUiEffect = Effect.fn("question-ui.openQuestionUi")(
  function* (
    config: QuestionUiConfig,
  ): Effect.fn.Return<
    QuestionSelection,
    QuestionUiError | QuestionAbortedError
  > {
    const {
      ctx,
      signal,
      question,
      options,
      mode,
      minSelections,
      maxSelections,
      customInputHistory,
      rememberCustomInput,
    } = config;
    const selected = new Set<number>();
    let customAnswer: string | undefined;
    let filter = "";
    const checkAbort = Effect.fnUntraced(function* (): Effect.fn.Return<
      void,
      QuestionAbortedError
    > {
      if (signal.aborted) return yield* new QuestionAbortedError();
    });
    const count = (): number =>
      selected.size + (customAnswer === undefined ? 0 : 1);
    const notifyMaximum = (): void =>
      ctx.ui.notify(
        `Select at most ${maxSelections} answer${maxSelections === 1 ? "" : "s"}`,
        "error",
      );

    const selectUntilResize = Effect.fnUntraced(function* (
      request: (
        stepSignal: AbortSignal,
      ) => Effect.Effect<string | undefined, QuestionUiError>,
    ): Effect.fn.Return<
      { kind: "resize" } | { kind: "result"; value: string | undefined },
      QuestionUiError | QuestionAbortedError
    > {
      yield* checkAbort();
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const resize = yield* Effect.acquireRelease(
            Effect.sync(() => {
              const controller = new AbortController();
              const onResize = (): void => {
                controller.abort();
              };
              process.stdout.on("resize", onResize);
              return { controller, onResize };
            }),
            (resource) =>
              Effect.sync(() => {
                process.stdout.off("resize", resource.onResize);
              }),
          );
          const value = yield* request(
            AbortSignal.any([signal, resize.controller.signal]),
          );
          yield* checkAbort();
          return resize.controller.signal.aborted
            ? { kind: "resize" as const }
            : { kind: "result" as const, value };
        }),
      );
    });

    const choose = Effect.fnUntraced(function* <T>(
      title: string | ((size: DialogSize) => string),
      entries: Choice<T>[],
    ): Effect.fn.Return<T | undefined, QuestionUiError | QuestionAbortedError> {
      let start = 0;
      while (true) {
        const size = dialogSize();
        const text =
          typeof title === "string"
            ? title
                .split("\n")
                .slice(0, 2)
                .map((line) => truncateToWidth(oneLine(line), size.width, "…"))
                .join("\n")
            : title(size);
        const capacity = Math.max(
          1,
          size.rows - SELECTOR_CHROME_AND_PAGING_ROWS - text.split("\n").length,
        );
        start = Math.min(start, Math.max(0, entries.length - 1));
        const page = entries.slice(start, start + capacity);
        const labels = page.map((entry, index) =>
          truncateToWidth(
            `${start + index + 1}. ${oneLine(entry.label)}`,
            size.width,
            "…",
          ),
        );
        const next = "Next choices";
        const previous = "Previous choices";
        const offered = [
          ...labels,
          ...(start + capacity < entries.length ? [next] : []),
          ...(start > 0 ? [previous] : []),
        ];
        const response = yield* selectUntilResize((stepSignal) =>
          Effect.tryPromise({
            try: () => ctx.ui.select(text, offered, { signal: stepSignal }),
            catch: (cause) => new QuestionUiError({ cause }),
          }),
        );
        yield* checkAbort();
        if (response.kind === "resize") continue;
        if (response.value === undefined) return undefined;
        if (response.value === next && offered.includes(next)) {
          start += capacity;
          continue;
        }
        if (response.value === previous && offered.includes(previous)) {
          start = Math.max(0, start - capacity);
          continue;
        }
        const index = labels.indexOf(response.value);
        const entry = page[index];
        if (!entry)
          return yield* new QuestionUiError({
            cause: new Error(
              "Native question selection does not match an offered choice",
            ),
          });
        return entry.value;
      }
    });

    const input = Effect.fnUntraced(function* (
      title: string,
      placeholder: string = "",
    ): Effect.fn.Return<
      string | undefined,
      QuestionUiError | QuestionAbortedError
    > {
      yield* checkAbort();
      const size = dialogSize();
      const value = yield* Effect.tryPromise({
        try: () =>
          ctx.ui.input(
            truncateToWidth(title, size.width, "…"),
            truncateToWidth(oneLine(placeholder), size.width, "…"),
            { signal },
          ),
        catch: (cause) => new QuestionUiError({ cause }),
      });
      yield* checkAbort();
      return value;
    });

    const review = Effect.fnUntraced(function* (
      content: string,
    ): Effect.fn.Return<void, QuestionUiError | QuestionAbortedError> {
      let page = 0;
      let pages = 1;
      while (true) {
        const action = yield* choose<"next" | "previous" | "back">(
          (size) => {
            const lines = wrapTextWithAnsi(content, size.width);
            const capacity = Math.max(1, size.rows - 18);
            pages = Math.max(1, Math.ceil(lines.length / capacity));
            page = Math.min(page, pages - 1);
            return [
              `Review ${page + 1}/${pages}`,
              ...lines.slice(page * capacity, (page + 1) * capacity),
            ].join("\n");
          },
          [
            { label: "Next page", value: "next" satisfies "next" },
            { label: "Previous page", value: "previous" satisfies "previous" },
            { label: "Back", value: "back" satisfies "back" },
          ],
        );
        if (action === undefined || action === "back") return;
        if (action === "next") page = Math.min(page + 1, pages - 1);
        else page = Math.max(0, page - 1);
      }
    });

    const acceptCustom = Effect.fnUntraced(function* (
      raw: string,
    ): Effect.fn.Return<QuestionSelection | undefined, QuestionAbortedError> {
      yield* checkAbort();
      const answer = safeTerminalText(raw).trim();
      if (!answer) {
        ctx.ui.notify("Enter a nonempty custom answer", "error");
        return undefined;
      }
      if (inputCharacterCount(raw.trim()) > CUSTOM_INPUT_MAX_CHARACTERS) {
        ctx.ui.notify(
          `Custom answers are limited to ${CUSTOM_INPUT_MAX_CHARACTERS.toLocaleString()} characters`,
          "error",
        );
        return undefined;
      }
      if (
        mode === "multiple" &&
        customAnswer === undefined &&
        count() >= maxSelections
      ) {
        notifyMaximum();
        return undefined;
      }
      if (!rememberCustomInput(answer)) {
        ctx.ui.notify(
          `Custom answer history is limited to ${CUSTOM_INPUT_HISTORY_BYTES} bytes`,
          "error",
        );
        return undefined;
      }
      if (mode === "single") return { kind: "custom", answer };
      customAnswer = answer;
      return undefined;
    });

    while (true) {
      yield* checkAbort();
      const query = filter.trim().toLowerCase();
      const visible = options.filter(
        (option) =>
          !query ||
          option.label.toLowerCase().includes(query) ||
          option.description?.toLowerCase().includes(query),
      );
      const entries: Choice<MainAction>[] = visible.map((option) => ({
        label: `${mode === "multiple" ? (selected.has(option.originalIndex) ? "[x] " : "[ ] ") : ""}${option.label}${option.description ? ` · ${oneLine(option.description)}` : ""}`,
        value: { kind: "option", option },
      }));
      if (mode === "multiple")
        entries.push({ label: "Submit answers", value: { kind: "submit" } });
      entries.push(
        {
          label:
            customAnswer === undefined ? "Custom answer" : "Edit custom answer",
          value: { kind: "custom" },
        },
        { label: "More actions", value: { kind: "actions" } },
      );
      const summary =
        mode === "multiple"
          ? `Selected ${count()} · choose ${minSelections}–${maxSelections}`
          : "Choose one answer";
      const action = yield* choose(
        `${summary}${filter ? " · filtered" : ""}\n${question}`,
        entries,
      );
      yield* checkAbort();
      if (action === undefined) return { kind: "cancelled" };
      switch (action.kind) {
        case "option":
          if (mode === "single")
            return {
              kind: "selected",
              answer: action.option.answer,
              originalIndex: action.option.originalIndex,
            };
          if (selected.has(action.option.originalIndex))
            selected.delete(action.option.originalIndex);
          else if (count() >= maxSelections) notifyMaximum();
          else selected.add(action.option.originalIndex);
          break;
        case "submit": {
          if (count() < minSelections) {
            ctx.ui.notify(
              `Select at least ${minSelections} answer${minSelections === 1 ? "" : "s"}`,
              "error",
            );
            break;
          }
          const ordered = options.filter((option) =>
            selected.has(option.originalIndex),
          );
          return {
            kind: "multiple",
            answers: [
              ...ordered.map((option) => option.answer),
              ...(customAnswer === undefined ? [] : [customAnswer]),
            ],
            selectedIndices: ordered.map((option) => option.originalIndex),
            ...(customAnswer === undefined ? {} : { customAnswer }),
          };
        }
        case "custom": {
          const raw = yield* input("Custom answer", customAnswer);
          if (raw !== undefined) {
            const result = yield* acceptCustom(raw);
            if (result) return result;
          }
          break;
        }
        case "actions": {
          const more: Choice<MoreAction>[] = [
            { label: "Filter options", value: "filter" satisfies MoreAction },
            {
              label: "Review question",
              value: "question" satisfies MoreAction,
            },
            {
              label: "Review option details",
              value: "review" satisfies MoreAction,
            },
          ];
          if (filter) more.push({ label: "Clear filter", value: "clear" });
          if (customInputHistory.length > 0)
            more.push({ label: "Recent answers", value: "history" });
          if (customAnswer !== undefined)
            more.push({ label: "Remove custom answer", value: "remove" });
          const extra = yield* choose("More actions", more);
          yield* checkAbort();
          switch (extra) {
            case undefined:
              break;
            case "clear":
              filter = "";
              break;
            case "remove":
              customAnswer = undefined;
              break;
            case "question":
              yield* review(question);
              break;
            case "review": {
              const option = yield* choose(
                "Review option details",
                options.map((option) => ({
                  label: option.label,
                  value: option,
                })),
              );
              if (option)
                yield* review(
                  [option.label, option.description, option.preview]
                    .filter((value) => value !== undefined)
                    .join("\n\n"),
                );
              break;
            }
            case "filter": {
              const raw = yield* input("Filter options", filter);
              yield* checkAbort();
              if (raw !== undefined) {
                if (
                  inputCharacterCount(raw) > FILTER_QUERY_MAX_CHARACTERS ||
                  Buffer.byteLength(raw, "utf8") > FILTER_QUERY_MAX_BYTES
                )
                  ctx.ui.notify(
                    `Question filters are limited to ${FILTER_QUERY_MAX_CHARACTERS.toLocaleString()} characters and ${FILTER_QUERY_MAX_BYTES.toLocaleString()} bytes`,
                    "error",
                  );
                else filter = safeTerminalText(raw);
              }
              break;
            }
            case "history": {
              const answer = yield* choose(
                "Recent answers",
                [...customInputHistory]
                  .reverse()
                  .map((answer) => ({ label: answer, value: answer })),
              );
              if (answer !== undefined) {
                const result = yield* acceptCustom(answer);
                if (result) return result;
              }
              break;
            }
            default: {
              const exhaustive: never = extra;
              return exhaustive;
            }
          }
          break;
        }
        default: {
          const exhaustive: never = action;
          return exhaustive;
        }
      }
    }
  },
  Effect.catchTag("QuestionAbortedError", () =>
    Effect.succeed<QuestionSelection>({ kind: "aborted" }),
  ),
);

export function openQuestionUi(
  config: QuestionUiConfig,
): Promise<QuestionSelection> {
  return Effect.runPromise(
    openQuestionUiEffect(config).pipe(
      Effect.catchTag("QuestionUiError", (error) => Effect.die(error.cause)),
    ),
  );
}
