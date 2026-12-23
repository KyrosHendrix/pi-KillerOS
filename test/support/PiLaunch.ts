import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { nodeDirectory } from "./NodeRuntime.ts";

export const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));
export const cliPath = path.join(
  repositoryRoot,
  "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
);

const credentialName = /(?:api.?key|token|secret|credential|mcp)/iu;

function inheritedVariable(name: string): string | undefined {
  return Object.entries(process.env).find(
    ([key]) => key.toLowerCase() === name.toLowerCase(),
  )?.[1];
}

export function isolatedEnvironment(
  home: string,
  agent: string,
  extra: Readonly<Record<string, string>> = {},
): NodeJS.ProcessEnv {
  const folder = (name: string): string => {
    const directory = path.join(home, name);
    mkdirSync(directory, { recursive: true });
    return directory;
  };
  const temporary = folder("tmp");
  const gitConfig = path.join(home, "empty-git-config");
  writeFileSync(gitConfig, "");
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    USERPROFILE: home,
    APPDATA: folder("appdata"),
    LOCALAPPDATA: folder("localappdata"),
    TEMP: temporary,
    TMP: temporary,
    PATH: nodeDirectory(),
    GIT_CEILING_DIRECTORIES: home,
    GIT_CONFIG_GLOBAL: gitConfig,
    GIT_CONFIG_SYSTEM: gitConfig,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_NO_LAZY_FETCH: "1",
    PI_CODING_AGENT_DIR: agent,
    PI_OFFLINE: "1",
    PI_SKIP_VERSION_CHECK: "1",
    PI_TELEMETRY: "0",
    ...extra,
  };
  for (const key of ["SystemRoot", "WINDIR", "ComSpec", "PATHEXT"]) {
    const value = inheritedVariable(key);
    if (value !== undefined) env[key] = value;
  }
  assert.deepEqual(
    Object.keys(env).filter((key) => credentialName.test(key)),
    [],
  );
  return env;
}

export function isolatedArguments(options: {
  model?: string;
  session: string;
  mode?: string;
  tools?: string;
  sessions?: string;
  trusted?: boolean;
  thinking?: string;
  extensions?: readonly string[];
}): string[] {
  return [
    ...(options.mode === undefined || options.mode === "tui"
      ? []
      : ["--mode", options.mode]),
    ...(options.model === undefined ? [] : ["--model", options.model]),
    "--thinking",
    options.thinking ?? "off",
    ...(options.tools === undefined ? [] : ["--tools", options.tools]),
    ...(options.session === ""
      ? ["--no-session"]
      : ["--session", options.session]),
    ...(options.sessions === undefined
      ? []
      : ["--session-dir", options.sessions]),
    "--offline",
    options.trusted === false ? "--no-approve" : "--approve",
    "--no-context-files",
    "--no-skills",
    "--no-prompt-templates",
    "--no-themes",
    "--no-mcp",
    "--no-extensions",
    ...(options.extensions ?? [repositoryRoot]).flatMap((extension) => [
      "--extension",
      extension,
    ]),
  ];
}

export function localModel(id = "local", overrides: object = {}) {
  return {
    id,
    name: `Local ${id} fixture`,
    reasoning: false,
    input: ["text"],
    contextWindow: 128_000,
    maxTokens: 16_384,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    ...overrides,
  };
}

export function writeAgentFiles(
  agent: string,
  options: {
    provider: string;
    baseUrl: string;
    apiKey?: string;
    models?: object[];
    settings?: object;
  },
): void {
  writeFileSync(
    path.join(agent, "settings.json"),
    JSON.stringify({
      cacheWarming: "off",
      compaction: { enabled: false },
      retry: { enabled: false },
      defaultThinkingLevel: "off",
      ...options.settings,
    }),
  );
  writeFileSync(
    path.join(agent, "models.json"),
    JSON.stringify({
      providers: {
        [options.provider]: {
          api: "openai-completions",
          apiKey: options.apiKey ?? "fixture-only",
          baseUrl: options.baseUrl,
          models: options.models ?? [localModel()],
        },
      },
    }),
  );
}
