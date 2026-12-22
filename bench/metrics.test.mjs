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

test("browse traces match overlapping calls and never retain untrusted strings", () => {
  const m = meter();
  for (const op of ["click", "logs", "private"]) {
    m.event({type:"tool_execution_start", toolName:"browse", toolCallId:op, args:{op,value:"private"}});
  }
  const result = {content:[{type:"text",text:"No trace for this document. private"}]};
  m.event({type:"tool_execution_end", toolCallId:"logs", isError:true, result});
  m.event({type:"tool_execution_end", toolCallId:"click", isError:false, result});
  assert.deepEqual(m.result().browse, [
    {op:"click",status:"ok"}, {op:"logs",status:"trace"}, {op:"unknown",status:"pending"},
  ]);
  assert.equal(m.result().rounds,0);
});

test("overlapping outer reads report only coarse modes and UTF-16 text lengths on success", () => {
  const m = meter();
  const start = (id, op, args = {}) => m.event({
    type: "tool_execution_start", toolName: "browse", toolCallId: id,
    args: { op, tab: "private-tab", ref: "private-ref", ...args },
  });
  const finish = (id, content, isError = false) => m.event({
    type: "tool_execution_end", toolCallId: id, isError, result: { content },
  });
  const text = text => ({ type: "text", text });
  start("private-id", "see", { offset: 0, match: "  " });
  start("b", "rows", { match: "private-query" });
  start("c", "read", { value: "https://private.example", offset: 98765 });
  start("d", "see", { match: "private-query", offset: 54321 });
  start("e", "read", { match: "private-query" });
  start("f", "rows", { match: "private-query" });
  finish("d", [text("private"), { type: "image", data: "private" }, text("😀")]);
  finish("e", [text("timeout: private-error")], true);
  finish("c", []);
  finish("b", [text("😀")]);
  finish("private-id", [text("abc")]);
  assert.deepEqual(m.result().browse, [
    { op: "see", status: "ok", mode: "first", chars: 3 },
    { op: "rows", status: "ok", mode: "match", chars: 2 },
    { op: "read", status: "ok", mode: "continuation", chars: 0 },
    { op: "see", status: "ok", mode: "filtered-continuation", chars: 9 },
    { op: "read", status: "timeout" },
    { op: "rows", status: "pending" },
  ]);
  assert.doesNotMatch(JSON.stringify(m.result()), /private|98765|54321|😀|abc/);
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
