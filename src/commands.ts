import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { Effect } from "./effect.ts";
import { safeTerminalText } from "./safe-terminal-text.ts";

interface CommandInfo {
  name: string;
  description?: string;
  category: "Built-in" | "Extension" | "Prompt" | "Skill";
  syntaxHint?: string;
}

interface SlashCommandToken {
  name: string;
  start: number;
  end: number;
}

export interface SlashCommandResolver {
  updateFallbackCommands(items: readonly AutocompleteItem[]): void;
  getCommandCatalog(): ReadonlyMap<string, CommandInfo>;
}

const BUILTIN_COMMANDS: ReadonlyArray<{ name: string; description: string }> = [
  { name: "settings", description: "Open settings menu" },
  { name: "model", description: "Select model" },
  { name: "thinking", description: "Set the thinking level" },
  { name: "scoped-models", description: "Configure models for Ctrl+P cycling" },
  { name: "export", description: "Export the current session" },
  { name: "import", description: "Import and resume a JSONL session" },
  {
    name: "share",
    description: "Share the session as a Radius artifact or GitHub gist",
  },
  { name: "bug", description: "Report a bug to the Pi developers" },
  { name: "copy", description: "Copy the last agent message" },
  { name: "name", description: "Set the session display name" },
  { name: "session", description: "Show session usage and stats" },
  { name: "changelog", description: "Show changelog entries" },
  { name: "hotkeys", description: "Show keyboard shortcuts" },
  { name: "fork", description: "Fork from a previous user message" },
  {
    name: "clone",
    description: "Duplicate the session at the current position",
  },
  { name: "tree", description: "Navigate the session tree" },
  { name: "trust", description: "Save the project trust decision" },
  { name: "login", description: "Configure provider authentication" },
  { name: "logout", description: "Remove provider authentication" },
  { name: "new", description: "Start a new session" },
  { name: "compact", description: "Compact the session context" },
  { name: "resume", description: "Resume a different session" },
  { name: "reload", description: "Reload extensions and resources" },
  { name: "quit", description: "Quit Pi" },
];

const BUILTIN_SYNTAX_HINTS: Readonly<Record<string, string>> = {
  model: "/model [provider/model]",
  thinking: "/thinking [level]",
  bug: "/bug [description]",
  "scoped-models": "/scoped-models",
  login: "/login [provider]",
  export: "/export [filename]",
  import: "/import [path]",
  name: "/name [session-name]",
};

interface TaggedAutocompleteItem extends AutocompleteItem {
  killerosCommand?: string;
}

const SLASH_COMMAND_PREFIX_PATTERN = /(?:^|[ \t])\/([^\s/]*)$/u;
const SLASH_COMMAND_TOKEN_PATTERN = /(?:^|[ \t])\/([^\s/]+)(?=$|[ \t])/gu;

function safeCommandName(name: string): string | undefined {
  const safe = safeTerminalText(name).replaceAll("\n", "").trim();
  return safe === name && safe && !/[\s/]/u.test(safe) ? safe : undefined;
}

function getSlashCommandPrefix(
  line: string,
): { prefix: string; slashIndex: number } | undefined {
  const match = SLASH_COMMAND_PREFIX_PATTERN.exec(line);
  if (!match) return undefined;
  const prefix = match[1] ?? "";
  const slashIndex = match.index + (match[0].startsWith("/") ? 0 : 1);
  return { prefix, slashIndex };
}

export function isShellCommandDraft(text: string): boolean {
  return text.trimStart().startsWith("!");
}

export function findSlashCommandTokens(line: string): SlashCommandToken[] {
  const tokens: SlashCommandToken[] = [];
  for (const match of line.matchAll(SLASH_COMMAND_TOKEN_PATTERN)) {
    const name = match[1];
    const start = match.index + (match[0].startsWith("/") ? 0 : 1);
    tokens.push({ name, start, end: start + name.length + 1 });
  }
  return tokens;
}

function commandNameFromAutocompleteItem(item: AutocompleteItem): string {
  const name =
    (item.value || item.label).replace(/^\//u, "").trim().split(/\s+/u)[0] ??
    "";
  return safeCommandName(name) ?? "";
}

export function createSlashCommandResolver(
  pi: Pick<ExtensionAPI, "getCommands">,
  extensionSyntaxHints: Readonly<Record<string, string>>,
): SlashCommandResolver {
  const syntaxHints = new Map(
    Object.entries({ ...BUILTIN_SYNTAX_HINTS, ...extensionSyntaxHints }),
  );
  let fallbackCommands = new Map<string, string | undefined>();

  const getCommandCatalog = (): ReadonlyMap<string, CommandInfo> => {
    const commands = new Map<string, CommandInfo>();
    BUILTIN_COMMANDS.forEach((command) =>
      commands.set(command.name, {
        ...command,
        category: "Built-in",
        syntaxHint: syntaxHints.get(command.name),
      }),
    );

    for (const command of pi.getCommands()) {
      const name = safeCommandName(command.name);
      if (!name) continue;
      const category: CommandInfo["category"] =
        command.source === "skill"
          ? "Skill"
          : command.source === "prompt"
            ? "Prompt"
            : "Extension";
      commands.set(name, {
        name,
        description:
          command.description === undefined
            ? undefined
            : safeTerminalText(command.description).replaceAll("\n", " "),
        category,
        syntaxHint: syntaxHints.get(name),
      });
    }

    for (const [name, description] of fallbackCommands) {
      if (!commands.has(name)) {
        commands.set(name, {
          name,
          description:
            description === undefined
              ? undefined
              : safeTerminalText(description).replaceAll("\n", " "),
          category: "Built-in",
        });
      }
    }
    return commands;
  };

  return {
    updateFallbackCommands(items) {
      fallbackCommands = new Map(
        items
          .map(
            (item) =>
              [
                commandNameFromAutocompleteItem(item),
                item.description,
              ] as const,
          )
          .filter(([name]) => Boolean(name)),
      );
    },
    getCommandCatalog,
  };
}

function scoreCommandMatch(name: string, prefix: string): number {
  if (!prefix) return 1;
  const normalizedName = name.toLowerCase();
  if (normalizedName.startsWith(prefix)) return 100;
  if (normalizedName.split(/[:\-_]/).some((token) => token.startsWith(prefix)))
    return 80;
  if (normalizedName.includes(prefix)) return 50;
  return 0;
}

export function registerSlashAutocomplete(
  pi: ExtensionAPI,
  resolver: SlashCommandResolver,
): void {
  const usage = new Map<string, number>();
  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    resolver.updateFallbackCommands([]);
    ctx.ui.addAutocompleteProvider((current) => ({
      triggerCharacters: ["/"],
      getSuggestions(lines, cursorLine, cursorCol, options) {
        return Effect.runPromise(
          Effect.gen(function* () {
            const line = lines[cursorLine] ?? "";
            const beforeCursor = line.slice(0, cursorCol);
            const prefixMatch = getSlashCommandPrefix(beforeCursor);
            const inShellCommand = isShellCommandDraft(lines.join("\n"));
            if (inShellCommand && prefixMatch && !options.force) return null;
            const baseSuggestions = yield* Effect.promise(() =>
              current.getSuggestions(lines, cursorLine, cursorCol, options),
            );
            if (!prefixMatch || inShellCommand) return baseSuggestions;

            const prefix = prefixMatch.prefix.toLowerCase();
            const offersPiCommands =
              !options.force &&
              beforeCursor.slice(0, prefixMatch.slashIndex).trim() === "";
            if (offersPiCommands)
              resolver.updateFallbackCommands(baseSuggestions?.items ?? []);
            const commands = resolver.getCommandCatalog();

            const ranked: Array<{ command: CommandInfo; score: number }> = [];
            for (const command of commands.values()) {
              const matchScore = scoreCommandMatch(command.name, prefix);
              if (matchScore <= 0) continue;
              ranked.push({
                command,
                score:
                  matchScore + Math.min((usage.get(command.name) ?? 0) * 2, 15),
              });
            }
            ranked.sort(
              (left, right) =>
                right.score - left.score ||
                left.command.name.localeCompare(right.command.name),
            );
            if (!ranked.length) return baseSuggestions;

            return {
              prefix: `/${prefix}`,
              items: ranked.map(({ command }): TaggedAutocompleteItem => {
                const syntax = command.syntaxHint
                  ? `${command.syntaxHint} — `
                  : "";
                return {
                  value: `/${command.name} `,
                  label: `/${command.name}`,
                  description:
                    `[${command.category}] ${syntax}${command.description ?? ""}`.trim(),
                  killerosCommand: command.name,
                };
              }),
            };
          }),
        );
      },
      applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
        const commandName =
          "killerosCommand" in item && typeof item.killerosCommand === "string"
            ? item.killerosCommand
            : undefined;
        const line = lines[cursorLine] ?? "";
        const beforeCursor = line.slice(0, cursorCol);
        const prefixMatch = getSlashCommandPrefix(beforeCursor);
        if (!commandName || !prefixMatch)
          return current.applyCompletion(
            lines,
            cursorLine,
            cursorCol,
            item,
            prefix,
          );
        usage.set(commandName, (usage.get(commandName) ?? 0) + 1);
        const afterCursor = line.slice(cursorCol);
        const newBefore =
          beforeCursor.slice(0, prefixMatch.slashIndex) + item.value;
        const nextLines = [...lines];
        nextLines[cursorLine] = newBefore + afterCursor;
        return { lines: nextLines, cursorLine, cursorCol: newBefore.length };
      },
      shouldTriggerFileCompletion(lines, cursorLine, cursorCol) {
        return (
          current.shouldTriggerFileCompletion?.(lines, cursorLine, cursorCol) ??
          true
        );
      },
    }));
  });
}
