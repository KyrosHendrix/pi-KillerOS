import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { TestContext } from "node:test";
import { isDeepStrictEqual, promisify } from "node:util";
import * as Effect from "effect/Effect";
import { wait } from "./EffectTest.ts";
import { shareLaunchCaches } from "./LaunchCaches.ts";
import {
  errorText,
  has,
  record,
  records,
  stringField,
  type Json,
} from "./JsonRecord.ts";
import {
  decide,
  LocalProvider,
  say,
  type ProviderRequest,
} from "./LocalProvider.ts";
import {
  cliPath,
  isolatedArguments,
  isolatedEnvironment,
  localModel,
  repositoryRoot,
  writeAgentFiles,
} from "./PiLaunch.ts";
import { SessionManager } from "./PiModules.ts";
import { PiRpcProcess } from "./PiRpcProcess.ts";
import { PiTerminalProcess } from "./PiTerminalProcess.ts";
import { lateSettlement, type ScenarioPlan } from "./ScenarioProbe.ts";
import { closeNaturally, sharedPi } from "./SharedPi.ts";
import { supervised } from "./Supervised.ts";

type ScenarioOptions = ScenarioPlan & {
  mode?: "rpc" | "tui";
  seed?: (session: SessionManager) => void;
  settings?: object;
  killeros?: object;
  windows?: Record<string, number>;
  maxTokens?: number;
  tokenCost?: number;
  model?: string;
  tools?: string;
  probeFirst?: boolean;
  extension?: string;
  unsaved?: boolean;
  apiKey?: string;
};
type ProbeEvent = Json & { sequence: number; type: string };
type ToolResult = { isError: boolean; text: string; details: Json };
type Notice = { message: string; type: unknown };

export const fixtureProvider = "compaction";
export const probePath = fileURLToPath(
  new URL("./ScenarioProbe.ts", import.meta.url),
);
const pickMatches = (value: Json, expected: Json): boolean =>
  Object.keys(expected).every((key) =>
    isDeepStrictEqual(value[key], expected[key]),
  );

export function tokenUsage(tokens: number, total = 0) {
  return {
    input: tokens,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: tokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total },
  };
}

export function seedMessages(
  session: SessionManager,
  user = "Restore the saved history.",
  assistant = "The previous work is saved.",
  tokens = 2_100,
): string {
  const first = session.appendMessage({
    role: "user",
    content: user,
    timestamp: Date.now() - 2_000,
  });
  session.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: assistant }],
    api: "openai-completions",
    provider: fixtureProvider,
    model: "local",
    stopReason: "stop",
    timestamp: Date.now() - 1_000,
    usage: tokenUsage(tokens),
  });
  return first;
}

export function savedEntries(sessionFile: string): Json[] {
  return SessionManager.open(sessionFile).getEntries().map(record);
}

export function declares(request: ProviderRequest, tool: string): boolean {
  return records(request.body.tools ?? []).some(
    (entry) => record(entry.function).name === tool,
  );
}

function redrawnAt(screen: string, columns: number): boolean {
  const rows = screen.split("\n");
  const borders = rows.flatMap((row, index) =>
    row.startsWith("─") ? [index] : [],
  );
  const [top, bottom] = borders;
  return (
    borders.length === 2 &&
    borders.every((index) => rows[index] === "─".repeat(columns)) &&
    bottom - top > 1 &&
    Boolean(rows[bottom + 2])
  );
}

export const goalTool = "killeros_goal_update";
export const goalContinuation = "killeros-goal-continuation";
export const ordinaryContinuation = "killeros-auto-compaction";

export class ScenarioPi {
  readonly provider: LocalProvider;
  readonly directory: string;
  readonly project: string;
  readonly agent: string;
  readonly signal: AbortSignal;
  private readonly home: string;
  readonly sessions: string;
  private child: PiRpcProcess | PiTerminalProcess;
  private readonly relaunch: () => PiRpcProcess;
  private readonly unanswered = new Set<{ after: number }>();
  private readonly plans: ScenarioPlan[] = [];
  private read = 0;
  private interface: Json[] = [];
  private problems: unknown[] = [];
  sessionFile: string;

  constructor(
    folders: {
      agent: string;
      directory: string;
      home: string;
      project: string;
      sessions: string;
    },
    setup: {
      provider: LocalProvider;
      child: PiRpcProcess | PiTerminalProcess;
      relaunch: () => PiRpcProcess;
      sessionFile: string;
      signal: AbortSignal;
    },
  ) {
    this.directory = folders.directory;
    this.project = folders.project;
    this.agent = folders.agent;
    this.home = folders.home;
    this.sessions = folders.sessions;
    this.provider = setup.provider;
    this.child = setup.child;
    this.relaunch = setup.relaunch;
    this.sessionFile = setup.sessionFile;
    this.signal = setup.signal;
  }

  get rpc(): PiRpcProcess {
    assert.ok(this.child instanceof PiRpcProcess);
    return this.child;
  }

  get terminal(): PiTerminalProcess {
    assert.ok(this.child instanceof PiTerminalProcess);
    return this.child;
  }

  private get waiting() {
    return { timeoutMs: 60_000, signal: this.signal };
  }

  events(type?: string, match: Json = {}, after = 0): ProbeEvent[] {
    return readFileSync(path.join(this.directory, "probe.jsonl"), "utf8")
      .split("\n")
      .slice(0, -1)
      .map((line) => {
        const event = record(JSON.parse(line));
        const { sequence, type: name } = event;
        assert.ok(typeof sequence === "number" && typeof name === "string");
        return { ...event, sequence, type: name };
      })
      .filter(
        (event) =>
          event.sequence > after &&
          (type === undefined || event.type === type) &&
          pickMatches(event, match),
      );
  }

  cursor(): number {
    return this.events().at(-1)?.sequence ?? 0;
  }

  event(type: string, match: Json = {}, after = 0): Effect.Effect<ProbeEvent> {
    const find = () => this.events(type, match, after)[0];
    return Effect.gen({ self: this }, function* () {
      const deadline = Date.now() + 60_000;
      for (;;) {
        const found = find();
        if (found) return found;
        if (this.signal.aborted || Date.now() > deadline)
          throw new Error(
            `Missing ${type} ${JSON.stringify(match)} after ${after}`,
          );
        yield* Effect.sleep(10);
      }
    });
  }

  settled(after: number, count = 1): Effect.Effect<ProbeEvent> {
    return Effect.gen({ self: this }, function* () {
      let event = yield* this.event("agent_settled", {}, after);
      for (let index = 1; ; index += 1) {
        has(event, { idle: true, pending: false });
        if (this.child instanceof PiRpcProcess) yield* this.drain();
        if (index === count) return event;
        event = yield* this.event("agent_settled", {}, event.sequence);
      }
    });
  }

  preparing(index: number, after = 0): Effect.Effect<ProbeEvent> {
    return this.event("session_before_compact", { index }, after);
  }

  compacted(index: number): Effect.Effect<ProbeEvent> {
    return this.event("session_compact", { index });
  }

  request(count: number): Effect.Effect<ProviderRequest> {
    return this.provider.waitForRequest(count, this.signal);
  }

  command(type: string, fields: Json = {}): Effect.Effect<Json> {
    return Effect.promise(async () => {
      const response = await this.rpc.command(type, fields, this.waiting);
      return record(response.data ?? {});
    });
  }

  background(type: string, fields: Json = {}): Promise<string | undefined> {
    const after = this.rpc.currentSequence;
    const pending = { after };
    this.unanswered.add(pending);
    return this.rpc
      .command(type, fields, this.waiting)
      .then(
        () => undefined,
        (error: unknown) => errorText(error),
      )
      .finally(() => this.unanswered.delete(pending));
  }

  idle(): Effect.Effect<Json> {
    return Effect.gen({ self: this }, function* () {
      const state = yield* this.command("get_state");
      has(state, {
        isStreaming: false,
        isCompacting: false,
        pendingMessageCount: 0,
      });
      assert.equal(
        path.resolve(stringField({ sessionFile: "", ...state }, "sessionFile")),
        path.resolve(this.sessionFile),
      );
      return state;
    });
  }

  prompt(message: string): Effect.Effect<number> {
    return Effect.gen({ self: this }, function* () {
      const before = this.cursor();
      if (this.child instanceof PiTerminalProcess)
        yield* wait(this.child.submitEditorText(message, this.waiting));
      else
        has(yield* this.command("prompt", { message }), {
          disposition: message.startsWith("/") ? "handled" : "started",
        });
      return before;
    });
  }

  ask(
    message: string,
    ...replies: Parameters<LocalProvider["enqueue"]>
  ): Effect.Effect<ProviderRequest[]> {
    return Effect.gen({ self: this }, function* () {
      const asked = this.provider.requests.length;
      this.provider.enqueue(...replies);
      yield* this.settled(yield* this.prompt(message));
      return this.provider.requests.slice(asked);
    });
  }

  goalStatus(): Effect.Effect<string> {
    return Effect.gen({ self: this }, function* () {
      yield* this.notices();
      yield* this.prompt("/goal");
      const notices = yield* this.notices();
      assert.equal(notices.length, 1);
      return notices[0].message;
    });
  }

  confirm(
    message: string,
    meanwhile: Effect.Effect<unknown> = Effect.void,
    beforeAnswer: Effect.Effect<unknown> = Effect.void,
  ): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      const after = this.rpc.currentSequence;
      const answered = this.background("prompt", { message });
      const { id, title } = yield* wait(
        this.rpc.waitFor((event) => event.method === "confirm", {
          after,
          ...this.waiting,
        }),
      );
      assert.equal(title, "Replace active goal");
      yield* beforeAnswer;
      yield* wait(
        this.rpc.send({ type: "extension_ui_response", id, confirmed: true }),
      );
      yield* meanwhile;
      assert.equal(yield* wait(answered), undefined);
    });
  }

  screen(...texts: string[]): Effect.Effect<string> {
    return wait(
      this.terminal.waitForScreen(
        (screen) => texts.every((text) => screen.includes(text)),
        this.waiting,
      ),
    );
  }

  screenUntil(
    matches: (screen: string) => boolean,
    after?: number,
  ): Effect.Effect<string> {
    return wait(
      this.terminal.waitForScreen(matches, { ...this.waiting, after }),
    );
  }

  resize(columns: number, rows: number): Effect.Effect<string> {
    return Effect.suspend(() => {
      const after = this.terminal.sequence;
      this.terminal.resize(columns, rows);
      return this.screenUntil((screen) => redrawnAt(screen, columns), after);
    });
  }

  private drain(): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      const through = this.rpc.currentSequence;
      while (this.read < through) {
        const { sequence, value } = yield* wait(
          this.rpc.waitForRecord(() => true, {
            after: this.read,
            ...this.waiting,
          }),
        );
        this.read = sequence;
        if (value.type === "extension_error") this.problems.push(value.error);
        if (value.type === "extension_ui_request") this.interface.push(value);
      }
      this.rpc.acknowledge(
        Math.min(through, ...[...this.unanswered].map(({ after }) => after)),
      );
    });
  }

  private interfaceCalls(method: string): Effect.Effect<Json[]> {
    return Effect.gen({ self: this }, function* () {
      yield* this.command("get_state");
      yield* this.drain();
      const calls = this.interface.filter((call) => call.method === method);
      this.interface = this.interface.filter((call) => call.method !== method);
      return calls;
    });
  }

  extensionErrors(): Effect.Effect<unknown[]> {
    return Effect.gen({ self: this }, function* () {
      yield* this.command("get_state");
      yield* this.drain();
      return this.problems.splice(0);
    });
  }

  notices(): Effect.Effect<Notice[]> {
    return Effect.map(this.interfaceCalls("notify"), (calls) =>
      calls.map(({ message, notifyType = "info" }) => ({
        message: String(message),
        type: notifyType,
      })),
    );
  }

  goalLabels(): Effect.Effect<unknown[]> {
    return Effect.map(this.interfaceCalls("setStatus"), (calls) =>
      calls
        .filter(({ statusKey }) => statusKey === "killeros-goal")
        .map(({ statusText }) => statusText),
    );
  }

  restart(): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      yield* closeNaturally(this.rpc);
      this.child = this.relaunch();
      this.read = 0;
      yield* this.idle();
    });
  }

  newSession(): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      const created = yield* this.command("new_session");
      assert.equal(created.cancelled, false);
      const state = yield* this.command("get_state");
      const sessionFile = stringField(state, "sessionFile");
      assert.notEqual(sessionFile, this.sessionFile);
      this.sessionFile = sessionFile;
    });
  }

  plan(plan: ScenarioPlan): void {
    this.plans.push(plan);
    writeFileSync(path.join(this.directory, "plan.json"), JSON.stringify(plan));
  }

  release(token: number | "agent-end" | `file-${number}`): void {
    const name = typeof token === "string" ? token : `summary-${token}`;
    writeFileSync(path.join(this.directory, `${name}.release`), "");
  }

  releaseHolds(initial: ScenarioPlan): void {
    for (const { held = [], heldFiles = [] } of [initial, ...this.plans]) {
      for (const index of held) this.release(index);
      for (const index of heldFiles.keys()) this.release(`file-${index}`);
    }
    this.release("agent-end");
  }

  failGoalWrites(mode: "deny-next" | "deny-one" | "allow-one" | "off"): void {
    writeFileSync(path.join(this.directory, "fault-mode"), mode);
  }

  oneShot(
    mode: "print" | "json",
    message: string,
    trusted = true,
  ): Effect.Effect<string> {
    const args = isolatedArguments({
      mode: mode === "json" ? mode : undefined,
      model: `${fixtureProvider}/local`,
      session: this.sessionFile,
      extensions: [repositoryRoot, probePath],
      trusted,
    });
    const invocation = promisify(execFile)(
      process.execPath,
      [cliPath, "--print", ...args, message],
      {
        cwd: this.project,
        env: shareLaunchCaches(isolatedEnvironment(this.home, this.agent)),
        signal: this.signal,
        timeout: 45_000,
      },
    );
    invocation.child.stdin?.end();
    return Effect.map(wait(invocation), ({ stdout }) => stdout);
  }

  addSession(label: string): { file: string; firstUserId: string } {
    const session = SessionManager.create(this.project, this.sessions);
    const firstUserId = seedMessages(session, `Older saved work for ${label}.`);
    const file = session.getSessionFile();
    assert.ok(file);
    return { file, firstUserId };
  }

  switchTo(file: string, cancelled = false): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      const switched = yield* this.command("switch_session", {
        sessionPath: file,
      });
      assert.equal(switched.cancelled, cancelled);
      if (!cancelled) this.sessionFile = file;
      yield* this.command("get_state");
    });
  }

  branch(): Json[] {
    return SessionManager.open(this.sessionFile).getBranch().map(record);
  }

  private goalRecords(file?: string): Json[] {
    return (file === undefined ? this.branch() : savedEntries(file))
      .filter(
        (entry) =>
          entry.type === "custom" && entry.customType === "killeros-goal",
      )
      .map((entry) => record(entry.data));
  }

  goals(file?: string): (Json | null)[] {
    return this.goalRecords(file).map(({ state }) =>
      state === null ? null : record(state),
    );
  }

  goal(file?: string): Json {
    return record(this.goals(file).at(-1));
  }

  goalEvents(): string[] {
    return this.goalRecords().map((data) => stringField(data, "event"));
  }

  toolResults(toolName = goalTool): ToolResult[] {
    return this.branch()
      .filter((entry) => entry.type === "message")
      .map((entry) => record(entry.message))
      .filter(
        (message) =>
          message.role === "toolResult" && message.toolName === toolName,
      )
      .map(({ isError, content, details }) => ({
        isError: isError === true,
        text: records(content)
          .map((part) => stringField(part, "text"))
          .join("\n"),
        details: record(details ?? {}),
      }));
  }

  seedGoal(state: Json, event = "set"): string {
    const { file } = this.addSession("the saved goal");
    SessionManager.open(file).appendCustomEntry("killeros-goal", {
      version: 1,
      event,
      state,
    });
    return file;
  }

  block(objective: string): Effect.Effect<Json> {
    return Effect.gen({ self: this }, function* () {
      for (const attempt of [1, 2, 3])
        this.provider.enqueue(
          decide({
            status: "blocked",
            blockerKey: "external",
            evidence: `Missing prerequisite ${attempt}`,
          }),
          say("The blocker is recorded."),
        );
      yield* this.settled(yield* this.prompt(`/goal ${objective}`), 3);
      const blocked = this.goal();
      has(blocked, { status: "blocked", turns: 3 });
      return blocked;
    });
  }

  messages(customType: string, after = 0): number {
    return this.events("message_start", { customType }, after).length;
  }

  saved(match: Json, file = this.sessionFile): number {
    return savedEntries(file).filter((entry) => pickMatches(entry, match))
      .length;
  }

  counts(expected: {
    requests?: number;
    goalMessages?: number;
    ordinaryMessages?: number;
    compactions?: number;
    plans?: number;
  }): void {
    has(
      {
        requests: this.provider.requests.length,
        goalMessages: this.messages(goalContinuation),
        ordinaryMessages: this.messages(ordinaryContinuation),
        compactions: this.saved({ type: "compaction" }),
        plans: this.provider.remainingPlans,
      },
      { plans: 0, ...expected },
    );
  }

  diagnostics(): Json {
    return {
      provider: this.provider.summary(),
      child: this.child.diagnostics(),
      probe: this.events().slice(-80),
    };
  }
}

export function scenarioRunner(prefix: string) {
  const shared = sharedPi(prefix);
  return Effect.fnUntraced(function* (
    t: TestContext,
    options: ScenarioOptions,
    action: (pi: ScenarioPi) => Generator<Effect.Effect<unknown>, void, never>,
  ) {
    const mode = options.mode ?? "rpc";
    const folders = shared.folders();
    const { agent, directory, home, project } = folders;
    const apiKey = options.apiKey ?? "compaction-fixture-only";
    const cost = (options.tokenCost ?? 0) * 1_000_000;
    const local = new LocalProvider({ apiKey });
    let child: PiRpcProcess | PiTerminalProcess | undefined;
    let pi: ScenarioPi | undefined;
    yield* local.listen();
    writeAgentFiles(agent, {
      provider: fixtureProvider,
      apiKey,
      baseUrl: local.baseUrl,
      models: Object.entries(options.windows ?? { local: 100_000 }).map(
        ([id, contextWindow]) =>
          localModel(id, {
            contextWindow,
            maxTokens: options.maxTokens ?? 2_000,
            cost: { input: cost, output: cost, cacheRead: 0, cacheWrite: 0 },
          }),
      ),
      settings: {
        compaction: { enabled: true, reserveTokens: 1, keepRecentTokens: 1 },
        ...options.settings,
      },
    });
    writeFileSync(path.join(directory, "plan.json"), JSON.stringify(options));
    writeFileSync(path.join(directory, "probe.jsonl"), "");
    writeFileSync(path.join(agent, "probe-directory"), directory);
    writeFileSync(
      path.join(agent, "killeros.json"),
      JSON.stringify({
        autoCompaction: { enabled: true, percentRemaining: 15 },
        ...options.killeros,
      }),
    );
    const session = SessionManager.create(project, folders.sessions);
    if (!options.unsaved) (options.seed ?? seedMessages)(session);
    const sessionFile = options.unsaved ? "" : session.getSessionFile();
    assert.ok(sessionFile !== undefined);
    const extensionPath = path.join(directory, "extension.mjs");
    if (options.extension !== undefined)
      writeFileSync(extensionPath, options.extension);
    const settledPath = path.join(directory, "settled.mjs");
    if (options.probeFirst) writeFileSync(settledPath, lateSettlement);
    const args = isolatedArguments({
      mode,
      model: `${fixtureProvider}/${options.model ?? "local"}`,
      tools: options.tools ?? `read,write,${goalTool}`,
      session: sessionFile,
      sessions: folders.sessions,
      extensions: [
        ...(options.probeFirst
          ? [probePath, repositoryRoot, settledPath]
          : [repositoryRoot, probePath]),
        ...(options.extension === undefined ? [] : [extensionPath]),
      ],
    });
    const launch = {
      cwd: project,
      env: isolatedEnvironment(home, agent, { COLORTERM: "truecolor" }),
    };
    return yield* supervised(
      `Compaction ${mode} scenario`,
      Effect.gen(function* () {
        child =
          mode === "rpc"
            ? options.unsaved
              ? new PiRpcProcess({ ...launch, cliPath, args })
              : yield* shared.open(
                  { ...launch, cliPath, args },
                  sessionFile,
                  t.signal,
                )
            : new PiTerminalProcess({
                ...launch,
                file: process.execPath,
                args: [cliPath, ...args],
                cols: 110,
                rows: 34,
              });
        const started = new ScenarioPi(folders, {
          provider: local,
          child,
          relaunch: () => {
            child = new PiRpcProcess({ ...launch, cliPath, args });
            return child;
          },
          sessionFile,
          signal: t.signal,
        });
        pi = started;
        yield* started.event("session_start", { mode });
        if (mode === "tui") yield* started.screen("❯");
        else yield* started.idle();
        yield* Effect.gen(() => action(started));
        if (mode === "rpc")
          assert.deepEqual(yield* started.extensionErrors(), []);
      }),
      () => {
        pi?.releaseHolds(options);
        local.releaseAll();
        const closing = Effect.gen(function* () {
          if (child instanceof PiRpcProcess) yield* shared.release(child);
          else if (child)
            has(yield* wait(child.close()), {
              code: 0,
              forced: false,
              failure: undefined,
            });
        });
        return [closing, local.close()];
      },
      () => pi?.diagnostics() ?? local.summary(),
    );
  });
}
