import assert from "node:assert/strict";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import * as Effect from "effect/Effect";
import { makeBarrier, type Barrier } from "./Barrier.ts";
import { record } from "./JsonRecord.ts";

type Json = Record<string, unknown>;
export type ProviderCall = { name: string; arguments: Json };
export type ProviderReply = { beforeResponse?: () => void } & (
  | { kind: "stream-error"; message: string }
  | {
      kind: "text";
      content: string;
      usageTokens?: number;
      callsTool?: boolean;
    }
  | {
      kind: "calls";
      calls: ProviderCall[];
      usageTokens?: number;
    }
  | { kind: "write"; filePath: string; content: string; usageTokens?: number }
  | { kind: "goal"; decision: Json; usageTokens?: number }
  | { kind: "error"; status: number; message: string; errorType?: string }
  | { kind: "partial"; content: string }
);
type ProviderPlan =
  | ProviderReply
  | { kind: "held"; barrier: Barrier; response: ProviderReply };
export type ProviderRequest = {
  index: number;
  body: Json;
  completion: Promise<"finished" | "closed">;
};

export function say(content: string, usageTokens?: number): ProviderReply {
  return { kind: "text", content, usageTokens };
}

export function decide(decision: Json, usageTokens?: number): ProviderReply {
  return { kind: "goal", decision, usageTokens };
}

export function fail(
  status: number,
  message: string,
  errorType?: string,
): ProviderReply {
  return { kind: "error", status, message, errorType };
}

export function streamFailure(message: string): ProviderReply {
  return { kind: "stream-error", message };
}

const portsFetchRefuses = new Set([
  1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666,
  6667, 6668, 6669, 6679, 6697, 10080,
]);
const settled: ProviderReply = {
  kind: "text",
  content: "The scripted request has settled.",
};

function toolCalls(reply: ProviderReply): ProviderCall[] {
  if (reply.kind === "calls") return reply.calls;
  if (reply.kind === "goal")
    return [{ name: "killeros_goal_update", arguments: reply.decision }];
  if (reply.kind === "write")
    return [
      {
        name: "write",
        arguments: { path: reply.filePath, content: reply.content },
      },
    ];
  return reply.kind === "text" && reply.callsTool
    ? [{ name: "fixture_tool", arguments: {} }]
    : [];
}

export class LocalProvider {
  readonly requests: ProviderRequest[] = [];
  readonly faults: string[] = [];
  private readonly plans: ProviderPlan[] = [];
  private readonly barriers = new Set<Barrier>();
  private readonly handlers = new Set<Promise<void>>();
  private readonly arrivals = new Set<() => void>();
  private readonly server = createServer((request, response) => {
    const handling = this.handle(request, response)
      .catch((error: unknown) => {
        this.faults.push(String(error).slice(0, 4_000));
        if (response.destroyed || response.writableEnded) return;
        response.writeHead(500, { connection: "close" });
        response.end("The provider fixture rejected the request");
      })
      .finally(() => this.handlers.delete(handling));
    this.handlers.add(handling);
  });
  private readonly options: {
    apiKey?: string;
    unplanned?: "settle" | "reject";
    usageTokens?: number;
  };

  constructor(options: LocalProvider["options"] = {}) {
    this.options = options;
  }

  get baseUrl(): string {
    const address = this.server.address();
    assert.ok(address && typeof address === "object");
    return `http://127.0.0.1:${address.port}/v1`;
  }

  get requestCount(): number {
    return this.requests.length;
  }

  get remainingPlans(): number {
    return this.plans.length;
  }

  listen(): Effect.Effect<void> {
    return Effect.promise(
      () =>
        new Promise<void>((resolve, reject) => {
          this.server.once("error", reject);
          const listen = (): void => {
            this.server.listen(0, "127.0.0.1", () => {
              const { port } = new URL(this.baseUrl);
              if (portsFetchRefuses.has(Number(port)))
                this.server.close(listen);
              else resolve();
            });
          };
          listen();
        }),
    );
  }

  enqueue(...plans: ProviderPlan[]): void {
    for (const plan of plans) {
      this.plans.push(plan);
      if (plan.kind === "held") this.barriers.add(plan.barrier);
    }
  }

  hold(response: ProviderReply = settled): Barrier {
    const barrier = makeBarrier();
    this.enqueue({ kind: "held", barrier, response });
    return barrier;
  }

  holdPartialResponse(content: string): Barrier {
    return this.hold({ kind: "partial", content });
  }

  queueStop(): void {
    this.enqueue(settled);
  }

  waitForRequest(
    count: number,
    signal?: AbortSignal,
  ): Effect.Effect<ProviderRequest> {
    return Effect.promise(
      () =>
        new Promise<ProviderRequest>((resolve, reject) => {
          const finish = (error?: Error): void => {
            const request = this.requests[count - 1];
            if (!request && !error) return;
            clearTimeout(timer);
            signal?.removeEventListener("abort", abort);
            this.arrivals.delete(arrived);
            if (request) resolve(request);
            else reject(error ?? new Error("Unreachable provider wait"));
          };
          const arrived = () => finish();
          const abort = () =>
            finish(new Error(`Provider request ${count} wait was cancelled`));
          const timer = setTimeout(
            () => finish(new Error(`Timed out waiting for request ${count}`)),
            30_000,
          );
          this.arrivals.add(arrived);
          signal?.addEventListener("abort", abort, { once: true });
          if (signal?.aborted) abort();
          else arrived();
        }),
    );
  }

  releaseAll(): void {
    for (const barrier of this.barriers) barrier.release();
  }

  summary(): Json {
    return {
      requests: this.requests.length,
      remainingPlans: this.plans.length,
      faults: this.faults.slice(0, 16),
    };
  }

  close(): Effect.Effect<void> {
    return Effect.promise(async () => {
      this.releaseAll();
      if (this.server.listening) {
        const closed = new Promise<void>((resolve, reject) => {
          this.server.close((error) => (error ? reject(error) : resolve()));
        });
        const timer = setTimeout(
          () => this.server.closeAllConnections(),
          1_000,
        );
        await closed.finally(() => clearTimeout(timer));
      }
      await Promise.all(this.handlers);
      assert.deepEqual(this.faults, []);
      if (this.options.unplanned === "settle") assert.deepEqual(this.plans, []);
    });
  }

  private async handle(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    assert.equal(request.method, "POST");
    assert.equal(request.url, "/v1/chat/completions");
    if (this.options.apiKey !== undefined)
      assert.equal(
        request.headers.authorization,
        `Bearer ${this.options.apiKey}`,
      );
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of request) {
      assert.ok(chunk instanceof Uint8Array);
      bytes += chunk.byteLength;
      assert.ok(bytes <= 1_048_576);
      chunks.push(Buffer.from(chunk));
    }
    const body = record(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    const completion = new Promise<"finished" | "closed">((resolve) => {
      response.once("finish", () => resolve("finished"));
      response.once("close", () =>
        resolve(response.writableFinished ? "finished" : "closed"),
      );
    });
    const plan =
      this.plans.shift() ??
      (this.options.unplanned === "settle" ? settled : undefined);
    assert.ok(plan, `Unplanned provider request ${this.requests.length + 1}`);
    const index = this.requests.length + 1;
    this.requests.push({ index, body, completion });
    for (const arrived of [...this.arrivals]) arrived();
    const reply = plan.kind === "held" ? plan.response : plan;
    if (reply.kind !== "partial" && plan.kind === "held")
      await plan.barrier.released;
    reply.beforeResponse?.();
    if (response.destroyed || response.writableEnded) return;
    if (reply.kind === "error") {
      const limited = reply.status === 429;
      response.writeHead(reply.status, {
        "content-type": "application/json",
        connection: "close",
        ...(limited ? { "retry-after": "30" } : {}),
      });
      response.end(
        JSON.stringify({
          error: {
            message: reply.message,
            type:
              reply.errorType ??
              (limited ? "rate_limit_error" : "server_error"),
            ...(reply.errorType === "context_length_exceeded"
              ? { code: reply.errorType }
              : {}),
          },
        }),
      );
      return;
    }
    response.writeHead(200, {
      "content-type": "text/event-stream",
      connection: "close",
    });
    if (reply.kind === "stream-error") {
      const error = { message: reply.message, type: "fixture_error" };
      response.end(`data: ${JSON.stringify({ error })}\n\n`);
      return;
    }
    const calls = toolCalls(reply);
    const tokens =
      ("usageTokens" in reply ? reply.usageTokens : undefined) ??
      this.options.usageTokens;
    const chunk = {
      id: `local-provider-${index}`,
      model: "local",
      choices: [
        {
          index: 0,
          delta: {
            ...("content" in reply && reply.kind !== "write"
              ? { content: reply.content }
              : {}),
            ...(calls.length === 0
              ? {}
              : {
                  tool_calls: calls.map((call, position) => ({
                    index: position,
                    id: `local-call-${index}-${position}`,
                    type: "function",
                    function: {
                      name: call.name,
                      arguments: JSON.stringify(call.arguments),
                    },
                  })),
                }),
          },
          finish_reason:
            reply.kind === "partial"
              ? null
              : calls.length > 0
                ? "tool_calls"
                : "stop",
        },
      ],
      ...(tokens === undefined
        ? {}
        : {
            usage: {
              prompt_tokens: Math.max(0, tokens - 1),
              completion_tokens: 1,
              total_tokens: tokens,
            },
          }),
    };
    response.write(`data: ${JSON.stringify(chunk)}\n\n`);
    if (reply.kind === "partial" && plan.kind === "held")
      await plan.barrier.released;
    if (!response.destroyed) response.end("data: [DONE]\n\n");
  }
}
