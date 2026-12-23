import assert from "node:assert/strict";
import { test } from "./support/EffectTest.ts";
import { say } from "./support/LocalProvider.ts";
import { ordinaryContinuation, scenarioRunner } from "./support/ScenarioPi.ts";

const run = scenarioRunner("killeros-compaction-modes-");

test("Print mode skips KillerOS proactive compaction below Pi's native reserve threshold", function* (t) {
  const killeros = { autoCompaction: { enabled: true, percentRemaining: 100 } };
  yield* run(t, { killeros }, function* (pi) {
    const before = pi.cursor();
    pi.provider.enqueue(say("The print response.", 99_000));
    const output = yield* pi.oneShot("print", "Report the print result");
    assert.equal(output.trimEnd(), "The print response.");
    assert.equal(pi.events("turn_end", {}, before).length, 1);
    assert.deepEqual(pi.events("session_before_compact"), []);
    assert.equal(pi.saved({ customType: ordinaryContinuation }), 0);
    pi.counts({ requests: 1, compactions: 0 });
  });
});
