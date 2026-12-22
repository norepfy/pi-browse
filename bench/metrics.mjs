import { operations } from "../chrome/protocol.js";

// Tool errors may quote page data. Retain only fixed labels, never arguments,
// refs, URLs, model-generated scripts or the error strings themselves.
const browseOps = new Set([...Object.keys(operations), "read", "batch", "progress"]);
function readMode({ op, match, offset }) {
  if (op !== "see" && op !== "rows" && op !== "read") return;
  const filtered = typeof match === "string" && match.trim() !== "";
  if (offset > 0) return filtered ? "filtered-continuation" : "continuation";
  return filtered ? "match" : "first";
}

function errorClass(result) {
  const text = result?.content?.find(c=>c.type === "text")?.text ?? "";
  if (/STOP:/.test(text)) return "restriction";
  if (/trace/i.test(text)) return "trace";
  if (/previous action|already dispatched|unconfirmed|uncertain/i.test(text)) return "write-guard";
  if (/stale|unknown ref|use see|changed|unavailable/i.test(text)) return "target";
  if (/timeout|timed out/i.test(text)) return "timeout";
  if (/requires|expected|invalid|missing|needs/i.test(text)) return "arguments";
  return "other";
}

// Pi RPC repeats messages in turn_end and agent_end. Only count final
// message_end records, including failed turns subsequently retried.
export function meter() {
  const calls = [], tools = [], browse = [];
  const pending = new Map();
  let answer = "", retries = 0, complete = true, rounds = 0, tokens = 0, peakTokens = 0;
  function charge(kind, usage, info) {
    const { input, output, cacheRead, cacheWrite } = usage ?? {};
    const total = input + output + cacheRead + cacheWrite;
    if (!Number.isSafeInteger(total) || total <= 0) complete = false;
    else {
      tokens += total;
      if (kind === "assistant") peakTokens = Math.max(peakTokens, total);
    }
    calls.push({ kind, ...info, input, output, cacheRead, cacheWrite, total });
  }
  function event(e) {
    if (e.type === "tool_execution_start" && e.toolName === "browse") {
      const op = e.args?.op;
      const entry = {op:browseOps.has(op) ? op : "unknown", status:"pending"};
      pending.set(e.toolCallId, { entry, mode: readMode(e.args ?? {}) });
      browse.push(entry);
    }
    if (e.type === "tool_execution_end" && pending.has(e.toolCallId)) {
      const { entry, mode } = pending.get(e.toolCallId);
      entry.status = e.isError ? errorClass(e.result) : "ok";
      if (mode && !e.isError) {
        entry.mode = mode;
        entry.chars = (e.result?.content ?? []).reduce((sum, block) =>
          sum + (block.type === "text" && typeof block.text === "string" ? block.text.length : 0), 0);
      }
      pending.delete(e.toolCallId);
    }
    if (e.type === "auto_retry_start") retries++;
    if (e.type === "compaction_end") charge("compaction", e.result?.usage);
    if (e.type !== "message_end") return;
    const m = e.message;
    if (m.role === "assistant") {
      rounds++;
      charge("assistant", m.usage, {
        provider: m.provider, model: m.model, responseModel: m.responseModel,
        stop: m.stopReason, thinking: m.thinkingLevel,
      });
      answer = m.content.filter(c => c.type === "text").map(c => c.text).join("\n");
    } else if (m.role === "toolResult") {
      tools.push({ name: m.toolName, error: m.isError,
        nested: m.nestedCalls?.calls.map(c => [c.name, c.status]),
        images: m.content.filter(c => c.type === "image").length });
      if (m.usage) charge("nested", m.usage);
    }
  }
  function result() {
    return { calls, tools, browse, retries, answer, tokens, peakTokens, rounds, complete: complete && rounds > 0 };
  }
  return { event, result };
}

export function summarize(rows) {
  return Object.values(Object.groupBy(rows, r => r.arm + ":" + r.phase)).map(group => {
    const { arm, phase } = group[0];
    const ok = group.filter(r => r.success);
    const perSuccess = (rows, key) => ok.length && rows.every(r => key === "rounds" ? r.rounds > 0 : r.complete)
      ? Math.round(rows.reduce((sum, r) => sum + r[key], 0) / ok.length * 10) / 10
      : null;
    return {
      arm, phase, passed: ok.length, attempts: group.length, rate: ok.length / group.length,
      incomplete: group.filter(r => !r.complete).length,
      tokensPerSuccess: perSuccess(group, "tokens"), roundsPerSuccess: perSuccess(group, "rounds"),
      successOnlyTokens: perSuccess(ok, "tokens"), successOnlyRounds: perSuccess(ok, "rounds"),
    };
  });
}
