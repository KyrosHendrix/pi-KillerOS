import assert from "node:assert/strict";

export type Json = Record<string, unknown>;

export function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function record(value: unknown): Json {
  assert.ok(isRecord(value), `Expected an object: ${JSON.stringify(value)}`);
  return value;
}

export function records(value: unknown): Json[] {
  assert.ok(Array.isArray(value), "Expected an array");
  return value.map(record);
}

export function stringField(value: Json, field: string): string {
  const found = value[field];
  assert.ok(typeof found === "string", `Expected string field ${field}`);
  return found;
}

export function numberField(value: Json, field: string): number {
  const found = value[field];
  assert.ok(typeof found === "number", `Expected number field ${field}`);
  assert.ok(Number.isFinite(found), `Expected finite field ${field}`);
  return found;
}

export function errorText(error: unknown): string {
  return error instanceof Error
    ? (error.stack ?? error.message)
    : String(error);
}

export function has(actual: object, expected: Json): void {
  const found = new Map(Object.entries(actual));
  assert.deepEqual(
    Object.fromEntries(
      Object.keys(expected).map((key) => [key, found.get(key)]),
    ),
    expected,
  );
}
