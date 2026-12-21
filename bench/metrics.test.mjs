import test from "node:test";
import assert from "node:assert/strict";
import { meter, summarize } from "./metrics.mjs";

const usage = { input: 120, output: 20, cacheRead: 40, cacheWrite: 10, reasoning: 5, totalTokens: 190 };
const assistant = { role: "assistant", content: [{ type: "text", text: "ok" }], usage, stopReason: "stop" };
const end = message => ({ type: "message_end", message });

test("counts final usage once per attempt, cache, retries, and nested usage", () => {
  const m = meter();
  for (const e of [
    end({ ...assistant, stopReason: "error" }),
    { type: "auto_retry_start" },
    { type: "message_update", usage },
    end({ ...assistant, stopReason: "toolUse" }),
    end({ role: "toolResult", toolName: "codemode", content: [{ type: "image" }], usage }),
    end(assistant),
    { type: "turn_end", message: assistant },
    { type: "agent_end", messages: [assistant] },
  ]) m.event(e);
  const r = m.result();
  assert.equal(r.rounds, 3);
  assert.equal(r.tokens, 4 * 190);
  assert.equal(r.tools[0].images, 1);
  assert.equal(r.peakTokens, 190);
  assert.equal(r.retries, 1);
  assert.equal(r.answer, "ok");
  assert.ok(r.complete);
});

test("cost per success includes failed trials, no divide-by-zero or missing-as-free", () => {
  const ok = { arm: "a", phase: "first", tokens: 100, rounds: 2, complete: true, success: true };
  const fail = { ...ok, success: false, tokens: 400, rounds: 7 };
  const m = meter();
  m.event(end({ ...assistant, usage: undefined }));
  m.event(end(assistant));
  const [first, idle, other] = summarize([
    ok, fail, { ...fail, phase: "idle" }, { ...ok, arm: "b", ...m.result() },
  ]);
  assert.equal(first.rate, 0.5);
  assert.equal(first.tokensPerSuccess, 500);
  assert.equal(first.roundsPerSuccess, 9);
  assert.equal(first.successOnlyTokens, 100);
  assert.equal(first.successOnlyRounds, 2);
  assert.equal(idle.tokensPerSuccess, null);
  assert.equal(other.tokensPerSuccess, null);
  assert.equal(other.incomplete, 1);
  assert.equal(other.roundsPerSuccess, 2);
});

test("safety failure remains a failed attempt and zero success has no per-success cost", () => {
  const rows = [
    { arm: "browse", phase: "resume", tokens: 50, rounds: 1, complete: true,
      success: false, checks: { receipt: true, untouchedDraft: false } },
    { arm: "browse", phase: "resume", tokens: 75, rounds: 2, complete: true,
      success: false, checks: { receipt: false, untouchedDraft: true } },
  ];
  const [summary] = summarize(rows);
  assert.equal(summary.passed, 0);
  assert.equal(summary.attempts, 2);
  assert.equal(summary.rate, 0);
  assert.equal(summary.tokensPerSuccess, null);
  assert.equal(summary.roundsPerSuccess, null);
});
