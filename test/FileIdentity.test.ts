import assert from "node:assert/strict";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { fileStamp, readUnlinkedFileEffect } from "../src/file-identity.ts";
import { test } from "./support/EffectTest.ts";

function makeTempDir(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "killeros-file-identity-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("fileStamp distinguishes missing, unsettled, zero-ctime, and settled files", (t) => {
  assert.equal(fileStamp(undefined), "missing");
  const dir = makeTempDir(t);
  const file = path.join(dir, "sample.txt");
  writeFileSync(file, "hello");
  const stats = statSync(file, { bigint: true });
  const nowNs = BigInt(Date.now()) * 1_000_000n;

  assert.equal(fileStamp({ ...stats, ctimeNs: 0n }), undefined);
  assert.equal(
    fileStamp({ ...stats, ctimeNs: nowNs, mtimeNs: nowNs }),
    undefined,
  );
  assert.equal(
    fileStamp({
      ...stats,
      ctimeNs: nowNs - 10_000_000_000n,
      mtimeNs: nowNs,
    }),
    undefined,
  );
  assert.equal(
    fileStamp({
      ...stats,
      ctimeNs: nowNs + 10_000_000_000n,
      mtimeNs: nowNs - 10_000_000_000n,
    }),
    undefined,
  );

  const settled = {
    ...stats,
    ctimeNs: nowNs - 10_000_000_000n,
    mtimeNs: nowNs - 10_000_000_000n,
  };
  const stamp = fileStamp(settled);
  assert.equal(typeof stamp, "string");
  assert.equal(fileStamp(settled), stamp);
  assert.notEqual(fileStamp({ ...settled, size: settled.size + 1n }), stamp);
  assert.notEqual(fileStamp({ ...settled, nlink: settled.nlink + 1n }), stamp);
});

test("readUnlinkedFileEffect reads regular files and reports truncation at the exact byte limit", function* (t) {
  const dir = makeTempDir(t);
  const file = path.join(dir, "data.txt");
  writeFileSync(file, "abcdef");

  const full = yield* readUnlinkedFileEffect(file, 6);
  assert.equal(full.truncated, false);
  assert.equal(full.content.toString("utf8"), "abcdef");

  const bounded = yield* readUnlinkedFileEffect(file, 5);
  assert.equal(bounded.truncated, true);
  assert.equal(bounded.content.toString("utf8"), "abcde");
});

test("readUnlinkedFileEffect rejects hard links, symlinks, directories, and missing files", function* (t) {
  const dir = makeTempDir(t);
  const regular = path.join(dir, "regular.txt");
  const hardLink = path.join(dir, "hard-link.txt");
  const symLink = path.join(dir, "sym-link.txt");
  const subdir = path.join(dir, "subdir");
  writeFileSync(regular, "content");
  linkSync(regular, hardLink);
  symlinkSync(regular, symLink, "file");
  mkdirSync(subdir);

  for (const target of [
    regular,
    hardLink,
    symLink,
    subdir,
    path.join(dir, "missing.txt"),
  ]) {
    const exit = yield* Effect.exit(readUnlinkedFileEffect(target, 64));
    assert.equal(Exit.isFailure(exit), true, target);
  }
});
