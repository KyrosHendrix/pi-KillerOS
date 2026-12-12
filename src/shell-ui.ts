import { readFileSync } from "node:fs";
import {
  CustomEditor,
  VERSION as PI_VERSION,
  type ExtensionAPI,
  type ExtensionContext,
  type KeybindingsManager,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import {
  CURSOR_MARKER,
  stripTerminalSequences,
  truncateToWidth,
  wrapTextWithAnsi,
  type EditorTheme,
  type TUI,
} from "@earendil-works/pi-tui";
import { Effect, Fiber, Option, Schema } from "effect";
import {
  colorDirectory,
  formatCwd,
  modelDisplayName,
  padRight,
} from "./display.ts";
import {
  findSlashCommandTokens,
  type SlashCommandResolver,
} from "./commands.ts";
import { reportErrorEffect } from "./errors.ts";
import { resolveGitBranchEffect } from "./passive-git-status.ts";

class PackageVersionReadError extends Schema.TaggedError<PackageVersionReadError>()(
  "PackageVersionReadError",
  {
    cause: Schema.Defect(),
  },
) {}

class ShellUiInitializationError extends Schema.TaggedError<ShellUiInitializationError>()(
  "ShellUiInitializationError",
  {
    cause: Schema.Defect(),
  },
) {}

const PackageVersion = Schema.Struct({
  version: Schema.String,
});

const readPackageVersionEffect = Effect.fn("shell-ui.readPackageVersion")(
  function* (
    path: string | URL,
  ): Effect.fn.Return<string | undefined, PackageVersionReadError> {
    const parsed: unknown = yield* Effect.try({
      try: (): unknown => JSON.parse(readFileSync(path, "utf8")),
      catch: (cause) => new PackageVersionReadError({ cause }),
    });
    return Option.getOrUndefined(
      Option.map(
        Schema.decodeUnknownOption(PackageVersion)(parsed),
        (value) => value.version,
      ),
    );
  },
  Effect.catchTag("PackageVersionReadError", () =>
    Effect.succeed<string | undefined>(undefined),
  ),
);

const KILLEROS_VERSION = Effect.runSync(
  readPackageVersionEffect(new URL("../package.json", import.meta.url)),
);

const STARTUP_TIPS = [
  "Press Shift+Enter to insert a line break without sending.",
  "Run /thinking to tune the model's reasoning depth.",
  "Type / to browse every command available in this session.",
  "Run /notification to enable a terminal bell when work settles.",
  "Run /goal <objective> to keep long-running work moving across turns.",
  "Run /handoff [focus] to continue work in a fresh linked session.",
  "Run /codex-fast to toggle priority requests for Codex models.",
  "Run /new to start a fresh session.",
  "Ask the agent to show a short choice list when you need to decide.",
] as const;

const EDITOR_SUGGESTIONS = [
  'Try "how does <filepath> work?"',
  'Try "find edge cases in <filepath>"',
  'Try "simplify <filepath> without changing behavior"',
  'Try "write tests for <filepath>"',
  'Try "trace this failure to its first bad state"',
  'Try "review this diff against <spec>"',
  'Try "explain why this test fails"',
  'Try "find the smallest safe fix for <issue>"',
  'Try "map the data flow through <feature>"',
  'Try "draft an implementation plan for <feature>"',
] as const;

function shuffledDeck(values: readonly string[]): string[] {
  const deck = [...values];
  for (let index = deck.length - 1; index > 0; index -= 1) {
    const swapIndex = Math.floor(Math.random() * (index + 1));
    const current = deck[index];
    const swap = deck[swapIndex];
    if (current === undefined || swap === undefined) continue;
    deck[index] = swap;
    deck[swapIndex] = current;
  }
  return deck;
}

let tipDeck: string[] = [];
let editorSuggestionDeck: string[] = [];

function nextStartupTip(): string {
  if (tipDeck.length === 0) tipDeck = shuffledDeck(STARTUP_TIPS);
  return tipDeck.pop() ?? STARTUP_TIPS[0];
}

function nextEditorSuggestion(): string {
  if (editorSuggestionDeck.length === 0)
    editorSuggestionDeck = shuffledDeck(EDITOR_SUGGESTIONS);
  return editorSuggestionDeck.pop() ?? EDITOR_SUGGESTIONS[0];
}

const MASTHEAD_MARK = ["██████", "▓▓▓▓▓▓", "░░░░░░"];
const MASTHEAD_GAP = "   ";

class PiStartupHeader {
  private readonly pi: ExtensionAPI;
  private readonly ctx: ExtensionContext;
  private readonly tip: string;
  private readonly tui: TUI;
  private readonly refreshTitle: (ctx: ExtensionContext) => void;
  private readonly branchFiber: Fiber.Fiber<void>;
  private branch: string | undefined;
  private disposed = false;

  constructor(
    pi: ExtensionAPI,
    ctx: ExtensionContext,
    tip: string,
    tui: TUI,
    refreshTitle: (ctx: ExtensionContext) => void,
  ) {
    this.pi = pi;
    this.ctx = ctx;
    this.tip = tip;
    this.tui = tui;
    this.refreshTitle = refreshTitle;
    this.branchFiber = Effect.runFork(this.loadBranch());
  }

  private loadBranch(): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      const branch = yield* Effect.suspend(() =>
        resolveGitBranchEffect(this.ctx.cwd, this.ctx.isProjectTrusted()),
      ).pipe(
        Effect.catchCause(() => Effect.succeed<string | undefined>(undefined)),
      );
      if (this.disposed) return;
      this.branch = branch;
      this.tui.requestRender();
    });
  }

  private tipLines(width: number, theme: Theme): string[] {
    const text = theme.italic(
      `${theme.fg("text", theme.bold("Tip:"))}${theme.fg("dim", ` ${this.tip}`)}`,
    );
    return wrapTextWithAnsi(text, width);
  }

  render(width: number): string[] {
    if (!this.disposed) this.refreshTitle(this.ctx);
    if (width <= 0) return [];
    const theme = this.ctx.ui.theme;
    if (width < 28)
      return [
        truncateToWidth(theme.fg("text", theme.bold("KillerOS")), width, ""),
      ];

    const textWidth = Math.max(
      0,
      width - MASTHEAD_MARK[0].length - MASTHEAD_GAP.length,
    );
    const identity = `${theme.fg("text", "Pi")}${theme.fg("dim", ` ${PI_VERSION} | `)}${theme.fg("text", "KillerOS")}${KILLEROS_VERSION ? theme.fg("dim", ` ${KILLEROS_VERSION}`) : ""}`;
    const thinkingLevel = this.pi.getThinkingLevel();
    const reasoning =
      this.ctx.model?.reasoning === false ? "no reasoning" : thinkingLevel;
    const modelName = this.ctx.model
      ? modelDisplayName(this.ctx.model) || "unknown model"
      : "no model";
    const agent = `${theme.fg("dim", "model: ")}${theme.fg("text", `${modelName} ${reasoning}`)}`;
    const directory = formatCwd(this.ctx.cwd);
    const repository = `${theme.fg("dim", "directory: ")}${theme.fg("text", directory)}${this.branch ? ` ${colorDirectory(this.branch)}` : ""}`;
    const rows = [identity, agent, repository].map(
      (text, index) =>
        `${theme.fg("accent", MASTHEAD_MARK[index] ?? "")}${MASTHEAD_GAP}${truncateToWidth(text, textWidth, "…")}`,
    );
    return [...rows, "", ...this.tipLines(width, theme)];
  }

  invalidate(): void {}
  dispose(): void {
    this.disposed = true;
    void Effect.runFork(Fiber.interrupt(this.branchFiber));
  }
}

function stripAnsi(text: string): string {
  return stripTerminalSequences(text).trim();
}

function isBorderLine(line: string): boolean {
  const unstyled = stripAnsi(line);
  return (
    /^[─━═]+$/.test(unstyled) ||
    /^───\s*[↓↑]/.test(unstyled) ||
    /^─{3,}/.test(unstyled)
  );
}

function isScrolledTopBorder(line: string): boolean {
  const unstyled = stripAnsi(line);
  return unstyled.includes("↑");
}

interface RenderChunk {
  text: string;
  plainStart: number;
  isAnsi: boolean;
}

function extractTerminalSequence(
  text: string,
  position: number,
): { code: string; length: number } | undefined {
  if (text[position] !== "\x1B") return undefined;
  const next = text[position + 1];
  if (next === "[") {
    let end = position + 2;
    while (end < text.length && !/[\x40-\x7E]/u.test(text[end] ?? "")) end += 1;
    if (end < text.length)
      return {
        code: text.slice(position, end + 1),
        length: end + 1 - position,
      };
    return undefined;
  }
  if (next === "]" || next === "_") {
    let end = position + 2;
    while (end < text.length) {
      if (text[end] === "\x07")
        return {
          code: text.slice(position, end + 1),
          length: end + 1 - position,
        };
      if (text[end] === "\x1B" && text[end + 1] === "\\") {
        return {
          code: text.slice(position, end + 2),
          length: end + 2 - position,
        };
      }
      end += 1;
    }
    return undefined;
  }
  if (next !== undefined)
    return { code: text.slice(position, position + 2), length: 2 };
  return undefined;
}

function highlightSlashCommands(
  line: string,
  isValidCommand: (name: string) => boolean,
  styleCommand: (token: string) => string,
): string {
  const chunks: RenderChunk[] = [];
  let plain = "";
  let index = 0;
  while (index < line.length) {
    const ansi = extractTerminalSequence(line, index);
    if (ansi) {
      chunks.push({ text: ansi.code, plainStart: plain.length, isAnsi: true });
      index += ansi.length;
      continue;
    }

    const start = index;
    const plainStart = plain.length;
    while (index < line.length && !extractTerminalSequence(line, index)) {
      plain += line[index] ?? "";
      index += 1;
    }
    chunks.push({
      text: line.slice(start, index),
      plainStart,
      isAnsi: false,
    });
  }

  const tokens = findSlashCommandTokens(plain).filter((token) =>
    isValidCommand(token.name),
  );
  if (tokens.length === 0) return line;

  return chunks
    .map((chunk) => {
      if (chunk.isAnsi) return chunk.text;
      let output = "";
      let offset = 0;
      while (offset < chunk.text.length) {
        const plainIndex = chunk.plainStart + offset;
        const token = tokens.find(
          ({ start, end }) => plainIndex >= start && plainIndex < end,
        );
        if (!token) {
          const nextTokenStart = tokens.find(
            ({ start }) => start > plainIndex,
          )?.start;
          const end =
            nextTokenStart === undefined
              ? chunk.text.length
              : Math.min(chunk.text.length, nextTokenStart - chunk.plainStart);
          output += chunk.text.slice(offset, end);
          offset = end;
          continue;
        }

        const tokenEnd = Math.min(
          chunk.text.length,
          token.end - chunk.plainStart,
        );
        output += styleCommand(chunk.text.slice(offset, tokenEnd));
        offset = tokenEnd;
      }
      return output;
    })
    .join("");
}

class PiCodeEditor extends CustomEditor {
  private readonly appKeybindings: KeybindingsManager;
  private readonly runtimeTheme: Theme;
  private readonly suggestion: string;
  private readonly commandResolver: SlashCommandResolver;

  constructor(
    tui: TUI,
    theme: EditorTheme,
    appKeybindings: KeybindingsManager,
    runtimeTheme: Theme,
    suggestion: string,
    commandResolver: SlashCommandResolver,
  ) {
    super(tui, theme, appKeybindings);
    this.appKeybindings = appKeybindings;
    this.runtimeTheme = runtimeTheme;
    this.suggestion = suggestion;
    this.commandResolver = commandResolver;
  }

  override handleInput(data: string): void {
    const isShiftEnter =
      data === "\x1B[13;2u" ||
      data === "\x1B[13;2~" ||
      data === "\x1B[27;2;13~" ||
      data === "\x1B\r" ||
      data === "\x1B\n" ||
      this.appKeybindings.matches(data, "tui.input.newLine");
    if (isShiftEnter) {
      this.insertTextAtCursor("\n");
      return;
    }
    super.handleInput(data);
  }

  override render(width: number): string[] {
    if (width <= 0) return [];
    const innerWidth = Math.max(1, width - 2);
    const lines = super.render(innerWidth);
    if (lines.length < 2)
      return ["", ...lines.map((line) => truncateToWidth(line, width, ""))];
    let bottomBorderIndex = lines.length - 1;
    for (let index = lines.length - 1; index >= 1; index -= 1) {
      if (isBorderLine(lines[index] ?? "")) {
        bottomBorderIndex = index;
        break;
      }
    }

    const dim = (text: string): string => this.runtimeTheme.fg("dim", text);
    const rendered: string[] = [];
    const top = stripAnsi(lines[0] ?? "");
    const isScrolledHeader = isScrolledTopBorder(lines[0] ?? "");
    if (isScrolledHeader) {
      const count = top.match(/↑\s*(\d+)/)?.[1] ?? "";
      rendered.push(truncateToWidth(dim(`  ↑ ${count} more`), width, ""));
    }

    for (let index = 1; index < bottomBorderIndex; index += 1) {
      const isPromptLine = index === 1 && !isScrolledHeader;
      const prefix = isPromptLine
        ? this.runtimeTheme.fg("text", "❯\u00A0")
        : "  ";
      let content = lines[index] ?? "";
      if (isPromptLine && this.getText() === "") {
        const first = this.suggestion.slice(0, 1);
        const rest = this.suggestion.slice(1);
        const cursorMarker = this.focused ? CURSOR_MARKER : "";
        content = `${cursorMarker}\x1B[7m${dim(first)}\x1B[27m${dim(rest)}`;
      }
      if (this.getText() !== "") {
        content = highlightSlashCommands(
          content,
          (name) => this.commandResolver.isValidCommand(name),
          (token) => this.runtimeTheme.fg("mdLink", token),
        );
      }
      rendered.push(`${prefix}${padRight(content, innerWidth)}`);
    }

    const bottom = stripAnsi(lines[bottomBorderIndex] ?? "");
    if (bottom.includes("↓")) {
      const count = bottom.match(/↓\s*(\d+)/)?.[1] ?? "";
      rendered.push(truncateToWidth(dim(`  ↓ ${count} more`), width, ""));
    }

    for (let index = bottomBorderIndex + 1; index < lines.length; index += 1) {
      rendered.push(`  ${padRight(lines[index] ?? "", innerWidth)}`);
    }
    return [
      this.runtimeTheme.fg("borderMuted", "─".repeat(width)),
      ...rendered.map((line) => truncateToWidth(line, width, "")),
    ];
  }
}

const ACTIVITY_FRAMES = [
  "⠋",
  "⠙",
  "⠹",
  "⠸",
  "⠼",
  "⠴",
  "⠦",
  "⠧",
  "⠇",
  "⠏",
] as const;
const ACTIVITY_FRAME_INTERVAL_MS = 80;

let killerosEditorFactory: ReturnType<
  ExtensionContext["ui"]["getEditorComponent"]
>;

export function registerShellUi(
  pi: ExtensionAPI,
  commandResolver: SlashCommandResolver,
  refreshTitle: (ctx: ExtensionContext) => void,
): void {
  let activeHeader: PiStartupHeader | undefined;

  const initializeShellUi = Effect.fnUntraced(function* (
    ctx: ExtensionContext,
  ): Effect.fn.Return<void> {
    if (ctx.mode !== "tui") return;
    yield* Effect.try({
      try: () => {
        ctx.ui.setTheme("killeros");
        const startupTip = nextStartupTip();
        ctx.ui.setHeader((tui) => {
          activeHeader?.dispose();
          activeHeader = new PiStartupHeader(
            pi,
            ctx,
            startupTip,
            tui,
            refreshTitle,
          );
          return activeHeader;
        });
        ctx.ui.setWorkingIndicator({
          frames: ACTIVITY_FRAMES.map((frame) =>
            ctx.ui.theme.fg("accent", frame),
          ),
          intervalMs: ACTIVITY_FRAME_INTERVAL_MS,
        });
        ctx.ui.setHiddenThinkingLabel("└ Thinking…");
        const existingEditorFactory = ctx.ui.getEditorComponent?.();
        if (
          !existingEditorFactory ||
          existingEditorFactory === killerosEditorFactory
        ) {
          const editorSuggestion = nextEditorSuggestion();
          killerosEditorFactory = (tui, editorTheme, keybindings) =>
            new PiCodeEditor(
              tui,
              editorTheme,
              keybindings,
              ctx.ui.theme,
              editorSuggestion,
              commandResolver,
            );
          ctx.ui.setEditorComponent(killerosEditorFactory);
        }
      },
      catch: (cause) => new ShellUiInitializationError({ cause }),
    }).pipe(
      Effect.catchTag("ShellUiInitializationError", (error) =>
        reportErrorEffect(ctx, "Killeros UI failed to initialize", error.cause),
      ),
    );
  });

  pi.on("session_start", (_event, ctx) => {
    Effect.runSync(initializeShellUi(ctx));
  });

  pi.on("session_shutdown", () => {
    activeHeader?.dispose();
    activeHeader = undefined;
  });
}
