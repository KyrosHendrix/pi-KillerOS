import { Option, Predicate, Schema } from "./effect.ts";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

type CodexFastStateListener = () => void;

interface CodexFastState {
  enabled: boolean;
  listeners: Set<CodexFastStateListener>;
}

declare global {
  var __killerosCodexFastState: unknown;
}

const codexFastStateSchema = Schema.Struct({
  enabled: Schema.Boolean,
  listeners: Schema.Unknown,
});

function isCodexFastState(value: unknown): value is CodexFastState {
  if (!Predicate.isObject(value)) return false;
  if (Option.isNone(Schema.decodeUnknownOption(codexFastStateSchema)(value)))
    return false;
  const listeners: unknown = value.listeners;
  return (
    Predicate.isSet(listeners) &&
    [...listeners].every((listener) => Predicate.isFunction(listener))
  );
}

function savedEnabled(value: unknown): boolean {
  return Option.isSome(
    Schema.decodeUnknownOption(
      Schema.Struct({ enabled: Schema.Literal(true) }),
    )(value),
  );
}

const savedState = globalThis.__killerosCodexFastState;
const state: CodexFastState = isCodexFastState(savedState)
  ? savedState
  : {
      enabled: savedEnabled(savedState),
      listeners: new Set<CodexFastStateListener>(),
    };
globalThis.__killerosCodexFastState = state;

export function isCodexFastModel(model: ExtensionContext["model"]): boolean {
  return (
    model?.provider === "openai-codex" ||
    (model?.provider === "openai" &&
      model.api === "openai-responses" &&
      (model.baseUrl === "https://api.openai.com/v1" ||
        model.baseUrl === "https://api.openai.com/v1/"))
  );
}

export function isCodexFastEnabled(): boolean {
  return state.enabled;
}

export function toggleCodexFast(): boolean {
  state.enabled = !state.enabled;
  for (const listener of [...state.listeners]) listener();
  return state.enabled;
}

export function subscribeCodexFast(
  listener: CodexFastStateListener,
): () => void {
  state.listeners.add(listener);
  return () => state.listeners.delete(listener);
}
