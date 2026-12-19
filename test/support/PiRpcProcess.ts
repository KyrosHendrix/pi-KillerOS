import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { shareLaunchCaches } from "./LaunchCaches.ts";
import { nodeExecutable } from "./NodeRuntime.ts";
import { piTimerResolutionOptions } from "./TimerResolution.ts";

export type PiRpcRecord = Record<string, unknown>;

type StoredRecord = { sequence: number; value: PiRpcRecord };
type ProcessExit = { code: number | null; signal: NodeJS.Signals | null };
type RpcWaiter = {
  after: number;
  predicate: (record: PiRpcRecord) => boolean;
  resolve: (record: StoredRecord) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  signal?: AbortSignal;
  abort?: () => void;
};

const MAX_RECORD_BYTES = 256 * 1024;
const MAX_RECORDS = 256;
const MAX_DIAGNOSTIC_CHARS = 32 * 1024;

function isRecord(value: unknown): value is PiRpcRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class PiRpcProcess {
  private readonly child: ChildProcess;
  private readonly decoder = new StringDecoder("utf8");
  private readonly records: StoredRecord[] = [];
  private readonly waiters = new Set<RpcWaiter>();
  private readonly closed: Promise<ProcessExit>;
  private stdoutBuffer = "";
  private stderr = "";
  private sequence = 0;
  private acknowledgedSequence = 0;
  private nextCommandId = 0;
  private failure: Error | undefined;
  private exit: ProcessExit | undefined;
  private closePromise:
    | Promise<{ exit: ProcessExit; forced: boolean; treeCleanupError?: string }>
    | undefined;

  constructor(options: {
    cliPath: string;
    args: string[];
    cwd: string;
    env: NodeJS.ProcessEnv;
  }) {
    shareLaunchCaches(options.env);
    piTimerResolutionOptions(options.env);
    this.child = spawn(nodeExecutable(), [options.cliPath, ...options.args], {
      cwd: options.cwd,
      env: options.env,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stdout = this.child.stdout;
    const stderr = this.child.stderr;
    if (!stdout || !stderr || !this.child.stdin)
      throw new Error("Pi RPC process did not expose piped stdio");

    this.closed = new Promise((resolve) => {
      this.child.once("close", (code, signal) => {
        this.exit = { code, signal };
        this.rejectWaiters(
          new Error(
            `Pi CLI exited (${code ?? "unknown"}/${signal ?? "no signal"})`,
          ),
        );
        resolve(this.exit);
      });
    });
    this.child.once("error", (error) => this.fail(error));
    this.child.stdin.on("error", (error: Error) => this.fail(error));
    stdout.on("data", (chunk: Buffer) => this.consumeStdout(chunk));
    stderr.on("data", (chunk: Buffer) => {
      this.stderr = `${this.stderr}${chunk.toString("utf8")}`.slice(-16_384);
    });
  }

  get currentSequence(): number {
    return this.sequence;
  }

  get retainedRecordCount(): number {
    return this.records.length;
  }

  get firstSequence(): number {
    return this.records[0]?.sequence ?? this.sequence + 1;
  }

  acknowledge(sequence: number): void {
    if (
      !Number.isSafeInteger(sequence) ||
      sequence < this.acknowledgedSequence ||
      sequence > this.sequence
    ) {
      throw new Error(`Invalid Pi RPC acknowledgement ${sequence}`);
    }
    this.acknowledgedSequence = sequence;
    while (this.records[0] && this.records[0].sequence <= sequence)
      this.records.shift();
    for (const waiter of this.waiters) {
      if (waiter.after < sequence) {
        this.removeWaiter(waiter);
        waiter.reject(this.cursorGap(waiter.after));
      }
    }
  }

  startOver(): void {
    this.rejectWaiters(new Error("The scenario handed its Pi process on"));
    this.records.length = 0;
    this.sequence = 0;
    this.acknowledgedSequence = 0;
  }

  private cursorGap(after: number): Error {
    return new Error(
      `Pi RPC cursor gap: after ${after}, acknowledged through ${this.acknowledgedSequence}`,
    );
  }

  diagnostics(): string {
    const records = this.records.slice(-32).map(({ sequence, value }) => ({
      sequence,
      record: JSON.stringify(value).slice(0, 2_000),
    }));
    const snapshot = {
      pid: this.child.pid,
      exit: this.exit,
      failure: this.failure?.message.slice(0, 1_000),
      stderr: this.stderr.slice(-4_000),
      acknowledgedSequence: this.acknowledgedSequence,
      currentSequence: this.sequence,
      retainedRecordCount: this.records.length,
      truncated:
        this.stderr.length > 4_000 ||
        (this.failure?.message.length ?? 0) > 1_000,
      recentRecords: records,
    };
    while (
      JSON.stringify(snapshot, null, 2).length > MAX_DIAGNOSTIC_CHARS &&
      records.length > 0
    ) {
      records.shift();
      snapshot.truncated = true;
    }
    return JSON.stringify(snapshot, null, 2);
  }

  send(value: PiRpcRecord): Promise<void> {
    return Effect.runPromise(this.sendEffect(value));
  }

  private readonly sendEffect = Effect.fnUntraced(
    { self: this },
    function* (value: PiRpcRecord) {
      const stdin = this.child.stdin;
      if (!stdin || stdin.destroyed || this.exit)
        return yield* Effect.fail(
          new Error(`Pi RPC stdin is closed: ${this.diagnostics()}`),
        );
      yield* Effect.promise(
        () =>
          new Promise<void>((resolve, reject) => {
            stdin.write(`${JSON.stringify(value)}\n`, (error) => {
              if (error) reject(error);
              else resolve();
            });
          }),
      );
    },
  );

  command(
    type: string,
    fields: PiRpcRecord = {},
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<PiRpcRecord> {
    return Effect.runPromise(this.commandEffect(type, fields, options));
  }

  private readonly commandEffect = Effect.fnUntraced(
    { self: this },
    function* (
      type: string,
      fields: PiRpcRecord,
      options: { timeoutMs?: number; signal?: AbortSignal },
    ) {
      if (options.signal?.aborted)
        return yield* Effect.fail(
          options.signal.reason instanceof Error
            ? options.signal.reason
            : new Error("Pi CLI command was cancelled"),
        );
      const id = `killeros-cli-${++this.nextCommandId}`;
      const after = this.sequence;
      yield* this.sendEffect({ ...fields, id, type });
      const response = yield* this.waitForEffect(
        (record) => record.type === "response" && record.id === id,
        {
          after,
          timeoutMs: options.timeoutMs ?? 15_000,
          signal: options.signal,
        },
      );
      if (response.success !== true) {
        const description =
          typeof response.error === "string"
            ? response.error
            : response.error === undefined
              ? "unknown error"
              : (JSON.stringify(response.error) ?? "<unserializable error>");
        return yield* Effect.fail(
          new Error(
            `Pi RPC ${type} failed: ${description}\n${this.diagnostics()}`,
          ),
        );
      }
      return response;
    },
  );

  waitFor(
    predicate: (record: PiRpcRecord) => boolean,
    options: { after?: number; timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<PiRpcRecord> {
    return Effect.runPromise(this.waitForEffect(predicate, options));
  }

  private readonly waitForEffect = Effect.fnUntraced(
    { self: this },
    function* (
      predicate: (record: PiRpcRecord) => boolean,
      options: { after?: number; timeoutMs?: number; signal?: AbortSignal },
    ) {
      return (yield* this.waitForRecordEffect(predicate, options)).value;
    },
  );

  waitForRecord(
    predicate: (record: PiRpcRecord) => boolean,
    options: { after?: number; timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<StoredRecord> {
    return Effect.runPromise(this.waitForRecordEffect(predicate, options));
  }

  private readonly waitForRecordEffect = Effect.fnUntraced(
    { self: this },
    function* (
      predicate: (record: PiRpcRecord) => boolean,
      options: { after?: number; timeoutMs?: number; signal?: AbortSignal },
    ) {
      if (options.signal?.aborted)
        return yield* Effect.fail(
          options.signal.reason instanceof Error
            ? options.signal.reason
            : new Error("Pi CLI wait was cancelled"),
        );
      const after = options.after ?? 0;
      if (!Number.isSafeInteger(after) || after < 0)
        return yield* Effect.fail(new Error(`Invalid Pi RPC cursor ${after}`));
      if (after < this.acknowledgedSequence)
        return yield* Effect.fail(this.cursorGap(after));
      for (const stored of this.records) {
        if (stored.sequence > after && predicate(stored.value)) return stored;
      }
      if (this.failure)
        return yield* Effect.fail(
          new Error(`${this.failure.message}\n${this.diagnostics()}`, {
            cause: this.failure,
          }),
        );
      if (this.exit)
        return yield* Effect.fail(
          new Error(
            `Pi CLI exited before the expected RPC record\n${this.diagnostics()}`,
          ),
        );

      return yield* Effect.promise(
        () =>
          new Promise<StoredRecord>((resolve, reject) => {
            const waiter: RpcWaiter = {
              after,
              predicate,
              resolve,
              reject,
              timer: setTimeout(() => {
                this.removeWaiter(waiter);
                reject(
                  new Error(
                    `Timed out waiting for a Pi RPC record after ${options.timeoutMs ?? 15_000}ms\n${this.diagnostics()}`,
                  ),
                );
              }, options.timeoutMs ?? 15_000),
              ...(options.signal === undefined
                ? {}
                : { signal: options.signal }),
            };
            if (options.signal) {
              waiter.abort = () => {
                this.removeWaiter(waiter);
                reject(
                  options.signal?.reason instanceof Error
                    ? options.signal.reason
                    : new Error("Pi CLI wait was cancelled"),
                );
              };
              options.signal.addEventListener("abort", waiter.abort, {
                once: true,
              });
            }
            this.waiters.add(waiter);
          }),
      );
    },
  );

  close(timeoutMs = 15_000): Promise<{
    exit: ProcessExit;
    forced: boolean;
    treeCleanupError?: string;
  }> {
    return Effect.runPromise(this.closeEffect(timeoutMs));
  }

  private readonly closeEffect = Effect.fnUntraced(
    { self: this },
    function* (timeoutMs: number) {
      const closePromise = (this.closePromise ??= Effect.runPromise(
        this.closeOwnedEffect(timeoutMs),
      ));
      return yield* Effect.promise(() => closePromise);
    },
  );

  private readonly closeOwnedEffect = Effect.fnUntraced(
    { self: this },
    function* (timeoutMs: number) {
      if (
        this.child.stdin &&
        !this.child.stdin.destroyed &&
        !this.child.stdin.writableEnded
      )
        this.child.stdin.end();
      let exit = yield* this.waitForExitEffect(timeoutMs);
      if (exit) return { exit, forced: false };

      let treeCleanupError: string | undefined;
      let forced = false;
      const pid = this.child.pid;
      if (
        pid === undefined ||
        this.child.exitCode !== null ||
        this.child.signalCode !== null ||
        !this.child.kill(0)
      ) {
        treeCleanupError =
          "Pi CLI ownership could not be confirmed for forced cleanup";
      } else {
        forced = true;
        const taskkill = path.join(
          process.env.SystemRoot ?? "C:\\Windows",
          "System32",
          "taskkill.exe",
        );
        const outcome = yield* Effect.exit(
          Effect.sync(() =>
            execFileSync(taskkill, ["/PID", String(pid), "/T", "/F"], {
              stdio: "ignore",
              timeout: 3_000,
            }),
          ),
        );
        if (Exit.isFailure(outcome)) {
          treeCleanupError = errorText(Cause.squash(outcome.cause));
          this.child.kill("SIGKILL");
        }
      }
      exit = yield* this.waitForExitEffect(5_000);
      if (!exit)
        return yield* Effect.fail(
          new Error(
            `Pi CLI cleanup could not be confirmed${treeCleanupError ? `: ${treeCleanupError}` : ""}\n${this.diagnostics()}`,
          ),
        );
      return {
        exit,
        forced,
        ...(treeCleanupError === undefined ? {} : { treeCleanupError }),
      };
    },
  );

  private readonly waitForExitEffect = Effect.fnUntraced(
    { self: this },
    function* (timeoutMs: number) {
      if (this.exit) return this.exit;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const race = Effect.promise(() =>
        Promise.race([
          this.closed,
          new Promise<undefined>((resolve) => {
            timer = setTimeout(() => resolve(undefined), timeoutMs);
          }),
        ]),
      );
      return yield* race.pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (timer) clearTimeout(timer);
          }),
        ),
      );
    },
  );

  private consumeStdout(chunk: Buffer): void {
    if (this.failure) return;
    this.stdoutBuffer += this.decoder.write(chunk);
    if (
      Buffer.byteLength(this.stdoutBuffer, "utf8") > MAX_RECORD_BYTES &&
      !this.stdoutBuffer.includes("\n")
    ) {
      this.fail(new Error(`Pi RPC record exceeded ${MAX_RECORD_BYTES} bytes`));
      this.stdoutBuffer = "";
      return;
    }
    for (;;) {
      const newline = this.stdoutBuffer.indexOf("\n");
      if (newline < 0) break;
      let line = this.stdoutBuffer.slice(0, newline);
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (!line) continue;
      if (Buffer.byteLength(line, "utf8") > MAX_RECORD_BYTES) {
        this.fail(
          new Error(`Pi RPC record exceeded ${MAX_RECORD_BYTES} bytes`),
        );
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch (error) {
        this.fail(
          new Error(`Pi RPC emitted invalid JSON: ${errorText(error)}`),
        );
        return;
      }
      if (!isRecord(parsed)) {
        this.fail(new Error("Pi RPC emitted a non-object record"));
        return;
      }
      this.publish(parsed);
      if (this.failure) return;
    }
  }

  private publish(value: PiRpcRecord): void {
    if (this.records.length >= MAX_RECORDS) {
      this.fail(
        new Error(`Pi RPC exceeded the ${MAX_RECORDS}-record driver limit`),
      );
      return;
    }
    const stored = { sequence: ++this.sequence, value };
    this.records.push(stored);
    for (const waiter of this.waiters) {
      if (stored.sequence <= waiter.after) continue;
      try {
        if (waiter.predicate(value)) {
          this.removeWaiter(waiter);
          waiter.resolve(stored);
        }
      } catch (error) {
        this.removeWaiter(waiter);
        waiter.reject(
          error instanceof Error ? error : new Error(String(error)),
        );
      }
    }
  }

  private fail(error: Error): void {
    this.failure ??= error;
    this.rejectWaiters(this.failure);
  }

  private rejectWaiters(error: Error): void {
    for (const waiter of this.waiters) {
      this.removeWaiter(waiter);
      waiter.reject(error);
    }
  }

  private removeWaiter(waiter: RpcWaiter): void {
    clearTimeout(waiter.timer);
    if (waiter.signal && waiter.abort)
      waiter.signal.removeEventListener("abort", waiter.abort);
    this.waiters.delete(waiter);
  }
}
