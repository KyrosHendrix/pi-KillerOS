import { createHook, type AsyncHook } from "node:async_hooks";
import { release } from "node:os";
import xterm from "@xterm/headless";
import { hasNative, spawn, type IPty } from "zigpty";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { shareLaunchCaches } from "./LaunchCaches.ts";
import { nodeExecutable } from "./NodeRuntime.ts";
import { piTimerResolutionOptions } from "./TimerResolution.ts";

type TerminalCloseResult = { code: number; forced: boolean; failure?: string };

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class PiTerminalProcess {
  private readonly pty: IPty;
  private readonly terminal: xterm.Terminal;
  private readonly changed = new Set<() => void>();
  private raw = Buffer.alloc(0);
  private exitCode: number | undefined;
  private parsedSequence = 0;
  private parsedBells = 0;
  private readonly parsedTitleHistory: string[] = [];
  private pendingWrites = 0;
  private readonly nativeResources = new Set<number>();
  private nativeResourcesCreated = 0;
  private readonly nativeCleanupHook: AsyncHook;
  private closing: Promise<TerminalCloseResult> | undefined;

  constructor(options: {
    file: string;
    args: string[];
    cwd: string;
    env: NodeJS.ProcessEnv;
    cols?: number;
    rows?: number;
    onTitle?: (title: string) => void;
    onBell?: () => void;
  }) {
    if (!hasNative)
      throw new Error(
        "A native PTY binding is required; pipe fallback is not terminal coverage",
      );
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(shareLaunchCaches(options.env)))
      if (value !== undefined) env[key] = value;
    piTimerResolutionOptions(env);
    const cols = options.cols ?? 100;
    const rows = options.rows ?? 30;
    this.terminal = new xterm.Terminal({
      cols,
      rows,
      allowProposedApi: true,
      scrollback: 200,
      windowsPty: {
        backend: "conpty",
        buildNumber: Number(release().split(".")[2]),
      },
    });
    this.terminal.onBell(() => {
      this.parsedBells++;
      options.onBell?.();
    });
    this.terminal.onTitleChange((title) => {
      this.parsedTitleHistory.push(title);
      if (this.parsedTitleHistory.length > 32) this.parsedTitleHistory.shift();
      options.onTitle?.(title);
    });
    let spawning = true;
    this.nativeCleanupHook = createHook({
      init: (id, type) => {
        if (spawning && type.startsWith("zigpty")) {
          this.nativeResources.add(id);
          this.nativeResourcesCreated++;
        }
      },
      destroy: (id) => {
        if (!this.nativeResources.delete(id)) return;
        for (const notify of this.changed) notify();
      },
    }).enable();
    const spawnPty = (): IPty => {
      const file =
        options.file === process.execPath ? nodeExecutable() : options.file;
      return spawn(file, options.args, {
        cwd: options.cwd,
        env,
        cols,
        rows,
        name: "xterm-256color",
        encoding: null,
      });
    };
    this.pty = Effect.runSync(
      Effect.sync(spawnPty).pipe(
        Effect.onExit((exit) =>
          Effect.sync(() => {
            if (Exit.isFailure(exit)) {
              this.nativeCleanupHook.disable();
              this.terminal.dispose();
            }
            spawning = false;
          }),
        ),
      ),
    );
    this.terminal.onData((data) => {
      if (this.exitCode === undefined) this.pty.write(data);
    });
    this.pty.onData((data) => {
      const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : data;
      this.raw = Buffer.concat([this.raw, bytes]).subarray(-32_768);
      this.pendingWrites++;
      this.terminal.write(bytes, () => {
        this.pendingWrites--;
        this.parsedSequence++;
        for (const notify of this.changed) notify();
      });
    });
    this.pty.onExit(({ exitCode }) => {
      this.exitCode = exitCode;
      for (const notify of this.changed) notify();
    });
  }

  get sequence(): number {
    return this.parsedSequence;
  }
  get bellCount(): number {
    return this.parsedBells;
  }
  get titles(): readonly string[] {
    return this.parsedTitleHistory;
  }

  screen(): string {
    const buffer = this.terminal.buffer.active;
    const lines: string[] = [];
    for (let row = 0; row < this.terminal.rows; row++) {
      lines.push(
        buffer.getLine(buffer.viewportY + row)?.translateToString(true) ?? "",
      );
    }
    return lines.join("\n");
  }

  foreground(line: string, text = line): string[] {
    if (text === "") return [];
    const buffer = this.terminal.buffer.active;
    for (let row = 0; row < this.terminal.rows; row++) {
      const cells = buffer.getLine(buffer.viewportY + row);
      if (!cells?.translateToString(true).includes(line)) continue;
      let content = "";
      const colors: string[] = [];
      for (let column = 0; column < cells.length;) {
        const cell = cells.getCell(column);
        if (!cell) break;
        const width = cell.getWidth();
        if (width > 0) {
          const chars = cell.getChars() || " ";
          const color = cell.isFgRGB()
            ? cell.getFgColor().toString(16).padStart(6, "0")
            : "default";
          content += chars;
          for (let unit = 0; unit < chars.length; unit++) colors.push(color);
        }
        column += Math.max(width, 1);
      }
      const start = content.indexOf(text);
      if (start === -1) continue;
      return [...new Set(colors.slice(start, start + text.length))];
    }
    return [];
  }

  diagnostics(): string {
    return JSON.stringify({
      exitCode: this.exitCode,
      nativeResources: this.nativeResources.size,
      nativeResourcesCreated: this.nativeResourcesCreated,
      sequence: this.sequence,
      screen: this.screen(),
      rawBase64: this.raw.toString("base64"),
    }).slice(-65_536);
  }

  write(data: string): void {
    if (this.exitCode !== undefined)
      throw new Error(`Terminal child already exited: ${this.diagnostics()}`);
    this.pty.write(data);
  }

  submitEditorText(
    text: string,
    options: { signal: AbortSignal },
  ): Promise<void> {
    return Effect.runPromise(this.submitEditorTextEffect(text, options));
  }

  resize(cols: number, rows: number): void {
    this.terminal.resize(cols, rows);
    this.pty.resize(cols, rows);
  }

  waitForScreen(
    predicate: (screen: string) => boolean,
    options: { signal: AbortSignal; after?: number; timeoutMs?: number },
  ): Promise<string> {
    return Effect.runPromise(this.waitForScreenEffect(predicate, options));
  }

  waitForExit(): Promise<number | undefined> {
    return Effect.runPromise(this.waitForExitEffect(15_000));
  }

  close(options: { force?: boolean } = {}): Promise<TerminalCloseResult> {
    this.closing ??= Effect.runPromise(
      this.closeOwnedEffect(options.force === true),
    );
    return this.closing;
  }

  private submitEditorTextEffect(
    text: string,
    options: { signal: AbortSignal },
  ): Effect.Effect<void, Error> {
    return Effect.gen(
      function* (this: PiTerminalProcess) {
        const after = this.sequence;
        yield* Effect.sync(() =>
          this.write(
            text.length <= 1_000 && !text.includes("\n")
              ? `\x1b[200~${text}\x1b[201~`
              : text,
          ),
        );
        yield* this.waitForScreenEffect(
          (screen) =>
            screen
              .split("\n")
              .some((line) => line.includes("❯") && line.includes(text)),
          { signal: options.signal, after },
        );
        yield* Effect.sync(() => this.write("\x1b[13u"));
      }.bind(this),
    );
  }

  private waitForScreenEffect(
    predicate: (screen: string) => boolean,
    options: { signal: AbortSignal; after?: number; timeoutMs?: number },
  ): Effect.Effect<string, Error> {
    return Effect.gen(
      function* (this: PiTerminalProcess) {
        if (options.signal.aborted)
          return yield* Effect.fail(
            new Error("Terminal screen wait cancelled", {
              cause: options.signal.reason,
            }),
          );
        return yield* Effect.callback<string, Error>((resume) => {
          const clean = (): void => {
            clearTimeout(timer);
            this.changed.delete(check);
            options.signal.removeEventListener("abort", abort);
          };
          const abort = (): void => {
            clean();
            resume(
              Effect.fail(
                new Error("Terminal screen wait cancelled", {
                  cause: options.signal.reason,
                }),
              ),
            );
          };
          const check = (): void => {
            const outcome = Effect.runSync(
              Effect.exit(
                Effect.sync(() => {
                  const screen = this.screen();
                  if (
                    this.pendingWrites === 0 &&
                    !this.terminal.modes.synchronizedOutputMode &&
                    this.sequence > (options.after ?? -1) &&
                    predicate(screen)
                  )
                    return screen;
                  if (this.exitCode !== undefined && this.pendingWrites === 0)
                    throw new Error(
                      `Terminal exited before expected screen: ${this.diagnostics()}`,
                    );
                  return undefined;
                }),
              ),
            );
            if (Exit.isSuccess(outcome)) {
              const screen = outcome.value;
              if (screen === undefined) return;
              clean();
              resume(Effect.succeed(screen));
              return;
            }
            clean();
            const error = Cause.squash(outcome.cause);
            resume(
              Effect.fail(
                error instanceof Error ? error : new Error(String(error)),
              ),
            );
          };
          const timer = setTimeout(() => {
            clean();
            resume(
              Effect.fail(
                new Error(`Terminal screen timeout: ${this.diagnostics()}`),
              ),
            );
          }, options.timeoutMs ?? 15_000);
          this.changed.add(check);
          options.signal.addEventListener("abort", abort, { once: true });
          check();
        });
      }.bind(this),
    );
  }

  private waitForExitEffect(
    timeoutMs: number,
  ): Effect.Effect<number | undefined> {
    return Effect.gen(
      function* (this: PiTerminalProcess) {
        if (this.exitCode !== undefined) return this.exitCode;
        let timer: ReturnType<typeof setTimeout> | undefined;
        return yield* Effect.promise(() =>
          Promise.race([
            this.pty.exited,
            new Promise<undefined>((resolve) => {
              timer = setTimeout(() => resolve(undefined), timeoutMs);
            }),
          ]),
        ).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (timer) clearTimeout(timer);
            }),
          ),
        );
      }.bind(this),
    );
  }

  private closeOwnedEffect(
    force: boolean,
  ): Effect.Effect<TerminalCloseResult, unknown> {
    let writeFailure: unknown;
    let killFailure: unknown;
    const closeFailures: unknown[] = [];
    let closeAttempted = false;
    const body = Effect.gen(
      function* (this: PiTerminalProcess) {
        const closeOwnedPtyEffect = Effect.sync(() => {
          if (closeAttempted || this.pty.exitCode !== null) return;
          closeAttempted = true;
          this.pty.close();
        });
        const closeOwnedPty = Effect.gen(function* () {
          const outcome = yield* Effect.exit(closeOwnedPtyEffect);
          if (Exit.isFailure(outcome))
            closeFailures.push(Cause.squash(outcome.cause));
        });
        if (this.exitCode === undefined && this.pty.exitCode === null) {
          if (force) {
            const outcome = yield* Effect.exit(
              Effect.sync(() => this.pty.kill("SIGKILL")),
            );
            if (Exit.isFailure(outcome))
              killFailure = Cause.squash(outcome.cause);
          } else {
            const outcome = yield* Effect.exit(
              Effect.sync(() => this.pty.write("\x03\x04")),
            );
            if (Exit.isFailure(outcome))
              writeFailure = Cause.squash(outcome.cause);
          }
        }
        let code = yield* this.waitForExitEffect(force ? 5_000 : 15_000);
        const forced =
          force || (code === undefined && this.pty.exitCode === null);
        if (code === undefined && this.pty.exitCode !== null)
          code = this.pty.exitCode ?? undefined;
        if (forced) {
          if (this.pty.exitCode === null) {
            const outcome = yield* Effect.exit(
              Effect.sync(() => this.pty.kill("SIGKILL")),
            );
            if (Exit.isFailure(outcome))
              killFailure = Cause.squash(outcome.cause);
          }
          if (killFailure !== undefined) yield* closeOwnedPty;
          code = yield* this.waitForExitEffect(5_000);
          if (code === undefined && this.pty.exitCode !== null)
            code = this.pty.exitCode;
          if (code === undefined) {
            yield* closeOwnedPty;
            code = yield* this.waitForExitEffect(5_000);
          }
        }
        if (code === undefined)
          return yield* Effect.fail(
            new Error(
              `Terminal cleanup could not be confirmed: ${this.diagnostics()}`,
            ),
          );
        yield* Effect.callback<void, Error>((resume) => {
          const check = (): void => {
            if (this.pendingWrites !== 0 || this.nativeResources.size !== 0)
              return;
            clearTimeout(timer);
            this.changed.delete(check);
            resume(Effect.void);
          };
          const timer = setTimeout(() => {
            this.changed.delete(check);
            resume(
              Effect.fail(
                new Error(
                  `Terminal native/parser cleanup timed out: ${this.diagnostics()}`,
                ),
              ),
            );
          }, 3_000);
          this.changed.add(check);
          setImmediate(() => setImmediate(check));
          check();
        });
        const failures = [writeFailure, killFailure, ...closeFailures].filter(
          (error) => error !== undefined,
        );
        const failure = failures.map(errorText).join("; ");
        return { code, forced, ...(failure ? { failure } : {}) };
      }.bind(this),
    );
    const handled = Effect.gen(function* () {
      const outcome = yield* Effect.exit(body);
      if (Exit.isSuccess(outcome)) return outcome.value;
      const error = Cause.squash(outcome.cause);
      const failures = [writeFailure, killFailure, ...closeFailures].filter(
        (failure) => failure !== undefined,
      );
      if (failures.length > 0)
        return yield* Effect.fail(
          new AggregateError(
            [error, ...failures],
            `Terminal cleanup failed: ${errorText(error)}`,
          ),
        );
      return yield* Effect.fail(error);
    });
    return handled.pipe(
      Effect.ensuring(
        Effect.sync(() => {
          this.nativeCleanupHook.disable();
          if (
            this.exitCode !== undefined &&
            this.pendingWrites === 0 &&
            this.nativeResources.size === 0
          )
            this.terminal.dispose();
        }),
      ),
    );
  }
}
